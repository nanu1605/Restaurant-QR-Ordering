import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { recordFromRazorpay } from '@/features/platform/actions';
import {
  UNRECORDED_PAYMENT_KIND_LABELS,
  UNRECORDED_PAYMENT_KINDS,
} from '@/features/platform/platform';
import {
  AUTH_CHARGE_MAX_PAISE,
  loadRecoveredEvent,
  parseRecordedFromRazorpay,
  paymentLinkPaidEvent,
  RECOVERY_REFUSALS,
  RecoveryRefusal,
  subscriptionChargedEvent,
} from '@/features/platform/razorpay-recovery';
import { recordFromRazorpaySchema } from '@/features/platform/schemas';
import { dbErrorMessage } from '@/lib/db-errors';
import {
  invoiceEntitySchema,
  paymentEntitySchema,
  paymentLinkDetailSchema,
  RazorpayError,
  subscriptionDetailSchema,
  type RazorpayConfig,
} from '@/lib/razorpay/razorpay';

import { paymentLinkEvent, subscriptionEvent } from '../e2e/razorpay-fixtures';

// Record from Razorpay (docs/DECISIONS.md SA-111): the events built for a payment the webhook
// missed, read from Razorpay through the client, and the team's action. pgTAP 689 records these
// same shapes through the database.

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const PAYMENT_ROW = '0b6f6f0e-7d0a-4c55-9d0e-2a6d8f4f1a01';
const MIGRATION = readFileSync('supabase/migrations/20261205100500_razorpay_recovery.sql', 'utf8');

const payment = paymentEntitySchema.parse({
  id: 'pay_Rec1',
  entity: 'payment',
  amount: 106082,
  currency: 'INR',
  status: 'captured',
  order_id: 'order_Rec1',
  invoice_id: 'inv_Rec1',
  method: 'card',
  captured: true,
  amount_refunded: 0,
  email: 'payer@example.test',
  contact: '+919800000000',
  vpa: 'payer@upi',
  card: { last4: '1111' },
  notes: { anything: 'else' },
  created_at: 1791624600,
});
const invoice = invoiceEntitySchema.parse({
  id: 'inv_Rec1',
  subscription_id: 'sub_Rec1',
  payment_id: 'pay_Rec1',
  status: 'paid',
  amount: 106082,
  amount_paid: 106082,
  billing_start: 1791624600,
  billing_end: 1794303000,
  paid_at: 1791624610,
});
// Razorpay's subscription now: two cycles on, and cancelled since.
const subscription = subscriptionDetailSchema.parse({
  id: 'sub_Rec1',
  status: 'cancelled',
  plan_id: 'plan_Growth1',
  customer_id: 'cust_Rec1',
  current_start: 1796981400,
  current_end: 1799573400,
  paid_count: 3,
  short_url: 'https://rzp.io/i/x',
  notes: { restaurant_id: RESTAURANT, plan_code: 'growth', billing_cycle: 'monthly', n: 4 },
});
const link = paymentLinkDetailSchema.parse({
  id: 'plink_Rec1',
  short_url: 'https://rzp.io/l/x',
  status: 'paid',
  amount: 58882,
  amount_paid: 58882,
  order_id: 'order_Link1',
  customer: { email: 'owner@example.test' },
  notes: {
    restaurant_id: RESTAURANT,
    purpose: 'setup_fee',
    list_price_paise: '99900',
    discount_paise: '50000',
  },
  payments: [
    { payment_id: 'pay_Link1', amount: 58882, status: 'captured', created_at: 1791624600 },
  ],
});
const linkPayment = paymentEntitySchema.parse({
  ...payment,
  id: 'pay_Link1',
  amount: 58882,
  invoice_id: null,
  order_id: 'order_Link1',
  method: 'upi',
});

/** Every leaf path of a JSON value, with its JSON type. */
function leaves(value: unknown, path = ''): Record<string, string> {
  if (value === null) return { [path]: 'null' };
  if (Array.isArray(value)) return { [path]: 'array' };
  if (typeof value !== 'object') return { [path]: typeof value };
  return Object.assign(
    {},
    ...Object.entries(value).map(([key, inner]) => leaves(inner, path ? `${path}.${key}` : key)),
  );
}

describe('the events built for a payment the webhook missed', () => {
  it('carry every field Razorpay’s own events do, as the e2e fixtures send them', () => {
    const charged = subscriptionEvent(
      'charged',
      {
        id: 'sub_Rec1',
        status: 'active',
        restaurantId: RESTAURANT,
        period: { start: new Date(), end: new Date() },
      },
      { id: 'pay_Rec1', amount: 106082 },
    );
    const built = leaves(subscriptionChargedEvent(payment, invoice, subscription));
    for (const [path, type] of Object.entries(leaves(charged))) {
      expect(built[path], path).toBe(type);
    }

    const paid = paymentLinkEvent(
      { restaurant_id: RESTAURANT, purpose: 'setup_fee' },
      { id: 'pay_Link1', amount: 58882 },
    );
    const builtLink = leaves(paymentLinkPaidEvent(linkPayment, link));
    for (const [path, type] of Object.entries(leaves(paid))) {
      expect(builtLink[path], path).toBe(type);
    }
  });

  it('date a charge at the payment’s time, for the cycle its invoice billed, as a charge is', () => {
    const event = subscriptionChargedEvent(payment, invoice, subscription);
    expect(event).toMatchObject({
      entity: 'event',
      event: 'subscription.charged',
      created_at: 1791624600,
      payload: {
        subscription: {
          entity: {
            id: 'sub_Rec1',
            status: 'active',
            current_start: 1791624600,
            current_end: 1794303000,
            customer_id: 'cust_Rec1',
            paid_count: 3,
          },
        },
        payment: {
          entity: {
            id: 'pay_Rec1',
            amount: 106082,
            status: 'captured',
            invoice_id: 'inv_Rec1',
            order_id: 'order_Rec1',
            method: 'card',
            created_at: 1791624600,
          },
        },
      },
    });
    // The notes' text only: the restaurant and what was bought.
    expect(event.payload.subscription!.entity.notes).toEqual({
      restaurant_id: RESTAURANT,
      plan_code: 'growth',
      billing_cycle: 'monthly',
    });
  });

  it('give a paid link with its notes, the fee and discount among them', () => {
    expect(paymentLinkPaidEvent(linkPayment, link)).toMatchObject({
      event: 'payment_link.paid',
      created_at: 1791624600,
      payload: {
        payment_link: {
          entity: {
            id: 'plink_Rec1',
            amount: 58882,
            notes: {
              restaurant_id: RESTAURANT,
              list_price_paise: '99900',
              discount_paise: '50000',
            },
          },
        },
        payment: { entity: { id: 'pay_Link1', amount: 58882, invoice_id: null } },
      },
    });
  });

  it('carry nothing of the payer', () => {
    for (const event of [
      subscriptionChargedEvent(payment, invoice, subscription),
      paymentLinkPaidEvent(linkPayment, link),
    ]) {
      const text = JSON.stringify(event);
      expect(text).not.toMatch(/email|contact|vpa|last4|customer"|anything|@/);
      expect(Object.keys(event.payload.payment!.entity).sort()).toEqual(
        [
          'amount',
          'amount_refunded',
          'captured',
          'created_at',
          'currency',
          'entity',
          'id',
          'invoice_id',
          'method',
          'order_id',
          'status',
        ].sort(),
      );
    }
  });
});

/** A Razorpay stand-in answering by path. */
function razorpayAt(routes: Record<string, [number, unknown]>) {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const path = String(url).replace('https://api.razorpay.test/v1', '');
    const [status, body] = routes[path] ?? [
      400,
      { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } },
    ];
    return new Response(JSON.stringify(body), { status });
  });
  const config: RazorpayConfig = {
    keyId: 'rzp_test_rec',
    keySecret: 'secret',
    baseUrl: 'https://api.razorpay.test/v1',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  };
  return { config, fetchImpl };
}
const AUTOPAY: Record<string, [number, unknown]> = {
  '/payments/pay_Rec1': [200, payment],
  '/invoices/inv_Rec1': [200, invoice],
  '/subscriptions/sub_Rec1': [200, subscription],
};
const LINK: Record<string, [number, unknown]> = {
  '/payments/pay_Link1': [200, linkPayment],
  '/payment_links?payment_id=pay_Link1': [200, { payment_links: [link] }],
};

describe('reading a payment from Razorpay', () => {
  it('builds an autopay charge from its invoice and subscription', async () => {
    const { config, fetchImpl } = razorpayAt(AUTOPAY);
    const { event } = await loadRecoveredEvent(config, 'pay_Rec1');
    expect(event).toEqual(subscriptionChargedEvent(payment, invoice, subscription));
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('builds a link’s payment from the link Razorpay names, or the one with its order', async () => {
    expect((await loadRecoveredEvent(razorpayAt(LINK).config, 'pay_Link1')).event).toEqual(
      paymentLinkPaidEvent(linkPayment, link),
    );
    const byOrder = { ...link, payments: null };
    const { config } = razorpayAt({
      ...LINK,
      '/payment_links?payment_id=pay_Link1': [200, { payment_links: [byOrder] }],
    });
    expect((await loadRecoveredEvent(config, 'pay_Link1')).event.event).toBe('payment_link.paid');
  });

  it('records a payment refunded since: money was taken', async () => {
    const refunded = { ...payment, status: 'refunded', amount_refunded: 106082 };
    const { config } = razorpayAt({ ...AUTOPAY, '/payments/pay_Rec1': [200, refunded] });
    const { event } = await loadRecoveredEvent(config, 'pay_Rec1');
    expect(event.payload.payment!.entity).toMatchObject({ status: 'refunded' });
  });

  it('refuses what there is nothing to record for', async () => {
    const refusal = (config: RazorpayConfig, id: string) =>
      loadRecoveredEvent(config, id).catch((error: unknown) => error);

    const unknown = await refusal(razorpayAt({}).config, 'pay_Nope1');
    expect(unknown).toBeInstanceOf(RecoveryRefusal);
    expect(unknown).toMatchObject({ reason: 'not_found', message: RECOVERY_REFUSALS.not_found });
    for (const status of ['created', 'authorized', 'failed']) {
      const { config } = razorpayAt({ '/payments/pay_Rec1': [200, { ...payment, status }] });
      const error = await refusal(config, 'pay_Rec1');
      expect(error).toMatchObject({ reason: 'not_captured' });
      expect((error as Error).message).toBe(RECOVERY_REFUSALS.not_captured(status));
    }
    const notOurs = [
      // Another currency.
      { '/payments/pay_Rec1': [200, { ...payment, currency: 'USD' }] },
      // An invoice of Razorpay's own Invoices, not a subscription's.
      { ...AUTOPAY, '/invoices/inv_Rec1': [200, { ...invoice, subscription_id: null }] },
    ] as Record<string, [number, unknown]>[];
    for (const routes of notOurs) {
      expect(await refusal(razorpayAt(routes).config, 'pay_Rec1')).toMatchObject({
        reason: 'not_menumesh',
      });
    }
    // No link, or one that isn't this payment's.
    const strangers = { ...link, payments: [], order_id: 'order_Other1' };
    for (const links of [[], [strangers]]) {
      const { config } = razorpayAt({
        ...LINK,
        '/payment_links?payment_id=pay_Link1': [200, { payment_links: links }],
      });
      expect(await refusal(config, 'pay_Link1')).toMatchObject({ reason: 'not_menumesh' });
    }
  });

  it('never takes the charge that sets up autopay for a payment', async () => {
    const authCharge = { ...payment, amount: AUTH_CHARGE_MAX_PAISE, status: 'refunded' };
    const { config, fetchImpl } = razorpayAt({
      ...AUTOPAY,
      '/payments/pay_Rec1': [200, authCharge],
    });
    await expect(loadRecoveredEvent(config, 'pay_Rec1')).rejects.toMatchObject({
      reason: 'auth_charge',
      message: RECOVERY_REFUSALS.auth_charge,
    });
    // Its subscription isn't even read.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Nor one with no invoice and no link.
    const { config: noLink } = razorpayAt({
      '/payments/pay_Rec1': [200, { ...authCharge, invoice_id: null }],
      '/payment_links?payment_id=pay_Rec1': [200, { payment_links: [] }],
    });
    await expect(loadRecoveredEvent(noLink, 'pay_Rec1')).rejects.toMatchObject({
      reason: 'auth_charge',
    });
    // A link may ask for as little: its payment is recorded.
    const smallLink = { ...link, amount: 500, payments: [{ ...link.payments![0]!, amount: 500 }] };
    const { config: linked } = razorpayAt({
      '/payments/pay_Link1': [200, { ...linkPayment, amount: 500 }],
      '/payment_links?payment_id=pay_Link1': [200, { payment_links: [smallLink] }],
    });
    expect((await loadRecoveredEvent(linked, 'pay_Link1')).event.event).toBe('payment_link.paid');
  });

  it('lets Razorpay’s own failures through, for the action to word', async () => {
    const { config } = razorpayAt({
      '/payments/pay_Rec1': [401, { error: { description: 'Authentication failed' } }],
    });
    await expect(loadRecoveredEvent(config, 'pay_Rec1')).rejects.toBeInstanceOf(RazorpayError);
  });
});

// ─── The action ─────────────────────────────────────────────────────────────
const auth = vi.hoisted(() => ({ requirePlatformPermission: vi.fn(async () => ({ id: 'u1' })) }));
const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  recorded: { data: null as { id: string } | null, error: null },
  config: null as unknown,
}));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/cache', () => cache);
vi.mock('@/lib/auth/guards', () => auth);
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const query = {
      select: () => query,
      eq: () => query,
      maybeSingle: async () => db.recorded,
    };
    return { from: () => query, rpc: db.rpc };
  },
}));
vi.mock('@/lib/razorpay/razorpay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/razorpay/razorpay')>()),
  razorpayConfig: () => db.config,
}));

const recorded = {
  result: 'applied',
  payment_id: PAYMENT_ROW,
  restaurant_id: RESTAURANT,
  amount_paise: 106082,
  paid_at: '2026-10-10T09:30:00+00:00',
  before_tax_invoices: false,
  invoice: 'issued',
  invoice_number: 'MM/2026-27/00012',
  refunded_paise: 0,
};
const refused = (code: string, details = '') => ({
  data: null,
  error: { code: 'P0001', message: code, details },
});

describe('the team’s action', () => {
  beforeEach(() => {
    db.rpc.mockReset();
    db.recorded = { data: null, error: null };
    db.config = razorpayAt(AUTOPAY).config;
    cache.refresh.mockReset();
    auth.requirePlatformPermission.mockClear();
  });

  it('records the payment as its event, with money.record', async () => {
    db.rpc.mockResolvedValue({ data: recorded, error: null });
    await expect(recordFromRazorpay({ paymentId: ' pay_Rec1 ' })).resolves.toEqual({
      ok: true,
      data: parseRecordedFromRazorpay(recorded, payment),
    });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_record_razorpay_payment', {
      p_payment_id: 'pay_Rec1',
      p_event: subscriptionChargedEvent(payment, invoice, subscription),
    });
    expect(cache.refresh).toHaveBeenCalled();
  });

  it('says when money taken before tax invoices began got no MM invoice', async () => {
    db.rpc.mockResolvedValue({
      data: {
        ...recorded,
        result: 'stale',
        before_tax_invoices: true,
        invoice: 'none',
        invoice_number: null,
      },
      error: null,
    });
    const result = await recordFromRazorpay({ paymentId: 'pay_Rec1' });
    expect(result).toMatchObject({
      ok: true,
      data: { result: 'stale', beforeTaxInvoices: true, invoice: 'none', invoiceNumber: null },
    });
  });

  it('tells what Razorpay refunded from what is recorded', async () => {
    const refunded = { ...payment, status: 'refunded', amount_refunded: 106082 };
    db.config = razorpayAt({ ...AUTOPAY, '/payments/pay_Rec1': [200, refunded] }).config;
    db.rpc.mockResolvedValue({ data: { ...recorded, refunded_paise: 10000 }, error: null });
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: true,
      data: { refundedPaise: 10000, razorpayRefundedPaise: 106082 },
    });
  });

  it('asks nothing of Razorpay or the database for an id that isn’t one', async () => {
    const result = await recordFromRazorpay({ paymentId: 'order_Rec1' });
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { paymentId: 'Enter the Razorpay payment ID: it starts with pay_.' },
    });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(recordFromRazorpaySchema.safeParse({ paymentId: 'pay_' }).success).toBe(false);
  });

  it('needs the Razorpay keys', async () => {
    db.config = null;
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: false,
      error: 'Add the Razorpay keys to the environment first.',
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a payment recorded already before asking Razorpay', async () => {
    const { config, fetchImpl } = razorpayAt(AUTOPAY);
    db.config = config;
    db.recorded = { data: { id: PAYMENT_ROW }, error: null };
    const message = dbErrorMessage({ code: 'P0001', message: 'PAYMENT_ALREADY_RECORDED' });
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: false,
      error: message,
      code: 'PAYMENT_ALREADY_RECORDED',
      fieldErrors: { paymentId: message },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('shows a refusal on the payment id', async () => {
    db.config = razorpayAt({}).config;
    expect(await recordFromRazorpay({ paymentId: 'pay_Nope1' })).toMatchObject({
      ok: false,
      fieldErrors: { paymentId: RECOVERY_REFUSALS.not_found },
    });

    db.config = razorpayAt(AUTOPAY).config;
    db.rpc.mockResolvedValue(refused('RAZORPAY_PAYMENT_NOT_OURS'));
    const notOurs = await recordFromRazorpay({ paymentId: 'pay_Rec1' });
    expect(notOurs).toMatchObject({ ok: false, code: 'RAZORPAY_PAYMENT_NOT_OURS' });
    expect(notOurs).toHaveProperty('fieldErrors.paymentId');

    db.rpc.mockResolvedValue(refused('RAZORPAY_RECOVERY_FAILED', 'INVALID_INPUT (notes.purpose)'));
    const failed = await recordFromRazorpay({ paymentId: 'pay_Rec1' });
    expect(failed).toMatchObject({
      ok: false,
      error:
        'The payment couldn’t be recorded (INVALID_INPUT (notes.purpose)). Nothing was saved: try again, or ask the developer.',
    });
    expect(failed).not.toHaveProperty('fieldErrors.paymentId');
    expect(cache.refresh).not.toHaveBeenCalled();
  });

  it('says when Razorpay can’t be reached', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    db.config = { ...razorpayAt(AUTOPAY).config, fetchImpl: down as unknown as typeof fetch };
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toEqual({
      ok: false,
      error: 'Razorpay could not be reached. Try again in a minute.',
      fieldErrors: undefined,
    });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe('what the database says', () => {
  it('words every refusal Record from Razorpay can meet', () => {
    for (const code of [
      'PAYMENT_ALREADY_RECORDED',
      'RAZORPAY_PAYMENT_NOT_CAPTURED',
      'RAZORPAY_PAYMENT_NOT_OURS',
      'RAZORPAY_RECOVERY_FAILED',
    ]) {
      expect(MIGRATION, code).toContain(`'${code}'`);
      expect(dbErrorMessage({ code: 'P0001', message: code, details: '' }), code).toBeTruthy();
    }
    expect(
      dbErrorMessage({
        code: 'P0001',
        message: 'RAZORPAY_PAYMENT_NOT_CAPTURED',
        details: 'authorized',
      }),
    ).toBe(
      'Razorpay shows this payment as authorized: no money was taken, so there is nothing to record.',
    );
  });

  it('keeps the flags’ kinds as the table does', () => {
    expect(MIGRATION).toContain(
      `kind text not null check (kind in (${UNRECORDED_PAYMENT_KINDS.map((kind) => `'${kind}'`).join(', ')}))`,
    );
    expect(Object.keys(UNRECORDED_PAYMENT_KIND_LABELS)).toEqual([...UNRECORDED_PAYMENT_KINDS]);
  });
});
