import { z } from 'zod';

/**
 * What a tax invoice's or credit note's PDF is drawn from (docs/DECISIONS.md SA-103, SA-107): the
 * copy the document kept when it was issued (public.tax_invoices, public.tax_credit_notes), never
 * the settings or the restaurant's details as they are now, and the layout it was issued with. The
 * same copy always draws the same bytes, so a PDF can be drawn again and checked against the one
 * stored. Every printed text in the copy is printable ASCII (the tables' checks); the renderer
 * refuses anything its fonts can't draw all the same.
 */

/** The columns of public.tax_invoices a PDF reads (one literal, so the select is typed). */
export const TAX_INVOICE_PDF_COLUMNS =
  'id, number, issued_at, issue_date, signing_mode, signature_image_id, layout_version, supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2, supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin, supplier_cin, supplier_phone, supplier_email, supplier_website, supplier_bank_account_name, supplier_bank_name, supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc, recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1, recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code, recipient_state_name, recipient_is_sez, place_of_supply_code, place_of_supply_name, supply_type, reverse_charge, purpose, description, sac, taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise, total_paise, gross_paise, discount_paise, payment_source, payment_mode, razorpay_payment_id, paid_at';

/** The columns of public.tax_credit_notes a PDF reads. */
export const TAX_CREDIT_NOTE_PDF_COLUMNS =
  'id, number, issued_at, issue_date, signing_mode, signature_image_id, layout_version, supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2, supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin, supplier_cin, supplier_phone, supplier_email, supplier_website, recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1, recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code, recipient_state_name, recipient_is_sez, place_of_supply_code, place_of_supply_name, supply_type, reverse_charge, purpose, description, sac, taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise, total_paise, invoice_number, invoice_issue_date, reason, refund_source, razorpay_refund_id, refund_mode, refunded_at';

/**
 * How a document is signed, as it was issued (docs/DECISIONS.md SA-108, SA-113): on the PC with
 * the director's DSC (pc_batch), with the director's signature image as its PDF is drawn (image),
 * by a signing service (remote), or not at all (none, local and CI only).
 */
export const SIGNING_MODES = ['pc_batch', 'image', 'remote', 'none'] as const;
export type SigningMode = (typeof SIGNING_MODES)[number];
export type ManualPaymentMode = 'bank_transfer' | 'cash' | 'upi' | 'cheque';

/**
 * Whether a document's PDF as drawn is the copy its restaurant receives, final as soon as it is
 * drawn: nothing signs it afterwards (none), or the signature image is drawn into it (image). Its
 * email goes once that PDF is stored, and nothing waits to be signed. Else (pc_batch, remote) the
 * restaurant receives the signed copy made from it.
 */
export function drawnCopyIsFinal(mode: SigningMode): boolean {
  return mode === 'none' || mode === 'image';
}

export type SupplierParticulars = {
  legalName: string;
  tradeName: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  pincode: string;
  stateCode: string;
  stateName: string;
  gstin: string;
  cin: string;
  phone: string;
  email: string;
  website: string;
};

/** The supplier's bank account, as an invoice prints it for a transfer (SA-118). */
export type BankDetails = {
  accountName: string;
  bankName: string;
  branch: string | null;
  accountNumber: string;
  ifsc: string;
};

export type Recipient = {
  legalName: string;
  tradeName: string | null;
  gstin: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  pincode: string | null;
  stateCode: string;
  stateName: string;
  isSez: boolean;
};

type DocumentCommon = {
  id: string;
  number: string;
  /** When it was issued (ISO 8601); its date in India is issueDate. */
  issuedAt: string;
  /** YYYY-MM-DD, India. */
  issueDate: string;
  signingMode: SigningMode;
  /** The signature image version it is drawn with (signing image), else null. */
  signatureImageId: string | null;
  layoutVersion: number;
  supplier: SupplierParticulars;
  recipient: Recipient;
  placeOfSupply: { code: string; name: string };
  supplyType: 'intra' | 'inter';
  purpose: 'subscription' | 'setup_fee';
  description: string;
  sac: string;
  taxablePaise: number;
  rateBps: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
};

export type InvoiceSnapshot = DocumentCommon & {
  kind: 'invoice';
  /** Null while Platform settings had none, and for every invoice issued with layout 1. */
  bank: BankDetails | null;
  grossPaise: number;
  discountPaise: number;
  paymentSource: 'razorpay' | 'payment_link' | 'manual';
  paymentMode: ManualPaymentMode | null;
  razorpayPaymentId: string | null;
  /** When the money came (ISO 8601), or null where the payment didn't say. */
  paidAt: string | null;
};

export type CreditNoteSnapshot = DocumentCommon & {
  kind: 'credit_note';
  invoiceNumber: string;
  /** YYYY-MM-DD, India. */
  invoiceIssueDate: string;
  reason: 'refund' | 'reissue' | 'invoice_error';
  /** How the money went back, for a refund's credit note. */
  refund: {
    source: 'razorpay' | 'manual';
    razorpayRefundId: string | null;
    mode: ManualPaymentMode | null;
    /** ISO 8601. */
    refundedAt: string;
  } | null;
};

export type TaxDocumentSnapshot = InvoiceSnapshot | CreditNoteSnapshot;
export type TaxDocumentKind = TaxDocumentSnapshot['kind'];

const paise = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
const text = z.string().min(1);
const optionalText = text.nullable();
const stateCode = z.string().regex(/^[0-9]{2}$/);
const manualMode = z.enum(['bank_transfer', 'cash', 'upi', 'cheque']);
const timestamp = z.string().min(1);

const commonRow = z.object({
  id: z.uuid(),
  issued_at: timestamp,
  issue_date: date,
  signing_mode: z.enum(SIGNING_MODES),
  signature_image_id: z.uuid().nullable(),
  layout_version: z.number().int().min(1),
  supplier_legal_name: text,
  supplier_trade_name: text,
  supplier_address_line1: text,
  supplier_address_line2: optionalText,
  supplier_city: text,
  supplier_pincode: text,
  supplier_state_code: stateCode,
  supplier_state_name: text,
  supplier_gstin: text,
  supplier_cin: text,
  supplier_phone: text,
  supplier_email: text,
  supplier_website: text,
  recipient_legal_name: text,
  recipient_trade_name: optionalText,
  recipient_gstin: optionalText,
  recipient_address_line1: optionalText,
  recipient_address_line2: optionalText,
  recipient_city: optionalText,
  recipient_pincode: optionalText,
  recipient_state_code: stateCode,
  recipient_state_name: text,
  recipient_is_sez: z.boolean(),
  place_of_supply_code: stateCode,
  place_of_supply_name: text,
  supply_type: z.enum(['intra', 'inter']),
  reverse_charge: z.literal(false),
  purpose: z.enum(['subscription', 'setup_fee']),
  description: text,
  sac: z.string().regex(/^99[0-9]{4}$/),
  taxable_paise: paise,
  rate_bps: z.number().int().min(0).max(10000),
  cgst_paise: paise,
  sgst_paise: paise,
  igst_paise: paise,
  total_paise: paise,
});

const invoiceRow = commonRow.extend({
  number: z.string().regex(/^MM\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  supplier_bank_account_name: optionalText,
  supplier_bank_name: optionalText,
  supplier_bank_branch: optionalText,
  supplier_bank_account_number: optionalText,
  supplier_bank_ifsc: optionalText,
  gross_paise: paise,
  discount_paise: paise,
  payment_source: z.enum(['razorpay', 'payment_link', 'manual']),
  payment_mode: manualMode.nullable(),
  razorpay_payment_id: optionalText,
  paid_at: timestamp.nullable(),
});

const creditNoteRow = commonRow.extend({
  number: z.string().regex(/^CN\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  invoice_number: z.string().regex(/^MM\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/),
  invoice_issue_date: date,
  reason: z.enum(['refund', 'reissue', 'invoice_error']),
  refund_source: z.enum(['razorpay', 'manual']).nullable(),
  razorpay_refund_id: optionalText,
  refund_mode: manualMode.nullable(),
  refunded_at: timestamp.nullable(),
});

type CommonRow = z.infer<typeof commonRow>;

function common(row: CommonRow): Omit<DocumentCommon, 'number'> {
  return {
    id: row.id,
    issuedAt: row.issued_at,
    issueDate: row.issue_date,
    signingMode: row.signing_mode,
    signatureImageId: row.signature_image_id,
    layoutVersion: row.layout_version,
    supplier: {
      legalName: row.supplier_legal_name,
      tradeName: row.supplier_trade_name,
      addressLine1: row.supplier_address_line1,
      addressLine2: row.supplier_address_line2,
      city: row.supplier_city,
      pincode: row.supplier_pincode,
      stateCode: row.supplier_state_code,
      stateName: row.supplier_state_name,
      gstin: row.supplier_gstin,
      cin: row.supplier_cin,
      phone: row.supplier_phone,
      email: row.supplier_email,
      website: row.supplier_website,
    },
    recipient: {
      legalName: row.recipient_legal_name,
      tradeName: row.recipient_trade_name,
      gstin: row.recipient_gstin,
      addressLine1: row.recipient_address_line1,
      addressLine2: row.recipient_address_line2,
      city: row.recipient_city,
      pincode: row.recipient_pincode,
      stateCode: row.recipient_state_code,
      stateName: row.recipient_state_name,
      isSez: row.recipient_is_sez,
    },
    placeOfSupply: { code: row.place_of_supply_code, name: row.place_of_supply_name },
    supplyType: row.supply_type,
    purpose: row.purpose,
    description: row.description,
    sac: row.sac,
    taxablePaise: row.taxable_paise,
    rateBps: row.rate_bps,
    cgstPaise: row.cgst_paise,
    sgstPaise: row.sgst_paise,
    igstPaise: row.igst_paise,
    totalPaise: row.total_paise,
  };
}

/** The bank account an invoice's copy keeps: all of it (the branch may be missing) or none. */
function bankDetails(row: z.infer<typeof invoiceRow>): BankDetails | null {
  const accountName = row.supplier_bank_account_name;
  const bankName = row.supplier_bank_name;
  const accountNumber = row.supplier_bank_account_number;
  const ifsc = row.supplier_bank_ifsc;
  if (!accountName || !bankName || !accountNumber || !ifsc) return null;
  return { accountName, bankName, branch: row.supplier_bank_branch, accountNumber, ifsc };
}

/** An invoice's copy, as public.tax_invoices keeps it (TAX_INVOICE_PDF_COLUMNS). */
export function parseInvoiceSnapshot(data: unknown): InvoiceSnapshot {
  const row = invoiceRow.parse(data);
  return {
    kind: 'invoice',
    number: row.number,
    ...common(row),
    bank: bankDetails(row),
    grossPaise: row.gross_paise,
    discountPaise: row.discount_paise,
    paymentSource: row.payment_source,
    paymentMode: row.payment_mode,
    razorpayPaymentId: row.razorpay_payment_id,
    paidAt: row.paid_at,
  };
}

/** A credit note's copy, as public.tax_credit_notes keeps it (TAX_CREDIT_NOTE_PDF_COLUMNS). */
export function parseCreditNoteSnapshot(data: unknown): CreditNoteSnapshot {
  const row = creditNoteRow.parse(data);
  return {
    kind: 'credit_note',
    number: row.number,
    ...common(row),
    invoiceNumber: row.invoice_number,
    invoiceIssueDate: row.invoice_issue_date,
    reason: row.reason,
    refund:
      row.refund_source && row.refunded_at
        ? {
            source: row.refund_source,
            razorpayRefundId: row.razorpay_refund_id,
            mode: row.refund_mode,
            refundedAt: row.refunded_at,
          }
        : null,
  };
}

/**
 * The file name a document downloads as: its number with the slashes as dashes, ASCII only, e.g.
 * MM-2026-27-00001.pdf; a copy that isn't the one the restaurant receives says so.
 */
export function taxDocumentFilename(
  number: string,
  variant: 'deliverable' | 'unsigned' = 'deliverable',
) {
  const base = number.replace(/\//g, '-').replace(/[^A-Za-z0-9-]/g, '');
  return `${base}${variant === 'unsigned' ? '-unsigned' : ''}.pdf`;
}
