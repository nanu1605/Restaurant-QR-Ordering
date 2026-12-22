import { amountInWords, formatINR } from '@/lib/money';

import { JAINAV_MARK } from './jainav-mark';
import type { CreditNoteSnapshot, InvoiceSnapshot, TaxDocumentSnapshot } from './snapshot';

/**
 * Where everything on a tax invoice's or credit note's page goes (docs/DECISIONS.md SA-107,
 * SA-118, SA-119). Layout 1: one A4 page, black text, thin rules, a very light grey table head, no images
 * but the director's signature image in the signature box of a document signed with it (SA-113).
 * Layout 2 adds the supplier's branding: the Jainav Infotech mark beside the company's name, its
 * name as a pale watermark across the page under everything, and on an invoice the company's bank
 * account. Layout 3 is layout 2 with the watermark in capitals. Pure: it measures text through a
 * TextMeasure (the fonts' own advance widths) and returns what to draw; render.ts draws it with
 * pdf-lib. A document always draws with the layout it was issued with (layout_version), so a layout
 * that changes what a page shows is a new version, never an edit: all are kept, and layouts 1 and 2
 * still give the bytes they always gave.
 *
 * Every item fits its column: text wraps at spaces (a word longer than its column breaks between
 * letters), amounts never wrap. When a document's longest values don't fit one page, every text
 * shrinks by the same step until they do (SCALES); the signature box and the columns never move.
 */

/** The layout new documents are issued with: the layout_version default of both tables. */
export const LAYOUT_VERSION = 3;
/** Every layout this code draws. */
const LAYOUT_VERSIONS: readonly number[] = [1, 2, 3];
export const PRODUCER = 'MenuMesh invoices v1';
export const CREATOR = 'MenuMesh (menumesh.in)';

/** A4 portrait in PDF points (1/72 inch), as pdf-lib's PageSizes.A4. */
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;

/**
 * The box on page 1 where the signature goes: PDF points with the origin at the page's bottom-left
 * corner, as lower-left x, lower-left y, upper-right x, upper-right y (180 x 60 points, bottom
 * right, above the footer). Signed on the PC or by a service (pc_batch, remote), it is drawn empty
 * and the visible digital signature goes there: the PC signing tool is told to put it exactly here
 * (docs/RUNBOOK.md, GST invoices). Signed with the director's signature image (image, SA-113), the
 * image is drawn inside it (signatureImagePlacement). Nothing else is ever drawn inside it.
 */
export const SIGNATURE_BOX = { llx: 375, lly: 56, urx: 555, ury: 116 } as const;

/** The space left between the signature image and the box's border, in points. */
export const SIGNATURE_IMAGE_PADDING = 4;

/** Text sizes shrink by these steps, together, until a document fits one page. */
export const SCALES = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.66, 0.62, 0.58, 0.55] as const;

const LEFT = 40;
const RIGHT = PAGE_WIDTH - 40;
const TOP = PAGE_HEIGHT - 40;
/** Header and party rows: a left column, and a right one from SPLIT to the margin. */
const SPLIT = 330;
const LEFT_COLUMN_WIDTH = SPLIT - 16 - LEFT;
const RIGHT_COLUMN_WIDTH = RIGHT - SPLIT;
const FOOTER_RULE_Y = 36;
const FOOTER_BASELINE = 24;
const SIGNATORY_BASELINE = 44;
/** The notes sit left of the signature, above the footer. */
const NOTES_RIGHT = SIGNATURE_BOX.llx - 20;
const NOTES_FLOOR = 40;
/** A light grey for the table's head, the only fill; rules and the box's border are this thin. */
export const TABLE_HEAD_GREY = 0.93;
export const RULE_WIDTH = 0.5;

/** The watermark: the company's name in capitals, up the page's diagonal from the bottom left. */
export const WATERMARK_TEXT = 'JAINAV INFOTECH PRIVATE LIMITED';
/** Layout 2's, in capitals and small letters. */
export const LAYOUT_2_WATERMARK_TEXT = 'Jainav Infotech Private Limited';
/** Pale enough that every word over it reads as on white, and that it prints as a light grey. */
export const WATERMARK_GREY = 0.92;
/** How much of the page's diagonal it runs along. */
const WATERMARK_SPAN = 0.8;
/** Noto Sans' capitals, per point of size: the watermark is centred on them. */
const CAP_HEIGHT = 0.714;

const BASE = {
  title: 16,
  copy: 8,
  name: 10.5,
  /** From layout 2 on: the mark's height, and the name beside it. */
  mark: 30,
  brandName: 12,
  recipient: 9.5,
  heading: 8,
  body: 8.5,
  table: 8,
  note: 7.5,
  footer: 7.5,
} as const;

export type FontWeight = 'regular' | 'bold';

/** Text widths and the fonts' vertical extent, in points for a size (ascent/descent per point). */
export interface TextMeasure {
  width(weight: FontWeight, size: number, text: string): number;
  /** The fonts' ascent and descent, per point of size (Noto Sans: 1.069 and 0.293). */
  readonly ascent: number;
  readonly descent: number;
}

export type TextOp = {
  kind: 'text';
  text: string;
  weight: FontWeight;
  size: number;
  /** Baseline start. */
  x: number;
  y: number;
  width: number;
};
export type LineOp = { kind: 'line'; x1: number; y1: number; x2: number; y2: number };
export type BoxOp = {
  kind: 'box';
  x: number;
  y: number;
  width: number;
  height: number;
  fill: 'grey' | null;
  border: boolean;
};
/** The signature image, drawn to this rectangle (its lower-left corner and size). */
export type ImageOp = { kind: 'image'; x: number; y: number; width: number; height: number };
/** The company's mark (jainav-mark.ts), in black, drawn to this rectangle. */
export type MarkOp = { kind: 'mark'; x: number; y: number; width: number; height: number };
/** The watermark: one line of text in WATERMARK_GREY, its baseline starting at x, y. */
export type WatermarkOp = {
  kind: 'watermark';
  text: string;
  weight: FontWeight;
  size: number;
  width: number;
  /** The direction it runs in, as the cosine and sine of its angle to the page's foot. */
  cos: number;
  sin: number;
  x: number;
  y: number;
};
export type DrawOp = TextOp | LineOp | BoxOp | ImageOp | MarkOp | WatermarkOp;

export type PageLayout = { ops: DrawOp[]; scale: number };

/** A signature image's size in pixels: only its aspect ratio matters on the page. */
export type SignatureImageSize = { width: number; height: number };

/**
 * Why a document has no layout: one this code doesn't know, text that never fits a page, or a
 * signature image given for a document not signed with one, or none for one that is.
 */
export class PdfLayoutError extends Error {
  constructor(
    readonly code: 'LAYOUT_UNKNOWN' | 'DOES_NOT_FIT' | 'SIGNATURE_IMAGE',
    message: string,
  ) {
    super(message);
    this.name = 'PdfLayoutError';
  }
}

/**
 * Where the signature image goes: as large as fits the signature box less its padding, at its own
 * aspect ratio, centred both ways.
 */
export function signatureImagePlacement(size: SignatureImageSize): Omit<ImageOp, 'kind'> {
  const box = SIGNATURE_BOX;
  const room = {
    width: box.urx - box.llx - 2 * SIGNATURE_IMAGE_PADDING,
    height: box.ury - box.lly - 2 * SIGNATURE_IMAGE_PADDING,
  };
  const scale = Math.min(room.width / size.width, room.height / size.height);
  const width = size.width * scale;
  const height = size.height * scale;
  return {
    x: box.llx + (box.urx - box.llx - width) / 2,
    y: box.lly + (box.ury - box.lly - height) / 2,
    width,
    height,
  };
}

/**
 * Where the watermark goes: along the page's diagonal, bottom left to top right, centred on the
 * page, as large as WATERMARK_SPAN gives. That way it never comes near the signature box. Its
 * numbers are rounded, so the same copy gives the same bytes whatever computes them.
 */
export function watermarkPlacement(m: TextMeasure, text: string): Omit<WatermarkOp, 'kind'> {
  const rounded = (value: number, places: number) => Number(value.toFixed(places));
  const diagonal = Math.sqrt(PAGE_WIDTH ** 2 + PAGE_HEIGHT ** 2);
  const cos = rounded(PAGE_WIDTH / diagonal, 4);
  const sin = rounded(PAGE_HEIGHT / diagonal, 4);
  const size = rounded((diagonal * WATERMARK_SPAN) / m.width('bold', 1, text), 2);
  const width = m.width('bold', size, text);
  // Back along the line by half its width, and down across it by half its capitals.
  const along = width / 2;
  const across = (CAP_HEIGHT * size) / 2;
  return {
    text,
    weight: 'bold',
    size,
    width,
    cos,
    sin,
    x: rounded(PAGE_WIDTH / 2 - cos * along + sin * across, 2),
    y: rounded(PAGE_HEIGHT / 2 - sin * along - cos * across, 2),
  };
}

// ─── What the page says ──────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM-DD' as printed: 4 Dec 2026 (the invoice line's own style, to_char 'FMDD Mon YYYY'). */
export function printedDate(day: string): string {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(day);
  if (!match) throw new RangeError(`Not a date: ${day}`);
  const [, year, month, date] = match as unknown as [string, string, string, string];
  return `${Number(date)} ${MONTHS[Number(month) - 1]} ${year}`;
}

/** The India date of an instant, as 'YYYY-MM-DD' (India keeps UTC+05:30 all year). */
export function indiaDay(at: string): string {
  const time = new Date(at).getTime();
  if (Number.isNaN(time)) throw new RangeError(`Not a time: ${at}`);
  return new Date(time + 330 * 60_000).toISOString().slice(0, 10);
}

/** A rate in basis points as printed: 1800 → 18%, 900 → 9%, 625 → 6.25%. */
export function printedRate(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
}

const MANUAL_MODE_LABELS = {
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  upi: 'UPI',
  cheque: 'Cheque',
} as const;

/** How an invoice was paid, as its PDF says (and the registers, src/features/invoices/register.ts). */
export function paymentLabel(doc: Pick<InvoiceSnapshot, 'paymentSource' | 'paymentMode'>): string {
  if (doc.paymentSource === 'razorpay') return 'Razorpay autopay';
  if (doc.paymentSource === 'payment_link') return 'Razorpay payment link';
  return doc.paymentMode ? MANUAL_MODE_LABELS[doc.paymentMode] : 'Recorded by MenuMesh';
}

export const CREDIT_REASON_TEXT: Record<CreditNoteSnapshot['reason'], string> = {
  refund: 'Refund of the payment',
  reissue: 'Invoice corrected and issued again',
  invoice_error: 'Invoice issued in error',
};

/**
 * Printed where an unsigned document's signature would be (signing none; local and e2e only):
 * design E column (1) for invoices, the Rule 46 proviso the CA is asked about. A credit note claims
 * no proviso.
 */
export const UNSIGNED_WORDING = {
  invoice:
    'This is a computer-generated invoice issued in electronic form. No signature is required under the proviso to rule 46 of the CGST Rules, 2017.',
  credit_note: 'This is a computer-generated credit note issued in electronic form.',
} as const;

/**
 * The endorsement the proviso to rule 46 of the CGST Rules, 2017 asks of an invoice for a supply
 * to an SEZ unit or developer, in its own words, the "on payment of integrated tax" branch (MenuMesh
 * charges IGST; the plan's issue 20; the CA confirms it). Invoices only: the proviso is about
 * invoices, and a credit note names the invoice it reduces.
 */
export const SEZ_ENDORSEMENT =
  'SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS ON PAYMENT OF INTEGRATED TAX';

type Row = readonly [label: string, value: string];

/** Everything a document prints, as text, before it is placed. */
export type DocumentText = {
  title: string;
  copy: string;
  supplierName: string;
  supplierLines: string[];
  details: Row[];
  billToName: string;
  billToLines: string[];
  endorsement: string | null;
  sideHeading: string;
  sideRows: Row[];
  tableHeads: string[];
  tableCells: string[];
  /** Which table columns hold amounts (right-aligned, never wrapped). */
  amountColumns: number;
  summary: { label: string; value: string; strong: boolean }[];
  words: string;
  /** The supplier's bank account, on an invoice whose copy has one (layout 2); else empty. */
  bankRows: Row[];
  notes: string[];
  signatureFor: string;
  /** In place of the box when the document isn't signed. */
  unsignedWording: string | null;
  footer: string;
};

function joinAddress(parts: (string | null)[]): string {
  return parts.filter((part): part is string => Boolean(part)).join(', ');
}

function cityAndPin(city: string | null, pincode: string | null): string | null {
  return [city, pincode].filter(Boolean).join(' ') || null;
}

/** What the page says, from the document's copy alone. */
export function documentText(doc: TaxDocumentSnapshot): DocumentText {
  const { supplier, recipient } = doc;
  const invoice = doc.kind === 'invoice';
  const halfRate = printedRate(doc.rateBps / 2);
  const tax = (paise: number, applies: boolean) => (applies ? formatINR(paise) : '–');
  const intra = doc.supplyType === 'intra';
  const totalTax = doc.cgstPaise + doc.sgstPaise + doc.igstPaise;
  const address = joinAddress([
    recipient.addressLine1,
    recipient.addressLine2,
    cityAndPin(recipient.city, recipient.pincode),
  ]);

  const sideRows: Row[] = [];
  const notes: string[] = [];
  if (doc.kind === 'invoice') {
    sideRows.push(['Payment mode:', paymentLabel(doc)]);
    if (doc.razorpayPaymentId) sideRows.push(['Razorpay payment ID:', doc.razorpayPaymentId]);
    if (doc.paidAt) sideRows.push(['Paid on:', printedDate(indiaDay(doc.paidAt))]);
    if (doc.paymentSource !== 'manual')
      notes.push('Razorpay’s payment receipt is not a tax invoice.');
    notes.push(
      `Raise any dispute about this invoice in writing to ${supplier.email} within 15 days of the invoice date, failing which it is deemed accepted (Terms of Service, section 6.10).`,
    );
  } else {
    sideRows.push(['Against tax invoice:', doc.invoiceNumber]);
    sideRows.push(['Tax invoice date:', printedDate(doc.invoiceIssueDate)]);
    sideRows.push(['Reason:', CREDIT_REASON_TEXT[doc.reason]]);
    if (doc.refund) {
      sideRows.push(
        doc.refund.source === 'razorpay' && doc.refund.razorpayRefundId
          ? ['Razorpay refund ID:', doc.refund.razorpayRefundId]
          : ['Refund mode:', doc.refund.mode ? MANUAL_MODE_LABELS[doc.refund.mode] : 'MenuMesh'],
      );
      sideRows.push(['Refunded on:', printedDate(indiaDay(doc.refund.refundedAt))]);
    }
    notes.push(
      `Against tax invoice ${doc.invoiceNumber} dated ${printedDate(doc.invoiceIssueDate)}: this credit note reduces its value by the amounts above.`,
    );
    notes.push(`Questions about this credit note: ${supplier.email}.`);
  }

  // Not on a credit note, which nobody pays.
  const bank = doc.kind === 'invoice' && doc.layoutVersion >= 2 ? doc.bank : null;
  const bankRows: Row[] = bank
    ? [
        ['Account name:', bank.accountName],
        ['Bank:', bank.bankName],
        ...(bank.branch ? [['Branch:', bank.branch] as const] : []),
        ['Account number:', bank.accountNumber],
        ['IFSC:', bank.ifsc],
      ]
    : [];

  return {
    title: invoice ? 'TAX INVOICE' : 'CREDIT NOTE',
    copy: 'ORIGINAL FOR RECIPIENT',
    supplierName: supplier.legalName,
    supplierLines: [
      `Trade name: ${supplier.tradeName}`,
      `Registered office: ${joinAddress([
        supplier.addressLine1,
        supplier.addressLine2,
        `${supplier.city} ${supplier.pincode}`,
      ])}`,
      `State: ${supplier.stateName} (${supplier.stateCode})`,
      `GSTIN: ${supplier.gstin} · CIN: ${supplier.cin}`,
      `Phone: ${supplier.phone} · Email: ${supplier.email}`,
      `Website: ${supplier.website}`,
    ],
    details: [
      [invoice ? 'Invoice number:' : 'Credit note number:', doc.number],
      [invoice ? 'Invoice date:' : 'Credit note date:', printedDate(doc.issueDate)],
      ['Place of supply:', `${doc.placeOfSupply.name} (${doc.placeOfSupply.code})`],
      ['Reverse charge:', 'No'],
    ],
    billToName: recipient.legalName,
    billToLines: [
      ...(recipient.tradeName ? [`Trade name: ${recipient.tradeName}`] : []),
      `Address (also place of delivery): ${address || 'not on record'}`,
      `State: ${recipient.stateName} (${recipient.stateCode})`,
      `GSTIN: ${recipient.gstin ?? 'Unregistered'}`,
    ],
    endorsement: invoice && recipient.isSez ? SEZ_ENDORSEMENT : null,
    sideHeading: invoice ? 'Payment details' : 'Credit details',
    sideRows,
    tableHeads:
      doc.kind === 'invoice'
        ? ['#', 'Description of service', 'SAC', 'Gross', 'Discount', 'Taxable value']
        : ['#', 'Description of service', 'SAC', 'Taxable value credited'],
    tableCells:
      doc.kind === 'invoice'
        ? [
            '1',
            doc.description,
            doc.sac,
            formatINR(doc.grossPaise),
            formatINR(doc.discountPaise),
            formatINR(doc.taxablePaise),
          ]
        : ['1', doc.description, doc.sac, formatINR(doc.taxablePaise)],
    amountColumns: doc.kind === 'invoice' ? 3 : 1,
    summary: [
      {
        label: invoice ? 'Taxable value' : 'Taxable value credited',
        value: formatINR(doc.taxablePaise),
        strong: false,
      },
      { label: `CGST @ ${halfRate}`, value: tax(doc.cgstPaise, intra), strong: false },
      { label: `SGST @ ${halfRate}`, value: tax(doc.sgstPaise, intra), strong: false },
      {
        label: `IGST @ ${printedRate(doc.rateBps)}`,
        value: tax(doc.igstPaise, !intra),
        strong: false,
      },
      {
        label: invoice ? 'Total tax' : 'Total tax credited',
        value: formatINR(totalTax),
        strong: false,
      },
      {
        label: invoice ? 'Invoice total (paid in full)' : 'Credit note total',
        value: formatINR(doc.totalPaise),
        strong: true,
      },
    ],
    words: amountInWords(doc.totalPaise),
    bankRows,
    notes,
    signatureFor: `For ${supplier.legalName}`,
    unsignedWording: doc.signingMode === 'none' ? UNSIGNED_WORDING[doc.kind] : null,
    footer: doc.number,
  };
}

// ─── Placing it ──────────────────────────────────────────────────────────────

/** Text split into lines that fit a width: at spaces, and between letters for a longer word. */
export function wrapText(
  m: TextMeasure,
  weight: FontWeight,
  size: number,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const candidate = line ? `${line} ${word}` : word;
    if (m.width(weight, size, candidate) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    if (m.width(weight, size, word) <= maxWidth) {
      line = word;
      continue;
    }
    let piece = '';
    for (const letter of Array.from(word)) {
      if (!piece || m.width(weight, size, piece + letter) <= maxWidth) {
        piece += letter;
      } else {
        lines.push(piece);
        piece = letter;
      }
    }
    line = piece;
  }
  if (line) lines.push(line);
  return lines;
}

class Page {
  readonly ops: DrawOp[] = [];
  fits = true;

  constructor(
    readonly m: TextMeasure,
    readonly scale: number,
  ) {}

  size(base: number): number {
    return base * this.scale;
  }

  lineHeight(size: number): number {
    return (this.m.ascent + this.m.descent) * size;
  }

  text(text: string, weight: FontWeight, size: number, x: number, top: number, width: number) {
    const w = this.m.width(weight, size, text);
    if (w > width + 0.001) this.fits = false;
    if (text) {
      this.ops.push({
        kind: 'text',
        text,
        weight,
        size,
        x,
        y: top - this.m.ascent * size,
        width: w,
      });
    }
  }

  /** One line of text, right-aligned to `right`, never wrapped. */
  textRight(
    text: string,
    weight: FontWeight,
    size: number,
    right: number,
    top: number,
    width: number,
  ) {
    const w = this.m.width(weight, size, text);
    this.text(text, weight, size, right - Math.min(w, width), top, width);
  }

  /** A paragraph in a column; returns the top of what follows. */
  paragraph(
    text: string,
    weight: FontWeight,
    size: number,
    x: number,
    width: number,
    top: number,
    align: 'left' | 'right' = 'left',
  ) {
    let y = top;
    for (const line of wrapText(this.m, weight, size, text, width)) {
      if (align === 'right') this.textRight(line, weight, size, x + width, y, width);
      else this.text(line, weight, size, x, y, width);
      y -= this.lineHeight(size);
    }
    return y;
  }

  /** Label and value side by side; the value wraps in what is left of the column. */
  row(label: string, value: string, x: number, width: number, labelWidth: number, top: number) {
    const size = this.size(BASE.body);
    const labelBottom = this.paragraph(label, 'regular', size, x, labelWidth - 4, top);
    const valueBottom = this.paragraph(
      value,
      'bold',
      size,
      x + labelWidth,
      width - labelWidth,
      top,
    );
    return Math.min(labelBottom, valueBottom);
  }

  rule(y: number, x1 = LEFT, x2 = RIGHT) {
    this.ops.push({ kind: 'line', x1, y1: y, x2, y2: y });
  }
}

/** The column every label of a list of rows fits in, at most `max`. */
function labelColumn(page: Page, rows: readonly Row[], max: number): number {
  const size = page.size(BASE.body);
  const widest = Math.max(0, ...rows.map(([label]) => page.m.width('regular', size, label)));
  return Math.min(max, widest + 8);
}

/**
 * Layout 2's billhead: the company's mark with its name to the right, the shorter of the two
 * centred on the other. Returns the top of the lines under them.
 */
function placeBrand(page: Page, name: string): number {
  const height = page.size(BASE.mark);
  const width = (height * JAINAV_MARK.width) / JAINAV_MARK.height;
  const x = LEFT + width + page.size(9);
  const nameWidth = LEFT + LEFT_COLUMN_WIDTH - x;
  const size = page.size(BASE.brandName);
  const lines = wrapText(page.m, 'bold', size, name, nameWidth).length;
  const nameTop = TOP - Math.max(0, (height - lines * page.lineHeight(size)) / 2);
  page.ops.push({ kind: 'mark', x: LEFT, y: TOP - height, width, height });
  const nameBottom = page.paragraph(name, 'bold', size, x, nameWidth, nameTop);
  return Math.min(TOP - height, nameBottom) - page.size(5);
}

function place(
  doc: TaxDocumentSnapshot,
  text: DocumentText,
  m: TextMeasure,
  scale: number,
  signature: SignatureImageSize | null,
) {
  const page = new Page(m, scale);
  const branded = doc.layoutVersion >= 2;
  const gap = page.size(8);
  const body = page.size(BASE.body);
  const heading = page.size(BASE.heading);

  // ── Header: the supplier (left); the title and the document's details (right).
  let left = branded
    ? placeBrand(page, text.supplierName)
    : page.paragraph(text.supplierName, 'bold', page.size(BASE.name), LEFT, LEFT_COLUMN_WIDTH, TOP);
  for (const line of text.supplierLines) {
    left = page.paragraph(line, 'regular', body, LEFT, LEFT_COLUMN_WIDTH, left);
  }
  const titleSize = page.size(BASE.title);
  page.textRight(text.title, 'bold', titleSize, RIGHT, TOP, RIGHT_COLUMN_WIDTH);
  let right = TOP - page.lineHeight(titleSize);
  const copySize = page.size(BASE.copy);
  page.textRight(text.copy, 'regular', copySize, RIGHT, right, RIGHT_COLUMN_WIDTH);
  right -= page.lineHeight(copySize) + gap;
  const detailsLabel = labelColumn(page, text.details, 110);
  for (const [label, value] of text.details) {
    right = page.row(label, value, SPLIT, RIGHT_COLUMN_WIDTH, detailsLabel, right);
  }
  let top = Math.min(left, right) - gap;
  page.rule(top);
  top -= gap;

  // ── The recipient (left); the payment, or what the credit note is against (right).
  left = page.paragraph('Bill to', 'bold', heading, LEFT, LEFT_COLUMN_WIDTH, top);
  left = page.paragraph(
    text.billToName,
    'bold',
    page.size(BASE.recipient),
    LEFT,
    LEFT_COLUMN_WIDTH,
    left,
  );
  for (const line of text.billToLines) {
    left = page.paragraph(line, 'regular', body, LEFT, LEFT_COLUMN_WIDTH, left);
  }
  if (text.endorsement) {
    left = page.paragraph(text.endorsement, 'bold', body, LEFT, LEFT_COLUMN_WIDTH, left - gap / 2);
  }
  right = page.paragraph(text.sideHeading, 'bold', heading, SPLIT, RIGHT_COLUMN_WIDTH, top);
  const sideLabel = labelColumn(page, text.sideRows, 110);
  for (const [label, value] of text.sideRows) {
    right = page.row(label, value, SPLIT, RIGHT_COLUMN_WIDTH, sideLabel, right);
  }
  top = Math.min(left, right) - gap;
  page.rule(top);
  top -= gap;

  // ── The line: one row under a light grey head; amounts right-aligned.
  const amountWidth = 80;
  const widths =
    doc.kind === 'invoice'
      ? [18, RIGHT - LEFT - 18 - 46 - amountWidth * 3, 46, amountWidth, amountWidth, amountWidth]
      : [18, RIGHT - LEFT - 18 - 46 - amountWidth - 20, 46, amountWidth + 20];
  const xs = widths.map((_, column) =>
    widths.slice(0, column).reduce((x, width) => x + width, LEFT),
  );
  const pad = 4;
  const tableSize = page.size(BASE.table);
  const firstAmount = widths.length - text.amountColumns;
  // A head wraps; an amount never does.
  const cell = (
    content: string,
    column: number,
    weight: FontWeight,
    cellTop: number,
    head: boolean,
  ): number => {
    const x = xs[column]! + pad;
    const width = widths[column]! - 2 * pad;
    if (column < firstAmount) return page.paragraph(content, weight, tableSize, x, width, cellTop);
    if (head) return page.paragraph(content, weight, tableSize, x, width, cellTop, 'right');
    page.textRight(content, weight, tableSize, x + width, cellTop, width);
    return cellTop - page.lineHeight(tableSize);
  };
  const headTop = top;
  let headBottom = headTop - pad;
  text.tableHeads.forEach((head, column) => {
    headBottom = Math.min(headBottom, cell(head, column, 'bold', headTop - pad, true));
  });
  headBottom -= pad;
  page.ops.push({
    kind: 'box',
    x: LEFT,
    y: headBottom,
    width: RIGHT - LEFT,
    height: headTop - headBottom,
    fill: 'grey',
    border: false,
  });
  // The head's box goes under its text, and the watermark over that box but under all else.
  page.ops.unshift(page.ops.pop()!);
  if (branded) {
    const name = doc.layoutVersion === 2 ? LAYOUT_2_WATERMARK_TEXT : WATERMARK_TEXT;
    page.ops.splice(1, 0, { kind: 'watermark', ...watermarkPlacement(m, name) });
  }
  page.rule(headTop);
  page.rule(headBottom);
  let rowBottom = headBottom - pad;
  text.tableCells.forEach((content, column) => {
    rowBottom = Math.min(rowBottom, cell(content, column, 'regular', headBottom - pad, false));
  });
  rowBottom -= pad;
  page.rule(rowBottom);
  top = rowBottom - gap;

  // ── The tax (right) and the total in words (left).
  right = top;
  for (const line of text.summary) {
    const weight = line.strong ? 'bold' : 'regular';
    const valueWidth = m.width(weight, body, line.value);
    const labelWidth = RIGHT_COLUMN_WIDTH - valueWidth - 8;
    if (line.strong) {
      right -= page.size(3);
      page.rule(right, SPLIT, RIGHT);
      right -= page.size(3);
    }
    const labelBottom = page.paragraph(line.label, weight, body, SPLIT, labelWidth, right);
    page.textRight(line.value, weight, body, RIGHT, right, RIGHT_COLUMN_WIDTH);
    right = Math.min(labelBottom, right - page.lineHeight(body));
  }
  left = page.paragraph('Amount in words', 'bold', heading, LEFT, LEFT_COLUMN_WIDTH, top);
  left = page.paragraph(text.words, 'regular', body, LEFT, LEFT_COLUMN_WIDTH, left);
  if (text.bankRows.length > 0) {
    left = page.paragraph('Bank details', 'bold', heading, LEFT, LEFT_COLUMN_WIDTH, left - gap);
    const bankLabel = labelColumn(page, text.bankRows, 110);
    for (const [label, value] of text.bankRows) {
      left = page.row(label, value, LEFT, LEFT_COLUMN_WIDTH, bankLabel, left);
    }
  }
  const contentBottom = Math.min(left, right);

  // ── The foot of the page, placed upwards: footer, signature, notes.
  const footerSize = page.size(BASE.footer);
  page.rule(FOOTER_RULE_Y);
  page.text(
    text.footer,
    'regular',
    footerSize,
    LEFT,
    FOOTER_BASELINE + m.ascent * footerSize,
    RIGHT - LEFT,
  );
  page.textRight(
    'Page 1 of 1',
    'regular',
    footerSize,
    RIGHT,
    FOOTER_BASELINE + m.ascent * footerSize,
    120,
  );

  const box = SIGNATURE_BOX;
  const boxWidth = box.urx - box.llx;
  const noteSize = page.size(BASE.note);
  if (text.unsignedWording) {
    page.paragraph(text.unsignedWording, 'regular', noteSize, box.llx, boxWidth, box.ury);
  } else {
    page.ops.push({
      kind: 'box',
      x: box.llx,
      y: box.lly,
      width: boxWidth,
      height: box.ury - box.lly,
      fill: null,
      border: true,
    });
    // Signed with the director's signature image: drawn inside the box, over nothing.
    if (signature) page.ops.push({ kind: 'image', ...signatureImagePlacement(signature) });
    const signatorySize = page.size(BASE.heading);
    page.text(
      'Authorised signatory',
      'regular',
      signatorySize,
      box.llx,
      SIGNATORY_BASELINE + m.ascent * signatorySize,
      boxWidth,
    );
  }
  const forSize = page.size(BASE.heading);
  const forLines = wrapText(m, 'bold', forSize, text.signatureFor, boxWidth);
  const forHeight = forLines.length * page.lineHeight(forSize);
  const signatureTop = box.ury + page.size(4) + forHeight;
  page.paragraph(text.signatureFor, 'bold', forSize, box.llx, boxWidth, signatureTop);

  const notesWidth = NOTES_RIGHT - LEFT;
  const noteLines = text.notes.map((note, index) =>
    wrapText(m, 'regular', noteSize, `${index + 1}. ${note}`, notesWidth),
  );
  const notesHeight =
    page.lineHeight(heading) +
    noteLines.reduce((sum, lines) => sum + lines.length, 0) * page.lineHeight(noteSize);
  const footTop = Math.max(signatureTop, NOTES_FLOOR + notesHeight);
  let notes = page.paragraph('Notes', 'bold', heading, LEFT, notesWidth, footTop);
  text.notes.forEach((note, index) => {
    notes = page.paragraph(`${index + 1}. ${note}`, 'regular', noteSize, LEFT, notesWidth, notes);
  });

  // The body must end above the foot, with room to spare; everything inside its column.
  const fits = page.fits && contentBottom - gap >= footTop;
  return fits ? { ops: page.ops, scale } : null;
}

/**
 * Where everything on the document's one page goes, at the largest text size that fits it all;
 * `signature`, the size of the signature image a document signed with one is drawn with (and only
 * such a document). Throws PdfLayoutError for a layout version this code doesn't know, text that
 * never fits, or a signature image where there should be none, or none where there should be one.
 */
export function layoutTaxDocument(
  doc: TaxDocumentSnapshot,
  m: TextMeasure,
  signature: SignatureImageSize | null = null,
): PageLayout {
  if (!LAYOUT_VERSIONS.includes(doc.layoutVersion)) {
    throw new PdfLayoutError('LAYOUT_UNKNOWN', `Layout ${doc.layoutVersion} is not known here`);
  }
  if ((doc.signingMode === 'image') !== (signature !== null)) {
    throw new PdfLayoutError(
      'SIGNATURE_IMAGE',
      signature
        ? `${doc.number} is signed ${doc.signingMode}, not with the signature image`
        : `${doc.number} is signed with the signature image, which is missing`,
    );
  }
  const text = documentText(doc);
  for (const scale of SCALES) {
    const layout = place(doc, text, m, scale, signature);
    if (layout) return layout;
  }
  throw new PdfLayoutError('DOES_NOT_FIT', `${doc.number} does not fit one page`);
}
