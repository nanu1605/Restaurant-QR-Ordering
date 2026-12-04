import { z } from 'zod';

import { parsePriceInput } from '@/features/menu/schemas';
import { MANUAL_MODES, todayInIndia } from '@/features/platform/platform';
import { receivedOnMessage } from '@/features/platform/schemas';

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
    // The day it went back ('YYYY-MM-DD', India): today when left out. The database also refuses
    // a day before the money came in.
    refundedOn: z.string().optional(),
    reason: reasonText,
    // One per form opened, so a refund sent twice is recorded once.
    clientRequestId: z.uuid(),
  })
  .superRefine((value, ctx) => {
    const problem = value.refundedOn && receivedOnMessage(value.refundedOn);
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
