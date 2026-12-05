import { z } from 'zod';

import { parsePriceInput } from '@/features/menu/schemas';
import { MANUAL_MODES, todayInIndia } from '@/features/platform/platform';
import { receivedOnMessage } from '@/features/platform/schemas';

import { taxSplit, type TaxSplit } from './tax';

/**
 * Refunds and credit notes (docs/DECISIONS.md SA-110). Every refund of a payment to MenuMesh gets
 * a credit note against the payment's tax invoice: those Razorpay reports (refund.processed) at
 * once, or when their payment is recorded if they came first; those the team records by hand, for
 * a payment recorded by hand, as they are recorded. The team can also correct an invoice and issue
 * it again, or credit in full one issued in error. The database issues them all and applies the
 * rules (public.platform_record_refund, platform_reissue_tax_invoice and
 * platform_credit_tax_invoice_in_error); these are the forms' rules and the results' shapes.
 */

export const CREDIT_NOTE_REASONS = ['refund', 'reissue', 'invoice_error'] as const;
export type CreditNoteReason = (typeof CREDIT_NOTE_REASONS)[number];
export const CREDIT_NOTE_REASON_LABELS: Record<CreditNoteReason, string> = {
  refund: 'Refund',
  reissue: 'Corrected and reissued',
  invoice_error: 'Issued in error',
};

/**
 * Why a refund's credit note is held back on purpose, for the team and the CA: its payment had no
 * MM invoice (money from before GST invoices began), its invoice is credited in full already, or
 * the time for credit notes against it has passed.
 */
export const CREDIT_NOTE_HOLDS = ['no_tax_invoice', 'fully_credited', 'time_limit'] as const;
export type CreditNoteHold = (typeof CREDIT_NOTE_HOLDS)[number];
export const CREDIT_NOTE_HOLD_LABELS: Record<CreditNoteHold, string> = {
  no_tax_invoice:
    'Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
  fully_credited: 'Its invoice is credited in full already.',
  time_limit: 'Past 30 November after the invoice’s financial year. Ask the CA.',
};

/**
 * The last day a credit note may be issued against an invoice of a financial year: 30 November
 * after the year ends (CGST Act s.34(2)), as 'YYYY-MM-DD' in India. '2026-27' → '2027-11-30'. The
 * database's private.credit_note_last_day is the same.
 */
export function creditNoteLastDay(financialYear: string): string {
  if (!/^[0-9]{4}-[0-9]{2}$/.test(financialYear)) {
    throw new RangeError(`Not a financial year: ${financialYear}`);
  }
  return `${Number(financialYear.slice(0, 4)) + 1}-11-30`;
}

/** Whether that day has passed at an instant, in India: no credit note against the invoice then. */
export function creditNoteTimeLimitPassed(financialYear: string, at: Date = new Date()): boolean {
  return todayInIndia(at) > creditNoteLastDay(financialYear);
}

// ─── What a credit note will credit, before it is issued (the forms' previews) ──

/** An invoice as the previews need it: its own parts and what its credit notes credit so far. */
export type CreditableInvoice = {
  financialYear: string;
  totalPaise: number;
  supplyType: 'intra' | 'inter';
  parts: TaxSplit;
  creditedPaise: number;
  creditedParts: TaxSplit;
};

function minus(a: TaxSplit, b: TaxSplit): TaxSplit {
  return {
    taxablePaise: a.taxablePaise - b.taxablePaise,
    cgstPaise: a.cgstPaise - b.cgstPaise,
    sgstPaise: a.sgstPaise - b.sgstPaise,
    igstPaise: a.igstPaise - b.igstPaise,
  };
}

export type RefundCreditNotePreview =
  | { kind: 'issued'; split: TaxSplit }
  /** Held back on purpose, for the team and the CA. */
  | { kind: 'held'; hold: CreditNoteHold }
  /** The payment's invoice isn't issued yet: the credit note follows it. */
  | { kind: 'waits' };

/**
 * The credit note a refund of a payment gets, as private.issue_credit_note decides it on `today`
 * (India): none for money from before GST invoices began, none yet while the invoice waits, none
 * past 30 November after the invoice's year or beyond what the invoice has left to credit; else
 * the split of everything credited with this refund less the parts credited before it.
 */
export function refundCreditNotePreview({
  invoice,
  beforeTaxInvoices,
  refundPaise,
  today,
}: {
  invoice: CreditableInvoice | null;
  beforeTaxInvoices: boolean;
  refundPaise: number;
  today: string;
}): RefundCreditNotePreview {
  if (beforeTaxInvoices) return { kind: 'held', hold: 'no_tax_invoice' };
  if (!invoice) return { kind: 'waits' };
  if (today > creditNoteLastDay(invoice.financialYear)) return { kind: 'held', hold: 'time_limit' };
  if (invoice.creditedPaise + refundPaise > invoice.totalPaise) {
    return { kind: 'held', hold: 'fully_credited' };
  }
  const after = taxSplit(invoice.creditedPaise + refundPaise, invoice.supplyType === 'intra');
  return { kind: 'issued', split: minus(after, invoice.creditedParts) };
}

/**
 * What crediting an invoice as issued in error credits: every part its credit notes haven't
 * (public.platform_credit_tax_invoice_in_error). Correcting and reissuing one credits all its parts,
 * as it may only be reissued while nothing is credited.
 */
export function remainingParts(invoice: CreditableInvoice): TaxSplit {
  return minus(invoice.parts, invoice.creditedParts);
}

const reasonText = z
  .string()
  .trim()
  .min(1, 'Say why, for the audit log.')
  .max(500, 'Use 500 characters or fewer.');

/**
 * Money given back by hand for a payment recorded by hand. A payment made through Razorpay is
 * refunded in the Razorpay Dashboard instead; its refund comes as an event.
 */
export const refundSchema = z
  .object({
    amount: z
      .string()
      .trim()
      .refine(
        (text) => (parsePriceInput(text) ?? 0) > 0,
        'Enter the amount refunded in rupees, e.g. 300.',
      ),
    mode: z.enum(MANUAL_MODES, { message: 'Choose how the money went back.' }),
    // The day it went back ('YYYY-MM-DD', India): today when left out; given, it must be a day (a
    // field emptied by hand is asked for, not taken as today). The database also refuses a day
    // before the money came in.
    refundedOn: z.string().optional(),
    reason: reasonText,
    // One per form opened, so a refund sent twice is recorded once.
    clientRequestId: z.uuid(),
  })
  .superRefine((value, ctx) => {
    const problem = value.refundedOn !== undefined && receivedOnMessage(value.refundedOn);
    if (problem) ctx.addIssue({ code: 'custom', path: ['refundedOn'], message: problem });
  });
export type RefundInput = z.input<typeof refundSchema>;

/** What platform_record_refund takes. */
export function refundPatch(input: z.output<typeof refundSchema>) {
  return {
    amount_paise: parsePriceInput(input.amount),
    mode: input.mode,
    refunded_on: input.refundedOn || null,
    reason: input.reason,
    client_request_id: input.clientRequestId,
  };
}

/** Correcting and reissuing an invoice, or crediting one issued in error: why, and the request. */
export const invoiceCorrectionSchema = z.object({
  reason: reasonText,
  clientRequestId: z.uuid(),
});
export type InvoiceCorrectionInput = z.input<typeof invoiceCorrectionSchema>;

/** What platform_reissue_tax_invoice and platform_credit_tax_invoice_in_error take. */
export function invoiceCorrectionPatch(input: z.output<typeof invoiceCorrectionSchema>) {
  return { reason: input.reason, client_request_id: input.clientRequestId };
}

// ─── What the database says back ────────────────────────────────────────────
const refundRecordedSchema = z
  .object({
    refund_id: z.uuid(),
    credit_note_id: z.uuid().nullable(),
    credit_note_number: z.string().nullable(),
    credit_note: z.enum(['issued', 'pending', 'held']),
    hold: z.enum(CREDIT_NOTE_HOLDS).nullable(),
  })
  .transform((row) => ({
    refundId: row.refund_id,
    creditNoteId: row.credit_note_id,
    creditNoteNumber: row.credit_note_number,
    // Issued; waiting (an error, or its invoice not issued yet: tried again); or held on purpose.
    creditNote: row.credit_note,
    hold: row.hold,
  }));
export type RefundRecorded = z.output<typeof refundRecordedSchema>;

const invoiceReissuedSchema = z
  .object({
    credit_note_id: z.uuid(),
    credit_note_number: z.string(),
    invoice_id: z.uuid(),
    invoice_number: z.string(),
  })
  .transform((row) => ({
    creditNoteId: row.credit_note_id,
    creditNoteNumber: row.credit_note_number,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
  }));
export type InvoiceReissued = z.output<typeof invoiceReissuedSchema>;

const creditNoteIssuedSchema = z
  .object({ credit_note_id: z.uuid(), credit_note_number: z.string() })
  .transform((row) => ({
    creditNoteId: row.credit_note_id,
    creditNoteNumber: row.credit_note_number,
  }));
export type CreditNoteIssued = z.output<typeof creditNoteIssuedSchema>;

export function parseRefundRecorded(data: unknown): RefundRecorded {
  return refundRecordedSchema.parse(data);
}

export function parseInvoiceReissued(data: unknown): InvoiceReissued {
  return invoiceReissuedSchema.parse(data);
}

export function parseCreditNoteIssued(data: unknown): CreditNoteIssued {
  return creditNoteIssuedSchema.parse(data);
}
