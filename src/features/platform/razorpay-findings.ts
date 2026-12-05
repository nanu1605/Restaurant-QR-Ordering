import { z } from 'zod';

import { CREDIT_NOTE_HOLD_LABELS } from '@/features/invoices/credit-notes';
import { firstParam, type SearchParams } from '@/lib/date-range';
import { formatINR } from '@/lib/money';

import {
  formatDate,
  RAZORPAY_FINDING_KINDS,
  UNRECORDED_PAYMENT_KINDS,
  type RazorpayFindingKind,
  type UnrecordedPaymentKind,
} from './platform';
import type { RecordedFromRazorpay, RefundRecordedFromRazorpay } from './razorpay-recovery';

/**
 * The Razorpay check page in the Money group (docs/DECISIONS.md SA-111): what the nightly check
 * and Razorpay's charge counts found that nobody has recorded or dismissed
 * (public.platform_list_razorpay_findings), and the words for what Record from Razorpay and Record
 * refund from Razorpay did. Recording and dismissing are the existing actions'.
 */

export const FINDINGS_PATH = '/super/money/razorpay';

/** Each list's name on the page. */
export const FINDING_LIST_LABELS: Record<RazorpayFindingKind, string> = {
  unrecorded_payment: 'Payments not recorded',
  unrecorded_refund: 'Refunds not recorded',
  unmatched_refund: 'Refunds matching no payment',
  paid_count_gap: 'Autopay charges not recorded',
};

/** What an empty list says. */
export const FINDING_LIST_EMPTY: Record<RazorpayFindingKind, string> = {
  unrecorded_payment: 'No payments to record',
  unrecorded_refund: 'No refunds to record',
  unmatched_refund: 'Every refund matches a payment',
  paid_count_gap: 'No autopay charges to record',
};

/** What each list holds, and what to do with it. */
export const FINDING_LIST_HELP: Record<RazorpayFindingKind, string> = {
  unrecorded_payment:
    'Payments Razorpay took that the nightly check found and nobody recorded: their webhooks never came. Record each from Razorpay, with its tax invoice; dismiss one only if its money was recorded another way.',
  unrecorded_refund:
    'Refunds Razorpay made of recorded payments that nobody recorded. Record each from Razorpay, with its credit note; dismiss one only if it was recorded another way.',
  unmatched_refund:
    'Refunds Razorpay reported whose payment MenuMesh hasn’t recorded. Record the payment from Razorpay and the refund follows it; dismiss a refund that isn’t MenuMesh’s, such as that of the small charge that sets up autopay.',
  paid_count_gap:
    'Autopays for which Razorpay counts more charges than MenuMesh has recorded. Find the missing charge in the Razorpay Dashboard and record it by its payment ID above; dismiss the gap only if those charges were recorded another way.',
};

/** Recording from Razorpay, and Record refund, refuse without the keys (the actions' words). */
export const NO_RAZORPAY = 'Add the Razorpay keys to the environment first.';

export type FindingFilters = { kind: RazorpayFindingKind; page: number };

export function readFindingFilters(params: SearchParams): FindingFilters {
  const kind = firstParam(params, 'kind');
  const page = Number(firstParam(params, 'page'));
  return {
    kind: RAZORPAY_FINDING_KINDS.includes(kind as RazorpayFindingKind)
      ? (kind as RazorpayFindingKind)
      : 'unrecorded_payment',
    page: Number.isInteger(page) && page >= 1 && page <= 10000 ? page : 1,
  };
}

const findingSchema = z
  .object({
    kind: z.enum(RAZORPAY_FINDING_KINDS),
    razorpay_id: z.string().min(1),
    restaurant_id: z.uuid().nullable(),
    restaurant_name: z.string().nullable(),
    restaurant_slug: z.string().nullable(),
    flag_kind: z.enum(UNRECORDED_PAYMENT_KINDS).nullable(),
    razorpay_subscription_id: z.string().nullable(),
    razorpay_invoice_id: z.string().nullable(),
    razorpay_payment_link_id: z.string().nullable(),
    razorpay_payment_id: z.string().nullable(),
    amount_paise: z.number().int().nullable(),
    at: z.string().nullable(),
    found_at: z.string().nullable(),
    paid_count: z.number().int().nullable(),
    recorded: z.number().int().nullable(),
  })
  .transform((row) => ({
    kind: row.kind,
    razorpayId: row.razorpay_id,
    restaurant:
      row.restaurant_id && row.restaurant_name
        ? { id: row.restaurant_id, name: row.restaurant_name, slug: row.restaurant_slug }
        : null,
    flagKind: row.flag_kind as UnrecordedPaymentKind | null,
    razorpaySubscriptionId: row.razorpay_subscription_id,
    razorpayInvoiceId: row.razorpay_invoice_id,
    razorpayPaymentLinkId: row.razorpay_payment_link_id,
    razorpayPaymentId: row.razorpay_payment_id,
    amountPaise: row.amount_paise,
    at: row.at,
    foundAt: row.found_at,
    paidCount: row.paid_count,
    recorded: row.recorded,
  }));
export type Finding = z.output<typeof findingSchema>;

const count = z.number().int().min(0);
const findingsSchema = z.object({
  kind: z.enum(RAZORPAY_FINDING_KINDS),
  page: z.number().int().min(1),
  page_size: z.number().int().min(1),
  total: count,
  counts: z.object({
    unrecorded_payment: count,
    unrecorded_refund: count,
    unmatched_refund: count,
    paid_count_gap: count,
  }),
  rows: z.array(findingSchema),
});

export type Findings = {
  kind: RazorpayFindingKind;
  page: number;
  pageSize: number;
  total: number;
  counts: Record<RazorpayFindingKind, number>;
  rows: Finding[];
};

/** public.platform_list_razorpay_findings' answer. */
export function parseFindings(data: unknown): Findings {
  const parsed = findingsSchema.parse(data);
  return {
    kind: parsed.kind,
    page: parsed.page,
    pageSize: parsed.page_size,
    total: parsed.total,
    counts: parsed.counts,
    rows: parsed.rows,
  };
}

// ─── What recording did, in words ────────────────────────────────────────────

const RESULT_WORDS: Record<string, string> = {
  applied: 'The restaurant’s subscription follows it, as if the webhook had come.',
  stale:
    'MenuMesh already knew of a later change to this autopay, so its state stays as it is: the money and the period it paid for are recorded.',
  not_current:
    'It was a charge of an autopay the restaurant has since left, so its subscription stays as it is: the money is recorded.',
};

/** What Record from Razorpay recorded, a sentence each (the refunds to record are listed apart). */
export function recordedPaymentLines(result: RecordedFromRazorpay): string[] {
  const paid = result.paidAt ? `, paid ${formatDate(result.paidAt)}` : '';
  const lines = [`Recorded ${formatINR(result.amountPaise)}${paid}.`];
  if (Object.hasOwn(RESULT_WORDS, result.result)) lines.push(RESULT_WORDS[result.result]!);
  if (result.invoice === 'issued' && result.invoiceNumber) {
    lines.push(`Tax invoice ${result.invoiceNumber} issued.`);
  } else if (result.invoice === 'none') {
    lines.push(
      'No MM tax invoice: the money came before GST invoices began, so it was invoiced by hand (MMH series).',
    );
  } else {
    lines.push(
      'Its tax invoice isn’t issued yet: it is tried again by itself (see Pending and held).',
    );
  }
  if (result.synced === true) lines.push('What Razorpay says of the autopay now is saved too.');
  if (result.synced === false) {
    lines.push(
      'What Razorpay says of the autopay now couldn’t be saved: use Sync from Razorpay on the restaurant’s page.',
    );
  }
  if (result.refundedPaise > 0) {
    lines.push(
      `Refunds Razorpay reported before it was recorded (${formatINR(result.refundedPaise)}) are now matched to it, with their credit notes.`,
    );
  }
  if (result.refundsToRecord === null) {
    lines.push(
      'Razorpay couldn’t be asked about its refunds: check them in the Razorpay Dashboard, and record any by its refund ID.',
    );
  }
  return lines;
}

/** What Record refund from Razorpay recorded, and what became of its credit note. */
export function recordedRefundLine(result: RefundRecordedFromRazorpay): string {
  const recorded = `Recorded the refund of ${formatINR(result.amountPaise)}, made ${formatDate(result.refundedAt)}.`;
  if (result.creditNote === 'issued' && result.creditNoteNumber) {
    return `${recorded} Credit note ${result.creditNoteNumber} issued.`;
  }
  if (result.creditNote === 'held' && result.hold) {
    return `${recorded} No credit note: ${CREDIT_NOTE_HOLD_LABELS[result.hold]}`;
  }
  return `${recorded} Its credit note isn’t issued yet: it is tried again by itself.`;
}
