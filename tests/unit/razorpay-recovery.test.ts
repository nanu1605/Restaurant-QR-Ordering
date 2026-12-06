import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dismissRazorpayFinding,
  recordFromRazorpay,
  recordRefundFromRazorpay,
} from '@/features/platform/actions';
import {
  RAZORPAY_FINDING_IDS,
  RAZORPAY_FINDING_KINDS,
  RAZORPAY_FINDING_LABELS,
  UNRECORDED_PAYMENT_KIND_LABELS,
  UNRECORDED_PAYMENT_KINDS,
} from '@/features/platform/platform';
import {
  AUTH_CHARGE_MAX_PAISE,
  loadRecoveredEvent,
  loadRecoveredRefund,
  parseRecordedFromRazorpay,
  parseRefundRecordedFromRazorpay,
  paymentLinkPaidEvent,
  RECOVERY_REFUSALS,
  RecoveryRefusal,
  refundProcessedEvent,
  subscriptionChargedEvent,
} from '@/features/platform/razorpay-recovery';
import {
  dismissRazorpayFindingSchema,
  recordFromRazorpaySchema,
  recordRefundFromRazorpaySchema,
} from '@/features/platform/schemas';
import { dbErrorMessage } from '@/lib/db-errors';
import {
  invoiceEntitySchema,
  paymentEntitySchema,
  paymentLinkDetailSchema,
  RazorpayError,
  refundEntitySchema,
  subscriptionDetailSchema,
  type RazorpayConfig,
} from '@/lib/razorpay/razorpay';

import { paymentLinkEvent, subscriptionEvent } from '../e2e/razorpay-fixtures';

// Record from Razorpay (docs/DECISIONS.md SA-111): the events built for a payment or a refund the
// webhook missed, read from Razorpay through the client, and the team's actions, dismissals
// included. pgTAP 689 records these same shapes through the database.

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const PAYMENT_ROW = '0b6f6f0e-7d0a-4c55-9d0e-2a6d8f4f1a01';
const REFUND_ROW = '7e9a1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c';
const MIGRATION = readFileSync('supabase/migrations/20261205100500_razorpay_recovery.sql', 'utf8');
const FIXES = readFileSync(
  'supabase/migrations/20261205100800_razorpay_refund_recovery.sql',
  'utf8',
);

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
// A refund of the autopay charge whose refund.processed never came.
const refund = refundEntitySchema.parse({
  id: 'rfnd_Rec1',
  entity: 'refund',
  amount: 30000,
  currency: 'INR',
  payment_id: 'pay_Rec1',
  notes: { reason: 'Asked by owner@example.test' },
  receipt: null,
  acquirer_data: { arn: '74836374837' },
  status: 'processed',
  speed_processed: 'normal',
  created_at: 1791711000,
});
const refundedPayment = paymentEntitySchema.parse({
  ...payment,
  status: 'captured',
  amount_refunded: 30000,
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

  it('give a refund as refund.processed, dated at the refund’s time, with nothing of the payer', () => {
    const event = refundProcessedEvent(refund, refundedPayment);
    expect(event).toEqual({
      entity: 'event',
      event: 'refund.processed',
      contains: ['refund', 'payment'],
      created_at: 1791711000,
      payload: {
        refund: {
          entity: {
            id: 'rfnd_Rec1',
            entity: 'refund',
            amount: 30000,
            currency: 'INR',
            payment_id: 'pay_Rec1',
            status: 'processed',
            created_at: 1791711000,
          },
        },
        payment: {
          entity: expect.objectContaining({ id: 'pay_Rec1', amount_refunded: 30000 }),
        },
      },
    });
    expect(JSON.stringify(event)).not.toMatch(/email|contact|vpa|last4|reason|arn|@/);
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
    // Its own link, but one MenuMesh didn't send: made in the Dashboard (no notes), or naming no
    // restaurant, or not saying what it is for.
    for (const notes of [
      [],
      { purpose: 'setup_fee' },
      { restaurant_id: 'Sa Foods', purpose: 'setup_fee' },
      { restaurant_id: RESTAURANT },
      { restaurant_id: RESTAURANT, purpose: 'donation' },
    ]) {
      const { config } = razorpayAt({
        ...LINK,
        '/payment_links?payment_id=pay_Link1': [200, { payment_links: [{ ...link, notes }] }],
      });
      expect(await refusal(config, 'pay_Link1'), JSON.stringify(notes)).toMatchObject({
        reason: 'not_menumesh',
      });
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

const REFUND: Record<string, [number, unknown]> = {
  '/refunds/rfnd_Rec1': [200, refund],
  '/payments/pay_Rec1': [200, refundedPayment],
};

describe('reading a refund from Razorpay', () => {
  it('builds refund.processed from the refund and its payment', async () => {
    const { config, fetchImpl } = razorpayAt(REFUND);
    expect(await loadRecoveredRefund(config, 'rfnd_Rec1')).toEqual({
      event: refundProcessedEvent(refund, refundedPayment),
      refund,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('refuses what there is nothing to record for', async () => {
    const refusal = (routes: Record<string, [number, unknown]>) =>
      loadRecoveredRefund(razorpayAt(routes).config, 'rfnd_Rec1').catch((error: unknown) => error);
    expect(await refusal({})).toMatchObject({
      reason: 'refund_not_found',
      message: RECOVERY_REFUSALS.refund_not_found,
    });
    expect(
      await refusal({ ...REFUND, '/refunds/rfnd_Rec1': [200, { ...refund, status: 'pending' }] }),
    ).toMatchObject({
      reason: 'refund_not_processed',
      message: 'Razorpay shows this refund as pending: record it once Razorpay has processed it.',
    });
    expect(
      await refusal({ ...REFUND, '/refunds/rfnd_Rec1': [200, { ...refund, status: 'failed' }] }),
    ).toMatchObject({
      message:
        'Razorpay shows this refund as failed: no money went back, so there is nothing to record.',
    });
    expect(
      await refusal({ ...REFUND, '/refunds/rfnd_Rec1': [200, { ...refund, currency: 'USD' }] }),
    ).toMatchObject({ reason: 'refund_not_menumesh' });
    // The autopay set-up charge's refund: its payment is never recorded.
    expect(
      await refusal({
        ...REFUND,
        '/payments/pay_Rec1': [200, { ...refundedPayment, amount: AUTH_CHARGE_MAX_PAISE }],
      }),
    ).toMatchObject({ reason: 'auth_refund', message: RECOVERY_REFUSALS.auth_refund });
  });

  it('lets Razorpay’s own failures through', async () => {
    const { config } = razorpayAt({
      '/refunds/rfnd_Rec1': [500, { error: { description: 'Server error' } }],
    });
    await expect(loadRecoveredRefund(config, 'rfnd_Rec1')).rejects.toBeInstanceOf(RazorpayError);
  });
});

// ─── The actions ────────────────────────────────────────────────────────────
const auth = vi.hoisted(() => ({ requirePlatformPermission: vi.fn(async () => ({ id: 'u1' })) }));
const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  recorded: { data: null as { id: string } | null, error: null },
  // The refunds recorded among those asked for.
  refundsRecorded: { data: [] as { razorpay_refund_id: string }[] | null, error: null as unknown },
  config: null as unknown,
}));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
const sync = vi.hoisted(() => ({ syncSubscription: vi.fn() }));
vi.mock('next/cache', () => cache);
// What an action leaves for after its answer: the tax documents job (docs/DECISIONS.md SA-109).
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
vi.mock('@/lib/auth/guards', () => auth);
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const query = {
      select: () => query,
      eq: () => query,
      maybeSingle: async () => db.recorded,
      in: async () => db.refundsRecorded,
    };
    return { from: () => query, rpc: db.rpc };
  },
}));
vi.mock('@/lib/razorpay/razorpay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/razorpay/razorpay')>()),
  razorpayConfig: () => db.config,
}));
vi.mock('@/features/subscriptions/razorpay-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/subscriptions/razorpay-sync')>()),
  syncSubscription: sync.syncSubscription,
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
    db.refundsRecorded = { data: [], error: null };
    db.config = razorpayAt(AUTOPAY).config;
    cache.refresh.mockReset();
    auth.requirePlatformPermission.mockClear();
    sync.syncSubscription.mockReset();
    sync.syncSubscription.mockResolvedValue({ ok: true });
    next.tasks = [];
  });

  it('records the payment as its event, with money.record', async () => {
    db.rpc.mockResolvedValue({ data: recorded, error: null });
    await expect(recordFromRazorpay({ paymentId: ' pay_Rec1 ' })).resolves.toEqual({
      ok: true,
      data: { ...parseRecordedFromRazorpay(recorded, payment), synced: true, refundsToRecord: [] },
    });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_record_razorpay_payment', {
      p_payment_id: 'pay_Rec1',
      p_event: subscriptionChargedEvent(payment, invoice, subscription),
    });
    expect(cache.refresh).toHaveBeenCalled();
    // Its invoice was issued as it was recorded: the tax documents job starts after the answer.
    expect(next.tasks).toHaveLength(1);
  });

  it('then saves what Razorpay says of the autopay now, so a cancel scheduled since stays', async () => {
    db.rpc.mockResolvedValue({ data: recorded, error: null });
    await recordFromRazorpay({ paymentId: 'pay_Rec1' });
    expect(sync.syncSubscription).toHaveBeenCalledWith(db.config, RESTAURANT, 'u1');

    // A sync that fails leaves the payment recorded, and says so.
    sync.syncSubscription.mockResolvedValue({ ok: false, error: 'Razorpay could not be reached.' });
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: true,
      data: { synced: false },
    });
    sync.syncSubscription.mockRejectedValue(new Error('Could not load the subscription'));
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: true,
      data: { synced: false },
    });
  });

  it('and syncs nothing for a charge older than what is known, or another autopay’s, or a link’s', async () => {
    for (const result of ['stale', 'not_current']) {
      db.rpc.mockResolvedValue({ data: { ...recorded, result }, error: null });
      expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
        ok: true,
        data: { synced: null },
      });
    }
    db.config = razorpayAt(LINK).config;
    db.rpc.mockResolvedValue({ data: { ...recorded, amount_paise: 58882 }, error: null });
    expect(await recordFromRazorpay({ paymentId: 'pay_Link1' })).toMatchObject({
      ok: true,
      data: { synced: null },
    });
    expect(sync.syncSubscription).not.toHaveBeenCalled();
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

  it('lists the refunds Razorpay made of it that aren’t recorded, to record next', async () => {
    const refunded = { ...payment, status: 'refunded', amount_refunded: 106082 };
    const made = (id: string, amount: number, status = 'processed') => ({
      ...refund,
      id,
      amount,
      status,
    });
    db.config = razorpayAt({
      ...AUTOPAY,
      '/payments/pay_Rec1': [200, refunded],
      '/payments/pay_Rec1/refunds?count=100': [
        200,
        {
          entity: 'collection',
          count: 4,
          items: [
            made('rfnd_Seen1', 10000),
            made('rfnd_Miss1', 76082),
            made('rfnd_Wait1', 20000, 'pending'),
            made('rfnd_Gone1', 5000, 'failed'),
          ],
        },
      ],
    }).config;
    db.refundsRecorded = { data: [{ razorpay_refund_id: 'rfnd_Seen1' }], error: null };
    db.rpc.mockResolvedValue({ data: { ...recorded, refunded_paise: 10000 }, error: null });
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: true,
      data: {
        refundedPaise: 10000,
        razorpayRefundedPaise: 106082,
        refundsToRecord: [{ id: 'rfnd_Miss1', amountPaise: 76082, refundedAt: 1791711000 }],
      },
    });

    // Razorpay can't be asked: the payment is recorded all the same, and the list unknown.
    db.config = razorpayAt({ ...AUTOPAY, '/payments/pay_Rec1': [200, refunded] }).config;
    expect(await recordFromRazorpay({ paymentId: 'pay_Rec1' })).toMatchObject({
      ok: true,
      data: { refundsToRecord: null },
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
        'It couldn’t be recorded (INVALID_INPUT (notes.purpose)). Nothing was saved: try again, or ask the developer.',
    });
    expect(failed).not.toHaveProperty('fieldErrors.paymentId');
    expect(cache.refresh).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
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

const refundRecorded = {
  result: 'applied',
  refund_id: REFUND_ROW,
  payment_id: PAYMENT_ROW,
  restaurant_id: RESTAURANT,
  amount_paise: 30000,
  refunded_at: '2026-10-11T09:30:00+00:00',
  credit_note_id: '9f8e7d6c-5b4a-4392-8170-6e5d4c3b2a10',
  credit_note_number: 'CN/2026-27/00004',
  credit_note: 'issued',
  hold: null,
};

describe('the team’s refund action', () => {
  beforeEach(() => {
    db.rpc.mockReset();
    db.recorded = { data: null, error: null };
    db.config = razorpayAt(REFUND).config;
    cache.refresh.mockReset();
    auth.requirePlatformPermission.mockClear();
    next.tasks = [];
  });

  it('records the refund as its event, with money.record', async () => {
    db.rpc.mockResolvedValue({ data: refundRecorded, error: null });
    await expect(recordRefundFromRazorpay({ refundId: ' rfnd_Rec1 ' })).resolves.toEqual({
      ok: true,
      data: parseRefundRecordedFromRazorpay(refundRecorded),
    });
    expect(parseRefundRecordedFromRazorpay(refundRecorded)).toMatchObject({
      refundId: REFUND_ROW,
      creditNote: 'issued',
      creditNoteNumber: 'CN/2026-27/00004',
      hold: null,
    });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_record_razorpay_refund', {
      p_refund_id: 'rfnd_Rec1',
      p_event: refundProcessedEvent(refund, refundedPayment),
    });
    expect(cache.refresh).toHaveBeenCalled();
    // Its credit note was issued (or held) as it was recorded: the job starts after the answer.
    expect(next.tasks).toHaveLength(1);
  });

  it('asks nothing for an id that isn’t a refund’s, nor for a refund recorded already', async () => {
    expect(await recordRefundFromRazorpay({ refundId: 'pay_Rec1' })).toMatchObject({
      ok: false,
      fieldErrors: { refundId: 'Enter the Razorpay refund ID: it starts with rfnd_.' },
    });
    expect(recordRefundFromRazorpaySchema.safeParse({ refundId: 'rfnd_' }).success).toBe(false);

    const { config, fetchImpl } = razorpayAt(REFUND);
    db.config = config;
    db.recorded = { data: { id: REFUND_ROW }, error: null };
    const message = dbErrorMessage({ code: 'P0001', message: 'REFUND_ALREADY_RECORDED' });
    expect(await recordRefundFromRazorpay({ refundId: 'rfnd_Rec1' })).toMatchObject({
      ok: false,
      code: 'REFUND_ALREADY_RECORDED',
      fieldErrors: { refundId: message },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('shows a refusal on the refund id', async () => {
    db.config = razorpayAt({}).config;
    expect(await recordRefundFromRazorpay({ refundId: 'rfnd_Nope1' })).toMatchObject({
      ok: false,
      fieldErrors: { refundId: RECOVERY_REFUSALS.refund_not_found },
    });

    db.config = razorpayAt(REFUND).config;
    db.rpc.mockResolvedValue(refused('REFUND_PAYMENT_NOT_RECORDED', 'pay_Rec1'));
    const first = await recordRefundFromRazorpay({ refundId: 'rfnd_Rec1' });
    expect(first).toMatchObject({
      ok: false,
      code: 'REFUND_PAYMENT_NOT_RECORDED',
      fieldErrors: {
        refundId:
          'The payment this refunds (pay_Rec1) isn’t recorded in MenuMesh. Record it from Razorpay first, then the refund.',
      },
    });
    expect(cache.refresh).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
  });

  it('needs the Razorpay keys, and says when Razorpay can’t be reached', async () => {
    db.config = null;
    expect(await recordRefundFromRazorpay({ refundId: 'rfnd_Rec1' })).toMatchObject({
      ok: false,
      error: 'Add the Razorpay keys to the environment first.',
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    db.config = { ...razorpayAt(REFUND).config, fetchImpl: down as unknown as typeof fetch };
    expect(await recordRefundFromRazorpay({ refundId: 'rfnd_Rec1' })).toMatchObject({
      ok: false,
      error: 'Razorpay could not be reached. Try again in a minute.',
    });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe('dismissing what nothing will fix', () => {
  beforeEach(() => {
    db.rpc.mockReset();
    cache.refresh.mockReset();
    auth.requirePlatformPermission.mockClear();
  });

  it('dismisses with a reason, with money.record', async () => {
    db.rpc.mockResolvedValue({ data: { dismissed: true }, error: null });
    await expect(
      dismissRazorpayFinding({
        kind: 'unrecorded_payment',
        id: ' pay_Rec1 ',
        reason: ' Paid by bank transfer, recorded by hand ',
      }),
    ).resolves.toEqual({ ok: true, data: undefined });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_dismiss_razorpay_finding', {
      p_kind: 'unrecorded_payment',
      p_id: 'pay_Rec1',
      p_reason: 'Paid by bank transfer, recorded by hand',
    });
    expect(cache.refresh).toHaveBeenCalled();
  });

  it('takes an id of the kind dismissed, and a reason', async () => {
    const parse = (kind: string, id: string, reason = 'Why') =>
      dismissRazorpayFindingSchema.safeParse({ kind, id, reason }).success;
    expect(parse('unrecorded_payment', 'pay_A1')).toBe(true);
    expect(parse('unrecorded_refund', 'rfnd_A1')).toBe(true);
    expect(parse('unmatched_refund', 'rfnd_A1')).toBe(true);
    expect(parse('paid_count_gap', 'sub_A1')).toBe(true);
    expect(parse('unrecorded_payment', 'rfnd_A1')).toBe(false);
    expect(parse('paid_count_gap', 'pay_A1')).toBe(false);
    expect(parse('stale', 'pay_A1')).toBe(false);
    expect(parse('unrecorded_payment', 'pay_A1', '  ')).toBe(false);
    expect(
      await dismissRazorpayFinding({ kind: 'unmatched_refund', id: 'rfnd_A1', reason: '' }),
    ).toMatchObject({ ok: false, fieldErrors: { reason: 'Say why: the team reads this later.' } });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('shows the database’s refusals', async () => {
    db.rpc.mockResolvedValue(refused('NOT_FOUND', 'finding'));
    expect(
      await dismissRazorpayFinding({ kind: 'paid_count_gap', id: 'sub_A1', reason: 'Why' }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    db.rpc.mockResolvedValue(refused('REASON_REQUIRED'));
    const result = await dismissRazorpayFinding({
      kind: 'paid_count_gap',
      id: 'sub_A1',
      reason: 'Why',
    });
    expect(result).toHaveProperty('fieldErrors.reason');
    expect(cache.refresh).not.toHaveBeenCalled();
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

  it('words every refusal Record refund from Razorpay and dismissing can meet', () => {
    const body = (name: string) => {
      const start = FIXES.indexOf(`create function public.${name}(`);
      expect(start, name).toBeGreaterThan(0);
      return FIXES.slice(start, FIXES.indexOf('\n$$;', start));
    };
    const codes = new Set<string>();
    for (const name of ['platform_record_razorpay_refund', 'platform_dismiss_razorpay_finding']) {
      for (const m of body(name).matchAll(/private\.fail\('([A-Z_]+)'/g)) codes.add(m[1]!);
    }
    expect([...codes].sort()).toEqual([
      'INVALID_INPUT',
      'NOT_FOUND',
      'RAZORPAY_RECOVERY_FAILED',
      'RAZORPAY_REFUND_NOT_PROCESSED',
      'REASON_REQUIRED',
      'REFUND_ALREADY_RECORDED',
      'REFUND_PAYMENT_NOT_RECORDED',
    ]);
    for (const code of codes) {
      expect(dbErrorMessage({ code: 'P0001', message: code, details: '' }), code).toBeTruthy();
    }
    expect(
      dbErrorMessage({
        code: 'P0001',
        message: 'RAZORPAY_REFUND_NOT_PROCESSED',
        details: 'pending',
      }),
    ).toBe('Razorpay shows this refund as pending: record it once Razorpay has processed it.');
  });

  it('keeps the flags’ kinds as the table does', () => {
    expect(MIGRATION).toContain(
      `kind text not null check (kind in (${UNRECORDED_PAYMENT_KINDS.map((kind) => `'${kind}'`).join(', ')}))`,
    );
    expect(Object.keys(UNRECORDED_PAYMENT_KIND_LABELS)).toEqual([...UNRECORDED_PAYMENT_KINDS]);
  });

  it('keeps the kinds of finding the team dismisses as the database takes them', () => {
    const kinds = RAZORPAY_FINDING_KINDS.map((kind) => `'${kind}'`).join(', ');
    expect(FIXES.replace(/\s+/g, ' ')).toContain(`if p_kind is null or p_kind not in ( ${kinds} )`);
    expect(Object.keys(RAZORPAY_FINDING_LABELS)).toEqual([...RAZORPAY_FINDING_KINDS]);
    expect(Object.keys(RAZORPAY_FINDING_IDS)).toEqual([...RAZORPAY_FINDING_KINDS]);
  });
});
