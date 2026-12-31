import 'server-only';

import { setTimeout as delay } from 'node:timers/promises';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { jobRun, type JobRun } from '@/lib/jobs';
import {
  fetchPaymentLink,
  isNotFound,
  isThrottled,
  listRefunds,
  listSubscriptionInvoices,
  listSubscriptions,
  type InvoiceEntity,
  type RazorpayConfig,
} from '@/lib/razorpay/razorpay';
import type { Database } from '@/types/database';

import { AUTH_CHARGE_MAX_PAISE, TAKEN_STATUSES } from './razorpay-recovery';

/**
 * The nightly Razorpay check (docs/DECISIONS.md SA-111): payments Razorpay took, and refunds it
 * made, that MenuMesh never recorded (a webhook Razorpay gave up on), flagged in
 * razorpay_unrecorded_payments and razorpay_unrecorded_refunds for the team to record with Record
 * from Razorpay. It only reads Razorpay and only flags. Three parts, each flagged as it ends:
 * - Payment links: those the team sent in the last 45 days with no payment recorded; the payment
 *   of one paid since is flagged.
 * - Refunds: those Razorpay made in the last 45 days; the database flags those of payments
 *   MenuMesh recorded that nobody recorded.
 * - Autopay: the account's subscriptions, page by page. paid_count is only a first filter: one
 *   with no more charges than payments recorded is skipped; the others have their invoices read,
 *   and each paid invoice whose payment isn't recorded is flagged.
 * Razorpay's small charge to set up autopay, refunded at once, is never flagged. Page limits, a cap
 * on requests and a time budget bound it, and requests go one at a time. One that Razorpay answers
 * 429 (too many requests at once) waits and goes again, while the waits last. A request for one
 * link or one subscription's invoices that fails is counted and skipped; a part that fails (a list,
 * or the database) doesn't stop the others, and what each found is flagged before the step fails.
 * It logs one line: the counts, or the error the step fails with.
 */

export const RAZORPAY_CHECK_LIMITS = {
  /** Razorpay's largest page. */
  pageSize: 100,
  subscriptionPages: 20,
  invoicePages: 5,
  linkDays: 45,
  links: 100,
  refundDays: 45,
  refundPages: 10,
  requests: 300,
  /** 120 s to read in, and the 60 s that waiting may take (throttleBudgetMs). */
  budgetMs: 180_000,
  requestTimeoutMs: 10_000,
  /** The waits before a request answered 429 goes again, each longer by up to half, at random. */
  throttleWaitsMs: [2_000, 8_000, 30_000],
  /** What a run may spend waiting; after that a 429 is an error like any other. */
  throttleBudgetMs: 60_000,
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
  /** Refunds Razorpay listed. */
  refunds: number;
  /** Paid invoices and link payments sent to be flagged (the database skips recorded ones). */
  found: number;
  /** New payment flags, and payment flags open after the run. */
  flagged: number;
  open: number;
  /** Processed refunds sent to be flagged; new refund flags, and refund flags open after the run. */
  refundsFound: number;
  refundsFlagged: number;
  refundsOpen: number;
  requests: number;
  /** Requests for one link or one subscription's invoices that failed and were skipped. */
  errors: number;
  /** Times Razorpay answered 429, too many requests at once, whether or not the retry worked. */
  throttled: number;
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

type FoundRefund = {
  razorpay_refund_id: string;
  razorpay_payment_id: string;
  amount_paise: number;
  refunded_at: number | null;
};

const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,40}$/;
const REFUND_ID = /^rfnd_[A-Za-z0-9]{1,40}$/;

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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs the check and flags what it finds. A part that fails (Razorpay refusing a list, other than
 * a link it doesn't know, or the database) fails the night's step once the other parts have run
 * and everything found is flagged; the other steps go on.
 */
export async function checkRazorpay(
  admin: Admin,
  config: RazorpayConfig,
  options: {
    limits?: Partial<RazorpayCheckLimits>;
    run?: JobRun;
    now?: Date;
    wait?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<RazorpayCheckResult> {
  const limits = { ...RAZORPAY_CHECK_LIMITS, ...options.limits };
  const run = options.run ?? jobRun(limits.budgetMs);
  const budget = new Budget(limits.requests, run);
  // A server that stops ends the wait; the budget then lets nothing more go.
  const wait =
    options.wait ??
    ((ms: number) => delay(ms, undefined, { signal: run.signal }).catch(() => undefined));
  const razorpay = { ...config, timeoutMs: limits.requestTimeoutMs };
  const now = options.now ?? new Date();
  const result: RazorpayCheckResult = {
    subscriptions: 0,
    checked: 0,
    links: 0,
    missing: 0,
    refunds: 0,
    found: 0,
    flagged: 0,
    open: 0,
    refundsFound: 0,
    refundsFlagged: 0,
    refundsOpen: 0,
    requests: 0,
    errors: 0,
    throttled: 0,
    stopped: null,
  };
  let waited = 0;
  /**
   * A request that waits and goes again when Razorpay answers 429, as its docs ask: longer each
   * time, and by a random part, so that two runs that began together drift apart. Once the waits,
   * the requests or the time run out, the 429 is thrown like any other error.
   */
  const ask = async <T>(send: () => Promise<T>): Promise<T> => {
    for (let tries = 0; ; tries += 1) {
      try {
        return await send();
      } catch (error) {
        if (!isThrottled(error)) throw error;
        result.throttled += 1;
        const least = limits.throttleWaitsMs[tries];
        if (least === undefined) throw error;
        const ms = Math.round(least * (1 + Math.random() / 2));
        if (waited + ms > limits.throttleBudgetMs) throw error;
        waited += ms;
        await wait(ms);
        if (!budget.take()) throw error;
      }
    }
  };
  const failed: string[] = [];
  /** One part: a failure is kept for the end, and the next part runs. */
  const part = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      failed.push(`${name}: ${message(error)}`);
    }
  };

  /** Payments flagged in chunks; at least one call, which also resolves those recorded since. */
  const flagPayments = async (found: Found[]) => {
    for (let start = 0; start === 0 || start < found.length; start += limits.flagChunk) {
      const chunk = found.slice(start, start + limits.flagChunk);
      const answer = await call('flag the payments not recorded', flaggedSchema, () =>
        admin.rpc('razorpay_flag_unrecorded', { p_found: chunk }),
      );
      result.found += chunk.length;
      result.flagged += answer.flagged;
      result.open = answer.open;
    }
  };
  /** Refunds flagged the same way. */
  const flagRefunds = async (found: FoundRefund[]) => {
    for (let start = 0; start === 0 || start < found.length; start += limits.flagChunk) {
      const chunk = found.slice(start, start + limits.flagChunk);
      const answer = await call('flag the refunds not recorded', flaggedSchema, () =>
        admin.rpc('razorpay_flag_unrecorded_refunds', { p_found: chunk }),
      );
      result.refundsFound += chunk.length;
      result.refundsFlagged += answer.flagged;
      result.refundsOpen = answer.open;
    }
  };

  // Payment links sent lately, with no payment recorded.
  await part('links', async () => {
    const found: Found[] = [];
    try {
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
          detail = await ask(() => fetchPaymentLink(razorpay, link.id));
        } catch (error) {
          if (isNotFound(error)) result.missing += 1;
          else result.errors += 1;
          continue;
        }
        result.links += 1;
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
    } finally {
      await flagPayments(found);
    }
  });

  // Refunds Razorpay made lately: the database flags those of payments MenuMesh recorded.
  await part('refunds', async () => {
    const found: FoundRefund[] = [];
    const to = Math.floor(now.getTime() / 1000);
    const from = to - limits.refundDays * 24 * 60 * 60;
    let listing: unknown = null;
    for (let page = 0; page < limits.refundPages && budget.take(); page++) {
      let items;
      try {
        items = await ask(() =>
          listRefunds(razorpay, {
            from,
            to,
            count: limits.pageSize,
            skip: page * limits.pageSize,
          }),
        );
      } catch (error) {
        listing = error;
        break;
      }
      result.refunds += items.length;
      for (const refund of items) {
        if (refund.status !== 'processed' || !REFUND_ID.test(refund.id)) continue;
        if (!PAYMENT_ID.test(refund.payment_id) || refund.amount < 1) continue;
        found.push({
          razorpay_refund_id: refund.id,
          razorpay_payment_id: refund.payment_id,
          amount_paise: refund.amount,
          refunded_at: refund.created_at ?? null,
        });
      }
      if (items.length < limits.pageSize) break;
      if (page === limits.refundPages - 1) budget.pageLimit();
    }
    await flagRefunds(found);
    if (listing) throw listing;
  });

  // Subscriptions that have charged, newest first: those with more charges than recorded.
  await part('subscriptions', async () => {
    const found: Found[] = [];
    let listing: unknown = null;
    try {
      const charged: { id: string; paid_count: number; restaurant_id: string | null }[] = [];
      for (let page = 0; page < limits.subscriptionPages && budget.take(); page++) {
        let items;
        try {
          items = await ask(() =>
            listSubscriptions(razorpay, {
              count: limits.pageSize,
              skip: page * limits.pageSize,
            }),
          );
        } catch (error) {
          listing = error;
          break;
        }
        result.subscriptions += items.length;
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
          let invoices;
          try {
            invoices = await ask(() =>
              listSubscriptionInvoices(razorpay, subscription.id, {
                count: limits.pageSize,
                skip: page * limits.pageSize,
              }),
            );
          } catch {
            result.errors += 1;
            break;
          }
          read = true;
          for (const invoice of invoices) {
            const flag = paidInvoice(invoice, subscription);
            if (flag) found.push(flag);
          }
          if (invoices.length < limits.pageSize) break;
          if (page === limits.invoicePages - 1) budget.pageLimit();
        }
        if (read) result.checked += 1;
      }
    } finally {
      if (found.length > 0) await flagPayments(found);
    }
    if (listing) throw listing;
  });

  result.requests = budget.requests;
  result.stopped = budget.stopped;
  if (failed.length > 0) {
    // The step fails with what it did; cronStep logs and keeps this, the one line.
    throw new Error(`Razorpay check incomplete (${failed.join('; ')}): ${JSON.stringify(result)}`);
  }
  console.info('[razorpay-check]', JSON.stringify(result));
  return result;
}
