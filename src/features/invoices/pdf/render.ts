import 'server-only';

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import * as fontkitModule from '@pdf-lib/fontkit';
import {
  concatTransformationMatrix,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type PDFFont,
  type PDFImage,
} from 'pdf-lib';

import { readSignaturePng } from '../signature-png';
import { JAINAV_MARK } from './jainav-mark';
import {
  CREATOR,
  layoutTaxDocument,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  PRODUCER,
  RULE_WIDTH,
  TABLE_HEAD_GREY,
  WATERMARK_GREY,
  type FontWeight,
  type TextMeasure,
  type TextOp,
  type WatermarkOp,
} from './layout';
import type { TaxDocumentSnapshot } from './snapshot';

/**
 * Draws a tax invoice or credit note as a one-page A4 PDF (docs/DECISIONS.md SA-107), from the
 * copy the document kept (snapshot.ts) and its layout (layout.ts), with Noto Sans Regular and Bold
 * (src/features/invoices/fonts, SIL Open Font License 1.1) embedded as subsets, and for a document
 * signed with the director's signature image (SA-113) the version of it the document names. The
 * bytes depend on nothing else: no clock (the dates are the document's issue time), no random
 * names, the pinned pdf-lib and fontkit (package.json), so the same copy always gives the same
 * file, which the database can compare with the one it stored. Saved with a classic
 * cross-reference table (useObjectStreams false), which the PC signing tools append a signature to
 * cleanly, and ended with a line feed after %%EOF (endWithLineFeed). The PDF itself is never
 * digitally signed here.
 */

// The fontkit bundle is CommonJS: a bundler's default import or Node's, depending on who loads it.
const fontkit = ((fontkitModule as unknown as { default?: typeof fontkitModule }).default ??
  fontkitModule) as typeof fontkitModule;

/** The fonts' files, read from the app's folder (next.config.ts copies them into the build). */
export const INVOICE_FONT_FILES = {
  regular: 'NotoSans-Regular.ttf',
  bold: 'NotoSans-Bold.ttf',
} as const satisfies Record<FontWeight, string>;

/** Shaping as drawn: no ligatures, so each character is one glyph and the text reads back as typed. */
const FEATURES = { liga: false } as const;

type Fonts = Record<FontWeight, { bytes: Uint8Array; font: fontkitModule.Font }>;

let loading: Promise<Fonts> | undefined;

/** The two fonts, read once a process; a failed read is tried again next time. */
function loadFonts(): Promise<Fonts> {
  loading ??= (async () => {
    const [regular, bold] = await Promise.all([
      readFile(
        path.join(
          process.cwd(),
          'src',
          'features',
          'invoices',
          'fonts',
          INVOICE_FONT_FILES.regular,
        ),
      ),
      readFile(
        path.join(process.cwd(), 'src', 'features', 'invoices', 'fonts', INVOICE_FONT_FILES.bold),
      ),
    ]);
    return {
      regular: { bytes: new Uint8Array(regular), font: fontkit.create(new Uint8Array(regular)) },
      bold: { bytes: new Uint8Array(bold), font: fontkit.create(new Uint8Array(bold)) },
    };
  })().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

/**
 * A character the invoice fonts can't draw, in a field of the document (its name, never its text):
 * the document is refused whole rather than drawn with an empty box in its place.
 */
export class PdfTextError extends Error {
  readonly code = 'UNDRAWABLE_CHARACTER';

  constructor(
    readonly field: string,
    readonly codePoint: number,
  ) {
    super(
      `The ${field} has a character the invoice fonts can't draw (U+${codePoint
        .toString(16)
        .toUpperCase()
        .padStart(4, '0')})`,
    );
    this.name = 'PdfTextError';
  }
}

/** The director's signature image a document is drawn with: a version, by its id, and its PNG. */
export type SignatureImage = { id: string; png: Uint8Array };

/**
 * A document signed with the signature image that can't be drawn with it: none given, another
 * version than the one it names, or a PNG that isn't whole (signature-png.ts). Never drawn without.
 */
export class PdfSignatureError extends Error {
  readonly code = 'SIGNATURE_IMAGE';

  constructor(
    readonly number: string,
    reason: string,
  ) {
    super(`${number} can't be drawn with its signature image: ${reason}`);
    this.name = 'PdfSignatureError';
  }
}

/** The PNG a document signed with the image is drawn with, checked whole; null for any other. */
function signatureFor(doc: TaxDocumentSnapshot, signature: SignatureImage | null) {
  if (doc.signingMode !== 'image') return null;
  if (!signature) throw new PdfSignatureError(doc.number, 'none was given');
  if (signature.id !== doc.signatureImageId) {
    throw new PdfSignatureError(doc.number, 'it names another version');
  }
  const png = readSignaturePng(signature.png);
  if (!png.ok) throw new PdfSignatureError(doc.number, `its PNG is ${png.problem}`);
  return { png: signature.png, width: png.width, height: png.height };
}

/**
 * Whether pdf-lib draws this PNG into a PDF, as the documents will be drawn: the upload's last
 * check (only for a PNG readSignaturePng has read whole). The drawing is thrown away.
 */
export async function signatureEmbeds(png: Uint8Array): Promise<boolean> {
  try {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const image = await pdf.embedPng(png);
    pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]).drawImage(image, { x: 0, y: 0, width: 180, height: 60 });
    await pdf.save({ useObjectStreams: false });
    return true;
  } catch {
    return false;
  }
}

/** Whether a character can be drawn: not a control character, and a glyph in both fonts. */
function drawable(fonts: Fonts, codePoint: number): boolean {
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) return false;
  return (
    fonts.regular.font.hasGlyphForCodePoint(codePoint) &&
    fonts.bold.font.hasGlyphForCodePoint(codePoint)
  );
}

/** Every text field of the copy, named, for the check before anything is placed. */
function textFields(doc: TaxDocumentSnapshot): [string, string | null][] {
  const { supplier: s, recipient: r } = doc;
  const fields: [string, string | null][] = [
    ['number', doc.number],
    ['supplier legal name', s.legalName],
    ['supplier trade name', s.tradeName],
    ['supplier address', s.addressLine1],
    ['supplier address line 2', s.addressLine2],
    ['supplier city', s.city],
    ['supplier PIN code', s.pincode],
    ['supplier state', s.stateName],
    ['supplier GSTIN', s.gstin],
    ['supplier CIN', s.cin],
    ['supplier phone', s.phone],
    ['supplier email', s.email],
    ['supplier website', s.website],
    ['recipient legal name', r.legalName],
    ['recipient trade name', r.tradeName],
    ['recipient GSTIN', r.gstin],
    ['recipient address', r.addressLine1],
    ['recipient address line 2', r.addressLine2],
    ['recipient city', r.city],
    ['recipient PIN code', r.pincode],
    ['recipient state', r.stateName],
    ['place of supply', doc.placeOfSupply.name],
    ['description', doc.description],
  ];
  if (doc.kind === 'invoice') {
    fields.push(['Razorpay payment ID', doc.razorpayPaymentId]);
    fields.push(['bank account name', doc.bank?.accountName ?? null]);
    fields.push(['bank name', doc.bank?.bankName ?? null]);
    fields.push(['bank branch', doc.bank?.branch ?? null]);
    fields.push(['bank account number', doc.bank?.accountNumber ?? null]);
    fields.push(['bank IFSC', doc.bank?.ifsc ?? null]);
  } else {
    fields.push(['invoice number', doc.invoiceNumber]);
    fields.push(['Razorpay refund ID', doc.refund?.razorpayRefundId ?? null]);
  }
  return fields;
}

function assertDrawable(fonts: Fonts, field: string, value: string | null) {
  if (value === null) return;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (!drawable(fonts, codePoint)) throw new PdfTextError(field, codePoint);
  }
}

/** Advance widths as pdf-lib draws them: the glyphs fontkit lays out, without kerning. */
function measureWith(fonts: Fonts): TextMeasure {
  const cache = new Map<string, number>();
  const unitsPerEm = fonts.regular.font.unitsPerEm;
  return {
    ascent: fonts.regular.font.ascent / unitsPerEm,
    descent: -fonts.regular.font.descent / unitsPerEm,
    width(weight, size, text) {
      const key = `${weight}:${text}`;
      let units = cache.get(key);
      if (units === undefined) {
        units = 0;
        for (const glyph of fonts[weight].font.layout(text, FEATURES).glyphs)
          units += glyph.advanceWidth;
        cache.set(key, units);
      }
      return (units * size) / fonts[weight].font.unitsPerEm;
    },
  };
}

/**
 * A subset's name (PDF 32000-1 §9.6.4): six capital letters from the characters it draws, a plus,
 * the font's name. Tools that list a PDF's fonts show such a font as a subset.
 */
function subsetName(font: fontkitModule.Font, characters: Set<number>): string {
  const digest = createHash('sha256')
    .update(`${font.postscriptName}:${[...characters].sort((a, b) => a - b).join(',')}`)
    .digest();
  const tag = Array.from(digest.subarray(0, 6), (byte) =>
    String.fromCharCode(65 + (byte % 26)),
  ).join('');
  return `${tag}+${font.postscriptName}`;
}

/**
 * The document's PDF: one A4 page, the same bytes for the same copy. `signature`: the version of
 * the signature image a document signed with it names (it is refused without), else nothing.
 */
export async function renderTaxDocumentPdf(
  doc: TaxDocumentSnapshot,
  signature: SignatureImage | null = null,
): Promise<Uint8Array> {
  const fonts = await loadFonts();
  for (const [field, value] of textFields(doc)) assertDrawable(fonts, field, value);
  const image = signatureFor(doc, signature);
  const { ops } = layoutTaxDocument(doc, measureWith(fonts), image);
  const texts = ops.filter(
    (op): op is TextOp | WatermarkOp => op.kind === 'text' || op.kind === 'watermark',
  );
  // The fixed wording, the amounts and the dates are checked too, before anything is drawn.
  for (const op of texts) assertDrawable(fonts, 'layout', op.text);

  const used: Record<FontWeight, Set<number>> = { regular: new Set(), bold: new Set() };
  for (const op of texts) {
    for (const character of op.text) used[op.weight].add(character.codePointAt(0)!);
  }

  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const embedded: Record<FontWeight, PDFFont> = {
    regular: await pdf.embedFont(fonts.regular.bytes, {
      subset: true,
      customName: subsetName(fonts.regular.font, used.regular),
      features: FEATURES,
    }),
    bold: await pdf.embedFont(fonts.bold.bytes, {
      subset: true,
      customName: subsetName(fonts.bold.font, used.bold),
      features: FEATURES,
    }),
  };
  // Only its pixels go in: pdf-lib decodes the PNG and writes them again, so nothing else the file
  // holds (text chunks, a colour profile) reaches the PDF.
  const picture: PDFImage | null = image ? await pdf.embedPng(image.png) : null;
  const issued = new Date(doc.issuedAt);
  pdf.setTitle(doc.number);
  pdf.setProducer(PRODUCER);
  pdf.setCreator(CREATOR);
  pdf.setCreationDate(issued);
  pdf.setModificationDate(issued);

  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const black = rgb(0, 0, 0);
  const pale = rgb(WATERMARK_GREY, WATERMARK_GREY, WATERMARK_GREY);
  for (const op of ops) {
    if (op.kind === 'text') {
      page.drawText(op.text, {
        x: op.x,
        y: op.y,
        size: op.size,
        font: embedded[op.weight],
        color: black,
      });
    } else if (op.kind === 'watermark') {
      // Turned by the page's own numbers, not by an angle pdf-lib would take the cosine of.
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(op.cos, op.sin, -op.sin, op.cos, op.x, op.y),
      );
      page.drawText(op.text, {
        x: 0,
        y: 0,
        size: op.size,
        font: embedded[op.weight],
        color: pale,
      });
      page.pushOperators(popGraphicsState());
    } else if (op.kind === 'mark') {
      for (const shape of JAINAV_MARK.paths) {
        page.drawSvgPath(shape, {
          x: op.x,
          y: op.y + op.height,
          scale: op.height / JAINAV_MARK.height,
          color: black,
        });
      }
    } else if (op.kind === 'line') {
      page.drawLine({
        start: { x: op.x1, y: op.y1 },
        end: { x: op.x2, y: op.y2 },
        thickness: RULE_WIDTH,
        color: black,
      });
    } else if (op.kind === 'image') {
      // The layout places one only where the document is signed with the image.
      if (picture) {
        page.drawImage(picture, { x: op.x, y: op.y, width: op.width, height: op.height });
      }
    } else {
      page.drawRectangle({
        x: op.x,
        y: op.y,
        width: op.width,
        height: op.height,
        ...(op.fill ? { color: rgb(TABLE_HEAD_GREY, TABLE_HEAD_GREY, TABLE_HEAD_GREY) } : {}),
        ...(op.border ? { borderColor: black, borderWidth: RULE_WIDTH } : {}),
      });
    }
  }
  return endWithLineFeed(await pdf.save({ useObjectStreams: false }));
}

/**
 * pdf-lib ends a file with "%%EOF" and no line end. A signing tool in append mode copies the file
 * and writes its update straight after it, and the iText 5 family (JSignPdf, OpenPDF, iTextSharp,
 * and so most DSC signing tools on Windows) starts that update with "N 0 obj" on the same line,
 * where %%EOF, a comment, would swallow it. So the file ends with a line feed: no offset moves,
 * and the same copy still gives the same bytes.
 */
export function endWithLineFeed(saved: Uint8Array): Uint8Array {
  const last = saved[saved.length - 1];
  if (last === 0x0a || last === 0x0d) return saved;
  const bytes = new Uint8Array(saved.length + 1);
  bytes.set(saved);
  bytes[saved.length] = 0x0a;
  return bytes;
}
