import { z } from 'zod';

import {
  MANUAL_MODE_LABELS,
  MANUAL_MODES,
  PAYMENT_METHOD_LABELS,
} from '@/features/platform/platform';
import { firstParam, type SearchParams } from '@/lib/date-range';

import { CREDIT_NOTE_HOLD_LABELS, CREDIT_NOTE_HOLDS, type CreditNoteHold } from './credit-notes';
import { pendingIssueText } from './restaurant-documents';

/**
 * The Pending and held page in the Money group (docs/DECISIONS.md SA-101, SA-110): what is owed a
 * tax document and hasn't one (public.platform_list_pending_tax_documents). Read-only: the tax
 * documents job tries invoices and credit notes again by itself, a credit note held on purpose is
 * the CA's to decide, and a document nothing will try again is the developer's.
 */

export const PENDING_LISTS = ['invoices', 'credit_notes', 'held', 'refunds'] as const;
export type PendingList = (typeof PENDING_LISTS)[number];

export const PENDING_LIST_LABELS: Record<PendingList, string> = {
  invoices: 'Invoices not issued',
  credit_notes: 'Credit notes waiting',
  held: 'Credit notes held',
  refunds: 'Refunds with no credit note',
};

/** What each list holds, and who acts on it. */
export const PENDING_LIST_HELP: Record<PendingList, string> = {
  invoices:
    'Payments whose tax invoice isn’t issued. The tax documents job tries each again by itself; one with no try queued needs the developer.',
  credit_notes:
    'Refunds whose credit note isn’t issued yet: an error, or the payment’s invoice not issued yet. Each is tried again by itself.',
  held: 'Refunds whose credit note is held on purpose. Nothing tries them again: ask the CA how to adjust each.',
  refunds:
    'Refunds of a recorded payment with neither a credit note nor a try queued. This shouldn’t happen: ask the developer.',
};

export const PENDING_PATH = '/super/money/pending';

export type PendingFilters = { list: PendingList; page: number };

export function readPendingFilters(params: SearchParams): PendingFilters {
  const list = firstParam(params, 'list');
  const page = Number(firstParam(params, 'page'));
  return {
    list: PENDING_LISTS.includes(list as PendingList) ? (list as PendingList) : 'invoices',
    page: Number.isInteger(page) && page >= 1 && page <= 10000 ? page : 1,
  };
}

const sources = z.enum(['razorpay', 'payment_link', 'manual']);
const rowSchema = z
  .object({
    pending_id: z.uuid().nullable(),
    payment_id: z.uuid(),
    refund_id: z.uuid().nullable(),
    restaurant_id: z.uuid(),
    restaurant_name: z.string(),
    restaurant_slug: z.string(),
    payment: z.object({
      amount_paise: z.number().int(),
      source: sources,
      manual_mode: z.enum(MANUAL_MODES).nullable(),
      razorpay_payment_id: z.string().nullable(),
      paid_at: z.string(),
    }),
    refund: z
      .object({
        amount_paise: z.number().int(),
        source: z.enum(['razorpay', 'manual']),
        manual_mode: z.enum(MANUAL_MODES).nullable(),
        razorpay_refund_id: z.string().nullable(),
        refunded_at: z.string(),
      })
      .nullable(),
    invoice_number: z.string().nullable(),
    error: z.string().nullable(),
    hold: z.enum(CREDIT_NOTE_HOLDS).nullable(),
    attempts: z.number().int().nullable(),
    since: z.string(),
    last_attempt_at: z.string().nullable(),
    next_attempt_at: z.string().nullable(),
  })
  .transform((row) => ({
    pendingId: row.pending_id,
    paymentId: row.payment_id,
    refundId: row.refund_id,
    restaurant: { id: row.restaurant_id, name: row.restaurant_name, slug: row.restaurant_slug },
    payment: {
      amountPaise: row.payment.amount_paise,
      source: row.payment.source,
      manualMode: row.payment.manual_mode,
      razorpayPaymentId: row.payment.razorpay_payment_id,
      paidAt: row.payment.paid_at,
    },
    refund: row.refund && {
      amountPaise: row.refund.amount_paise,
      source: row.refund.source,
      manualMode: row.refund.manual_mode,
      razorpayRefundId: row.refund.razorpay_refund_id,
      refundedAt: row.refund.refunded_at,
    },
    invoiceNumber: row.invoice_number,
    error: row.error,
    hold: row.hold,
    attempts: row.attempts,
    since: row.since,
    lastAttemptAt: row.last_attempt_at,
    nextAttemptAt: row.next_attempt_at,
  }));
export type PendingRow = z.output<typeof rowSchema>;

const count = z.number().int().min(0);
const listSchema = z.object({
  list: z.enum(PENDING_LISTS),
  page: z.number().int().min(1),
  page_size: z.number().int().min(1),
  total: count,
  counts: z.object({ invoices: count, credit_notes: count, held: count, refunds: count }),
  rows: z.array(rowSchema),
});

export type PendingDocuments = {
  list: PendingList;
  page: number;
  pageSize: number;
  total: number;
  counts: Record<PendingList, number>;
  rows: PendingRow[];
};

/** public.platform_list_pending_tax_documents' answer. */
export function parsePendingDocuments(data: unknown): PendingDocuments {
  const parsed = listSchema.parse(data);
  return {
    list: parsed.list,
    page: parsed.page,
    pageSize: parsed.page_size,
    total: parsed.total,
    counts: parsed.counts,
    rows: parsed.rows,
  };
}

/**
 * Why a document waits, in words: the database's error worded as the app words its codes
 * (pendingIssueText), why a credit note is held, or that nothing will try it again.
 */
export function pendingReason(row: Pick<PendingRow, 'pendingId' | 'error' | 'hold'>): string {
  if (row.hold) return CREDIT_NOTE_HOLD_LABELS[row.hold as CreditNoteHold];
  if (!row.pendingId || !row.error) return 'Nothing will try it again: ask the developer.';
  return pendingIssueText(row.error);
}

/** How the money came: autopay, a payment link, or the mode it was recorded by hand with. */
export function paymentHow(payment: PendingRow['payment']): string {
  if (payment.source === 'razorpay') return PAYMENT_METHOD_LABELS.autopay;
  if (payment.source === 'payment_link') return PAYMENT_METHOD_LABELS.payment_link;
  return payment.manualMode ? MANUAL_MODE_LABELS[payment.manualMode] : 'Recorded by hand';
}

/** How the money went back: through Razorpay, or the mode it was recorded by hand with. */
export function refundHow(refund: NonNullable<PendingRow['refund']>): string {
  if (refund.source === 'razorpay') return 'Razorpay refund';
  return refund.manualMode ? MANUAL_MODE_LABELS[refund.manualMode] : 'Refunded by hand';
}
