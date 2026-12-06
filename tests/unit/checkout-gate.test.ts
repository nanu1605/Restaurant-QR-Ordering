import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BILLING_DETAILS_FIRST,
  BILLING_DETAILS_REQUIRED,
} from '@/features/invoices/billing-details';
import { sendPaymentLink } from '@/features/platform/actions';
import { startSubscription } from '@/features/subscriptions/actions';
import { GENERIC_ERROR } from '@/lib/db-errors';
import type { Database } from '@/types/database';

// Checkout and a payment link need the restaurant's billing details first (the owner's choice,
// 2026-12-04; docs/DECISIONS.md SA-105): without them nothing reaches Razorpay, not even the
// cancelling of an unfinished checkout, and nothing is written. With them, both go ahead.

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';

const razorpay = vi.hoisted(() => ({
  config: { keyId: 'rzp_test_gate', keySecret: 'secret', baseUrl: 'https://api.razorpay.test' },
  createSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  fetchSubscription: vi.fn(),
  createPlan: vi.fn(),
  createPaymentLink: vi.fn(),
}));
const db = vi.hoisted(() => ({
  details: { count: 1 as number | null, error: null as { message: string } | null },
  tables: [] as string[],
  adminRpc: vi.fn(),
  serverRpc: vi.fn(),
}));

vi.mock('next/cache', () => ({ refresh: vi.fn() }));
vi.mock('@/lib/auth/guards', () => ({
  requireUser: async () => ({ id: 'u1' }),
  requireMember: async () => ({ restaurant: { id: RESTAURANT } }),
  requirePlatformPermission: async () => ({ id: 'u1' }),
}));
vi.mock('@/lib/razorpay/razorpay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/razorpay/razorpay')>()),
  razorpayConfig: () => razorpay.config,
  createSubscription: razorpay.createSubscription,
  cancelSubscription: razorpay.cancelSubscription,
  fetchSubscription: razorpay.fetchSubscription,
  createPlan: razorpay.createPlan,
  createPaymentLink: razorpay.createPaymentLink,
}));
// An unfinished checkout of the owner's, which starting a new one cancels first.
vi.mock('@/features/subscriptions/razorpay-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/subscriptions/razorpay-sync')>()),
  loadSubscription: async () => ({
    status: 'trialing',
    trialEndsAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    razorpaySubscriptionId: 'sub_Old1',
    razorpayStatus: 'created',
  }),
  saveSubscription: async () => ({ ok: true, data: undefined }),
}));
vi.mock('@/features/platform/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/platform/queries')>()),
  getRestaurantDetail: async () => ({
    restaurant: { status: 'active', name: 'Sa Gate Cafe', email: null, phone: '9876500000' },
    subscription: { razorpay_status: null, cancel_at_period_end: false },
    owners: [],
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: db.serverRpc }) }));

/** The service role: the plan and restaurant checkout reads, and whether billing details exist. */
function fakeAdmin() {
  const rows: Record<string, unknown> = {
    plans: {
      data: {
        name: 'Growth',
        is_active: true,
        razorpay_plan_id_monthly: 'plan_GrowthM',
        razorpay_plan_id_yearly: 'plan_GrowthY',
      },
      error: null,
    },
    restaurants: {
      data: { name: 'Sa Gate Cafe', email: null, phone: null, status: 'active' },
      error: null,
    },
  };
  return {
    from: (table: string) => {
      db.tables.push(table);
      const result = table === 'restaurant_billing_details' ? db.details : rows[table];
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => result,
        single: async () => result,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(result).then(resolve, reject),
      };
      return query;
    },
    rpc: db.adminRpc,
  } as unknown as SupabaseClient<Database>;
}

beforeEach(() => {
  db.details = { count: 1, error: null };
  db.tables = [];
  db.adminRpc.mockReset();
  db.adminRpc.mockResolvedValue({ data: null, error: null });
  db.serverRpc.mockReset();
  db.serverRpc.mockResolvedValue({ data: null, error: null });
  for (const call of [
    razorpay.createSubscription,
    razorpay.cancelSubscription,
    razorpay.fetchSubscription,
    razorpay.createPlan,
    razorpay.createPaymentLink,
  ]) {
    call.mockReset();
  }
  razorpay.cancelSubscription.mockResolvedValue({ id: 'sub_Old1', status: 'cancelled' });
  razorpay.createSubscription.mockResolvedValue({ id: 'sub_New1', status: 'created' });
  razorpay.createPaymentLink.mockResolvedValue({
    id: 'plink_Gate1',
    short_url: 'https://rzp.io/i/gate',
  });
});

describe('checkout (startSubscription)', () => {
  const checkout = { planCode: 'growth', cycle: 'monthly' };

  it('starts nothing without billing details: no Razorpay call, not even the cancel', async () => {
    db.details = { count: 0, error: null };
    expect(await startSubscription(checkout)).toEqual({
      ok: false,
      error: BILLING_DETAILS_FIRST.owner,
      fieldErrors: undefined,
      code: BILLING_DETAILS_REQUIRED,
    });
    expect(db.tables).toContain('restaurant_billing_details');
    expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
    expect(razorpay.createPlan).not.toHaveBeenCalled();
    expect(razorpay.createSubscription).not.toHaveBeenCalled();
    expect(db.adminRpc).not.toHaveBeenCalled();
  });

  it('says only that something went wrong when it can’t tell, and starts nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.details = { count: null, error: { message: 'connection refused' } };
    expect(await startSubscription(checkout)).toMatchObject({ ok: false, error: GENERIC_ERROR });
    expect(razorpay.cancelSubscription).not.toHaveBeenCalled();
    expect(razorpay.createSubscription).not.toHaveBeenCalled();
  });

  it('with them, cancels the unfinished checkout and starts the new one', async () => {
    expect(await startSubscription(checkout)).toMatchObject({
      ok: true,
      data: { subscriptionId: 'sub_New1', keyId: 'rzp_test_gate' },
    });
    expect(razorpay.cancelSubscription).toHaveBeenCalledWith(razorpay.config, 'sub_Old1', false);
    expect(razorpay.createSubscription).toHaveBeenCalledTimes(1);
  });
});

describe('a payment link (sendPaymentLink)', () => {
  const link = {
    purpose: 'subscription',
    amount: '1060.82',
    months: '1',
    description: 'Growth, one month',
  } as const;

  it('creates no link without billing details, and audits none', async () => {
    db.details = { count: 0, error: null };
    expect(await sendPaymentLink(RESTAURANT, link)).toEqual({
      ok: false,
      error: BILLING_DETAILS_FIRST.team,
      fieldErrors: undefined,
      code: BILLING_DETAILS_REQUIRED,
    });
    expect(db.tables).toEqual(['restaurant_billing_details']);
    expect(razorpay.createPaymentLink).not.toHaveBeenCalled();
    expect(db.serverRpc).not.toHaveBeenCalled();
  });

  it('says only that something went wrong when it can’t tell, and creates nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.details = { count: null, error: { message: 'connection refused' } };
    expect(await sendPaymentLink(RESTAURANT, link)).toMatchObject({
      ok: false,
      error: GENERIC_ERROR,
    });
    expect(razorpay.createPaymentLink).not.toHaveBeenCalled();
  });

  it('with them, creates the link and audits it', async () => {
    expect(await sendPaymentLink(RESTAURANT, link)).toMatchObject({
      ok: true,
      data: { shortUrl: 'https://rzp.io/i/gate' },
    });
    expect(razorpay.createPaymentLink).toHaveBeenCalledTimes(1);
    expect(db.serverRpc).toHaveBeenCalledWith('platform_audit_payment_link', expect.anything());
  });
});
