import { createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { getServerEnv } from '@/lib/env.server';

/**
 * A small Razorpay REST client over fetch, for platform subscriptions only
 * (spec §14, docs/DECISIONS.md P8-1): plans, subscriptions, payment links and
 * the two signature checks; and the reads that find payments and refunds the
 * webhook missed (SA-111): a payment, an invoice, a payment link, a refund, and
 * the lists of subscriptions, of a subscription's invoices, of a payment's
 * refunds and of the account's recent refunds. Server-side only: it carries
 * the key secret.
 */

export type RazorpayConfig = {
  keyId: string;
  keySecret: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/** The Razorpay account from the environment, or null when online payment is off. */
export function razorpayConfig(): RazorpayConfig | null {
  const env = getServerEnv();
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return null;
  return {
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
    baseUrl: env.RAZORPAY_API_BASE_URL,
  };
}

export type RazorpayErrorKind = 'network' | 'timeout' | 'http' | 'response';

export class RazorpayError extends Error {
  constructor(
    message: string,
    readonly kind: RazorpayErrorKind,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'RazorpayError';
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ERROR_TEXT = 300;

/** A subscription entity; the database checks the rest of it. */
export const subscriptionEntitySchema = z.looseObject({
  id: z.string().regex(/^sub_[A-Za-z0-9]{1,40}$/),
  status: z.string(),
  short_url: z.string().nullish(),
  // True once a cancel at the end of the cycle is scheduled.
  has_scheduled_changes: z.boolean().nullish(),
});
export type SubscriptionEntity = z.infer<typeof subscriptionEntitySchema>;

const planEntitySchema = z.looseObject({ id: z.string().regex(/^plan_[A-Za-z0-9]{1,40}$/) });
const paymentLinkEntitySchema = z.looseObject({
  id: z.string().regex(/^plink_[A-Za-z0-9]{1,40}$/),
  short_url: z.string(),
  status: z.string(),
});
export type PaymentLinkEntity = z.infer<typeof paymentLinkEntitySchema>;

// ─── Reads for payments the webhook missed (docs/DECISIONS.md SA-111) ────────
const unix = z.number().int().nonnegative();
const paise = z.number().int().nonnegative();
/** Razorpay's notes: key-value strings; an empty set comes as []. */
const notesSchema = z
  .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
  .nullish()
  .transform((notes): Record<string, unknown> => (notes && !Array.isArray(notes) ? notes : {}));

/** A payment: what it is for (invoice_id for an autopay charge) and whether money was taken. */
export const paymentEntitySchema = z.looseObject({
  id: z.string().regex(/^pay_[A-Za-z0-9]{1,40}$/),
  amount: paise,
  currency: z.string(),
  // created, authorized, captured, refunded or failed.
  status: z.string(),
  order_id: z.string().nullish(),
  invoice_id: z.string().nullish(),
  method: z.string().nullish(),
  captured: z.boolean().nullish(),
  amount_refunded: paise.nullish(),
  created_at: unix,
});
export type PaymentEntity = z.infer<typeof paymentEntitySchema>;

/** A subscription's invoice: one a billing cycle, paid by one payment. */
export const invoiceEntitySchema = z.looseObject({
  id: z.string().regex(/^inv_[A-Za-z0-9]{1,40}$/),
  subscription_id: z.string().nullish(),
  payment_id: z.string().nullish(),
  status: z.string(),
  amount: paise,
  amount_paid: paise.nullish(),
  billing_start: unix.nullish(),
  billing_end: unix.nullish(),
  paid_at: unix.nullish(),
});
export type InvoiceEntity = z.infer<typeof invoiceEntitySchema>;

/** A subscription with what a charge's event carries: its notes, cycle and charges so far. */
export const subscriptionDetailSchema = subscriptionEntitySchema.extend({
  plan_id: z.string().nullish(),
  customer_id: z.string().nullish(),
  current_start: unix.nullish(),
  current_end: unix.nullish(),
  paid_count: z.number().int().nonnegative().nullish(),
  notes: notesSchema,
});
export type SubscriptionDetail = z.infer<typeof subscriptionDetailSchema>;

/** A payment link as fetched: its notes, and the payments made through it. */
export const paymentLinkDetailSchema = paymentLinkEntitySchema.extend({
  amount: paise,
  amount_paid: paise.nullish(),
  order_id: z.string().nullish(),
  notes: notesSchema,
  payments: z
    .array(
      z.looseObject({
        payment_id: z.string(),
        amount: paise,
        status: z.string(),
        created_at: unix.nullish(),
      }),
    )
    .nullish(),
});
export type PaymentLinkDetail = z.infer<typeof paymentLinkDetailSchema>;

// In a list, an odd field is dropped rather than failing the page.
const listedSubscriptionSchema = z.looseObject({
  id: z.string().regex(/^sub_[A-Za-z0-9]{1,40}$/),
  status: z.string().catch(''),
  paid_count: z.number().int().nonnegative().nullish().catch(null),
  notes: notesSchema.catch({}),
});
export type ListedSubscription = z.infer<typeof listedSubscriptionSchema>;
const collection = <T extends z.ZodType>(item: T) => z.looseObject({ items: z.array(item) });

/** A refund: of which payment, how much, and whether the money went back (processed). */
export const refundEntitySchema = z.looseObject({
  id: z.string().regex(/^rfnd_[A-Za-z0-9]{1,40}$/),
  payment_id: z.string().regex(/^pay_[A-Za-z0-9]{1,40}$/),
  amount: paise,
  currency: z.string(),
  // pending, processed or failed.
  status: z.string(),
  created_at: unix,
});
export type RefundEntity = z.infer<typeof refundEntitySchema>;

// In a list, an odd field is dropped (its reader then skips the refund), not the page.
const listedRefundSchema = z.looseObject({
  id: z.string(),
  payment_id: z.string().catch(''),
  amount: paise.catch(0),
  currency: z.string().catch(''),
  status: z.string().catch(''),
  created_at: unix.nullish().catch(null),
});
export type ListedRefund = z.infer<typeof listedRefundSchema>;

async function errorText(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: { description?: unknown } };
    const description = body.error?.description;
    return (typeof description === 'string' ? description : text).slice(0, MAX_ERROR_TEXT);
  } catch {
    return text.slice(0, MAX_ERROR_TEXT);
  }
}

async function request<T>(
  config: RazorpayConfig,
  method: 'GET' | 'POST',
  path: string,
  schema: z.ZodType<T>,
  body?: Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const auth = Buffer.from(`${config.keyId}:${config.keySecret}`).toString('base64');
  try {
    let response: Response;
    try {
      response = await (config.fetchImpl ?? fetch)(`${config.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw new RazorpayError(
        `Razorpay could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        'network',
      );
    }
    if (!response.ok) {
      throw new RazorpayError(
        `Razorpay answered ${response.status}: ${await errorText(response)}`,
        'http',
        response.status,
      );
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new RazorpayError('Razorpay sent a reply that is not JSON', 'response');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new RazorpayError('Razorpay sent a reply MenuMesh does not understand', 'response');
    }
    return parsed.data;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new RazorpayError('Razorpay did not answer in time', 'timeout');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** A Razorpay plan: one price for one cycle. Plans can't be edited later. */
export async function createPlan(
  config: RazorpayConfig,
  plan: {
    cycle: 'monthly' | 'yearly';
    name: string;
    amountPaise: number;
    notes: Record<string, string>;
  },
): Promise<{ id: string }> {
  return request(config, 'POST', '/plans', planEntitySchema, {
    period: plan.cycle,
    interval: 1,
    item: { name: plan.name, amount: plan.amountPaise, currency: 'INR' },
    notes: plan.notes,
  });
}

/**
 * A subscription the owner then authorises in Checkout. With startAt, the
 * first charge waits until then (the end of a trial or paid period); with
 * expireBy, it can't be authorised after then.
 */
export async function createSubscription(
  config: RazorpayConfig,
  subscription: {
    planId: string;
    totalCount: number;
    startAt: Date | null;
    expireBy?: Date;
    notes: Record<string, string>;
  },
): Promise<SubscriptionEntity> {
  return request(config, 'POST', '/subscriptions', subscriptionEntitySchema, {
    plan_id: subscription.planId,
    total_count: subscription.totalCount,
    customer_notify: true,
    notes: subscription.notes,
    ...(subscription.startAt
      ? { start_at: Math.floor(subscription.startAt.getTime() / 1000) }
      : {}),
    ...(subscription.expireBy
      ? { expire_by: Math.floor(subscription.expireBy.getTime() / 1000) }
      : {}),
  });
}

export async function fetchSubscription(
  config: RazorpayConfig,
  id: string,
): Promise<SubscriptionEntity> {
  return request(
    config,
    'GET',
    `/subscriptions/${encodeURIComponent(id)}`,
    subscriptionEntitySchema,
  );
}

/** Cancels now, or at the end of the paid cycle. Razorpay allows this once. */
export async function cancelSubscription(
  config: RazorpayConfig,
  id: string,
  atCycleEnd: boolean,
): Promise<SubscriptionEntity> {
  return request(
    config,
    'POST',
    `/subscriptions/${encodeURIComponent(id)}/cancel`,
    subscriptionEntitySchema,
    { cancel_at_cycle_end: atCycleEnd },
  );
}

export async function createPaymentLink(
  config: RazorpayConfig,
  link: {
    amountPaise: number;
    description: string;
    notes: Record<string, string>;
    customer: { name?: string; email?: string; contact?: string };
  },
): Promise<PaymentLinkEntity> {
  const notify = { email: Boolean(link.customer.email), sms: Boolean(link.customer.contact) };
  return request(config, 'POST', '/payment_links', paymentLinkEntitySchema, {
    amount: link.amountPaise,
    currency: 'INR',
    description: link.description,
    customer: link.customer,
    notify,
    reminder_enable: true,
    notes: link.notes,
  });
}

/** Razorpay doesn't know the id: 404, or 400 with "The id provided does not exist". */
export function isNotFound(error: unknown): boolean {
  return (
    error instanceof RazorpayError &&
    error.kind === 'http' &&
    (error.status === 404 || (error.status === 400 && /does not exist/i.test(error.message)))
  );
}

/** Razorpay turned the request away for too many at once (429); it asks for a wait, then a retry. */
export function isThrottled(error: unknown): boolean {
  return error instanceof RazorpayError && error.status === 429;
}

const byId = (path: string, id: string) => `${path}/${encodeURIComponent(id)}`;

export async function fetchPayment(config: RazorpayConfig, id: string): Promise<PaymentEntity> {
  return request(config, 'GET', byId('/payments', id), paymentEntitySchema);
}

export async function fetchInvoice(config: RazorpayConfig, id: string): Promise<InvoiceEntity> {
  return request(config, 'GET', byId('/invoices', id), invoiceEntitySchema);
}

/** A subscription with its notes and cycle, for an event built from it. */
export async function fetchSubscriptionDetail(
  config: RazorpayConfig,
  id: string,
): Promise<SubscriptionDetail> {
  return request(config, 'GET', byId('/subscriptions', id), subscriptionDetailSchema);
}

export async function fetchPaymentLink(
  config: RazorpayConfig,
  id: string,
): Promise<PaymentLinkDetail> {
  return request(config, 'GET', byId('/payment_links', id), paymentLinkDetailSchema);
}

/** The payment links a payment was made through (Razorpay looks them up by payment id). */
export async function findPaymentLinks(
  config: RazorpayConfig,
  paymentId: string,
): Promise<PaymentLinkDetail[]> {
  const query = new URLSearchParams({ payment_id: paymentId });
  const reply = await request(
    config,
    'GET',
    `/payment_links?${query}`,
    z.looseObject({ payment_links: z.array(paymentLinkDetailSchema).nullish() }),
  );
  return reply.payment_links ?? [];
}

export type Page = { count: number; skip: number };

/** One page of the account's subscriptions, newest first (count at most 100). */
export async function listSubscriptions(
  config: RazorpayConfig,
  page: Page,
): Promise<ListedSubscription[]> {
  const query = new URLSearchParams({ count: String(page.count), skip: String(page.skip) });
  const reply = await request(
    config,
    'GET',
    `/subscriptions?${query}`,
    collection(listedSubscriptionSchema),
  );
  return reply.items;
}

/** One page of a subscription's invoices (count at most 100). */
export async function listSubscriptionInvoices(
  config: RazorpayConfig,
  subscriptionId: string,
  page: Page,
): Promise<InvoiceEntity[]> {
  const query = new URLSearchParams({
    subscription_id: subscriptionId,
    count: String(page.count),
    skip: String(page.skip),
  });
  const reply = await request(config, 'GET', `/invoices?${query}`, collection(invoiceEntitySchema));
  return reply.items;
}

export async function fetchRefund(config: RazorpayConfig, id: string): Promise<RefundEntity> {
  return request(config, 'GET', byId('/refunds', id), refundEntitySchema);
}

/** A payment's refunds (one page of 100: more than a payment ever has). */
export async function fetchPaymentRefunds(
  config: RazorpayConfig,
  paymentId: string,
): Promise<ListedRefund[]> {
  const query = new URLSearchParams({ count: '100' });
  const reply = await request(
    config,
    'GET',
    `${byId('/payments', paymentId)}/refunds?${query}`,
    collection(listedRefundSchema),
  );
  return reply.items;
}

/** One page of the account's refunds made from `from` to `to` (unix seconds), newest first. */
export async function listRefunds(
  config: RazorpayConfig,
  page: Page & { from: number; to: number },
): Promise<ListedRefund[]> {
  const query = new URLSearchParams({
    from: String(page.from),
    to: String(page.to),
    count: String(page.count),
    skip: String(page.skip),
  });
  const reply = await request(config, 'GET', `/refunds?${query}`, collection(listedRefundSchema));
  return reply.items;
}

function hmacMatches(message: string, secret: string, signature: string): boolean {
  const expected = Buffer.from(createHmac('sha256', secret).update(message).digest('hex'));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** X-Razorpay-Signature: HMAC-SHA256 of the raw body with the webhook secret. */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string | null,
  secret: string,
): boolean {
  return Boolean(signature) && hmacMatches(rawBody, secret, signature as string);
}

/** Checkout's reply for a subscription: HMAC-SHA256 of "payment_id|subscription_id". */
export function verifyCheckoutSignature(
  reply: { paymentId: string; subscriptionId: string; signature: string },
  keySecret: string,
): boolean {
  return hmacMatches(`${reply.paymentId}|${reply.subscriptionId}`, keySecret, reply.signature);
}
