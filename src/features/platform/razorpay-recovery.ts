import 'server-only';

import { z } from 'zod';

import { CREDIT_NOTE_HOLDS } from '@/features/invoices/credit-notes';
import {
  fetchInvoice,
  fetchPayment,
  fetchPaymentRefunds,
  fetchRefund,
  fetchSubscriptionDetail,
  findPaymentLinks,
  isNotFound,
  type InvoiceEntity,
  type PaymentEntity,
  type PaymentLinkDetail,
  type RazorpayConfig,
  type RefundEntity,
  type SubscriptionDetail,
} from '@/lib/razorpay/razorpay';

/**
 * Record from Razorpay (docs/DECISIONS.md SA-111): a payment, or a refund, the webhook missed,
 * read from Razorpay and turned into the event the webhook would have brought, which
 * platform_record_razorpay_payment or platform_record_razorpay_refund records through the
 * webhook's own path. The event carries what the router reads, dated at the payment's (or the
 * refund's) own time, and nothing of the payer.
 */

/** What Razorpay says of a payment that took money: captured, or refunded since. */
export const TAKEN_STATUSES: readonly string[] = ['captured', 'refunded'];

/**
 * Razorpay's charge to set up autopay is a few rupees, refunded at once; no plan charges ₹10 or
 * less. Neither Record from Razorpay nor the nightly check takes it for a payment.
 */
export const AUTH_CHARGE_MAX_PAISE = 1000;

export type RecoveryRefusalReason =
  | 'not_found'
  | 'not_captured'
  | 'auth_charge'
  | 'not_menumesh'
  | 'refund_not_found'
  | 'refund_not_processed'
  | 'auth_refund'
  | 'refund_not_menumesh';

export const RECOVERY_REFUSALS = {
  not_found:
    'Razorpay has no payment with that ID in MenuMesh’s account. Check the ID: it starts with pay_.',
  not_captured: (status: string) =>
    `Razorpay shows this payment as ${status}: no money was taken, so there is nothing to record.`,
  auth_charge:
    'This is Razorpay’s small charge to set up autopay, refunded at once: there is nothing to record.',
  not_menumesh:
    'This payment didn’t come through a MenuMesh autopay or payment link, so it isn’t recorded here.',
  refund_not_found:
    'Razorpay has no refund with that ID in MenuMesh’s account. Check the ID: it starts with rfnd_.',
  refund_not_processed: (status: string) =>
    status === 'failed'
      ? 'Razorpay shows this refund as failed: no money went back, so there is nothing to record.'
      : `Razorpay shows this refund as ${status}: record it once Razorpay has processed it.`,
  auth_refund:
    'This refunds Razorpay’s small charge to set up autopay: there is nothing to record.',
  refund_not_menumesh: 'This refund isn’t of a MenuMesh payment, so it isn’t recorded here.',
} as const;

/** Nothing to record: the reason, and what the team reads. */
export class RecoveryRefusal extends Error {
  constructor(
    readonly reason: RecoveryRefusalReason,
    message: string,
  ) {
    super(message);
    this.name = 'RecoveryRefusal';
  }
}

export type RecoveredEvent = {
  entity: 'event';
  event: 'subscription.charged' | 'payment_link.paid' | 'refund.processed';
  contains: string[];
  created_at: number;
  payload: Record<string, { entity: Record<string, unknown> }>;
};

/** The payment as a webhook carries it: what it paid for, how much, how and when. */
function paymentPart(payment: PaymentEntity) {
  return {
    id: payment.id,
    entity: 'payment',
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    captured: payment.captured ?? null,
    order_id: payment.order_id ?? null,
    invoice_id: payment.invoice_id ?? null,
    method: payment.method ?? null,
    amount_refunded: payment.amount_refunded ?? null,
    created_at: payment.created_at,
  };
}

/** The notes' text values: MenuMesh writes the restaurant, and what was bought, there. */
function textNotes(notes: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(notes).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/**
 * subscription.charged for an autopay charge: the subscription as Razorpay has it now, with the
 * status a successful charge has (what changed since comes with Sync from Razorpay), the cycle
 * this charge paid for (its invoice's billing start and end), and the charges made so far.
 */
export function subscriptionChargedEvent(
  payment: PaymentEntity,
  invoice: InvoiceEntity,
  subscription: SubscriptionDetail,
): RecoveredEvent {
  return {
    entity: 'event',
    event: 'subscription.charged',
    contains: ['subscription', 'payment'],
    created_at: payment.created_at,
    payload: {
      subscription: {
        entity: {
          id: subscription.id,
          entity: 'subscription',
          plan_id: subscription.plan_id ?? null,
          customer_id: subscription.customer_id ?? null,
          status: 'active',
          current_start: invoice.billing_start ?? null,
          current_end: invoice.billing_end ?? null,
          paid_count: subscription.paid_count ?? null,
          notes: textNotes(subscription.notes),
        },
      },
      payment: { entity: paymentPart(payment) },
    },
  };
}

/** payment_link.paid for a payment through a link: the link with its notes, and the payment. */
export function paymentLinkPaidEvent(
  payment: PaymentEntity,
  link: PaymentLinkDetail,
): RecoveredEvent {
  return {
    entity: 'event',
    event: 'payment_link.paid',
    contains: ['payment_link', 'payment'],
    created_at: payment.created_at,
    payload: {
      payment_link: {
        entity: {
          id: link.id,
          entity: 'payment_link',
          amount: link.amount,
          amount_paid: link.amount_paid ?? null,
          status: link.status,
          order_id: link.order_id ?? null,
          notes: textNotes(link.notes),
        },
      },
      payment: { entity: paymentPart(payment) },
    },
  };
}

/** The link the payment went through: one whose payments name it, or with its order. */
function linkOf(payment: PaymentEntity, links: PaymentLinkDetail[]): PaymentLinkDetail | null {
  return (
    links.find(
      (link) =>
        (link.payments ?? []).some((made) => made.payment_id === payment.id) ||
        (!!payment.order_id && link.order_id === payment.order_id),
    ) ?? null
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A link MenuMesh sent: its notes name the restaurant and what it is for. One made in the
 * Dashboard, or by another product on the account, has neither.
 */
function isMenuMeshLink(link: PaymentLinkDetail): boolean {
  const { restaurant_id: restaurant, purpose } = link.notes;
  return (
    typeof restaurant === 'string' &&
    UUID.test(restaurant) &&
    (purpose === 'subscription' || purpose === 'setup_fee')
  );
}

/**
 * Reads a payment from Razorpay, with its invoice and subscription or its payment link, and builds
 * its event. Throws RecoveryRefusal when there is nothing to record here, and RazorpayError when
 * Razorpay can't be asked. The database decides whose it is and whether it is recorded already.
 */
export async function loadRecoveredEvent(
  config: RazorpayConfig,
  paymentId: string,
): Promise<{ event: RecoveredEvent; payment: PaymentEntity }> {
  let payment: PaymentEntity;
  try {
    payment = await fetchPayment(config, paymentId);
  } catch (error) {
    if (isNotFound(error)) throw new RecoveryRefusal('not_found', RECOVERY_REFUSALS.not_found);
    throw error;
  }
  if (!TAKEN_STATUSES.includes(payment.status)) {
    throw new RecoveryRefusal('not_captured', RECOVERY_REFUSALS.not_captured(payment.status));
  }
  const notMenuMesh = new RecoveryRefusal('not_menumesh', RECOVERY_REFUSALS.not_menumesh);
  const authCharge = new RecoveryRefusal('auth_charge', RECOVERY_REFUSALS.auth_charge);
  // MenuMesh charges in rupees only.
  if (payment.currency !== 'INR') throw notMenuMesh;

  if (payment.invoice_id) {
    const invoice = await fetchInvoice(config, payment.invoice_id);
    // An invoice of Razorpay's own Invoices, not a subscription's cycle.
    if (!invoice.subscription_id) throw notMenuMesh;
    if (payment.amount <= AUTH_CHARGE_MAX_PAISE) throw authCharge;
    const subscription = await fetchSubscriptionDetail(config, invoice.subscription_id);
    return { event: subscriptionChargedEvent(payment, invoice, subscription), payment };
  }
  const link = linkOf(payment, await findPaymentLinks(config, payment.id));
  // A link may ask for a rupee; a few rupees through no link is the autopay set-up charge.
  if (!link) throw payment.amount <= AUTH_CHARGE_MAX_PAISE ? authCharge : notMenuMesh;
  if (!isMenuMeshLink(link)) throw notMenuMesh;
  return { event: paymentLinkPaidEvent(payment, link), payment };
}

// ─── Refunds ────────────────────────────────────────────────────────────────
/** refund.processed for a refund: the refund, and its payment as a webhook carries it. */
export function refundProcessedEvent(refund: RefundEntity, payment: PaymentEntity): RecoveredEvent {
  return {
    entity: 'event',
    event: 'refund.processed',
    contains: ['refund', 'payment'],
    created_at: refund.created_at,
    payload: {
      refund: {
        entity: {
          id: refund.id,
          entity: 'refund',
          amount: refund.amount,
          currency: refund.currency,
          payment_id: refund.payment_id,
          status: refund.status,
          created_at: refund.created_at,
        },
      },
      payment: { entity: paymentPart(payment) },
    },
  };
}

/**
 * Reads a refund from Razorpay, with its payment, and builds its refund.processed event. Throws
 * RecoveryRefusal when there is nothing to record (not processed, not in rupees, the autopay
 * set-up charge's), and RazorpayError when Razorpay can't be asked. The database decides whether
 * its payment is recorded and the refund isn't.
 */
export async function loadRecoveredRefund(
  config: RazorpayConfig,
  refundId: string,
): Promise<{ event: RecoveredEvent; refund: RefundEntity }> {
  let refund: RefundEntity;
  try {
    refund = await fetchRefund(config, refundId);
  } catch (error) {
    if (isNotFound(error)) {
      throw new RecoveryRefusal('refund_not_found', RECOVERY_REFUSALS.refund_not_found);
    }
    throw error;
  }
  if (refund.status !== 'processed') {
    throw new RecoveryRefusal(
      'refund_not_processed',
      RECOVERY_REFUSALS.refund_not_processed(refund.status),
    );
  }
  if (refund.currency !== 'INR') {
    throw new RecoveryRefusal('refund_not_menumesh', RECOVERY_REFUSALS.refund_not_menumesh);
  }
  const payment = await fetchPayment(config, refund.payment_id);
  // The charge that sets up autopay is refunded at once and never recorded as a payment.
  if (payment.invoice_id && payment.amount <= AUTH_CHARGE_MAX_PAISE) {
    throw new RecoveryRefusal('auth_refund', RECOVERY_REFUSALS.auth_refund);
  }
  return { event: refundProcessedEvent(refund, payment), refund };
}

/** A refund Razorpay processed that no event brought, for the team to record. */
export type RefundToRecord = { id: string; amountPaise: number; refundedAt: number | null };

const REFUND_ID = /^rfnd_[A-Za-z0-9]{1,40}$/;

/** The refunds Razorpay processed of a payment. */
export async function processedRefunds(
  config: RazorpayConfig,
  paymentId: string,
): Promise<RefundToRecord[]> {
  const refunds = await fetchPaymentRefunds(config, paymentId);
  return refunds
    .filter((refund) => refund.status === 'processed' && REFUND_ID.test(refund.id))
    .filter((refund) => refund.amount > 0)
    .map((refund) => ({
      id: refund.id,
      amountPaise: refund.amount,
      refundedAt: refund.created_at ?? null,
    }));
}

// ─── What the database says back ────────────────────────────────────────────
const recoveredSchema = z.object({
  // applied; stale (older than what the subscription knows: money recorded, nothing else changed);
  // not_current (for an autopay that isn't the restaurant's now: money recorded).
  result: z.string(),
  payment_id: z.uuid(),
  restaurant_id: z.uuid(),
  amount_paise: z.number(),
  paid_at: z.string().nullable(),
  before_tax_invoices: z.boolean(),
  // Issued; none (money taken before tax invoices began: invoiced by hand); or waiting.
  invoice: z.enum(['issued', 'pending', 'none']),
  invoice_number: z.string().nullable(),
  // Refunds Razorpay reported before the payment was recorded, now linked to it.
  refunded_paise: z.number(),
});

export type RecordedFromRazorpay = {
  result: string;
  paymentId: string;
  restaurantId: string;
  amountPaise: number;
  paidAt: string | null;
  beforeTaxInvoices: boolean;
  invoice: 'issued' | 'pending' | 'none';
  invoiceNumber: string | null;
  refundedPaise: number;
  /** What Razorpay says it refunded: more than refundedPaise means refunds aren't recorded yet. */
  razorpayRefundedPaise: number;
  /**
   * For a charge of the autopay running now, whether what Razorpay says of it now was saved after
   * (a cancel scheduled since stays scheduled; false: Sync from Razorpay). Null when none was due.
   */
  synced: boolean | null;
  /**
   * Refunds Razorpay processed of it that aren't recorded (their events never came), for Record
   * refund from Razorpay. Null when Razorpay couldn't be asked.
   */
  refundsToRecord: RefundToRecord[] | null;
};

/** What the database says back; the action adds the sync and the refunds to record. */
export function parseRecordedFromRazorpay(
  data: unknown,
  payment: Pick<PaymentEntity, 'amount_refunded'>,
): Omit<RecordedFromRazorpay, 'synced' | 'refundsToRecord'> {
  const row = recoveredSchema.parse(data);
  return {
    result: row.result,
    paymentId: row.payment_id,
    restaurantId: row.restaurant_id,
    amountPaise: row.amount_paise,
    paidAt: row.paid_at,
    beforeTaxInvoices: row.before_tax_invoices,
    invoice: row.invoice,
    invoiceNumber: row.invoice_number,
    refundedPaise: row.refunded_paise,
    razorpayRefundedPaise: payment.amount_refunded ?? 0,
  };
}

const recoveredRefundSchema = z
  .object({
    // applied: matched to its payment, its credit note tried.
    result: z.string(),
    refund_id: z.uuid(),
    payment_id: z.uuid(),
    restaurant_id: z.uuid(),
    amount_paise: z.number(),
    refunded_at: z.string(),
    credit_note_id: z.uuid().nullable(),
    credit_note_number: z.string().nullable(),
    // Issued; waiting (an error, or the invoice not issued yet); or held on purpose (hold says why).
    credit_note: z.enum(['issued', 'pending', 'held']),
    hold: z.enum(CREDIT_NOTE_HOLDS).nullable(),
  })
  .transform((row) => ({
    result: row.result,
    refundId: row.refund_id,
    paymentId: row.payment_id,
    restaurantId: row.restaurant_id,
    amountPaise: row.amount_paise,
    refundedAt: row.refunded_at,
    creditNoteId: row.credit_note_id,
    creditNoteNumber: row.credit_note_number,
    creditNote: row.credit_note,
    hold: row.hold,
  }));
export type RefundRecordedFromRazorpay = z.output<typeof recoveredRefundSchema>;

export function parseRefundRecordedFromRazorpay(data: unknown): RefundRecordedFromRazorpay {
  return recoveredRefundSchema.parse(data);
}
