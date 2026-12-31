import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { checkRazorpay, RAZORPAY_CHECK_LIMITS } from '@/features/platform/razorpay-check';
import { AUTH_CHARGE_MAX_PAISE } from '@/features/platform/razorpay-recovery';
import type { JobRun } from '@/lib/jobs';
import type { RazorpayConfig } from '@/lib/razorpay/razorpay';
import type { Database } from '@/types/database';

// The nightly Razorpay check (docs/DECISIONS.md SA-111), against a Razorpay stand-in and the
// database's four functions faked: what it flags, how it pages, where it stops, how long it waits
// out a 429, and how a part that fails leaves the others' findings flagged. pgTAP 689 runs the
// database's side.

const R1 = '8f9c7a52-41a9-4a63-9f38-2b2f4e0d6d11';
const R2 = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const NOW = new Date('2026-12-20T21:30:00.000Z');
const TO = Math.floor(NOW.getTime() / 1000);
const FROM = TO - RAZORPAY_CHECK_LIMITS.refundDays * 24 * 60 * 60;

type Answer = [number, unknown];
/** One answer for a path, or several in turn, the last of them for good. */
type Routes = Record<string, Answer | Answer[]>;

const page = (items: unknown[]): Answer => [
  200,
  { entity: 'collection', count: items.length, items },
];
const refundsPage = (skip: number, items: unknown[], count = 100) =>
  ({ [`/refunds?from=${FROM}&to=${TO}&count=${count}&skip=${skip}`]: page(items) }) as Routes;
const REFUNDS = `/refunds?from=${FROM}&to=${TO}&count=100&skip=0`;

/** Razorpay answering by path and query (no refunds unless given); what was asked, in order. */
function razorpayAt(routes: Routes) {
  const all: Routes = { ...refundsPage(0, []), ...routes };
  const asked: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const path = String(url).replace('https://api.razorpay.test/v1', '');
    asked.push(path);
    const turns = (Array.isArray(all[path]?.[0]) ? all[path] : [all[path]]) as Answer[];
    const turn = asked.filter((earlier) => earlier === path).length - 1;
    const [status, body] = turns[Math.min(turn, turns.length - 1)] ?? [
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
  // How the database answers a flagging call, given what was sent.
  flag: (found: unknown[]): unknown => ({ flagged: found.length, open: found.length }),
  flagRefunds: (found: unknown[]): unknown => ({ flagged: found.length, open: found.length }),
  errors: {} as Record<string, string>,
  calls: [] as [string, Record<string, unknown>][],
}));

function fakeAdmin() {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      db.calls.push([name, args]);
      if (db.errors[name]) return { data: null, error: { message: db.errors[name] } };
      const answers: Record<string, () => unknown> = {
        razorpay_payment_links_to_check: () => db.links,
        razorpay_check_subscriptions: () => db.toCheck,
        razorpay_flag_unrecorded: () => db.flag(args.p_found as unknown[]),
        razorpay_flag_unrecorded_refunds: () => db.flagRefunds(args.p_found as unknown[]),
      };
      return { data: answers[name]?.(), error: null };
    },
  } as unknown as SupabaseClient<Database>;
}
const callsTo = (name: string) => db.calls.filter(([called]) => called === name).map(([, a]) => a);
const sent = (name: string) => callsTo(name).map((args) => args.p_found as unknown[]);

/** A run with time left until `stopAfter` checks. */
function runFor(stopAfter = Infinity): JobRun {
  let checks = 0;
  return { signal: new AbortController().signal, stopping: () => ++checks > stopAfter };
}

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
const autopayFlag = (id: string, subscription = 'sub_A') => ({
  razorpay_payment_id: `pay_${id}`,
  kind: 'autopay',
  restaurant_id: R1,
  razorpay_subscription_id: subscription,
  razorpay_invoice_id: `inv_${id}`,
  razorpay_payment_link_id: null,
  amount_paise: 106082,
  paid_at: 1795000100,
});
const link = (id: string, status: string, payments: unknown) => ({
  id,
  short_url: 'https://rzp.io/l/x',
  status,
  amount: 58882,
  notes: { restaurant_id: R2, purpose: 'setup_fee' },
  payments,
});
const paidLink = (id: string, payment: string) =>
  link(id, 'paid', [
    { payment_id: payment, amount: 58882, status: 'captured', created_at: 1795000200 },
  ]);
const linkFlag = (id: string, payment: string) => ({
  razorpay_payment_id: payment,
  kind: 'payment_link',
  restaurant_id: R2,
  razorpay_subscription_id: null,
  razorpay_invoice_id: null,
  razorpay_payment_link_id: id,
  amount_paise: 58882,
  paid_at: 1795000200,
});
const refund = (id: string, payment: string, amount: unknown, status = 'processed') => ({
  id,
  entity: 'refund',
  payment_id: payment,
  amount,
  currency: 'INR',
  status,
  created_at: 1795000300,
});
const NOTHING = {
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

let logged: MockInstance<typeof console.info>;
beforeEach(() => {
  db.links = [];
  db.toCheck = [];
  db.flag = (found) => ({ flagged: found.length, open: found.length });
  db.flagRefunds = (found) => ({ flagged: found.length, open: found.length });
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
    // The database: sub_A has 2 payments recorded for its 3 charges; sub_B is in full; of the two
    // sent, one is recorded meanwhile.
    db.toCheck = [{ id: 'sub_A', restaurant_id: R1, paid_count: 3, recorded: 2 }];
    db.flag = (found) => (found.length ? { flagged: 1, open: 4 } : { flagged: 0, open: 3 });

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
      REFUNDS,
      '/subscriptions?count=100&skip=0',
      '/invoices?subscription_id=sub_A&count=100&skip=0',
    ]);
    // The links' part flags first (nothing here), then the autopay part what it found.
    expect(sent('razorpay_flag_unrecorded')).toEqual([
      [],
      ['A3', 'A2'].map((id) => autopayFlag(id)),
    ]);
    expect(result).toEqual({
      ...NOTHING,
      subscriptions: 4,
      checked: 1,
      found: 2,
      flagged: 1,
      open: 4,
      requests: 3,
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
      ...refundsPage(0, [], 2),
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
      `/refunds?from=${FROM}&to=${TO}&count=2&skip=0`,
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
      ...refundsPage(0, [], 2),
    });
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { pageSize: 2, subscriptionPages: 2 },
    });
    expect(asked).toHaveLength(3);
    expect(result).toMatchObject({ subscriptions: 4, stopped: 'pages' });
  });

  it('asks the database to compare nothing when no subscription has charged', async () => {
    const { config } = razorpayAt(subscriptionsPage(0, [{ id: 'sub_A', status: 'created' }]));
    await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(callsTo('razorpay_check_subscriptions')).toEqual([]);
    // It still asks how many flags are open (and resolves those recorded meanwhile), once each.
    expect(callsTo('razorpay_flag_unrecorded')).toEqual([{ p_found: [] }]);
    expect(callsTo('razorpay_flag_unrecorded_refunds')).toEqual([{ p_found: [] }]);
  });
});

describe('payment links', () => {
  it('flags the payment of a paid link, and skips links unpaid or unknown to Razorpay', async () => {
    db.links = [
      { id: 'plink_Paid', restaurant_id: R2 },
      { id: 'plink_Open', restaurant_id: R2 },
      { id: 'plink_Gone', restaurant_id: null },
    ];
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
    expect(sent('razorpay_flag_unrecorded')).toEqual([[linkFlag('plink_Paid', 'pay_L1')]]);
    expect(result).toMatchObject({ links: 2, missing: 1, found: 1, errors: 0 });
  });
});

describe('refunds', () => {
  it('sends those Razorpay processed in the last 45 days, to flag those not recorded', async () => {
    const { config, asked } = razorpayAt({
      ...refundsPage(0, [
        refund('rfnd_R1', 'pay_P1', 30000),
        // Not processed, not of a payment, odd, or not a refund's id: never sent.
        refund('rfnd_R2', 'pay_P1', 1000, 'pending'),
        refund('rfnd_R3', 'pay_P2', 1000, 'failed'),
        refund('rfnd_R4', 'order_P3', 1000),
        refund('rfnd_R5', 'pay_P4', 'odd'),
        refund('bad_R6', 'pay_P5', 1000),
      ]),
      ...subscriptionsPage(0, []),
    });
    db.flagRefunds = () => ({ flagged: 1, open: 2 });
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(asked[0]).toBe(REFUNDS);
    expect(sent('razorpay_flag_unrecorded_refunds')).toEqual([
      [
        {
          razorpay_refund_id: 'rfnd_R1',
          razorpay_payment_id: 'pay_P1',
          amount_paise: 30000,
          refunded_at: 1795000300,
        },
      ],
    ]);
    expect(result).toMatchObject({
      refunds: 6,
      refundsFound: 1,
      refundsFlagged: 1,
      refundsOpen: 2,
    });
  });

  it('pages through them until a short page', async () => {
    const { config, asked } = razorpayAt({
      ...refundsPage(0, [refund('rfnd_A', 'pay_A', 100), refund('rfnd_B', 'pay_B', 100)], 2),
      ...refundsPage(2, [refund('rfnd_C', 'pay_C', 100)], 2),
      ...subscriptionsPage(0, [], 2),
    });
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { pageSize: 2 },
    });
    expect(asked.slice(0, 2)).toEqual([
      `/refunds?from=${FROM}&to=${TO}&count=2&skip=0`,
      `/refunds?from=${FROM}&to=${TO}&count=2&skip=2`,
    ]);
    expect(result).toMatchObject({ refunds: 3, refundsFound: 3 });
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
    // The open flags are counted all the same.
    expect(callsTo('razorpay_flag_unrecorded')).toHaveLength(1);
    expect(callsTo('razorpay_flag_unrecorded_refunds')).toHaveLength(1);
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
    db.flag = (found) => ({ flagged: found.length ? 1 : 0, open: 7 });
    const result = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      limits: { flagChunk: 2 },
    });
    expect(sent('razorpay_flag_unrecorded').map((found) => found.length)).toEqual([0, 2, 1]);
    expect(result).toMatchObject({ found: 3, flagged: 2, open: 7 });
  });
});

describe('failures', () => {
  it('skips, and counts, a link or a subscription’s invoices Razorpay fails on', async () => {
    db.links = [
      { id: 'plink_Down', restaurant_id: R2 },
      { id: 'plink_Paid', restaurant_id: R2 },
    ];
    const sub = (id: string) => ({ id, status: 'active', paid_count: 1, notes: {} });
    const { config } = razorpayAt({
      '/payment_links/plink_Down': [500, { error: { description: 'Server error' } }],
      '/payment_links/plink_Paid': [200, paidLink('plink_Paid', 'pay_L1')],
      ...subscriptionsPage(0, [sub('sub_A'), sub('sub_B')]),
      '/invoices?subscription_id=sub_A&count=100&skip=0': [
        502,
        { error: { description: 'Bad gateway' } },
      ],
      ...invoicesPage('sub_B', 0, [
        { ...invoice('B1', 'pay_B1', 106082), subscription_id: 'sub_B' },
      ]),
    });
    db.toCheck = ['sub_A', 'sub_B'].map((id) => ({
      id,
      restaurant_id: R1,
      paid_count: 1,
      recorded: 0,
    }));
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(sent('razorpay_flag_unrecorded')).toEqual([
      [linkFlag('plink_Paid', 'pay_L1')],
      [autopayFlag('B1', 'sub_B')],
    ]);
    expect(result).toMatchObject({ links: 1, checked: 1, found: 2, errors: 2 });
  });

  it('fails the step when a list fails, once what the other parts found is flagged', async () => {
    db.links = [{ id: 'plink_Paid', restaurant_id: R2 }];
    const { config, asked } = razorpayAt({
      '/payment_links/plink_Paid': [200, paidLink('plink_Paid', 'pay_L1')],
      ...refundsPage(0, [refund('rfnd_R1', 'pay_P1', 30000)]),
      // Subscriptions refused (a Live account without them, say).
      '/subscriptions?count=100&skip=0': [400, { error: { description: 'Not enabled' } }],
    });
    await expect(checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() })).rejects.toThrow(
      /^Razorpay check incomplete \(subscriptions: Razorpay answered 400: Not enabled\): \{/,
    );
    expect(asked).toEqual([
      '/payment_links/plink_Paid',
      REFUNDS,
      '/subscriptions?count=100&skip=0',
    ]);
    // The link's payment and the refund were flagged first.
    expect(sent('razorpay_flag_unrecorded')).toEqual([[linkFlag('plink_Paid', 'pay_L1')]]);
    expect(sent('razorpay_flag_unrecorded_refunds').map((found) => found.length)).toEqual([1]);
    // The step's error is the one line: no counts line besides.
    expect(logged).not.toHaveBeenCalled();
  });

  it('and when Razorpay refuses the keys, says which parts failed', async () => {
    db.links = [{ id: 'plink_a', restaurant_id: R1 }];
    const refusing = { error: { description: 'Authentication failed' } };
    const { config } = razorpayAt({
      '/payment_links/plink_a': [401, refusing],
      [REFUNDS]: [401, refusing],
      '/subscriptions?count=100&skip=0': [401, refusing],
    });
    const failure = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() }).catch(
      (error: unknown) => error as Error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(
      /^Razorpay check incomplete \(refunds: Razorpay answered 401: Authentication failed; subscriptions: Razorpay answered 401: Authentication failed\): /,
    );
    expect((failure as Error).message).toContain('"errors":1');
  });

  it('and when the database fails, after the other parts ran', async () => {
    db.errors = { razorpay_payment_links_to_check: 'connection refused' };
    const { config, asked } = razorpayAt(subscriptionsPage(0, []));
    await expect(checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() })).rejects.toThrow(
      'Razorpay check incomplete (links: Could not list the payment links to check: connection refused)',
    );
    expect(asked).toEqual([REFUNDS, '/subscriptions?count=100&skip=0']);
    expect(callsTo('razorpay_flag_unrecorded_refunds')).toHaveLength(1);
  });
});

describe('too many requests at once (429)', () => {
  const BUSY: Answer = [429, { error: { description: 'Too many requests' } }];
  const SUBSCRIPTIONS = '/subscriptions?count=100&skip=0';
  const INVOICES = '/invoices?subscription_id=sub_A&count=100&skip=0';
  /** Waits that only note how long they were asked to be. */
  const noting = () => {
    const waits: number[] = [];
    return { waits, wait: async (ms: number) => void waits.push(ms) };
  };

  it('waits and sends the request again, longer each time and by a random part', async () => {
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(0.5);
    db.links = [{ id: 'plink_Paid', restaurant_id: R2 }];
    db.toCheck = [{ id: 'sub_A', restaurant_id: R1, paid_count: 1, recorded: 0 }];
    const { config, asked } = razorpayAt({
      '/payment_links/plink_Paid': [BUSY, [200, paidLink('plink_Paid', 'pay_L1')]],
      [REFUNDS]: [BUSY, BUSY, page([refund('rfnd_R1', 'pay_P1', 30000)])],
      [SUBSCRIPTIONS]: [BUSY, page([{ id: 'sub_A', status: 'active', paid_count: 1, notes: {} }])],
      [INVOICES]: [BUSY, page([invoice('A1', 'pay_A1', 106082)])],
    });
    const { waits, wait } = noting();
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor(), wait });

    expect(waits).toEqual([2_000, 2_500, 10_000, 2_500, 2_500]);
    expect(asked).toEqual([
      ...Array<string>(2).fill('/payment_links/plink_Paid'),
      ...Array<string>(3).fill(REFUNDS),
      ...Array<string>(2).fill(SUBSCRIPTIONS),
      ...Array<string>(2).fill(INVOICES),
    ]);
    // Nothing is lost or flagged twice.
    expect(sent('razorpay_flag_unrecorded')).toEqual([
      [linkFlag('plink_Paid', 'pay_L1')],
      [autopayFlag('A1')],
    ]);
    expect(sent('razorpay_flag_unrecorded_refunds').map((found) => found.length)).toEqual([1]);
    expect(result).toMatchObject({ errors: 0, throttled: 5, requests: 9, stopped: null });
  });

  it('gives up once a run’s waits are spent, and the step fails', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    db.links = ['a', 'b'].map((id) => ({ id: `plink_${id}`, restaurant_id: R1 }));
    const { config, asked } = razorpayAt({
      '/payment_links/plink_a': BUSY,
      '/payment_links/plink_b': BUSY,
      [REFUNDS]: BUSY,
      [SUBSCRIPTIONS]: BUSY,
    });
    const { waits, wait } = noting();
    const failure = await checkRazorpay(fakeAdmin(), config, {
      now: NOW,
      run: runFor(),
      wait,
    }).catch((error: unknown) => error as Error);

    // Three waits for the first link, two for the second and the refunds; none are left then.
    expect(waits).toEqual([2_000, 8_000, 30_000, 2_000, 8_000, 2_000, 8_000]);
    expect(asked).toHaveLength(4 + 3 + 3 + 1);
    expect((failure as Error).message).toMatch(
      /^Razorpay check incomplete \(refunds: Razorpay answered 429: Too many requests; subscriptions: Razorpay answered 429: Too many requests\): /,
    );
    expect((failure as Error).message).toContain('"errors":2,"throttled":11,"stopped":null');
  });

  it('never waits longer than a run may, whatever the random parts', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    const { config } = razorpayAt({ [REFUNDS]: BUSY, [SUBSCRIPTIONS]: BUSY });
    const { waits, wait } = noting();
    await expect(
      checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor(), wait }),
    ).rejects.toThrow('Razorpay check incomplete (refunds: Razorpay answered 429');
    expect(waits).toEqual([3_000, 12_000, 45_000]);
    const { throttleBudgetMs, budgetMs } = RAZORPAY_CHECK_LIMITS;
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(throttleBudgetMs);
    // Two minutes to read in are left.
    expect(budgetMs - throttleBudgetMs).toBe(120_000);
  });

  it('sends nothing more once the requests or the time are used up', async () => {
    const busy = () => razorpayAt({ [REFUNDS]: BUSY });
    const capped = busy();
    await expect(
      checkRazorpay(fakeAdmin(), capped.config, {
        now: NOW,
        run: runFor(),
        limits: { requests: 1 },
        wait: noting().wait,
      }),
    ).rejects.toThrow('"stopped":"requests"');
    expect(capped.asked).toEqual([REFUNDS]);

    const late = busy();
    await expect(
      checkRazorpay(fakeAdmin(), late.config, { now: NOW, run: runFor(1), wait: noting().wait }),
    ).rejects.toThrow('"stopped":"time"');
    expect(late.asked).toEqual([REFUNDS]);
  });

  it('waits for no other error', async () => {
    const { config, asked } = razorpayAt({
      [REFUNDS]: [[503, { error: { description: 'Service unavailable' } }], page([])],
      ...subscriptionsPage(0, []),
    });
    const { waits, wait } = noting();
    await expect(
      checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor(), wait }),
    ).rejects.toThrow('refunds: Razorpay answered 503: Service unavailable');
    expect(waits).toEqual([]);
    expect(asked).toEqual([REFUNDS, SUBSCRIPTIONS]);
  });

  it('ends its wait when the server stops', async () => {
    const server = new AbortController();
    const { config, asked } = razorpayAt({ [REFUNDS]: BUSY });
    setTimeout(() => server.abort(), 20);
    await expect(
      checkRazorpay(fakeAdmin(), config, {
        now: NOW,
        run: { signal: server.signal, stopping: () => server.signal.aborted },
        // Longer than the test may take: only the server's stop can end it.
        limits: { throttleWaitsMs: [60_000], throttleBudgetMs: 90_000 },
      }),
    ).rejects.toThrow('refunds: Razorpay answered 429');
    expect(asked).toEqual([REFUNDS]);
  });
});

describe('the log', () => {
  it('is one line of counts, with no payment or restaurant in it', async () => {
    db.links = [{ id: 'plink_Paid', restaurant_id: R2 }];
    const { config } = razorpayAt({
      '/payment_links/plink_Paid': [200, paidLink('plink_Paid', 'pay_L1')],
      ...refundsPage(0, [refund('rfnd_R1', 'pay_P1', 30000)]),
      ...subscriptionsPage(0, []),
    });
    const result = await checkRazorpay(fakeAdmin(), config, { now: NOW, run: runFor() });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith('[razorpay-check]', JSON.stringify(result));
    const line = logged.mock.calls[0]!.join(' ');
    expect(line).not.toContain('\n');
    expect(line).not.toMatch(/pay_|plink_|rfnd_|sub_|[0-9a-f]{8}-/);
    expect(result).toEqual({
      ...NOTHING,
      links: 1,
      refunds: 1,
      found: 1,
      flagged: 1,
      open: 1,
      refundsFound: 1,
      refundsFlagged: 1,
      refundsOpen: 1,
      requests: 3,
    });
  });
});
