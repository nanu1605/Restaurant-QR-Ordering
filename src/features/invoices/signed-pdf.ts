import 'server-only';

import { createHash } from 'node:crypto';

import { SIGNATURE_BOX } from './pdf/layout';
import { SIGNATURE_BOX_MARGIN, SIGNED_PDF_MAX_BYTES, type SignedPdfProblem } from './signing';

/**
 * Checks a signed PDF against the unsigned PDF it was made from, before it is stored as the copy
 * the restaurant receives (docs/DECISIONS.md SA-108; the plan's design E, "Checks on an uploaded
 * signed PDF"). The file's shape and what its update changes, not the signature's cryptography
 * (verifying the CMS data and pinning the certificate can come later). In order:
 * - the file is the unsigned PDF, byte for byte, with more after it (the tool signed in append
 *   mode);
 * - the last /ByteRange there is [0 a b c], its gap after the unsigned PDF, and b + c is the
 *   file's length: the signature covers every byte, so nothing came after it (an LTV or DSS
 *   revision added later is refused; a timestamp inside the signature itself is fine);
 * - the gap a..b is exactly a /Contents hex string, and what it holds starts as a CMS SignedData
 *   does (not a placeholder);
 * - what was appended is one well-formed incremental update: objects, then a cross-reference
 *   table and trailer or a cross-reference stream whose /Prev is the unsigned PDF's own, then
 *   startxref pointing at it, then %%EOF and nothing but white space;
 * - the dictionary whose /Contents is the gap is a signature (/Type /Sig, or no /Type with a
 *   signature's /Filter and /SubFilter), and its own /ByteRange is that last one;
 * - the update leaves the issued document as it was: below the unsigned PDF's /Size it writes and
 *   lists only the catalogue, the page and the document information, frees nothing and holds no
 *   object stream; the page keeps its parent, contents, resources and boxes and the catalogue its
 *   pages, value for value however the tool writes them out; every annotation it adds to the page
 *   is a signature field's widget, drawn inside SIGNATURE_BOX (give or take SIGNATURE_BOX_MARGIN)
 *   or not at all.
 * A viewer following the file's cross-references then draws the page as issued, with only a
 * signature in its box. Not checked: whether the signature is valid; scripts the update could add
 * to the widget; entries of a compressed cross-reference stream (its /Index is checked, not which
 * of the objects it lists it marks free). The database checks the same again as it stores the
 * file (private.signed_pdf_problem).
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

  // The signature's byte range: the last /ByteRange, [0 a b c].
  const at = text.lastIndexOf('/ByteRange');
  if (at < start) return 'no_signature';
  const range = BYTE_RANGE.exec(text.slice(at, at + 128));
  if (!range) return 'byte_range';
  const [first, a, b, c] = range.slice(1, 5).map(Number) as [number, number, number, number];
  if (first !== 0 || a <= start || b <= a) return 'byte_range';
  if (b + c !== file.length) return 'not_to_end';

  // The gap: /Contents' hex string, holding a CMS SignedData.
  const gap = text.slice(a, b);
  if (!/^<[0-9A-Fa-f]+>$/.test(gap) || !CMS_SIGNED_DATA.test(gap)) return 'contents';
  if (!CONTENTS_KEY.test(text.slice(Math.max(start, a - 64), a))) return 'contents';

  // One incremental update on the unsigned PDF's last cross-reference section.
  const base = readBase(text.slice(0, start));
  const update = base && incrementalUpdate(text, start, base.startxref);
  if (!base || !update) return 'not_incremental';

  // The dictionary whose /Contents is the gap, in the object that holds the gap: a signature,
  // whose /ByteRange is the last one.
  const holder = update.objects.find((object) => object.start < a && object.end > b);
  if (!holder || holder.stream || hasDuplicateKey(holder.value)) return 'contents';
  const digits = gap.slice(1, -1).toLowerCase();
  const signatures = dictionaries(holder.value).filter((dict) => {
    const contents = dict.entries.get('Contents')?.value;
    return contents?.kind === 'hex' && contents.digits === digits;
  });
  if (signatures.length !== 1) return 'contents';
  const signature = signatures[0]!;
  if (!isSignatureDictionary(signature)) return 'no_signature';
  if (!isNumbers(signature.entries.get('ByteRange')?.value, [first, a, b, c])) return 'byte_range';

  return documentChanges(text, start, base, update);
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

// ─── What the patterns look for ─────────────────────────────────────────────
// PDF white space (NUL, tab, line feed, form feed, carriage return, space) and the delimiters
// that end a name.
const WS = '[\\0\\t\\n\\f\\r ]';
const NOT_REGULAR = '(?![^\\0\\t\\n\\f\\r ()<>\\[\\]{}/%])';
const BYTE_RANGE = new RegExp(
  `^/ByteRange${WS}*\\[${WS}*([0-9]{1,10})${WS}+([0-9]{1,10})${WS}+([0-9]{1,10})${WS}+([0-9]{1,10})${WS}*\\]`,
);
const CONTENTS_KEY = new RegExp(`/Contents${WS}*$`);
/**
 * A CMS ContentInfo in DER (or BER's indefinite length) whose content type is signedData
 * (1.2.840.113549.1.7.2): what a PDF signature's /Contents holds, never zeros or a placeholder.
 */
const CMS_SIGNED_DATA = /^<(?:3080|3082[0-9a-f]{4}|3083[0-9a-f]{6})06092a864886f70d010702/i;
/** Signatures without /Type (ISO 32000-1 12.8.1 makes it optional): the PAdES subfilters. */
const SIGNATURE_SUBFILTERS = ['adbe.pkcs7.detached', 'ETSI.CAdES.detached'];
/** An object's header, "n g obj", wherever it is written (as a viewer rebuilding a file finds). */
const HEADER = new RegExp(
  `(?:^|[^0-9])([0-9]{1,10})${WS}+([0-9]{1,5})${WS}+obj(?![A-Za-z0-9])`,
  'g',
);
const HEADER_AT = new RegExp(`^([0-9]{1,10})${WS}+([0-9]{1,5})${WS}+obj(?![A-Za-z0-9])`);
/** Objects kept compressed in an object stream, which these checks can't read. */
const OBJECT_STREAM = new RegExp(`/Type${WS}*/ObjStm${NOT_REGULAR}`);
/** A hybrid file's cross-reference stream, read alongside the table. */
const XREF_STREAM_KEY = new RegExp(`/XRefStm${NOT_REGULAR}`);
/** The longest catalogue, page or annotation an update may write: theirs are a few KB. */
const MAX_OBJECT = 32_768;

/** The page values a viewer draws it with, which the update keeps. */
const PAGE_KEYS = ['Parent', 'Contents', 'Resources', 'MediaBox', 'CropBox', 'Rotate', 'UserUnit'];
/** The catalogue values that decide which pages a viewer shows, and how. */
const CATALOG_KEYS = ['Pages', 'NeedsRendering', 'Collection'];

/** The number after a PDF's last startxref (where its last cross-reference section starts). */
function lastStartXref(tail: string): number | null {
  const match = new RegExp(`startxref${WS}+([0-9]{1,10})${WS}+%%EOF${WS}*$`).exec(tail);
  return match ? Number(match[1]) : null;
}

// ─── Reading PDF objects ────────────────────────────────────────────────────
/** A PDF value, as far as these checks need it; hex strings keep where they are in the file. */
type Value =
  | Dict
  | { kind: 'array'; items: Value[] }
  | { kind: 'name'; name: string }
  | { kind: 'number'; value: number }
  | { kind: 'string'; raw: string }
  | { kind: 'hex'; start: number; end: number; digits: string }
  | { kind: 'ref'; num: number; gen: number }
  | { kind: 'keyword'; word: string };
/**
 * A dictionary: each key's value and where the key starts; whether a key came twice (viewers
 * differ on which counts, so such a dictionary is never taken as the one issued).
 */
type Dict = {
  kind: 'dict';
  entries: Map<string, { value: Value; at: number }>;
  duplicate: boolean;
};

type PdfObject = {
  num: number;
  gen: number;
  /** Where its header starts, and where its endobj ends. */
  start: number;
  end: number;
  value: Value;
  dict: Dict | null;
  stream: boolean;
};

/** A cross-reference table's entry. */
type XrefEntry = { num: number; offset: number; gen: number; inUse: boolean };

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
    for (const word of ['true', 'false', 'null']) {
      if (this.at(word)) {
        this.pos += word.length;
        return { kind: 'keyword', word };
      }
    }
    this.fail();
  }

  dict(depth: number): Dict {
    this.pos += 2;
    const entries: Dict['entries'] = new Map();
    let duplicate = false;
    for (;;) {
      this.skip();
      if (this.text.startsWith('>>', this.pos)) {
        this.pos += 2;
        return { kind: 'dict', entries, duplicate };
      }
      if (this.text[this.pos] !== '/') this.fail();
      const at = this.pos;
      const key = this.name();
      if (entries.has(key)) duplicate = true;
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
    const body = end < 0 ? '' : this.text.slice(start + 1, end);
    if (end < 0 || !/^[0-9A-Fa-f\t\n\f\r ]*$/.test(body)) this.fail();
    this.pos = end + 1;
    return {
      kind: 'hex',
      start,
      end: end + 1,
      digits: body.replace(/[\t\n\f\r ]/g, '').toLowerCase(),
    };
  }

  /** A literal string: balanced parentheses, backslash escapes; kept as written. */
  literal(): Value {
    const start = this.pos;
    let depth = 0;
    do {
      const c = this.text[this.pos++];
      if (c === undefined) this.fail();
      if (c === '\\') this.pos++;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
    } while (depth > 0);
    return { kind: 'string', raw: this.text.slice(start + 1, this.pos - 1) };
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
      const gen = this.integer();
      if (gen !== null) {
        this.skip();
        if (this.at('R')) {
          this.pos += 1;
          return { kind: 'ref', num: Number(found[0]), gen };
        }
      }
      this.pos = back;
    }
    return { kind: 'number', value: Number(found[0]) };
  }

  /** `n g obj`, a value, its stream if any, `endobj`. */
  object(): PdfObject {
    const start = this.pos;
    const head = new RegExp(`([0-9]{1,10})${WS}+([0-9]{1,5})${WS}+obj${NOT_REGULAR}`, 'y');
    head.lastIndex = this.pos;
    const header = head.exec(this.text);
    if (!header) this.fail();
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
    return {
      num: Number(header[1]),
      gen: Number(header[2]),
      start,
      end: this.pos,
      value,
      dict,
      stream,
    };
  }

  /** A cross-reference table's subsections, after `xref`, up to `trailer`. */
  table(): XrefEntry[] {
    const entries: XrefEntry[] = [];
    for (;;) {
      this.white();
      if (this.at('trailer')) return entries;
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
        const line = /^([0-9]{10}) ([0-9]{5}) ([fn])(\r\n| \r| \n)$/.exec(
          this.text.slice(this.pos, this.pos + 20),
        );
        if (!line) this.fail();
        entries.push({
          num: first + entry,
          offset: Number(line[1]),
          gen: Number(line[2]),
          inUse: line[3] === 'n',
        });
        this.pos += 20;
      }
    }
  }
}

// ─── The unsigned PDF ───────────────────────────────────────────────────────
/** What the update must leave as issued, as the unsigned PDF has it. */
type Base = {
  /** Where its last cross-reference section starts (the update's /Prev). */
  startxref: number;
  /** Its trailer's /Size: object numbers below it are the issued document's. */
  size: number;
  /** Its catalogue and document information. */
  root: number;
  info: number | null;
  catalog: Dict;
  /** Each page, by object number. */
  pages: Map<number, Dict>;
};

/** The unsigned PDF's last trailer, catalogue and pages, read through its cross-reference table. */
function readBase(head: string): Base | null {
  const startxref = lastStartXref(head.slice(-1024));
  if (startxref === null) return null;
  try {
    const reader = new Reader(head, startxref);
    if (!reader.at('xref')) return null;
    reader.pos += 4;
    const offsets = new Map<number, number>();
    for (const entry of reader.table()) if (entry.inUse) offsets.set(entry.num, entry.offset);
    reader.pos += 'trailer'.length;
    const trailer = reader.value();
    if (trailer.kind !== 'dict') return null;
    const dictionary = (ref: Value | undefined): { num: number; dict: Dict } | null => {
      const offset = ref?.kind === 'ref' ? offsets.get(ref.num) : undefined;
      if (ref?.kind !== 'ref' || offset === undefined) return null;
      const object = new Reader(head, offset).object();
      return object.num === ref.num && object.dict && !object.stream
        ? { num: ref.num, dict: object.dict }
        : null;
    };

    const size = trailer.entries.get('Size')?.value;
    const root = dictionary(trailer.entries.get('Root')?.value);
    const info = trailer.entries.get('Info')?.value;
    if (size?.kind !== 'number' || !Number.isInteger(size.value) || !root) return null;
    const pages = new Map<number, Dict>();
    const nodes = [root.dict.entries.get('Pages')?.value];
    for (let visited = 0; nodes.length > 0; visited++) {
      const node = visited < 64 ? dictionary(nodes.shift()) : null;
      if (!node) return null;
      const type = node.dict.entries.get('Type')?.value;
      if (type?.kind === 'name' && type.name === 'Pages') {
        const kids = node.dict.entries.get('Kids')?.value;
        if (kids?.kind !== 'array') return null;
        nodes.push(...kids.items);
      } else {
        pages.set(node.num, node.dict);
      }
    }
    return {
      startxref,
      size: size.value,
      root: root.num,
      info: info?.kind === 'ref' ? info.num : null,
      catalog: root.dict,
      pages,
    };
  } catch (error) {
    if (error instanceof MalformedPdf) return null;
    throw error;
  }
}

// ─── The update ─────────────────────────────────────────────────────────────
type Update = {
  /** Its objects, in the order written. */
  objects: PdfObject[];
  /** Its cross-reference table's entries; null for a cross-reference stream. */
  entries: XrefEntry[] | null;
  /** Its trailer, or its cross-reference stream's dictionary. */
  trailer: Dict;
};

/**
 * The one incremental update appended at `start`, or null when it isn't one: what follows the
 * unsigned PDF's %%EOF line is objects, then its cross-reference section (a table and trailer, or
 * a stream) with /Prev `prev`, then startxref pointing at that section, then %%EOF and white
 * space.
 */
function incrementalUpdate(text: string, start: number, prev: number): Update | null {
  try {
    const reader = new Reader(text, start);
    // The unsigned PDF's %%EOF is a comment: what is appended starts on a line of its own. (The
    // renderer ends the file with a line feed, so this holds for every tool.)
    if (!'\r\n'.includes(text[start - 1] ?? '\n')) {
      const eol = /[\0\t\f ]*(\r\n|\r|\n)/y;
      eol.lastIndex = start;
      if (!eol.exec(text)) return null;
      reader.pos = eol.lastIndex;
    }
    const objects: PdfObject[] = [];
    let table: { at: number; entries: XrefEntry[]; trailer: Dict } | null = null;
    for (;;) {
      reader.skip();
      if (reader.at('startxref')) break;
      if (reader.at('xref')) {
        const at = reader.pos;
        reader.pos += 4;
        const entries = reader.table();
        reader.pos += 'trailer'.length;
        const trailer = reader.value();
        if (trailer.kind !== 'dict') return null;
        table = { at, entries, trailer };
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
    if (!new RegExp(`^${WS}*$`).test(text.slice(reader.pos + 5))) return null;

    // startxref names the new section, which goes back to the unsigned PDF's.
    let trailer: Dict | null = null;
    if (table) {
      if (xref === table.at) trailer = table.trailer;
    } else {
      const stream = objects.find((object) => object.start === xref && object.stream);
      const type = stream?.dict?.entries.get('Type')?.value;
      if (type?.kind === 'name' && type.name === 'XRef') trailer = stream!.dict;
    }
    const back = trailer?.entries.get('Prev')?.value;
    return trailer && back?.kind === 'number' && back.value === prev
      ? { objects, entries: table ? table.entries : null, trailer }
      : null;
  } catch (error) {
    if (error instanceof MalformedPdf) return null;
    throw error;
  }
}

/** Every dictionary in a value, itself included, at any depth. */
function dictionaries(value: Value): Dict[] {
  if (value.kind === 'dict') {
    return [value, ...[...value.entries.values()].flatMap((entry) => dictionaries(entry.value))];
  }
  return value.kind === 'array' ? value.items.flatMap(dictionaries) : [];
}

function hasDuplicateKey(value: Value): boolean {
  return dictionaries(value).some((dict) => dict.duplicate);
}

function isSignatureDictionary(dict: Dict): boolean {
  const type = dict.entries.get('Type')?.value;
  if (type) return type.kind === 'name' && type.name === 'Sig';
  const filter = dict.entries.get('Filter')?.value;
  const subFilter = dict.entries.get('SubFilter')?.value;
  return (
    filter?.kind === 'name' &&
    subFilter?.kind === 'name' &&
    SIGNATURE_SUBFILTERS.includes(subFilter.name)
  );
}

/** Whether a value is an array of exactly these numbers. */
function isNumbers(value: Value | undefined, numbers: number[]): boolean {
  return (
    value?.kind === 'array' &&
    value.items.length === numbers.length &&
    value.items.every((item, index) => item.kind === 'number' && item.value === numbers[index])
  );
}

/**
 * A value written out one way: dictionaries by key, numbers to the nearest hundredth, names
 * decoded; so a tool that writes the same value its own way writes the same text here.
 */
function canonical(value: Value | undefined): string {
  if (value === undefined) return '';
  switch (value.kind) {
    case 'dict':
      return `{${[...value.entries.keys()]
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(value.entries.get(key)!.value)}`)
        .join(',')}}`;
    case 'array':
      return `[${value.items.map(canonical).join(',')}]`;
    case 'name':
      return `/${JSON.stringify(value.name)}`;
    case 'number':
      return String(Math.round(value.value * 100) / 100);
    case 'ref':
      return `R${value.num}.${value.gen}`;
    case 'string':
      return `(${JSON.stringify(value.raw)})`;
    case 'hex':
      return `<${value.digits}>`;
    case 'keyword':
      return value.word;
  }
}

/** Whether a dictionary keeps the issued one's values for these keys. */
function keeps(dict: Dict, issued: Dict, keys: string[]): boolean {
  return keys.every(
    (key) => canonical(dict.entries.get(key)?.value) === canonical(issued.entries.get(key)?.value),
  );
}

/** The numbers of an array of references, or null for anything else. */
function references(value: Value | undefined): number[] | null {
  if (value?.kind !== 'array') return null;
  const numbers: number[] = [];
  for (const item of value.items) {
    if (item.kind !== 'ref') return null;
    numbers.push(item.num);
  }
  return numbers;
}

/** The numbers of the objects a cross-reference stream lists (its /Index), within `below`. */
function streamLists(dict: Dict, below: number): number[] | null {
  const index = dict.entries.get('Index')?.value;
  const size = dict.entries.get('Size')?.value;
  // /Index: pairs of a first object number and a count; without it, 0 up to /Size.
  const items: Value[] | null =
    index === undefined
      ? size
        ? [{ kind: 'number', value: 0 }, size]
        : null
      : index.kind === 'array' && index.items.length % 2 === 0
        ? index.items
        : null;
  if (!items) return null;
  const pairs: number[] = [];
  for (const item of items) {
    if (item.kind !== 'number' || !Number.isInteger(item.value) || item.value < 0) return null;
    pairs.push(item.value);
  }
  const listed: number[] = [];
  for (let pair = 0; pair < pairs.length; pair += 2) {
    const to = Math.min(pairs[pair]! + pairs[pair + 1]!, below);
    for (let num = pairs[pair]!; num < to; num++) listed.push(num);
  }
  return listed;
}

/**
 * What the update does to the issued document: 'changes_document' when it rewrites, lists or
 * frees an object other than the catalogue, the page and the document information, holds an
 * object stream, changes what the page draws or which pages the catalogue shows, or adds anything
 * to the page but a signature field's widget; 'signature_box' when such a widget is drawn outside
 * the signature box; null when it only adds a signature.
 */
function documentChanges(
  text: string,
  start: number,
  base: Base,
  update: Update,
): 'changes_document' | 'signature_box' | null {
  const tail = text.slice(start);
  if (OBJECT_STREAM.test(tail) || XREF_STREAM_KEY.test(tail)) return 'changes_document';

  const kept = new Set([base.root, ...base.pages.keys()]);
  if (base.info !== null) kept.add(base.info);
  const mayWrite = (num: number) => num >= base.size || kept.has(num);

  // Every object written: each header in what was appended, also inside other objects' data, as
  // a viewer rebuilding a damaged file would find it.
  const headers = [...tail.matchAll(HEADER)].map((match) => ({
    num: Number(match[1]),
    at: start + match.index + (/[0-9]/.test(match[0][0]!) ? 0 : 1),
  }));
  if (!headers.every((header) => mayWrite(header.num))) return 'changes_document';

  // What its cross-reference section lists: those, each where its header is; nothing freed but
  // the list's head (object 0).
  if (update.entries) {
    for (const entry of update.entries) {
      if (!entry.inUse) {
        if (entry.num !== 0) return 'changes_document';
        continue;
      }
      const header = HEADER_AT.exec(text.slice(entry.offset, entry.offset + 40));
      if (
        !mayWrite(entry.num) ||
        Number(header?.[1]) !== entry.num ||
        Number(header?.[2]) !== entry.gen
      ) {
        return 'changes_document';
      }
    }
  } else {
    const listed = streamLists(update.trailer, base.size);
    if (!listed || !listed.every((num) => num === 0 || mayWrite(num))) return 'changes_document';
  }

  /** Every copy of an object the update writes, read; null when one can't be read. */
  const copies = (num: number): PdfObject[] | null => {
    const objects: PdfObject[] = [];
    for (const header of headers) {
      if (header.num !== num) continue;
      try {
        const object = new Reader(text, header.at).object();
        if (object.stream || object.end - object.start > MAX_OBJECT) return null;
        if (hasDuplicateKey(object.value)) return null;
        objects.push(object);
      } catch (error) {
        if (error instanceof MalformedPdf) return null;
        throw error;
      }
    }
    return objects;
  };
  /** Copies of an object that must each be a dictionary. */
  const dictCopies = (num: number): Dict[] | null => {
    const objects = copies(num);
    return objects && objects.every((object) => object.dict)
      ? objects.map((object) => object.dict!)
      : null;
  };

  // The catalogue the trailer names (the issued one, or a new one) keeps the pages.
  const root = update.trailer.entries.get('Root')?.value;
  if (root?.kind !== 'ref' || (root.num !== base.root && root.num < base.size)) {
    return 'changes_document';
  }
  for (const num of new Set([base.root, root.num])) {
    const catalogs = dictCopies(num);
    if (!catalogs || (num !== base.root && catalogs.length === 0)) return 'changes_document';
    if (!catalogs.every((catalog) => keeps(catalog, base.catalog, CATALOG_KEYS))) {
      return 'changes_document';
    }
  }

  // Each page keeps what it draws; each annotation added is a signature field's widget.
  /** A signature field: its /FT, or its parent field's. */
  const isSignatureField = (widget: Dict): boolean => {
    const type = widget.entries.get('FT')?.value;
    if (type) return type.kind === 'name' && type.name === 'Sig';
    const parent = widget.entries.get('Parent')?.value;
    const fields = parent?.kind === 'ref' ? dictCopies(parent.num) : null;
    return (
      !!fields &&
      fields.length > 0 &&
      fields.every((field) => {
        const fieldType = field.entries.get('FT')?.value;
        return fieldType?.kind === 'name' && fieldType.name === 'Sig';
      })
    );
  };
  /** The annotations a page lists: an array of references, or one written as an object. */
  const annotations = (annots: Value | undefined): number[] | null => {
    if (annots === undefined) return [];
    if (annots.kind !== 'ref') return references(annots);
    const arrays = copies(annots.num);
    if (!arrays || arrays.length === 0) return null;
    const numbers: number[] = [];
    for (const array of arrays) {
      const listed = references(array.value);
      if (!listed) return null;
      numbers.push(...listed);
    }
    return numbers;
  };
  let outside = false;
  for (const [num, issued] of base.pages) {
    const pages = dictCopies(num);
    if (!pages) return 'changes_document';
    const before = new Set(references(issued.entries.get('Annots')?.value) ?? []);
    for (const page of pages) {
      if (!keeps(page, issued, PAGE_KEYS)) return 'changes_document';
      const added = annotations(page.entries.get('Annots')?.value);
      if (!added) return 'changes_document';
      for (const annot of added) {
        if (before.has(annot)) continue;
        const widgets = dictCopies(annot);
        if (!widgets || widgets.length === 0) return 'changes_document';
        for (const widget of widgets) {
          const subtype = widget.entries.get('Subtype')?.value;
          const rect = widget.entries.get('Rect')?.value;
          if (subtype?.kind !== 'name' || subtype.name !== 'Widget') return 'changes_document';
          if (!isSignatureField(widget)) return 'changes_document';
          if (
            rect?.kind !== 'array' ||
            rect.items.length !== 4 ||
            !rect.items.every((item) => item.kind === 'number')
          ) {
            return 'changes_document';
          }
          const [x1, y1, x2, y2] = rect.items.map((item) =>
            item.kind === 'number' ? item.value : 0,
          ) as [number, number, number, number];
          // A widget of no area draws nothing (an invisible signature).
          if (x1 === x2 || y1 === y2) continue;
          const m = SIGNATURE_BOX_MARGIN;
          if (
            Math.min(x1, x2) < SIGNATURE_BOX.llx - m ||
            Math.min(y1, y2) < SIGNATURE_BOX.lly - m ||
            Math.max(x1, x2) > SIGNATURE_BOX.urx + m ||
            Math.max(y1, y2) > SIGNATURE_BOX.ury + m
          ) {
            outside = true;
          }
        }
      }
    }
  }
  return outside ? 'signature_box' : null;
}
