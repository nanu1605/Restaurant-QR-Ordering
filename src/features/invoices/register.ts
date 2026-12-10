import { z } from 'zod';

import { MANUAL_MODE_LABELS, MANUAL_MODES } from '@/features/platform/platform';
import { csvDateTime, paiseToRupees, toCsv, type CsvTable } from '@/features/reports/csv';
import { APP_NAME, DEFAULT_TIMEZONE } from '@/lib/config';

import { CREDIT_REASON_TEXT, paymentLabel } from './pdf/layout';
import {
  drawnCopyIsFinal,
  SIGNING_MODES,
  taxDocumentFilename,
  type SigningMode,
  type TaxDocumentKind,
} from './pdf/snapshot';
import { deliverableVariant } from './restaurant-documents';

/**
 * The registers of MenuMesh's tax invoices and credit notes (docs/DECISIONS.md SA-112): the CA's
 * monthly export for GSTR-1 and the financial year's archive (Rule 57: records produced on
 * demand), both from public.platform_tax_register, and a restaurant's own documents in its data
 * export (SA-103), from public.restaurant_export_tax_documents. The rows are the documents as
 * issued; these are the files made of them. Amounts are rupees with two decimals and no grouping,
 * dates India dates as YYYY-MM-DD (as every CSV here), and text a spreadsheet would read as a
 * formula is prefixed (toCsv).
 */

// ─── The rows ────────────────────────────────────────────────────────────────

type RegisterBase = {
  id: string;
  number: string;
  financialYear: string;
  /** YYYY-MM-DD, India. */
  issueDate: string;
  issuedAt: string;
  restaurantId: string;
  recipient: { legalName: string; tradeName: string | null; gstin: string | null; isSez: boolean };
  placeOfSupply: { code: string; name: string };
  supplyType: 'intra' | 'inter';
  purpose: 'subscription' | 'setup_fee';
  description: string;
  sac: string;
  rateBps: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  signingMode: SigningMode;
  reviewReasons: string[];
  /** The stored PDFs' sizes in bytes; null for one not stored. */
  unsignedSize: number | null;
  signedSize: number | null;
  /** The payment's (for a credit note, the credited invoice's payment's). */
  razorpayPaymentId: string | null;
};

export type RegisterInvoice = RegisterBase & {
  kind: 'invoice';
  paymentSource: 'razorpay' | 'payment_link' | 'manual';
  paymentMode: (typeof MANUAL_MODES)[number] | null;
  /** The India day the money came, when the payment said. */
  paidOn: string | null;
  /** The invoice this one corrects and replaces. */
  replacesNumber: string | null;
  /** What its credit notes credit so far. */
  creditedPaise: number;
};

export type RegisterCreditNote = RegisterBase & {
  kind: 'credit_note';
  invoiceNumber: string;
  /** YYYY-MM-DD, India. */
  invoiceIssueDate: string;
  invoiceTotalPaise: number;
  reason: 'refund' | 'reissue' | 'invoice_error';
  /** How the money went back, for a refund's credit note; refundedOn the India day. */
  refund: {
    source: 'razorpay' | 'manual';
    razorpayRefundId: string | null;
    mode: (typeof MANUAL_MODES)[number] | null;
    refundedOn: string;
  } | null;
};

export type RegisterDocument = RegisterInvoice | RegisterCreditNote;

const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
const paise = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const size = z.number().int().positive().nullable();
const invoiceNumber = z.string().regex(/^MM\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/);
const manualMode = z.enum(MANUAL_MODES);

const baseRow = {
  id: z.uuid(),
  financial_year: z.string().regex(/^[0-9]{4}-[0-9]{2}$/),
  issue_date: day,
  issued_at: z.string().min(1),
  restaurant_id: z.uuid(),
  recipient_legal_name: z.string().min(1),
  recipient_trade_name: z.string().nullable(),
  recipient_gstin: z.string().nullable(),
  recipient_is_sez: z.boolean(),
  place_of_supply_code: z.string().regex(/^[0-9]{2}$/),
  place_of_supply_name: z.string().min(1),
  supply_type: z.enum(['intra', 'inter']),
  purpose: z.enum(['subscription', 'setup_fee']),
  description: z.string().min(1),
  sac: z.string().regex(/^99[0-9]{4}$/),
  rate_bps: z.number().int().min(0).max(10000),
  taxable_paise: paise,
  cgst_paise: paise,
  sgst_paise: paise,
  igst_paise: paise,
  total_paise: paise,
  signing_mode: z.enum(SIGNING_MODES),
  review_reasons: z.array(z.string()),
  unsigned_size: size,
  signed_size: size,
  razorpay_payment_id: z.string().nullable(),
};

const registerRow = z.discriminatedUnion('kind', [
  z.object({
    ...baseRow,
    kind: z.literal('invoice'),
    number: invoiceNumber,
    payment_source: z.enum(['razorpay', 'payment_link', 'manual']),
    payment_mode: manualMode.nullable(),
    paid_on: day.nullable(),
    replaces_number: invoiceNumber.nullable(),
    credited_paise: paise,
  }),
  z.object({
    ...baseRow,
    kind: z.literal('credit_note'),
    number: z.string().regex(/^CN\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
    invoice_number: invoiceNumber,
    invoice_issue_date: day,
    invoice_total_paise: paise,
    reason: z.enum(['refund', 'reissue', 'invoice_error']),
    refund_source: z.enum(['razorpay', 'manual']).nullable(),
    razorpay_refund_id: z.string().nullable(),
    refund_mode: manualMode.nullable(),
    refunded_on: day.nullable(),
  }),
]);
type RegisterRow = z.infer<typeof registerRow>;

function fromRow(row: RegisterRow): RegisterDocument {
  const base: RegisterBase = {
    id: row.id,
    number: row.number,
    financialYear: row.financial_year,
    issueDate: row.issue_date,
    issuedAt: row.issued_at,
    restaurantId: row.restaurant_id,
    recipient: {
      legalName: row.recipient_legal_name,
      tradeName: row.recipient_trade_name,
      gstin: row.recipient_gstin,
      isSez: row.recipient_is_sez,
    },
    placeOfSupply: { code: row.place_of_supply_code, name: row.place_of_supply_name },
    supplyType: row.supply_type,
    purpose: row.purpose,
    description: row.description,
    sac: row.sac,
    rateBps: row.rate_bps,
    taxablePaise: row.taxable_paise,
    cgstPaise: row.cgst_paise,
    sgstPaise: row.sgst_paise,
    igstPaise: row.igst_paise,
    totalPaise: row.total_paise,
    signingMode: row.signing_mode,
    reviewReasons: row.review_reasons,
    unsignedSize: row.unsigned_size,
    signedSize: row.signed_size,
    razorpayPaymentId: row.razorpay_payment_id,
  };
  if (row.kind === 'invoice') {
    return {
      ...base,
      kind: 'invoice',
      paymentSource: row.payment_source,
      paymentMode: row.payment_mode,
      paidOn: row.paid_on,
      replacesNumber: row.replaces_number,
      creditedPaise: row.credited_paise,
    };
  }
  return {
    ...base,
    kind: 'credit_note',
    invoiceNumber: row.invoice_number,
    invoiceIssueDate: row.invoice_issue_date,
    invoiceTotalPaise: row.invoice_total_paise,
    reason: row.reason,
    refund:
      row.refund_source && row.refunded_on
        ? {
            source: row.refund_source,
            razorpayRefundId: row.razorpay_refund_id,
            mode: row.refund_mode,
            refundedOn: row.refunded_on,
          }
        : null,
  };
}

/** A restaurant's documents for its data export (public.restaurant_export_tax_documents). */
export function parseRegisterDocuments(data: unknown): RegisterDocument[] {
  return z.array(registerRow).parse(data).map(fromRow);
}

/** A page of public.platform_tax_register: its documents, and the number the next page follows. */
export function parseRegisterPage(data: unknown): {
  documents: RegisterDocument[];
  next: string | null;
} {
  const page = z
    .object({
      documents: z.array(registerRow),
      next: z
        .string()
        .regex(/^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/)
        .nullable(),
    })
    .parse(data);
  return { documents: page.documents.map(fromRow), next: page.next };
}

// ─── Periods ─────────────────────────────────────────────────────────────────

/** Documents issued from `from` to `to` (India dates, both included). */
export type RegisterPeriod = {
  kind: 'month' | 'year';
  /** 2026-12, or 2026-27. */
  label: string;
  /** December 2026, or financial year 2026-27. */
  title: string;
  from: string;
  to: string;
};

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const pad2 = (value: number) => String(value).padStart(2, '0');

/** A calendar month asked as 'YYYY-MM', from July 2017 (when GST began) to 2099; else null. */
export function monthPeriod(month: string | null): RegisterPeriod | null {
  const match = /^(20[0-9]{2})-(0[1-9]|1[0-2])$/.exec(month ?? '');
  if (!match) return null;
  const year = Number(match[1]);
  const index = Number(match[2]);
  if (year * 100 + index < 201707) return null;
  const last = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return {
    kind: 'month',
    label: match[0],
    title: `${MONTHS[index - 1]} ${year}`,
    from: `${match[0]}-01`,
    to: `${match[0]}-${pad2(last)}`,
  };
}

/** A financial year asked as '2026-27' (1 April to 31 March), 2017-18 to 2098-99; else null. */
export function financialYearPeriod(year: string | null): RegisterPeriod | null {
  const match = /^(20[0-9]{2})-([0-9]{2})$/.exec(year ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  if ((start + 1) % 100 !== Number(match[2]) || start < 2017 || start > 2098) return null;
  return {
    kind: 'year',
    label: match[0],
    title: `financial year ${match[0]}`,
    from: `${start}-04-01`,
    to: `${start + 1}-03-31`,
  };
}

/** The financial year an India date falls in: '2026-12-31' → '2026-27', '2027-03-31' too. */
export function financialYearOfDay(date: string): string {
  const year = Number(date.slice(0, 4));
  const start = Number(date.slice(5, 7)) >= 4 ? year : year - 1;
  return `${start}-${pad2((start + 1) % 100)}`;
}

// ─── What each document is ───────────────────────────────────────────────────

// The copy of a document its restaurant receives (public.tax_document_pdf): the signed one, or
// the one as drawn for a document signed with the signature image or not signed. Shared with the
// screens that list them.
export { deliverableVariant };

/** The size of that copy when it is stored; null while it is being signed or drawn. */
export function deliverableSize(doc: RegisterDocument): number | null {
  return deliverableVariant(doc.signingMode) === 'signed' ? doc.signedSize : doc.unsignedSize;
}

/** A document as its restaurant sees it: its PDF ready, being signed, or about to be drawn. */
export function restaurantStatus(doc: RegisterDocument): string {
  if (deliverableSize(doc) !== null) return 'Issued';
  return drawnCopyIsFinal(doc.signingMode) ? 'Being prepared' : 'Being signed';
}

/**
 * A document as the register shows it: signed (with the DSC, or with the signature image as its
 * PDF was drawn), waiting to be signed, or not signed at all.
 */
export function registerStatus(doc: RegisterDocument): string {
  if (doc.signedSize !== null) return 'Signed';
  if (doc.signingMode === 'image') {
    return doc.unsignedSize !== null ? 'Signed' : 'PDF not drawn yet';
  }
  if (doc.signingMode !== 'none') return 'Being signed';
  return doc.unsignedSize !== null ? 'Unsigned (signing off)' : 'PDF not drawn yet';
}

/**
 * More than this (Rs 1,00,000, the limit since August 2024), an inter-State invoice to an
 * unregistered restaurant is reported on its own in GSTR-1 Table 5 (B2CL), not in Table 7.
 */
export const B2CL_OVER_PAISE = 10_000_000;

/** Where GSTR-1 reports an invoice. */
export type InvoiceSection = 'b2b' | 'sezwp' | 'b2cl' | 'b2cs';
/** Where GSTR-1 reports a credit note: Table 9B, or netted in Table 7 with its invoice's kind. */
export type CreditNoteSection = 'cdnr' | 'cdnur' | 'b2cs';

export function invoiceSection(
  doc: Pick<RegisterDocument, 'recipient' | 'supplyType'>,
  invoiceTotalPaise: number,
): InvoiceSection {
  if (doc.recipient.gstin) return doc.recipient.isSez ? 'sezwp' : 'b2b';
  return doc.supplyType === 'inter' && invoiceTotalPaise > B2CL_OVER_PAISE ? 'b2cl' : 'b2cs';
}

export function creditNoteSection(note: RegisterCreditNote): CreditNoteSection {
  const invoice = invoiceSection(note, note.invoiceTotalPaise);
  return invoice === 'b2cs' ? 'b2cs' : invoice === 'b2cl' ? 'cdnur' : 'cdnr';
}

const INVOICE_SECTION_LABELS: Record<InvoiceSection, string> = {
  b2b: '4A B2B',
  sezwp: '6B SEZ with payment',
  b2cl: '5 B2CL',
  b2cs: '7 B2CS',
};
const CREDIT_NOTE_SECTION_LABELS: Record<CreditNoteSection, string> = {
  cdnr: '9B CDNR',
  cdnur: '9B CDNUR',
  b2cs: '7 B2CS (net)',
};

function sectionLabel(doc: RegisterDocument): string {
  return doc.kind === 'invoice'
    ? INVOICE_SECTION_LABELS[invoiceSection(doc, doc.totalPaise)]
    : CREDIT_NOTE_SECTION_LABELS[creditNoteSection(doc)];
}

/**
 * GSTR-1's type of an invoice of a section: its "invoice type" for a registered restaurant (Table
 * 4A, 6B), and for an unregistered one the table's own name. A credit note's "note supply type"
 * (CDNR) or "UR type" (CDNUR) is its invoice's.
 */
const INVOICE_TYPES: Record<InvoiceSection, string> = {
  b2b: 'Regular B2B',
  sezwp: 'SEZ supplies with payment',
  b2cl: 'B2CL',
  b2cs: 'B2CS',
};

/** The type of a document's supply: an invoice's own, a credit note's invoice's. */
function supplyTypeLabel(doc: RegisterDocument): string {
  return INVOICE_TYPES[
    doc.kind === 'invoice'
      ? invoiceSection(doc, doc.totalPaise)
      : invoiceSection(doc, doc.invoiceTotalPaise)
  ];
}

/** Rule 47: an invoice for a service within 30 days of it. */
export const RULE_47_DAYS = 30;

/** What the register flags for the CA to look at, with what each means (the README says so). */
export const REGISTER_FLAGS = {
  needs_review:
    "issued without billing details (no_billing_details) or with letters the PDF can't print replaced (text_replaced): check the recipient",
  paid_other_month: "the money came in another month than the invoice's date",
  issued_late: `dated more than ${RULE_47_DAYS} days after the money came (Rule 47)`,
  odd_amount:
    'not 118% of a whole-rupee price (an amount typed by hand), so the taxable value has paise and the tax is a fraction of a paisa off 18%',
  halves_differ: 'CGST and SGST differ by a paisa',
  refunded_other_month: "the money went back in another month than the credit note's date",
} as const;

const daysBetween = (from: string, to: string) =>
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

/** The flags of one document, as REGISTER_FLAGS names them. */
export function registerFlags(doc: RegisterDocument): string[] {
  const flags: string[] = [];
  const month = (date: string) => date.slice(0, 7);
  if (doc.reviewReasons.length > 0) flags.push(`needs_review:${doc.reviewReasons.join('+')}`);
  if (doc.kind === 'invoice') {
    if (doc.paidOn && month(doc.paidOn) !== month(doc.issueDate)) flags.push('paid_other_month');
    if (doc.paidOn && daysBetween(doc.paidOn, doc.issueDate) > RULE_47_DAYS) {
      flags.push('issued_late');
    }
    if (doc.taxablePaise % 100 !== 0) flags.push('odd_amount');
  } else if (doc.refund && month(doc.refund.refundedOn) !== month(doc.issueDate)) {
    flags.push('refunded_other_month');
  }
  if (doc.supplyType === 'intra' && doc.cgstPaise !== doc.sgstPaise) flags.push('halves_differ');
  return flags;
}

// ─── The CA's files ──────────────────────────────────────────────────────────

const KIND_LABELS: Record<TaxDocumentKind, string> = {
  invoice: 'Tax invoice',
  credit_note: 'Credit note',
};

/** A rate in basis points as a number of percent: 1800 → 18, 625 → 6.25. */
export const ratePercent = (bps: number) => (bps / 100).toFixed(2).replace(/\.?0+$/, '');

/** How a credit note's money went back. */
export function refundLabel(note: RegisterCreditNote): string | null {
  if (!note.refund) return null;
  if (note.refund.source === 'razorpay') return 'Razorpay refund';
  return note.refund.mode ? MANUAL_MODE_LABELS[note.refund.mode] : 'Refunded by MenuMesh';
}

/** SAC descriptions as GSTR-1's HSN master words them; the portal fills in any other. */
const SAC_DESCRIPTIONS: Record<string, string> = {
  '998313': 'Information technology (IT) consulting and support services',
};

/**
 * register.csv: every document issued in the period, invoices first, each with its table, its
 * type as GSTR-1's B2B upload words it, reverse charge (never), and for a corrected invoice the
 * one it replaces.
 */
export function registerCsv(docs: RegisterDocument[]): CsvTable {
  return {
    headers: [
      'Kind',
      'Number',
      'Date',
      'Restaurant legal name',
      'GSTIN',
      'GSTR-1 table',
      'Invoice type',
      'Place of supply',
      'State code',
      'Reverse charge',
      'SAC',
      'Rate (%)',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Total',
      'Against invoice',
      'Against invoice date',
      'Replaces',
      'Reason',
      'Mode',
      'Razorpay payment ID',
      'Paid on',
      'Razorpay refund ID',
      'Refunded on',
      'Status',
      'Flags',
    ],
    rows: docs.map((doc) => [
      KIND_LABELS[doc.kind],
      doc.number,
      doc.issueDate,
      doc.recipient.legalName,
      doc.recipient.gstin ?? 'B2C',
      sectionLabel(doc),
      supplyTypeLabel(doc),
      doc.placeOfSupply.name,
      doc.placeOfSupply.code,
      'N',
      doc.sac,
      ratePercent(doc.rateBps),
      paiseToRupees(doc.taxablePaise),
      paiseToRupees(doc.cgstPaise),
      paiseToRupees(doc.sgstPaise),
      paiseToRupees(doc.igstPaise),
      paiseToRupees(doc.totalPaise),
      doc.kind === 'credit_note' ? doc.invoiceNumber : null,
      doc.kind === 'credit_note' ? doc.invoiceIssueDate : null,
      doc.kind === 'invoice' ? doc.replacesNumber : null,
      doc.kind === 'credit_note' ? CREDIT_REASON_TEXT[doc.reason] : null,
      doc.kind === 'invoice' ? paymentLabel(doc) : refundLabel(doc),
      doc.razorpayPaymentId,
      doc.kind === 'invoice' ? doc.paidOn : null,
      doc.kind === 'credit_note' ? (doc.refund?.razorpayRefundId ?? null) : null,
      doc.kind === 'credit_note' ? (doc.refund?.refundedOn ?? null) : null,
      registerStatus(doc),
      registerFlags(doc).join(' '),
    ]),
  };
}

type Sums = { value: number; taxable: number; igst: number; cgst: number; sgst: number };

/** Adds a document to a group's sums: an invoice's figures, a credit note's taken off. */
function add(sums: Sums, doc: RegisterDocument): void {
  const sign = doc.kind === 'invoice' ? 1 : -1;
  sums.value += sign * doc.totalPaise;
  sums.taxable += sign * doc.taxablePaise;
  sums.igst += sign * doc.igstPaise;
  sums.cgst += sign * doc.cgstPaise;
  sums.sgst += sign * doc.sgstPaise;
}

function grouped<K extends string>(
  docs: RegisterDocument[],
  keyOf: (doc: RegisterDocument) => K | null,
): Map<K, { doc: RegisterDocument; sums: Sums }> {
  const groups = new Map<K, { doc: RegisterDocument; sums: Sums }>();
  for (const doc of docs) {
    const key = keyOf(doc);
    if (key === null) continue;
    let group = groups.get(key);
    if (!group) {
      group = { doc, sums: { value: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 } };
      groups.set(key, group);
    }
    add(group.sums, doc);
  }
  return new Map([...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * hsn_summary.csv, GSTR-1 Table 12 in its two tabs: supplies to registered restaurants (B2B, SEZ
 * units among them) and to unregistered ones (B2C), each by SAC and rate, the period's credit notes
 * taken off their tab. A service's unit is NA and its quantity 0.
 */
export function hsnSummaryCsv(docs: RegisterDocument[]): CsvTable {
  const tab = (doc: RegisterDocument) => (doc.recipient.gstin ? 'B2B' : 'B2C');
  const groups = grouped(
    docs,
    (doc) => `${tab(doc) === 'B2B' ? 0 : 1}|${doc.sac}|${String(doc.rateBps).padStart(5, '0')}`,
  );
  return {
    headers: [
      'Tab',
      'HSN/SAC',
      'Description',
      'UQC',
      'Total quantity',
      'Total value',
      'Rate (%)',
      'Taxable value',
      'Integrated tax',
      'Central tax',
      'State/UT tax',
      'Cess',
    ],
    rows: [...groups.values()].map(({ doc, sums }) => [
      tab(doc),
      doc.sac,
      SAC_DESCRIPTIONS[doc.sac] ?? null,
      'NA',
      0,
      paiseToRupees(sums.value),
      ratePercent(doc.rateBps),
      paiseToRupees(sums.taxable),
      paiseToRupees(sums.igst),
      paiseToRupees(sums.cgst),
      paiseToRupees(sums.sgst),
      paiseToRupees(0),
    ]),
  };
}

/**
 * b2c_by_state.csv, GSTR-1 Table 7: supplies to unregistered restaurants other than Table 5's, by
 * place of supply and rate, net of the period's credit notes against such invoices.
 */
export function b2cByStateCsv(docs: RegisterDocument[]): CsvTable {
  const groups = grouped(docs, (doc) => {
    const b2cs =
      doc.kind === 'invoice'
        ? invoiceSection(doc, doc.totalPaise) === 'b2cs'
        : creditNoteSection(doc) === 'b2cs';
    return b2cs ? `${doc.placeOfSupply.code}|${String(doc.rateBps).padStart(5, '0')}` : null;
  });
  return {
    headers: [
      'Type',
      'Place of supply',
      'State code',
      'Rate (%)',
      'Taxable value',
      'Integrated tax',
      'Central tax',
      'State/UT tax',
      'Cess',
    ],
    rows: [...groups.values()].map(({ doc, sums }) => [
      'OE',
      doc.placeOfSupply.name,
      doc.placeOfSupply.code,
      ratePercent(doc.rateBps),
      paiseToRupees(sums.taxable),
      paiseToRupees(sums.igst),
      paiseToRupees(sums.cgst),
      paiseToRupees(sums.sgst),
      paiseToRupees(0),
    ]),
  };
}

/**
 * credit_notes.csv, GSTR-1 Table 9B: each credit note, to a registered restaurant (CDNR) or against
 * a Table 5 invoice (CDNUR); those against Table 7 invoices are listed too, marked as netted there.
 */
export function creditNotesCsv(docs: RegisterDocument[]): CsvTable {
  const notes = docs.filter((doc): doc is RegisterCreditNote => doc.kind === 'credit_note');
  return {
    headers: [
      'GSTR-1 table',
      'Note supply type',
      'Note number',
      'Note date',
      'Note type',
      'GSTIN',
      'Restaurant legal name',
      'Original invoice number',
      'Original invoice date',
      'Place of supply',
      'State code',
      'Reverse charge',
      'Rate (%)',
      'Note value',
      'Taxable value',
      'Integrated tax',
      'Central tax',
      'State/UT tax',
      'Cess',
      'Reason',
      'Refunded on',
      'Flags',
    ],
    rows: notes.map((note) => [
      CREDIT_NOTE_SECTION_LABELS[creditNoteSection(note)],
      supplyTypeLabel(note),
      note.number,
      note.issueDate,
      'C',
      note.recipient.gstin,
      note.recipient.legalName,
      note.invoiceNumber,
      note.invoiceIssueDate,
      note.placeOfSupply.name,
      note.placeOfSupply.code,
      'N',
      ratePercent(note.rateBps),
      paiseToRupees(note.totalPaise),
      paiseToRupees(note.taxablePaise),
      paiseToRupees(note.igstPaise),
      paiseToRupees(note.cgstPaise),
      paiseToRupees(note.sgstPaise),
      paiseToRupees(0),
      CREDIT_REASON_TEXT[note.reason],
      note.refund?.refundedOn ?? null,
      registerFlags(note).join(' '),
    ]),
  };
}

/** The hand-made series, which MenuMesh's system never numbers (the plan's issue 7). */
export const HAND_MADE_SERIES = 'MMH';

/**
 * documents_issued.csv, GSTR-1 Table 13: each series used in the period with its first and last
 * number and how many (numbers are never cancelled or reused); then a line for the hand-made MMH
 * series, which only the team can fill in.
 */
export function documentsIssuedCsv(docs: RegisterDocument[], period: RegisterPeriod): CsvTable {
  const series = new Map<string, { kind: TaxDocumentKind; seqs: number[] }>();
  for (const doc of docs) {
    const name = doc.number.slice(0, -6);
    const entry = series.get(name) ?? { kind: doc.kind, seqs: [] };
    entry.seqs.push(Number(doc.number.slice(-5)));
    series.set(name, entry);
  }
  const ordered = [...series].sort(([a, x], [b, y]) =>
    x.kind !== y.kind ? (x.kind === 'invoice' ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0,
  );
  const years = [...new Set([financialYearOfDay(period.from), financialYearOfDay(period.to)])];
  return {
    headers: [
      'Nature of document',
      'Series',
      'Sr. No. from',
      'Sr. No. to',
      'Total number',
      'Cancelled',
      'Net issued',
      'Note',
    ],
    rows: [
      ...ordered.map(([name, { kind, seqs }]) => {
        const first = Math.min(...seqs);
        const last = Math.max(...seqs);
        const missing = last - first + 1 - new Set(seqs).size;
        return [
          kind === 'invoice' ? 'Invoices for outward supply' : 'Credit note',
          name,
          `${name}/${String(first).padStart(5, '0')}`,
          `${name}/${String(last).padStart(5, '0')}`,
          seqs.length,
          0,
          seqs.length,
          missing > 0
            ? `${missing} numbers between these are not in this register: ask the developer`
            : null,
        ];
      }),
      ...years.map((year) => [
        'Invoices for outward supply',
        `${HAND_MADE_SERIES}/${year}`,
        null,
        null,
        null,
        null,
        null,
        `Invoices made by hand (the ${HAND_MADE_SERIES} series) are outside ${APP_NAME}'s system: add any issued in this period by hand.`,
      ]),
    ],
  };
}

const lines = (...text: string[]) => `${text.join('\r\n')}\r\n`;

/** README.txt: what the export holds and how to read it. */
export function registerReadme(
  docs: RegisterDocument[],
  period: RegisterPeriod,
  builtAt: Date,
  archive: boolean,
): string {
  const invoices = docs.filter((doc) => doc.kind === 'invoice').length;
  const notes = docs.length - invoices;
  return lines(
    `${APP_NAME} GST register: tax invoices and credit notes issued in ${period.title}, ${period.from} to ${period.to} (India dates).`,
    `Made ${csvDateTime(builtAt.toISOString(), DEFAULT_TIMEZONE)} (${DEFAULT_TIMEZONE}): ${invoices} tax invoice${invoices === 1 ? '' : 's'}, ${notes} credit note${notes === 1 ? '' : 's'}.`,
    '',
    'register.csv          Every tax invoice and credit note issued in the period, with its GSTR-1 table',
    'hsn_summary.csv       GSTR-1 Table 12 in its B2B and B2C tabs: by SAC and rate, credit notes taken off',
    'b2c_by_state.csv      GSTR-1 Table 7: supplies to unregistered restaurants by place of supply, net of their credit notes',
    'credit_notes.csv      GSTR-1 Table 9B: credit notes, registered (CDNR) and unregistered (CDNUR)',
    'documents_issued.csv  GSTR-1 Table 13: the number series used',
    ...(archive
      ? [
          "invoices/, credit_notes/  Each document's PDF as stored, named by its number (MM-2026-27-00001.pdf): the copy the restaurant receives (signed, or unsigned for a document that isn't signed); for a document still waiting to be signed, its unsigned copy, named ...-unsigned.pdf",
          'pdfs_missing.txt      Documents with no PDF stored, when there are any',
        ]
      : []),
    '',
    'Amounts are rupees with two decimals. Dates are India dates, YYYY-MM-DD. register.csv and credit_notes.csv give credit notes as positive amounts; hsn_summary.csv and b2c_by_state.csv take them off.',
    'GSTR-1 tables: 4A B2B (registered); 6B SEZ with payment (an SEZ unit or developer, IGST charged); 5 B2CL (inter-State to an unregistered restaurant, invoice over Rs 1,00,000); 7 B2CS (every other supply to an unregistered restaurant). A credit note against a 7 B2CS invoice is netted in Table 7, not listed in 9B.',
    "register.csv's Invoice type is GSTR-1's for a registered restaurant (Regular B2B, or SEZ supplies with payment), else B2CL or B2CS; a credit note's is that of the invoice it credits. Reverse charge is always N. Replaces names the invoice a corrected one replaces (a credit note credits the old one).",
    'Flags in register.csv and credit_notes.csv:',
    ...Object.entries(REGISTER_FLAGS).map(([flag, meaning]) => `  ${flag}: ${meaning}`),
    `Invoices made by hand (the ${HAND_MADE_SERIES} series) are outside this system: add them by hand.`,
  );
}

/** The CA's files for a period, README first: what the monthly export holds, and the archive. */
export function registerFiles(
  docs: RegisterDocument[],
  period: RegisterPeriod,
  builtAt: Date,
  archive = false,
): { name: string; text: string }[] {
  return [
    { name: 'README.txt', text: registerReadme(docs, period, builtAt, archive) },
    { name: 'register.csv', text: toCsv(registerCsv(docs)) },
    { name: 'hsn_summary.csv', text: toCsv(hsnSummaryCsv(docs)) },
    { name: 'b2c_by_state.csv', text: toCsv(b2cByStateCsv(docs)) },
    { name: 'credit_notes.csv', text: toCsv(creditNotesCsv(docs)) },
    { name: 'documents_issued.csv', text: toCsv(documentsIssuedCsv(docs, period)) },
  ];
}

// ─── PDFs ────────────────────────────────────────────────────────────────────

/** Where a document's PDF goes in a ZIP: invoices/MM-2026-27-00001.pdf, …-unsigned.pdf for a copy the restaurant doesn't receive. */
export function pdfPath(kind: TaxDocumentKind, number: string, deliverable: boolean): string {
  return `${kind === 'invoice' ? 'invoices' : 'credit_notes'}/${taxDocumentFilename(
    number,
    deliverable ? 'deliverable' : 'unsigned',
  )}`;
}

/** A stored PDF to read: whose, how big. */
export type PdfToRead = { id: string; kind: TaxDocumentKind; number: string; size: number };

/**
 * Splits PDFs into the pages read at a time, in order: at most maxBytes and maxIds a page (a PDF
 * larger than maxBytes on a page of its own).
 */
export function pdfPages<T extends { size: number }>(
  items: T[],
  maxBytes: number,
  maxIds: number,
): T[][] {
  const pages: T[][] = [];
  let page: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (page.length > 0 && (page.length >= maxIds || bytes + item.size > maxBytes)) {
      pages.push(page);
      page = [];
      bytes = 0;
    }
    page.push(item);
    bytes += item.size;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

/**
 * The most PDF bytes one archive download holds: about 1,500 signed documents. The ZIP is built in
 * memory (never on disk: the container's /tmp is 64 MB) and peaks near twice this, inside what an
 * export build may take on the VPS (src/features/closure/export.ts, exportMemoryLimit). A larger
 * year is downloaded a month at a time.
 */
export const ARCHIVE_MAX_PDF_BYTES = 100 * 1024 * 1024;

/**
 * What the archive holds of each document: its signed copy where one is stored, else its
 * unsigned one; and the documents with no PDF stored at all.
 */
export function archivePlan(docs: RegisterDocument[]): {
  pdfs: PdfToRead[];
  missing: RegisterDocument[];
  bytes: number;
} {
  const pdfs: PdfToRead[] = [];
  const missing: RegisterDocument[] = [];
  for (const doc of docs) {
    const size = doc.signedSize ?? doc.unsignedSize;
    if (size === null) missing.push(doc);
    else pdfs.push({ id: doc.id, kind: doc.kind, number: doc.number, size });
  }
  return { pdfs, missing, bytes: pdfs.reduce((sum, pdf) => sum + pdf.size, 0) };
}

/** pdfs_missing.txt: the documents whose PDF the archive doesn't hold. */
export function missingPdfsText(numbers: string[]): string {
  return lines(
    "These documents have no PDF stored yet, so this archive doesn't hold one. The tax documents job draws a missing PDF within minutes; if one stays missing, ask the developer.",
    '',
    ...numbers,
  );
}
