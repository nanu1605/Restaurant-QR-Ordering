import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';

/**
 * A made-up signature on an unsigned invoice PDF, shaped as the director's signing tool appends a
 * real one (docs/DECISIONS.md SA-108), for the unit tests, the samples and the e2e: one
 * incremental update after the unsigned file's %%EOF, holding a signature dictionary (/Type /Sig,
 * its /ByteRange over the whole final file, a /Contents that starts as a CMS SignedData does, where
 * the real one would be), a signature field's widget in the layout's signature box with a visible
 * appearance that says TEST SIGNATURE (a compressed stream, as tools write them), the page and the
 * catalogue written again to point at it, then a cross-reference table (the free list's head, then
 * the objects), a trailer whose /Prev is the unsigned file's, startxref and %%EOF. Nothing in it
 * is a real signature: a PDF viewer shows it as invalid.
 *
 * The variants after the first few, which are valid too, break one rule each, for the checks that
 * must refuse them.
 */
export type FakeSignatureVariant =
  /** As a signing tool in append mode writes it. */
  | 'valid'
  /** The same, with a cross-reference stream in place of the table and trailer (also valid). */
  | 'xref_stream'
  /** No line break before the update, as the iText 5 family writes it (valid after a line end). */
  | 'no_line_break'
  /** Every line of the update ended with CR LF (valid). */
  | 'crlf'
  /** The signature dictionary written inside the field, as its /V (valid). */
  | 'nested_signature'
  /** No /Type in the signature dictionary, a PAdES /SubFilter (valid: /Type is optional). */
  | 'no_type'
  /** White space after %%EOF (valid). */
  | 'trailing_white_space'
  /** NUL bytes as the white space in /ByteRange (valid: NUL is PDF white space). */
  | 'nul_white_space'
  /** A widget of no area: an invisible signature (valid). */
  | 'invisible'
  /** /Contents <>: no signature in it. */
  | 'empty_contents'
  /** /Contents of zeros only: the placeholder, never filled. */
  | 'zero_contents'
  /** /Contents of non-zero hex that isn't a CMS SignedData. */
  | 'not_cms'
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
  /** /Type /DocTimeStamp, with "/Type /Sig" only inside its /Reason. */
  | 'timestamp_with_sig_text'
  /** The trailer's /Prev doesn't point back at the unsigned file's cross-reference table. */
  | 'wrong_prev'
  /** No %%EOF at the end. */
  | 'no_eof'
  /** The page drawn with one more content stream, painting over the total. */
  | 'page_content_overridden'
  /** A stamp annotation over the total, besides the signature. */
  | 'stamp_annotation'
  /** A font of the page's resources pointed at another font. */
  | 'resources_changed'
  /** The page's content stream written again, with other content. */
  | 'rewrites_object'
  /** The page's content stream marked free in the update's cross-reference table. */
  | 'frees_object'
  /** The catalogue pointed at a new page tree. */
  | 'catalog_pages_changed'
  /** The catalogue asking viewers to draw an XFA form instead of the page. */
  | 'needs_rendering'
  /** An object stream, whose objects these checks can't read. */
  | 'object_stream'
  /** A cross-reference stream without /Index, so listing every object from 0. */
  | 'xref_stream_no_index';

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
function xrefTable(offsets: Map<number, number>, eol: string, free: number[] = []): string {
  const entryEnd = eol === '\r\n' ? '\r\n' : ' \n';
  let table = `xref${eol}0 1${eol}0000000000 65535 f${entryEnd}`;
  for (const number of free) table += `${number} 1${eol}0000000000 00001 f${entryEnd}`;
  const numbers = [...offsets.keys()].sort((a, b) => a - b);
  for (let index = 0; index < numbers.length;) {
    let end = index;
    while (end + 1 < numbers.length && numbers[end + 1] === numbers[end]! + 1) end++;
    table += `${numbers[index]} ${end - index + 1}${eol}`;
    for (let n = index; n <= end; n++) {
      table += `${String(offsets.get(numbers[n]!)).padStart(10, '0')} 00000 n${entryEnd}`;
    }
    index = end + 1;
  }
  return table;
}

/** A CMS SignedData's start (DER), then the digest, zero-padded to fill `digits`. */
function cmsFill(digest: string, digits: number): string {
  const length = (digits / 2 - 4).toString(16).padStart(4, '0');
  return `3082${length}06092a864886f70d010702${digest}`.padEnd(digits, '0').slice(0, digits);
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
  const contentRef = (page.node.get(PDFName.of('Contents')) as PDFArray).get(0) as PDFRef;
  let next = context.largestObjectNumber + 1;
  const sigNumber = next++;
  const appearanceNumber = next++;
  const fontNumber = next++;
  const widgetNumber = next++;
  const extraNumber = next++;
  const stampNumber = next++;
  const ref = (n: number) => `${n} 0 R`;
  const eol = variant === 'crlf' ? '\r\n' : '\n';
  const rect = variant === 'invisible' ? { llx: 0, lly: 0, urx: 0, ury: 0 } : box;

  const width = rect.urx - rect.llx;
  const height = rect.ury - rect.lly;
  const drawing = [
    'q 0 0 0 RG 0.5 w',
    `2 2 ${width - 4} ${height - 4} re S`,
    `BT /F1 11 Tf 10 ${height - 22} Td (TEST SIGNATURE) Tj ET`,
    `BT /F1 7 Tf 10 ${height - 36} Td (Made up for layout checks: not a real signature) Tj ET`,
    `BT /F1 7 Tf 10 ${height - 46} Td (Digitally signed by: nobody) Tj ET`,
    'Q',
  ].join('\n');
  const compressed = latin1(deflateSync(Buffer.from(drawing, 'latin1')));
  /** Over the total: a white box and other figures, as an altered copy would show. */
  const overlay =
    'q 1 1 1 rg 440 455 120 20 re f Q BT /F1 12 Tf 0 0 0 rg 470 460 Td (Rs 1.00) Tj ET';

  const pageDict = page.node.clone(context) as PDFDict;
  pageDict.set(
    PDFName.of('Annots'),
    context.obj(
      variant === 'stamp_annotation'
        ? [PDFRef.of(widgetNumber), PDFRef.of(stampNumber)]
        : [PDFRef.of(widgetNumber)],
    ),
  );
  if (variant === 'page_content_overridden') {
    pageDict.set(PDFName.of('Contents'), context.obj([contentRef, PDFRef.of(extraNumber)]));
  }
  if (variant === 'resources_changed') {
    const resources = (pageDict.get(PDFName.of('Resources')) as PDFDict).clone(context);
    const fonts = (resources.get(PDFName.of('Font')) as PDFDict).clone(context);
    fonts.set(fonts.keys()[0]!, PDFRef.of(fontNumber));
    resources.set(PDFName.of('Font'), fonts);
    pageDict.set(PDFName.of('Resources'), resources);
  }
  const catalog = doc.catalog.clone(context) as PDFDict;
  catalog.set(
    PDFName.of('AcroForm'),
    context.obj({ Fields: [PDFRef.of(widgetNumber)], SigFlags: 3 }),
  );
  if (variant === 'catalog_pages_changed') catalog.set(PDFName.of('Pages'), PDFRef.of(extraNumber));
  if (variant === 'needs_rendering') catalog.set(PDFName.of('NeedsRendering'), context.obj(true));

  const contents = variant === 'empty_contents' ? '<>' : `<${'0'.repeat(CONTENTS_DIGITS)}>`;
  const timestamp = variant === 'not_a_signature' || variant === 'timestamp_with_sig_text';
  const signature = [
    '<<',
    ...(variant === 'no_type' ? [] : [`/Type ${timestamp ? '/DocTimeStamp' : '/Sig'}`]),
    '/Filter /Adobe.PPKLite',
    `/SubFilter ${timestamp ? '/ETSI.RFC3161' : '/adbe.pkcs7.detached'}`,
    '/Name (MenuMesh test signature)',
    variant === 'timestamp_with_sig_text'
      ? '/Reason (/Type /Sig)'
      : '/Reason (TEST SIGNATURE: not a real signature)',
    "/M (D:20261204120000+05'30')",
    `/ByteRange ${'#'.repeat(RANGE_WIDTH)}`,
    `/Contents ${contents}`,
    ...(variant === 'contents_outside_gap' ? [`/Note <${'ab'.repeat(32)}>`] : []),
    '>>',
  ].join(eol);
  const nested = variant === 'nested_signature';
  const objects: [number, string][] = [
    ...(nested ? [] : [[sigNumber, signature] as [number, string]]),
    [
      appearanceNumber,
      `<<${eol}/Type /XObject${eol}/Subtype /Form${eol}/BBox [0 0 ${width} ${height}]${eol}/Resources << /Font << /F1 ${ref(fontNumber)} >> >>${eol}/Filter /FlateDecode${eol}/Length ${compressed.length}${eol}>>${eol}stream${eol}${compressed}${eol}endstream`,
    ],
    [
      fontNumber,
      `<<${eol}/Type /Font${eol}/Subtype /Type1${eol}/BaseFont /Helvetica${eol}/Encoding /WinAnsiEncoding${eol}>>`,
    ],
    [
      widgetNumber,
      `<<${eol}/Type /Annot${eol}/Subtype /Widget${eol}/FT /Sig${eol}/T (Signature1)${eol}/V ${nested ? signature : ref(sigNumber)}${eol}/F 132${eol}/Rect [${rect.llx} ${rect.lly} ${rect.urx} ${rect.ury}]${eol}/P ${String(page.ref)}${eol}/AP << /N ${ref(appearanceNumber)} >>${eol}>>`,
    ],
    [page.ref.objectNumber, pageDict.toString()],
    [catalogRef.objectNumber, catalog.toString()],
  ];
  if (variant === 'page_content_overridden') {
    objects.push([
      extraNumber,
      `<< /Length ${overlay.length} >>${eol}stream${eol}${overlay}${eol}endstream`,
    ]);
  }
  if (variant === 'rewrites_object') {
    objects.push([
      contentRef.objectNumber,
      `<< /Length ${overlay.length} >>${eol}stream${eol}${overlay}${eol}endstream`,
    ]);
  }
  if (variant === 'stamp_annotation') {
    objects.push([
      extraNumber,
      `<< /Type /XObject /Subtype /Form /BBox [0 0 120 20] /Resources << /Font << /F1 ${ref(fontNumber)} >> >> /Length ${overlay.length} >>${eol}stream${eol}${overlay}${eol}endstream`,
    ]);
    objects.push([
      stampNumber,
      `<< /Type /Annot /Subtype /Stamp /F 4 /Rect [440 455 560 475] /AP << /N ${ref(extraNumber)} >> >>`,
    ]);
  }
  if (variant === 'catalog_pages_changed') {
    objects.push([extraNumber, `<< /Type /Pages /Kids [ ${String(page.ref)} ] /Count 1 >>`]);
  }
  if (variant === 'object_stream') {
    objects.push([
      extraNumber,
      `<< /Type /ObjStm /N 0 /First 0 /Length 0 >>${eol}stream${eol}${eol}endstream`,
    ]);
  }

  const text = latin1(unsigned);
  const prev = lastStartXref(text) + (variant === 'wrong_prev' ? 1 : 0);
  let update = variant === 'no_line_break' ? '' : eol;
  const offsets = new Map<number, number>();
  for (const [number, body] of objects) {
    offsets.set(number, unsigned.length + update.length);
    update += `${number} 0 obj${eol}${body}${eol}endobj${eol}`;
  }
  const xrefAt = unsigned.length + update.length;
  const size = Math.max(...offsets.keys()) + 1;
  const info = infoRef ? `/Info ${String(infoRef)}${eol}` : '';
  const end =
    variant === 'no_eof' ? '' : `%%EOF${variant === 'trailing_white_space' ? '\r\n \n' : eol}`;
  if (variant === 'xref_stream' || variant === 'xref_stream_no_index') {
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
    const listed = variant === 'xref_stream' ? `/Index [${index.join(' ')}]${eol}` : '';
    update += `${size} 0 obj${eol}<<${eol}/Type /XRef${eol}/Size ${size + 1}${eol}/Root ${String(catalogRef)}${eol}${info}/Prev ${prev}${eol}${listed}/W [1 4 2]${eol}/Length ${data.length}${eol}>>${eol}stream${eol}${data}${eol}endstream${eol}endobj${eol}startxref${eol}${xrefAt}${eol}${end}`;
  } else {
    const free = variant === 'frees_object' ? [contentRef.objectNumber] : [];
    update += xrefTable(offsets, eol, free);
    update += `trailer${eol}<<${eol}/Size ${size}${eol}/Root ${String(catalogRef)}${eol}${info}/Prev ${prev}${eol}>>${eol}startxref${eol}${xrefAt}${eol}${end}`;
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
  const separator = variant === 'nul_white_space' ? '\0' : ' ';
  const rangeText = `[${range.join(separator)}]`.padEnd(RANGE_WIDTH, ' ');
  file = file.replace('#'.repeat(RANGE_WIDTH), rangeText);

  // What a signature would sign: everything but the gap. A real one is a CMS SignedData (DER, so
  // it starts 30 82 and its content type); this is that start, the digest and zeros, which no
  // viewer accepts.
  if (variant !== 'empty_contents' && variant !== 'zero_contents') {
    const covered = Buffer.concat([
      Buffer.from(file.slice(0, gapStart), 'latin1'),
      Buffer.from(file.slice(gapEnd), 'latin1'),
    ]);
    const digest = createHash('sha256').update(covered).digest('hex');
    const digits = gapEnd - gapStart - 2;
    const fill =
      variant === 'not_cms'
        ? `ab${digest}`.padEnd(digits, '0').slice(0, digits)
        : cmsFill(digest, digits);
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
    later += xrefTable(laterOffsets, '\n');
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
