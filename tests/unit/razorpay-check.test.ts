import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { checkRazorpay, RAZORPAY_CHECK_LIMITS } from '@/features/platform/razorpay-check';
import { AUTH_CHARGE_MAX_PAISE } from '@/features/platform/razorpay-recovery';
import type { JobRun } from '@/lib/jobs';
import { RazorpayError, type RazorpayConfig } from '@/lib/razorpay/razorpay';
import type { Database } from '@/types/database';

// The nightly Razorpay check (docs/DECISIONS.md SA-111), against a Razorpay stand-in and the
// database's three functions faked: what it flags, how it pages, and where it stops. pgTAP 689
// runs the database's side.

const R1 = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const R2 = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const NOW = new Date('2026-12-20T21:30:00.000Z');

type Routes = Record<string, [number, unknown]>;

/** Razorpay answering by path and query; what was asked, in order. */
function razorpayAt(routes: Routes) {
  const asked: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const path = String(url).replace('https://api.razorpay.test/v1', '');
    asked.push(path);
    const [status, body] = routes[path] ?? [
      400,
      { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } },
    ];
    return new Response(JSON.stringify(body), { status });
  });
  const config: RazorpayConfig = {
    keyId: 'rzp_test_check',
    keySecret: 'secret',
    baseUrl: 'https://api.razorpay.test/v1',
    fetchImpl: fetchImpl as unknown as typeof fetch,
  };
  return { config, asked };
}

const db = vi.hoisted(() => ({
  links: [] as unknown,
  toCheck: [] as unknown,
  flagged: { flagged: 0, open: 0 } as unknown,
  errors: {} as Record<string, string>,
  calls: [] as [string, Record<string, unknown>][],
}));

function fakeAdmin() {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      db.calls.push([name, args]);
      if (db.errors[name]) return { data: null, error: { message: db.errors[name] } };
      const data = {
        razorpay_payment_links_to_check: db.links,
        razorpay_check_subscriptions: db.toCheck,
        razorpay_flag_unrecorded: db.flagged,
      }[name];
      return { data, error: null };
    },
  } as unknown as SupabaseClient<Database>;
}
const callsTo = (name: string) => db.calls.filter(([called]) => called === name).map(([, a]) => a);

/** A run with time left until `stopAfter` checks. */
function runFor(stopAfter = Infinity): JobRun {
  let checks = 0;
  return { signal: new AbortController().signal, stopping: () => ++checks > stopAfter };
}

const page = (items: unknown[]) => [200, { entity: 'collection', count: items.length, items }];
const subscriptionsPage = (skip: number, items: unknown[], count = 100) =>
  ({ [`/subscriptions?count=${count}&skip=${skip}`]: page(items) }) as Routes;
const invoicesPage = (sub: string, skip: number, items: unknown[], count = 100) =>
  ({ [`/invoices?subscription_id=${sub}&count=${count}&skip=${skip}`]: page(items) }) as Routes;
const invoice = (id: string, payment: string | null, amount: number, status = 'paid') => ({
  id: `inv_${id}`,
  subscription_id: 'sub_A',
  payment_id: payment,
  status,
  amount,
  amount_paid: status === 'paid' ? amount : 0,
  billing_start: 1795000000,
  billing_end: 1797600000,
  paid_at: status === 'paid' ? 1795000100 : null,
});

let logged: MockInstance<typeof console.info>;
beforeEach(() => {
  db.links = [];
  db.toCheck = [];
  db.flagged = { flagged: 0, open: 0 };
  db.errors = {};
  db.calls = [];
  logged = vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('autopay', () => {
  it('flags paid invoices whose payment isn’t recorded, only where Razorpay charged more', async () => {
    const { config, asked } = razorpayAt({
      ...subscriptionsPage(0, [
        { id: 'sub_A', status: 'active', paid_count: 3, notes: { restaurant_id: R1 } },
        { id: 'sub_B', status: 'active', paid_count: 1, notes: [] },
        { id: 'sub_C', status: 'authenticated', paid_count: 0, notes: { restaurant_id: R2 } },
        { id: 'sub_D', status: 'created', notes: {} },
      ]),
      ...invoicesPage('sub_A', 0, [
        invoice('A3', 'pay_A3', 106082),
        invoice('A2', 'pay_A2', 106082),
        // Razorpay's charge to set up autopay: never flagged.
        invoice('Auth', 'pay_Auth', 500),
        invoice('A4', null, 106082, 'issued'),
      ]),
    });
    // The database: sub_A has 2 payments recorded for its 3 charges; sub_B is in full.
    db.toCheck = [{ id: 'sub_A', restaurant_id: R1, paid_count: 3, recorded: 2 }];
    db.flagged = { flagged: 1, open: 4 };

    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });

    expect(callsTo('razorpay_check_subscriptions')).toEqual([
      {
        p_subscriptions: [
          { id: 'sub_A', paid_count: 3, restaurant_id: R1 },
          { id: 'sub_B', paid_count: 1, restaurant_id: null },
        ],
      },
    ]);
    expect(asked).toEqual([
      '/subscriptions?count=100&skip=0',
      '/invoices?subscription_id=sub_A&count=100&skip=0',
    ]);
    expect(callsTo('razorpay_flag_unrecorded')).toEqual([
      {
        p_found: ['A3', 'A2'].map((id) => ({
          razorpay_payment_id: `pay_${id}`,
          kind: 'autopay',
          restaurant_id: R1,
          razorpay_subscription_id: 'sub_A',
          razorpay_invoice_id: `inv_${id}`,
          razorpay_payment_link_id: null,
          amount_paise: 106082,
          paid_at: 1795000100,
        })),
      },
    ]);
    expect(result).toEqual({
      subscriptions: 4,
      checked: 1,
      links: 0,
      missing: 0,
      found: 2,
      flagged: 1,
      open: 4,
      requests: 2,
      stopped: null,
    });
  });

  it('never takes the authentication charge for a plan’s', () => {
    // The cheapest plan charge, ₹399 + GST, is far above it.
    expect(AUTH_CHARGE_MAX_PAISE).toBe(1000);
    expect(AUTH_CHARGE_MAX_PAISE).toBeLessThan(47082);
  });

  it('pages through the subscriptions until a short page, and a subscription’s invoices too', async () => {
    const sub = (id: string) => ({ id, status: 'active', paid_count: 2, notes: {} });
    const { config, asked } = razorpayAt({
      ...subscriptionsPage(0, [sub('sub_A'), sub('sub_B')], 2),
      ...subscriptionsPage(2, [sub('sub_C'), sub('sub_D')], 2),
      ...subscriptionsPage(4, [sub('sub_E')], 2),
      ...invoicesPage(
        'sub_A',
        0,
        [invoice('1', 'pay_1', 106082), invoice('2', 'pay_2', 106082)],
        2,
      ),
      ...invoicesPage('sub_A', 2, [invoice('3', 'pay_3', 106082)], 2),
    });
    db.toCheck = [{ id: 'sub_A', restaurant_id: R1, paid_count: 2, recorded: 0 }];
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { pageSize: 2 },
    });
    expect(asked).toEqual([
      '/subscriptions?count=2&skip=0',
      '/subscriptions?count=2&skip=2',
      '/subscriptions?count=2&skip=4',
      '/invoices?subscription_id=sub_A&count=2&skip=0',
      '/invoices?subscription_id=sub_A&count=2&skip=2',
    ]);
    expect(callsTo('razorpay_check_subscriptions')[0]!.p_subscriptions).toHaveLength(5);
    expect(result).toMatchObject({ subscriptions: 5, checked: 1, found: 3, stopped: null });
  });

  it('stops at the page limit and says so', async () => {
    const sub = (id: string) => ({ id, status: 'active', paid_count: 1, notes: {} });
    const { config, asked } = razorpayAt({
      ...subscriptionsPage(0, [sub('sub_A'), sub('sub_B')], 2),
      ...subscriptionsPage(2, [sub('sub_C'), sub('sub_D')], 2),
    });
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { pageSize: 2, subscriptionPages: 2 },
    });
    expect(asked).toHaveLength(2);
    expect(result).toMatchObject({ subscriptions: 4, stopped: 'pages' });
  });

  it('asks the database nothing when no subscription has charged', async () => {
    const { config } = razorpayAt(subscriptionsPage(0, [{ id: 'sub_A', status: 'created' }]));
    await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(callsTo('razorpay_check_subscriptions')).toEqual([]);
    // It still asks how many flags are open (and resolves those recorded meanwhile).
    expect(callsTo('razorpay_flag_unrecorded')).toEqual([{ p_found: [] }]);
  });
});

describe('payment links', () => {
  it('flags the payment of a paid link, and skips links unpaid or unknown to Razorpay', async () => {
    db.links = [
      { id: 'plink_Paid', restaurant_id: R2 },
      { id: 'plink_Open', restaurant_id: R2 },
      { id: 'plink_Gone', restaurant_id: null },
    ];
    const link = (id: string, status: string, payments: unknown) => ({
      id,
      short_url: 'https://rzp.io/l/x',
      status,
      amount: 58882,
      notes: { restaurant_id: R2, purpose: 'setup_fee' },
      payments,
    });
    const { config, asked } = razorpayAt({
      '/payment_links/plink_Paid': [
        200,
        link('plink_Paid', 'paid', [
          { payment_id: 'pay_L1', amount: 58882, status: 'captured', created_at: 1795000200 },
          { payment_id: 'pay_L0', amount: 58882, status: 'failed', created_at: 1795000100 },
        ]),
      ],
      '/payment_links/plink_Open': [200, link('plink_Open', 'created', null)],
      ...subscriptionsPage(0, []),
    });
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });

    expect(callsTo('razorpay_payment_links_to_check')).toEqual([
      { p_since: '2026-11-05T21:30:00.000Z', p_limit: RAZORPAY_CHECK_LIMITS.links },
    ]);
    expect(asked.slice(0, 3)).toEqual([
      '/payment_links/plink_Paid',
      '/payment_links/plink_Open',
      '/payment_links/plink_Gone',
    ]);
    expect(callsTo('razorpay_flag_unrecorded')).toEqual([
      {
        p_found: [
          {
            razorpay_payment_id: 'pay_L1',
            kind: 'payment_link',
            restaurant_id: R2,
            razorpay_subscription_id: null,
            razorpay_invoice_id: null,
            razorpay_payment_link_id: 'plink_Paid',
            amount_paise: 58882,
            paid_at: 1795000200,
          },
        ],
      },
    ]);
    expect(result).toMatchObject({ links: 2, missing: 1, found: 1 });
  });
});

describe('bounds', () => {
  it('sends no more requests than the cap', async () => {
    db.links = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id: `plink_${id}`, restaurant_id: R1 }));
    const { config, asked } = razorpayAt({});
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { requests: 3 },
    });
    expect(asked).toHaveLength(3);
    expect(result).toMatchObject({ requests: 3, missing: 3, stopped: 'requests' });
    // What it found is flagged all the same.
    expect(callsTo('razorpay_flag_unrecorded')).toHaveLength(1);
  });

  it('stops when its time is up', async () => {
    db.links = ['a', 'b', 'c'].map((id) => ({ id: `plink_${id}`, restaurant_id: R1 }));
    const { config, asked } = razorpayAt({});
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor(1) });
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ requests: 1, stopped: 'time' });
  });

  it('sends the flags in chunks', async () => {
    const { config } = razorpayAt({
      ...subscriptionsPage(0, [{ id: 'sub_A', status: 'active', paid_count: 3, notes: {} }]),
      ...invoicesPage('sub_A', 0, [
        invoice('1', 'pay_1', 106082),
        invoice('2', 'pay_2', 106082),
        invoice('3', 'pay_3', 106082),
      ]),
    });
    db.toCheck = [{ id: 'sub_A', restaurant_id: R1, paid_count: 3, recorded: 0 }];
    db.flagged = { flagged: 1, open: 7 };
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { flagChunk: 2 },
    });
    const sent = callsTo('razorpay_flag_unrecorded').map(
      (args) => (args.p_found as unknown[]).length,
    );
    expect(sent).toEqual([2, 1]);
    expect(result).toMatchObject({ found: 3, flagged: 2, open: 7 });
  });
});

describe('failures', () => {
  it('lets Razorpay failing fail the step', async () => {
    const { config } = razorpayAt({
      '/subscriptions?count=100&skip=0': [500, { error: { description: 'Server error' } }],
    });
    await expect(
      checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() }),
    ).rejects.toBeInstanceOf(RazorpayError);
    expect(callsTo('razorpay_flag_unrecorded')).toEqual([]);

    db.links = [{ id: 'plink_a', restaurant_id: R1 }];
    const { config: refusing } = razorpayAt({
      '/payment_links/plink_a': [401, { error: { description: 'Authentication failed' } }],
    });
    await expect(
      checkRazorpay(fakeAdmin(), refusing, { now: NOW, run: runFor() }),
    ).rejects.toMatchObject({ kind: 'http', status: 401 });
  });

  it('and the database failing too', async () => {
    db.errors = { razorpay_payment_links_to_check: 'connection refused' };
    await expect(
      checkRazorpay(fakeAdmin(), razorpayAt({}).config, { now: NOW, run: runFor() }),
    ).rejects.toThrow('Could not list the payment links to check: connection refused');
  });
});

describe('the log', () => {
  it('is one line of counts, with no payment or restaurant in it', async () => {
    db.links = [{ id: 'plink_Paid', restaurant_id: R2 }];
    const { config } = razorpayAt({
      '/payment_links/plink_Paid': [
        200,
        {
          id: 'plink_Paid',
          short_url: 'https://rzp.io/l/x',
          status: 'paid',
          amount: 58882,
          payments: [{ payment_id: 'pay_L1', amount: 58882, status: 'captured' }],
        },
      ],
      ...subscriptionsPage(0, []),
    });
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith('[razorpay-check]', result);
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/pay_|plink_|sub_|[0-9a-f]{8}-/);
  });
});
