import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';

/**
 * A made-up signature on an unsigned invoice PDF, shaped as the director's signing tool appends a
 * real one (docs/DECISIONS.md SA-108), for the unit tests, the samples and the e2e: one
 * incremental update after the unsigned file's %%EOF, holding a signature dictionary (/Type /Sig,
 * its /ByteRange over the whole final file, a /Contents of non-zero hex where a CMS signature
 * would be), a signature field's widget in the layout's signature box with a visible appearance
 * that says TEST SIGNATURE (a compressed stream, as tools write them), the page and the catalogue
 * written again to point at it, then a cross-reference table, a trailer whose /Prev is the
 * unsigned file's, startxref and %%EOF. Nothing in it is a real signature: a PDF viewer shows it
 * as invalid.
 *
 * The variants break one rule each, for the checks that must refuse them.
 */
export type FakeSignatureVariant =
  /** As a signing tool in append mode writes it. */
  | 'valid'
  /** The same, with a cross-reference stream in place of the table and trailer (also valid). */
  | 'xref_stream'
  /** /Contents <>: no signature in it. */
  | 'empty_contents'
  /** /Contents of zeros only: the placeholder, never filled. */
  | 'zero_contents'
  /** /ByteRange stops one byte short of the end. */
  | 'short_range'
  /** /ByteRange starts at byte 1. */
  | 'range_not_from_start'
  /** Another revision after the signature (as an LTV or DSS update would be). */
  | 'later_revision'
  /** The /ByteRange gap is another hex string of the dictionary, not its /Contents. */
  | 'contents_outside_gap'
  /** /Type /DocTimeStamp: no signature dictionary. */
  | 'not_a_signature'
  /** The trailer's /Prev doesn't point back at the unsigned file's cross-reference table. */
  | 'wrong_prev'
  /** No %%EOF at the end. */
  | 'no_eof';

/** Where the visible signature goes: the layout's SIGNATURE_BOX (src/features/invoices/pdf). */
export type Box = { llx: number; lly: number; urx: number; ury: number };

const DEFAULT_BOX: Box = { llx: 375, lly: 56, urx: 555, ury: 116 };
/** Room for a signature, in hex digits (4 KB), as tools reserve it. */
const CONTENTS_DIGITS = 8192;
/** The /ByteRange placeholder's width, filled in place so no offset moves. */
const RANGE_WIDTH = 48;

const latin1 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');

/** The unsigned PDF's last startxref offset, which the update's trailer points back at. */
function lastStartXref(text: string): number {
  const match = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text.slice(-1024));
  if (!match) throw new Error('No startxref at the end of the unsigned PDF');
  return Number(match[1]);
}

/** Cross-reference subsections for objects at these offsets: runs of consecutive numbers. */
function xrefTable(offsets: Map<number, number>): string {
  const numbers = [...offsets.keys()].sort((a, b) => a - b);
  let table = 'xref\n';
  for (let index = 0; index < numbers.length;) {
    let end = index;
    while (end + 1 < numbers.length && numbers[end + 1] === numbers[end]! + 1) end++;
    table += `${numbers[index]} ${end - index + 1}\n`;
    for (let n = index; n <= end; n++) {
      table += `${String(offsets.get(numbers[n]!)).padStart(10, '0')} 00000 n \n`;
    }
    index = end + 1;
  }
  return table;
}

/** The unsigned PDF with a made-up signature appended. */
export async function fakeSign(
  unsigned: Uint8Array,
  variant: FakeSignatureVariant = 'valid',
  box: Box = DEFAULT_BOX,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(unsigned, { updateMetadata: false });
  const context = doc.context;
  const catalogRef = context.trailerInfo.Root as PDFRef;
  const infoRef = context.trailerInfo.Info as PDFRef | undefined;
  const page = doc.getPage(0);
  let next = context.largestObjectNumber + 1;
  const sigNumber = next++;
  const appearanceNumber = next++;
  const fontNumber = next++;
  const widgetNumber = next++;
  const ref = (n: number) => `${n} 0 R`;

  const width = box.urx - box.llx;
  const height = box.ury - box.lly;
  const drawing = [
    'q 0 0 0 RG 0.5 w',
    `2 2 ${width - 4} ${height - 4} re S`,
    `BT /F1 11 Tf 10 ${height - 22} Td (TEST SIGNATURE) Tj ET`,
    `BT /F1 7 Tf 10 ${height - 36} Td (Made up for layout checks: not a real signature) Tj ET`,
    `BT /F1 7 Tf 10 ${height - 46} Td (Digitally signed by: nobody) Tj ET`,
    'Q',
  ].join('\n');
  const compressed = latin1(deflateSync(Buffer.from(drawing, 'latin1')));

  const pageDict = page.node.clone(context) as PDFDict;
  pageDict.set(PDFName.of('Annots'), context.obj([PDFRef.of(widgetNumber)]));
  const catalog = doc.catalog.clone(context) as PDFDict;
  catalog.set(
    PDFName.of('AcroForm'),
    context.obj({ Fields: [PDFRef.of(widgetNumber)], SigFlags: 3 }),
  );

  const contents = variant === 'empty_contents' ? '<>' : `<${'0'.repeat(CONTENTS_DIGITS)}>`;
  const objects: [number, string][] = [
    [
      sigNumber,
      [
        '<<',
        `/Type ${variant === 'not_a_signature' ? '/DocTimeStamp' : '/Sig'}`,
        '/Filter /Adobe.PPKLite',
        '/SubFilter /adbe.pkcs7.detached',
        '/Name (MenuMesh test signature)',
        '/Reason (TEST SIGNATURE: not a real signature)',
        "/M (D:20261204120000+05'30')",
        `/ByteRange ${'#'.repeat(RANGE_WIDTH)}`,
        `/Contents ${contents}`,
        ...(variant === 'contents_outside_gap' ? [`/Note <${'ab'.repeat(32)}>`] : []),
        '>>',
      ].join('\n'),
    ],
    [
      appearanceNumber,
      `<<\n/Type /XObject\n/Subtype /Form\n/BBox [0 0 ${width} ${height}]\n/Resources << /Font << /F1 ${ref(fontNumber)} >> >>\n/Filter /FlateDecode\n/Length ${compressed.length}\n>>\nstream\n${compressed}\nendstream`,
    ],
    [
      fontNumber,
      '<<\n/Type /Font\n/Subtype /Type1\n/BaseFont /Helvetica\n/Encoding /WinAnsiEncoding\n>>',
    ],
    [
      widgetNumber,
      `<<\n/Type /Annot\n/Subtype /Widget\n/FT /Sig\n/T (Signature1)\n/V ${ref(sigNumber)}\n/F 132\n/Rect [${box.llx} ${box.lly} ${box.urx} ${box.ury}]\n/P ${String(page.ref)}\n/AP << /N ${ref(appearanceNumber)} >>\n>>`,
    ],
    [page.ref.objectNumber, pageDict.toString()],
    [catalogRef.objectNumber, catalog.toString()],
  ];

  const text = latin1(unsigned);
  const prev = lastStartXref(text) + (variant === 'wrong_prev' ? 1 : 0);
  let update = '\n';
  const offsets = new Map<number, number>();
  for (const [number, body] of objects) {
    offsets.set(number, unsigned.length + update.length);
    update += `${number} 0 obj\n${body}\nendobj\n`;
  }
  const xrefAt = unsigned.length + update.length;
  const size = Math.max(...offsets.keys()) + 1;
  const info = infoRef ? `/Info ${String(infoRef)}\n` : '';
  if (variant === 'xref_stream') {
    // A cross-reference stream (PDF 1.5) of its own: a row an object, type 1, its offset in 4
    // bytes and its generation in 2, then startxref pointing at the stream's object.
    offsets.set(size, xrefAt);
    const numbers = [...offsets.keys()].sort((a, b) => a - b);
    const index: number[] = [];
    for (const n of numbers) {
      const last = index.length - 2;
      if (last >= 0 && index[last]! + index[last + 1]! === n)
        index[last + 1] = index[last + 1]! + 1;
      else index.push(n, 1);
    }
    const rows = Buffer.alloc(numbers.length * 7);
    numbers.forEach((n, row) => {
      rows.writeUInt8(1, row * 7);
      rows.writeUInt32BE(offsets.get(n)!, row * 7 + 1);
      rows.writeUInt16BE(0, row * 7 + 5);
    });
    const data = rows.toString('latin1');
    update += `${size} 0 obj\n<<\n/Type /XRef\n/Size ${size + 1}\n/Root ${String(catalogRef)}\n${info}/Prev ${prev}\n/Index [${index.join(' ')}]\n/W [1 4 2]\n/Length ${data.length}\n>>\nstream\n${data}\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`;
  } else {
    update += xrefTable(offsets);
    update += `trailer\n<<\n/Size ${size}\n/Root ${String(catalogRef)}\n${info}/Prev ${prev}\n>>\nstartxref\n${xrefAt}\n`;
    update += variant === 'no_eof' ? '' : '%%EOF\n';
  }

  let file = text + update;
  // The gap: the /Contents string, or for one variant the other hex string.
  const gapStart =
    variant === 'contents_outside_gap'
      ? file.lastIndexOf('/Note <') + '/Note '.length
      : file.lastIndexOf('/Contents <') + '/Contents '.length;
  const gapEnd = file.indexOf('>', gapStart) + 1;
  const total = file.length;
  const range = [
    variant === 'range_not_from_start' ? 1 : 0,
    gapStart,
    gapEnd,
    total - gapEnd - (variant === 'short_range' ? 1 : 0),
  ];
  const rangeText = `[${range.join(' ')}]`.padEnd(RANGE_WIDTH, ' ');
  file = file.replace('#'.repeat(RANGE_WIDTH), rangeText);

  // What a signature would sign: everything but the gap. A real one is a CMS SignedData (DER, so
  // it starts 30 82); this is its digest and zeros, which no viewer accepts.
  if (variant !== 'empty_contents' && variant !== 'zero_contents') {
    const covered = Buffer.concat([
      Buffer.from(file.slice(0, gapStart), 'latin1'),
      Buffer.from(file.slice(gapEnd), 'latin1'),
    ]);
    const digest = createHash('sha256').update(covered).digest('hex');
    const digits = gapEnd - gapStart - 2;
    const fill = `3082${digest}`.padEnd(digits, '0').slice(0, digits);
    file = file.slice(0, gapStart + 1) + fill + file.slice(gapEnd - 1);
  }
  let bytes = new Uint8Array(Buffer.from(file, 'latin1'));

  if (variant === 'later_revision') {
    // A document security store added after signing, as an LTV tool does: its own revision.
    const signedXref = lastStartXref(file);
    const dssNumber = size;
    let later = '';
    const laterOffsets = new Map<number, number>();
    laterOffsets.set(dssNumber, bytes.length + later.length);
    later += `${dssNumber} 0 obj\n<<\n/Type /DSS\n/Certs []\n>>\nendobj\n`;
    const dssCatalog = catalog.clone(context) as PDFDict;
    dssCatalog.set(PDFName.of('DSS'), PDFRef.of(dssNumber));
    laterOffsets.set(catalogRef.objectNumber, bytes.length + later.length);
    later += `${catalogRef.objectNumber} 0 obj\n${dssCatalog.toString()}\nendobj\n`;
    const laterXref = bytes.length + later.length;
    later += xrefTable(laterOffsets);
    later += `trailer\n<<\n/Size ${dssNumber + 1}\n/Root ${String(catalogRef)}\n/Prev ${signedXref}\n>>\nstartxref\n${laterXref}\n%%EOF\n`;
    bytes = new Uint8Array(Buffer.concat([Buffer.from(bytes), Buffer.from(later, 'latin1')]));
  }
  return bytes;
}

/** The signed file with one byte of the unsigned part changed: not the document issued. */
export function tamperPrefix(signed: Uint8Array, unsignedLength: number): Uint8Array {
  const copy = new Uint8Array(signed);
  const at = Math.floor(unsignedLength / 2);
  copy[at] = copy[at]! ^ 0x01;
  return copy;
}
