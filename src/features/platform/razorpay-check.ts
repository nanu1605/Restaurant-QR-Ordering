import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { jobRun, type JobRun } from '@/lib/jobs';
import {
  fetchPaymentLink,
  isNotFound,
  listSubscriptionInvoices,
  listSubscriptions,
  type InvoiceEntity,
  type RazorpayConfig,
} from '@/lib/razorpay/razorpay';
import type { Database } from '@/types/database';

import { AUTH_CHARGE_MAX_PAISE, TAKEN_STATUSES } from './razorpay-recovery';

/**
 * The nightly Razorpay check (docs/DECISIONS.md SA-111): payments Razorpay took that MenuMesh
 * never recorded (a webhook Razorpay gave up on), flagged in razorpay_unrecorded_payments for the
 * team to record with Record from Razorpay. It only reads Razorpay and only flags.
 * - Autopay: the account's subscriptions, page by page. paid_count is only a first filter: one
 *   with no more charges than payments recorded is skipped; the others have their invoices read,
 *   and each paid invoice whose payment isn't recorded is flagged.
 * - Payment links: those the team sent in the last 45 days with no payment recorded; the payment
 *   of one paid since is flagged.
 * Razorpay's small charge to set up autopay, refunded at once, is never flagged. Page limits, a cap
 * on requests and a time budget bound it, requests go one at a time, and it logs one line.
 */

export const RAZORPAY_CHECK_LIMITS = {
  /** Razorpay's largest page. */
  pageSize: 100,
  subscriptionPages: 20,
  invoicePages: 5,
  linkDays: 45,
  links: 100,
  requests: 300,
  budgetMs: 120_000,
  requestTimeoutMs: 10_000,
  /** Flags sent to the database per call. */
  flagChunk: 1000,
};
export type RazorpayCheckLimits = typeof RAZORPAY_CHECK_LIMITS;

export type RazorpayCheckResult = {
  /** Subscriptions Razorpay listed. */
  subscriptions: number;
  /** Subscriptions whose invoices were read. */
  checked: number;
  /** Payment links read; and those Razorpay doesn't know. */
  links: number;
  missing: number;
  /** Paid invoices and link payments sent to be flagged (the database skips recorded ones). */
  found: number;
  /** New flags, and flags open after the run. */
  flagged: number;
  open: number;
  requests: number;
  /** Why it stopped before the end: the cap on requests, the time, or a page limit. */
  stopped: 'requests' | 'time' | 'pages' | null;
};

type Admin = SupabaseClient<Database>;

type Found = {
  razorpay_payment_id: string;
  kind: 'autopay' | 'payment_link';
  restaurant_id: string | null;
  razorpay_subscription_id: string | null;
  razorpay_invoice_id: string | null;
  razorpay_payment_link_id: string | null;
  amount_paise: number;
  paid_at: number | null;
};

const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,40}$/;

const linksSchema = z.array(z.object({ id: z.string(), restaurant_id: z.string().nullable() }));
const toCheckSchema = z.array(
  z.object({
    id: z.string(),
    restaurant_id: z.string(),
    paid_count: z.number(),
    recorded: z.number(),
  }),
);
const flaggedSchema = z.object({ flagged: z.number(), open: z.number() });

/** How many requests may still go, and why the run stopped. */
class Budget {
  requests = 0;
  stopped: RazorpayCheckResult['stopped'] = null;

  constructor(
    private readonly max: number,
    private readonly run: JobRun,
  ) {}

  /** Whether one more request may go: not once the cap or the time is reached. */
  take(): boolean {
    if (this.spent()) return false;
    if (this.run.stopping()) this.stopped = 'time';
    else if (this.requests >= this.max) this.stopped = 'requests';
    else {
      this.requests += 1;
      return true;
    }
    return false;
  }

  spent(): boolean {
    return this.stopped === 'requests' || this.stopped === 'time';
  }

  /** A page limit was reached with more to read. */
  pageLimit(): void {
    this.stopped ??= 'pages';
  }
}

async function call<T>(
  what: string,
  schema: z.ZodType<T>,
  run: () => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T> {
  const { data, error } = await run();
  if (error) throw new Error(`Could not ${what}: ${error.message}`);
  return schema.parse(data);
}

/** A paid invoice of a subscription to check, as a flag, or null. */
function paidInvoice(
  invoice: InvoiceEntity,
  subscription: { id: string; restaurant_id: string },
): Found | null {
  const amount = invoice.amount_paid || invoice.amount;
  if (invoice.status !== 'paid' || !invoice.payment_id || !PAYMENT_ID.test(invoice.payment_id)) {
    return null;
  }
  if (amount <= AUTH_CHARGE_MAX_PAISE) return null;
  return {
    razorpay_payment_id: invoice.payment_id,
    kind: 'autopay',
    restaurant_id: subscription.restaurant_id,
    razorpay_subscription_id: subscription.id,
    razorpay_invoice_id: invoice.id,
    razorpay_payment_link_id: null,
    amount_paise: amount,
    paid_at: invoice.paid_at ?? null,
  };
}

/**
 * Runs the check and flags what it finds. Razorpay failing (other than not knowing a link) throws:
 * the night's step fails and the other steps go on.
 */
export async function checkRazorpay(
  admin: Admin,
  config: RazorpayConfig,
  options: { limits?: Partial<RazorpayCheckLimits>; run?: JobRun; now?: Date } = {},
): Promise<RazorpayCheckResult> {
  const limits = { ...RAZORPAY_CHECK_LIMITS, ...options.limits };
  const budget = new Budget(limits.requests, options.run ?? jobRun(limits.budgetMs));
  const razorpay = { ...config, timeoutMs: limits.requestTimeoutMs };
  const now = options.now ?? new Date();
  const found: Found[] = [];
  let subscriptions = 0;
  let checked = 0;
  let links = 0;
  let missing = 0;

  // Payment links sent lately, with no payment recorded.
  const sent = await call('list the payment links to check', linksSchema, () =>
    admin.rpc('razorpay_payment_links_to_check', {
      p_since: new Date(now.getTime() - limits.linkDays * 24 * 60 * 60 * 1000).toISOString(),
      p_limit: limits.links,
    }),
  );
  for (const link of sent) {
    if (!budget.take()) break;
    let detail;
    try {
      detail = await fetchPaymentLink(razorpay, link.id);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      missing += 1;
      continue;
    }
    links += 1;
    for (const made of detail.payments ?? []) {
      if (!TAKEN_STATUSES.includes(made.status) || !PAYMENT_ID.test(made.payment_id)) continue;
      if (made.amount < 1) continue;
      found.push({
        razorpay_payment_id: made.payment_id,
        kind: 'payment_link',
        restaurant_id: link.restaurant_id,
        razorpay_subscription_id: null,
        razorpay_invoice_id: null,
        razorpay_payment_link_id: detail.id,
        amount_paise: made.amount,
        paid_at: made.created_at ?? null,
      });
    }
  }

  // Subscriptions that have charged, newest first.
  const charged: { id: string; paid_count: number; restaurant_id: string | null }[] = [];
  for (let page = 0; page < limits.subscriptionPages && budget.take(); page++) {
    const items = await listSubscriptions(razorpay, {
      count: limits.pageSize,
      skip: page * limits.pageSize,
    });
    subscriptions += items.length;
    for (const subscription of items) {
      if (!subscription.paid_count) continue;
      const noted = subscription.notes.restaurant_id;
      charged.push({
        id: subscription.id,
        paid_count: subscription.paid_count,
        restaurant_id: typeof noted === 'string' ? noted : null,
      });
    }
    if (items.length < limits.pageSize) break;
    if (page === limits.subscriptionPages - 1) budget.pageLimit();
  }
  const toCheck =
    charged.length === 0
      ? []
      : await call('compare the subscriptions', toCheckSchema, () =>
          admin.rpc('razorpay_check_subscriptions', { p_subscriptions: charged }),
        );
  for (const subscription of toCheck) {
    if (budget.spent()) break;
    let read = false;
    for (let page = 0; page < limits.invoicePages && budget.take(); page++) {
      const invoices = await listSubscriptionInvoices(razorpay, subscription.id, {
        count: limits.pageSize,
        skip: page * limits.pageSize,
      });
      read = true;
      for (const invoice of invoices) {
        const flag = paidInvoice(invoice, subscription);
        if (flag) found.push(flag);
      }
      if (invoices.length < limits.pageSize) break;
      if (page === limits.invoicePages - 1) budget.pageLimit();
    }
    if (read) checked += 1;
  }

  // Flagged, in chunks; the last answer counts the open flags (once, also with nothing found).
  let flagged = 0;
  let open = 0;
  for (let start = 0; start === 0 || start < found.length; start += limits.flagChunk) {
    const chunk = found.slice(start, start + limits.flagChunk);
    const answer = await call('flag the payments not recorded', flaggedSchema, () =>
      admin.rpc('razorpay_flag_unrecorded', { p_found: chunk }),
    );
    flagged += answer.flagged;
    open = answer.open;
  }

  const result: RazorpayCheckResult = {
    subscriptions,
    checked,
    links,
    missing,
    found: found.length,
    flagged,
    open,
    requests: budget.requests,
    stopped: budget.stopped,
  };
  console.info('[razorpay-check]', result);
  return result;
}
