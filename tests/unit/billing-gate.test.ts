import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BILLING_DETAILS_FIRST,
  BILLING_DETAILS_REQUIRED,
} from '@/features/invoices/billing-details';
import { refuseWithoutBillingDetails } from '@/features/invoices/gate';
import { recordManualPayment } from '@/features/platform/actions';
import { manualPaymentSchema, receivedOnMessage } from '@/features/platform/schemas';
import { GENERIC_ERROR } from '@/lib/db-errors';
import type { Database } from '@/types/database';

// Checkout, payment links and payments recorded by hand need billing details first (the owner's
// choice, 2026-12-04; docs/DECISIONS.md SA-105), and a payment recorded by hand carries the day it
// was received and a request id (SA-101).

vi.mock('next/cache', () => ({ refresh: vi.fn() }));
// What an action leaves for after its answer: the tax documents job (docs/DECISIONS.md SA-109).
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
vi.mock('@/lib/auth/guards', () => ({ requirePlatformPermission: async () => ({ id: 'u1' }) }));
const db = vi.hoisted(() => ({
  details: { count: 1 as number | null, error: null as { message: string } | null },
  rpc: vi.fn(),
  tables: [] as string[],
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeServer() }));

/** The service role's read: whether the restaurant has billing details. */
function fakeAdmin() {
  return {
    from: (table: string) => {
      db.tables.push(table);
      return { select: () => ({ eq: async () => db.details }) };
    },
  } as unknown as SupabaseClient<Database>;
}

/** The team member's client: the setup fee in force, and the functions that record payments. */
function fakeServer() {
  const settings = {
    setup_fee_paise: 99900,
    setup_fee_discount_paise: 50000,
    setup_fee_discount_ends_at: null,
  };
  return {
    rpc: db.rpc,
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: settings, error: null }) }) }),
    }),
  } as unknown as SupabaseClient<Database>;
}

const RESTAURANT = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const REQUEST = '1b8c2d6e-7f2a-4b3c-9d4e-5f6a7b8c9d0e';

beforeEach(() => {
  db.details = { count: 1, error: null };
  db.rpc.mockReset();
  db.rpc.mockResolvedValue({ data: { extended: true }, error: null });
  db.tables = [];
  next.tasks = [];
});

describe('refuseWithoutBillingDetails', () => {
  it('lets a restaurant with billing details through', async () => {
    expect(await refuseWithoutBillingDetails(RESTAURANT, 'owner')).toBeNull();
    expect(db.tables).toEqual(['restaurant_billing_details']);
  });

  it('refuses one without, saying so to the owner or the team, with a code', async () => {
    db.details = { count: 0, error: null };
    expect(await refuseWithoutBillingDetails(RESTAURANT, 'owner')).toEqual({
      ok: false,
      error: BILLING_DETAILS_FIRST.owner,
      fieldErrors: undefined,
      code: BILLING_DETAILS_REQUIRED,
    });
    expect((await refuseWithoutBillingDetails(RESTAURANT, 'team'))?.error).toBe(
      BILLING_DETAILS_FIRST.team,
    );
  });

  it('says only that something went wrong when it can’t tell', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.details = { count: null, error: { message: 'connection refused' } };
    expect(await refuseWithoutBillingDetails(RESTAURANT, 'team')).toEqual({
      ok: false,
      error: GENERIC_ERROR,
      fieldErrors: undefined,
    });
  });
});

describe('recordManualPayment', () => {
  const payment = {
    purpose: 'subscription' as const,
    amount: '1060.82',
    mode: 'upi' as const,
    billingCycle: 'monthly' as const,
    periodStart: '2026-12-04',
    periodEnd: '2027-01-03',
    notes: '',
  };

  it('records nothing without billing details', async () => {
    db.details = { count: 0, error: null };
    const result = await recordManualPayment(RESTAURANT, payment);
    expect(result).toMatchObject({ ok: false, code: BILLING_DETAILS_REQUIRED });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
  });

  it('sends the day received and the request id', async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const receivedOn = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
      yesterday,
    );
    const result = await recordManualPayment(RESTAURANT, {
      ...payment,
      receivedOn,
      clientRequestId: REQUEST,
    });
    expect(result).toEqual({ ok: true, data: { extended: true } });
    expect(db.rpc).toHaveBeenCalledWith('platform_record_manual_payment', {
      p_restaurant_id: RESTAURANT,
      p_payment: {
        amount_paise: 106082,
        mode: 'upi',
        billing_cycle: 'monthly',
        period_start: '2026-12-04',
        period_end: '2027-01-03',
        notes: null,
        received_on: receivedOn,
        client_request_id: REQUEST,
        invoiced_by_hand: false,
      },
    });
    // Its invoice was issued as it was recorded: the tax documents job starts after the answer,
    // to draw its PDF (and email it when it isn't signed).
    expect(next.tasks).toHaveLength(1);
  });

  it('leaves the day to the database (today) when the form doesn’t give it, for a setup fee too', async () => {
    db.rpc.mockResolvedValue({ data: { payment_id: 'p1' }, error: null });
    await recordManualPayment(RESTAURANT, { ...payment, purpose: 'setup_fee', amount: '588.82' });
    expect(db.rpc).toHaveBeenCalledWith('platform_record_setup_fee', {
      p_restaurant_id: RESTAURANT,
      p_payment: {
        amount_paise: 58882,
        mode: 'upi',
        notes: null,
        list_price_paise: 99900,
        discount_paise: 50000,
        received_on: null,
        client_request_id: null,
        invoiced_by_hand: false,
      },
    });
    expect(next.tasks).toHaveLength(1);
  });

  it('says when money received before tax invoices began was invoiced by hand', async () => {
    await recordManualPayment(RESTAURANT, {
      ...payment,
      receivedOn: '2026-11-30',
      invoicedByHand: true,
    });
    expect(db.rpc).toHaveBeenCalledWith(
      'platform_record_manual_payment',
      expect.objectContaining({
        p_payment: expect.objectContaining({ received_on: '2026-11-30', invoiced_by_hand: true }),
      }),
    );
  });

  it('asks for that when the database says the money came before tax invoices', async () => {
    db.rpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'RECEIVED_BEFORE_TAX_INVOICES', details: '2026-12-10' },
    });
    const result = await recordManualPayment(RESTAURANT, { ...payment, receivedOn: '2026-11-30' });
    expect(result).toMatchObject({
      ok: false,
      error:
        'Money received before 10 Dec 2026 was invoiced by hand (the MMH series). Record it as invoiced by hand.',
      code: 'RECEIVED_BEFORE_TAX_INVOICES',
    });
    expect(next.tasks).toHaveLength(0);
  });

  it('says a payment sent twice is recorded already', async () => {
    db.rpc.mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'PAYMENT_ALREADY_RECORDED', details: '' },
    });
    const result = await recordManualPayment(RESTAURANT, { ...payment, clientRequestId: REQUEST });
    expect(result).toMatchObject({
      ok: false,
      error: 'This payment is recorded already. Refresh the page to see it.',
      code: 'PAYMENT_ALREADY_RECORDED',
    });
  });
});

describe('the day a payment was received', () => {
  const now = new Date('2026-12-04T20:00:00Z'); // 5 Dec, 01:30 in India

  it('is a day, not after today in India, and at most a year back', () => {
    expect(receivedOnMessage('2026-12-05', now)).toBeNull();
    expect(receivedOnMessage('2025-12-05', now)).toBeNull();
    expect(receivedOnMessage('2026-12-06', now)).toBe('Choose today or an earlier day.');
    expect(receivedOnMessage('2025-12-04', now)).toBe('Choose a day in the last year.');
    expect(receivedOnMessage('2026-02-30', now)).toBe('Choose a date.');
  });

  it('may be left out, but not emptied, and a request id is a uuid', () => {
    const form = {
      purpose: 'setup_fee',
      amount: '588.82',
      mode: 'cash',
      billingCycle: 'monthly',
      periodStart: '',
      periodEnd: '',
      notes: '',
    };
    expect(manualPaymentSchema.safeParse(form).success).toBe(true);
    // A field emptied by hand is asked for, not quietly taken as today.
    const emptied = manualPaymentSchema.safeParse({ ...form, receivedOn: '' });
    expect(emptied.success).toBe(false);
    expect(emptied.error?.issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['receivedOn', 'Choose a date.'],
    ]);
    const wrong = manualPaymentSchema.safeParse({ ...form, receivedOn: 'yesterday' });
    expect(wrong.success).toBe(false);
    expect(wrong.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['receivedOn']);
    expect(manualPaymentSchema.safeParse({ ...form, clientRequestId: 'x' }).success).toBe(false);
    expect(manualPaymentSchema.safeParse({ ...form, invoicedByHand: true }).success).toBe(true);
    expect(manualPaymentSchema.safeParse({ ...form, invoicedByHand: 'yes' }).success).toBe(false);
  });
});
