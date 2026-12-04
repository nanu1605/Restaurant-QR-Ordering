import 'server-only';

import { createHash } from 'node:crypto';

import { SIGNED_PDF_MAX_BYTES, type SignedPdfProblem } from './signing';

/**
 * Checks a signed PDF against the unsigned PDF it was made from, before it is stored as the copy
 * the restaurant receives (docs/DECISIONS.md SA-108; the plan's design E, "Checks on an uploaded
 * signed PDF"). The shape only, not the signature's cryptography (verifying its CMS data and
 * pinning the certificate can come later):
 * - the file is the unsigned PDF, byte for byte, with more after it: the tool signed in append
 *   mode, so the document itself is exactly what was issued;
 * - the part after it holds a signature dictionary (/Type /Sig);
 * - the last /ByteRange there is [0 a b c], its gap after the unsigned PDF, and b + c is the
 *   file's length: the signature covers every byte, so nothing came after it (an LTV or DSS
 *   revision added later is refused; a timestamp inside the signature itself is fine);
 * - the gap a..b is exactly that dictionary's /Contents: a hex string with something in it;
 * - what was appended is one well-formed incremental update: objects, then a cross-reference
 *   table and trailer or a cross-reference stream whose /Prev is the unsigned PDF's own, then
 *   startxref pointing at it, then %%EOF at the very end.
 * The database checks the same again as it stores the file (private.signed_pdf_problem), without
 * this object-by-object parse.
 */

/** The unsigned PDF as stored: its length and SHA-256 (hex). */
export type UnsignedPdf = { size: number; sha256: string };

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Whether the bytes start as a PDF does. */
export function startsAsPdf(bytes: Uint8Array): boolean {
  return latin1(bytes.subarray(0, 5)) === '%PDF-';
}

/** Whether the file is the unsigned PDF, byte for byte, with more after it. */
export function appendsTo(file: Uint8Array, unsigned: UnsignedPdf): boolean {
  return (
    file.length > unsigned.size && sha256Hex(file.subarray(0, unsigned.size)) === unsigned.sha256
  );
}

/** Why the signed file can't be stored for this unsigned PDF, or null when it can. */
export function signedPdfProblem(file: Uint8Array, unsigned: UnsignedPdf): SignedPdfProblem | null {
  if (file.length > SIGNED_PDF_MAX_BYTES) return 'too_large';
  if (!startsAsPdf(file)) return 'not_pdf';
  if (!appendsTo(file, unsigned)) return 'not_appended';

  // One character a byte, so a position in the text is the byte's offset in the file.
  const text = latin1(file);
  const start = unsigned.size;
  const appended = text.slice(start);
  if (!SIG_TYPE.test(appended)) return 'no_signature';

  const at = text.lastIndexOf('/ByteRange');
  if (at < start) return 'byte_range';
  const range = BYTE_RANGE.exec(text.slice(at, at + 128));
  if (!range) return 'byte_range';
  const [first, a, b, c] = range.slice(1, 5).map(Number) as [number, number, number, number];
  if (first !== 0 || a <= start || b <= a) return 'byte_range';
  if (b + c !== file.length) return 'not_to_end';

  const gap = text.slice(a, b);
  if (!/^<[0-9A-Fa-f]+>$/.test(gap) || !/[1-9A-Fa-f]/.test(gap)) return 'contents';
  if (!/\/Contents[\0\t\n\f\r ]*$/.test(text.slice(Math.max(start, a - 64), a))) return 'contents';

  const prev = lastStartXref(text.slice(Math.max(0, start - 1024), start));
  const objects = prev === null ? null : incrementalUpdate(text, start, prev);
  if (!objects) return 'not_incremental';

  // The object whose /Contents is the gap is the signature: /Type /Sig, and the last /ByteRange
  // is its own.
  const signature = objects.find((object) => {
    const contents = object.dict?.entries.get('Contents')?.value;
    return contents?.kind === 'hex' && contents.start === a && contents.end === b;
  });
  if (!signature?.dict) return 'contents';
  const type = signature.dict.entries.get('Type')?.value;
  if (type?.kind !== 'name' || type.name !== 'Sig') return 'no_signature';
  const byteRange = signature.dict.entries.get('ByteRange');
  if (
    byteRange?.at !== at ||
    byteRange.value.kind !== 'array' ||
    byteRange.value.items.length !== 4 ||
    !byteRange.value.items.every(
      (item, index) => item.kind === 'number' && item.value === [first, a, b, c][index],
    )
  ) {
    return 'byte_range';
  }
  return null;
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

// ─── What the patterns look for ─────────────────────────────────────────────
// PDF white space (NUL, tab, line feed, form feed, carriage return, space) and the delimiters
// that end a name.
const WS = '[\\0\\t\\n\\f\\r ]';
const NOT_REGULAR = '(?![^\\0\\t\\n\\f\\r ()<>\\[\\]{}/%])';
const SIG_TYPE = new RegExp(`/Type${WS}*/Sig${NOT_REGULAR}`);
const BYTE_RANGE = new RegExp(
  `^/ByteRange${WS}*\\[${WS}*([0-9]{1,10})${WS}+([0-9]{1,10})${WS}+([0-9]{1,10})${WS}+([0-9]{1,10})${WS}*\\]`,
);

/** The number after a PDF's last startxref (where its last cross-reference section starts). */
function lastStartXref(tail: string): number | null {
  const match = new RegExp(`startxref${WS}+([0-9]{1,10})${WS}+%%EOF${WS}*$`).exec(tail);
  return match ? Number(match[1]) : null;
}

// ─── Reading what was appended ──────────────────────────────────────────────
/** A PDF value, as far as these checks need it; hex strings keep where they are in the file. */
type Value =
  | Dict
  | { kind: 'array'; items: Value[] }
  | { kind: 'name'; name: string }
  | { kind: 'number'; value: number }
  | { kind: 'string' }
  | { kind: 'hex'; start: number; end: number }
  | { kind: 'ref' }
  | { kind: 'keyword' };
/** A dictionary: each key's value and where the key starts. */
type Dict = { kind: 'dict'; entries: Map<string, { value: Value; at: number }> };

type PdfObject = { start: number; dict: Dict | null; stream: boolean };

class MalformedPdf extends Error {}

const isWhite = (c: string | undefined) =>
  c === '\0' || c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === ' ';
const isRegular = (c: string | undefined) =>
  c !== undefined && !isWhite(c) && !'()<>[]{}/%'.includes(c);

/** A cursor over the file's text with PDF's tokens: enough to read objects and trailers. */
class Reader {
  constructor(
    readonly text: string,
    public pos: number,
  ) {}

  fail(): never {
    throw new MalformedPdf();
  }

  /** White space only. */
  white() {
    while (isWhite(this.text[this.pos])) this.pos++;
  }

  /** White space and comments. */
  skip() {
    for (;;) {
      this.white();
      if (this.text[this.pos] !== '%') return;
      while (this.pos < this.text.length && !'\r\n'.includes(this.text[this.pos]!)) this.pos++;
    }
  }

  /** Whether a keyword starts here (and isn't the start of a longer word). */
  at(keyword: string): boolean {
    return (
      this.text.startsWith(keyword, this.pos) && !isRegular(this.text[this.pos + keyword.length])
    );
  }

  integer(): number | null {
    const match = /[0-9]{1,10}/y;
    match.lastIndex = this.pos;
    const found = match.exec(this.text);
    if (!found) return null;
    this.pos = match.lastIndex;
    return Number(found[0]);
  }

  value(depth = 0): Value {
    if (depth > 32) this.fail();
    this.skip();
    const c = this.text[this.pos];
    if (c === '<' && this.text[this.pos + 1] === '<') return this.dict(depth);
    if (c === '<') return this.hex();
    if (c === '[') return this.array(depth);
    if (c === '(') return this.literal();
    if (c === '/') return { kind: 'name', name: this.name() };
    if (c !== undefined && '0123456789+-.'.includes(c)) return this.number();
    for (const keyword of ['true', 'false', 'null']) {
      if (this.at(keyword)) {
        this.pos += keyword.length;
        return { kind: 'keyword' };
      }
    }
    this.fail();
  }

  dict(depth: number): Dict {
    this.pos += 2;
    const entries: Dict['entries'] = new Map();
    for (;;) {
      this.skip();
      if (this.text.startsWith('>>', this.pos)) {
        this.pos += 2;
        return { kind: 'dict', entries };
      }
      if (this.text[this.pos] !== '/') this.fail();
      const at = this.pos;
      const key = this.name();
      entries.set(key, { value: this.value(depth + 1), at });
    }
  }

  array(depth: number): Value {
    this.pos += 1;
    const items: Value[] = [];
    for (;;) {
      this.skip();
      if (this.text[this.pos] === ']') {
        this.pos += 1;
        return { kind: 'array', items };
      }
      items.push(this.value(depth + 1));
    }
  }

  hex(): Value {
    const start = this.pos;
    const end = this.text.indexOf('>', start);
    if (end < 0 || !/^[0-9A-Fa-f\0\t\n\f\r ]*$/.test(this.text.slice(start + 1, end))) {
      this.fail();
    }
    this.pos = end + 1;
    return { kind: 'hex', start, end: end + 1 };
  }

  /** A literal string: balanced parentheses, backslash escapes. */
  literal(): Value {
    let depth = 0;
    do {
      const c = this.text[this.pos++];
      if (c === undefined) this.fail();
      if (c === '\\') this.pos++;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
    } while (depth > 0);
    return { kind: 'string' };
  }

  /** A name, without its slash, #xx escapes decoded. */
  name(): string {
    const start = (this.pos += 1);
    while (isRegular(this.text[this.pos])) this.pos++;
    return this.text
      .slice(start, this.pos)
      .replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }

  /** A number, or an indirect reference (two integers and R). */
  number(): Value {
    const match = /[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)/y;
    match.lastIndex = this.pos;
    const found = match.exec(this.text);
    if (!found) this.fail();
    this.pos = match.lastIndex;
    if (/^[0-9]+$/.test(found[0])) {
      const back = this.pos;
      this.skip();
      if (this.integer() !== null) {
        this.skip();
        if (this.at('R')) {
          this.pos += 1;
          return { kind: 'ref' };
        }
      }
      this.pos = back;
    }
    return { kind: 'number', value: Number(found[0]) };
  }

  /** `n g obj`, a value, its stream if any, `endobj`. */
  object(): PdfObject {
    const start = this.pos;
    const head = new RegExp(`[0-9]{1,10}${WS}+[0-9]{1,5}${WS}+obj${NOT_REGULAR}`, 'y');
    head.lastIndex = this.pos;
    if (!head.exec(this.text)) this.fail();
    this.pos = head.lastIndex;
    const value = this.value();
    const dict = value.kind === 'dict' ? value : null;
    this.skip();
    let stream = false;
    if (this.at('stream')) {
      if (!dict) this.fail();
      this.pos += 6;
      if (this.text.startsWith('\r\n', this.pos)) this.pos += 2;
      else if (this.text[this.pos] === '\n' || this.text[this.pos] === '\r') this.pos += 1;
      else this.fail();
      // The data runs for /Length bytes when that is written out, else to the next endstream.
      let end = -1;
      const length = dict.entries.get('Length')?.value;
      if (length?.kind === 'number' && Number.isInteger(length.value) && length.value >= 0) {
        const after = new Reader(this.text, this.pos + length.value);
        after.white();
        if (after.at('endstream')) end = after.pos;
      }
      if (end < 0) end = this.text.indexOf('endstream', this.pos);
      if (end < 0) this.fail();
      this.pos = end + 'endstream'.length;
      stream = true;
      this.skip();
    }
    if (!this.at('endobj')) this.fail();
    this.pos += 'endobj'.length;
    return { start, dict, stream };
  }

  /** A cross-reference table's subsections, after `xref`, up to `trailer`. */
  table() {
    for (;;) {
      this.white();
      if (this.at('trailer')) return;
      const first = this.integer();
      if (first === null || this.text[this.pos] !== ' ') this.fail();
      this.pos += 1;
      const count = this.integer();
      if (count === null) this.fail();
      const eol = /[ \t]*(\r\n|\r|\n)/y;
      eol.lastIndex = this.pos;
      if (!eol.exec(this.text)) this.fail();
      this.pos = eol.lastIndex;
      for (let entry = 0; entry < count; entry++) {
        // Each entry is 20 bytes: offset, generation, n or f, and a two-byte line end.
        if (
          !/^[0-9]{10} [0-9]{5} [fn](\r\n| \r| \n)$/.test(this.text.slice(this.pos, this.pos + 20))
        ) {
          this.fail();
        }
        this.pos += 20;
      }
    }
  }
}

/**
 * The objects of the one incremental update appended at `start`, or null when it isn't one: what
 * follows the unsigned PDF's %%EOF line is objects, then its cross-reference section (a table and
 * trailer, or a stream) with /Prev `prev`, then startxref pointing at that section, then %%EOF
 * and at most a line end.
 */
function incrementalUpdate(text: string, start: number, prev: number): PdfObject[] | null {
  try {
    const reader = new Reader(text, start);
    // The unsigned PDF's %%EOF is a comment: what is appended starts on a line of its own.
    if (!'\r\n'.includes(text[start - 1] ?? '\n')) {
      const eol = /[\t\f ]*(\r\n|\r|\n)/y;
      eol.lastIndex = start;
      if (!eol.exec(text)) return null;
      reader.pos = eol.lastIndex;
    }
    const objects: PdfObject[] = [];
    let table: { at: number; trailer: Dict } | null = null;
    for (;;) {
      reader.skip();
      if (reader.at('startxref')) break;
      if (reader.at('xref')) {
        const at = reader.pos;
        reader.pos += 4;
        reader.table();
        reader.pos += 'trailer'.length;
        const trailer = reader.value();
        if (trailer.kind !== 'dict') return null;
        table = { at, trailer };
        reader.skip();
        if (!reader.at('startxref')) return null;
        break;
      }
      if (!/[0-9]/.test(text[reader.pos] ?? '')) return null;
      objects.push(reader.object());
    }
    reader.pos += 'startxref'.length;
    reader.white();
    const xref = reader.integer();
    reader.white();
    if (xref === null || !text.startsWith('%%EOF', reader.pos)) return null;
    if (!/^(\r\n|\r|\n)?$/.test(text.slice(reader.pos + 5))) return null;

    // startxref names the new section, which goes back to the unsigned PDF's.
    let section: Dict | null = null;
    if (table) {
      if (xref === table.at) section = table.trailer;
    } else {
      const stream = objects.find((object) => object.start === xref && object.stream);
      const type = stream?.dict?.entries.get('Type')?.value;
      if (type?.kind === 'name' && type.name === 'XRef') section = stream!.dict;
    }
    const back = section?.entries.get('Prev')?.value;
    return back?.kind === 'number' && back.value === prev ? objects : null;
  } catch (error) {
    if (error instanceof MalformedPdf) return null;
    throw error;
  }
}
