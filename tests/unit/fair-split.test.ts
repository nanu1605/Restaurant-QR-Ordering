import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type BillShare, parseBillDetail, parseBillingSessions } from '@/features/billing/bill';
import { BillDocument } from '@/features/billing/components/bill-document';
import {
  moveDishesSchema,
  receiveShareSchema,
  splitBillSchema,
  undoPaymentSchema,
} from '@/features/billing/schemas';
import {
  changeWarning,
  dishesOf,
  isOwed,
  leftBehindDishes,
  shareContents,
  shareNews,
  shareStatus,
} from '@/features/billing/split';
import { billUpiQr, shareUpiQrs } from '@/features/billing/upi-qr';
import { dbErrorMessage } from '@/lib/db-errors';

// One bill paid in shares (docs/DECISIONS.md P11-23): what the staff's screens read and say about it. The
// amounts themselves are the database's (473_fair_split.test.sql).

const qr = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('qrcode', () => ({
  default: {
    toString: async (url: string) => {
      qr.urls.push(url);
      return `<svg>${qr.urls.length}</svg>`;
    },
  },
}));

const TZ = 'Asia/Kolkata';
const AT = '2027-01-01T20:42:00+05:30';

const LINE = {
  name: 'Paneer Tikka',
  variant: null,
  qty: 1,
  unit_price_paise: 28000,
  line_total_paise: 28000,
  food_type: 'veg',
};

const bill = {
  id: 'b1',
  is_sample: false,
  invoice_number: 'INV/2026-27/00042',
  document_type: 'bill',
  status: 'active',
  payment_status: 'unpaid',
  table_label: '5',
  waiter_name: null,
  generated_at: AT,
  generated_by_name: 'Priya',
  lines: [LINE],
  restaurant: { name: 'Spice Route' },
  gst_mode: 'none',
  gst_rate_bps: 0,
  prices_include_tax: false,
  discount_type: 'none',
  discount_value: 0,
  discount_reason: null,
  service_charge_bps: 0,
  print_count: 0,
  paid_at: null,
  void_reason: null,
  voided_at: null,
  voided_by_name: null,
  subtotal_paise: 124000,
  discount_paise: 0,
  service_charge_paise: 0,
  taxable_paise: 124000,
  cgst_paise: 0,
  sgst_paise: 0,
  total_tax_paise: 0,
  round_off_paise: 0,
  grand_total_paise: 124000,
};

const print = {
  paper_width: '80mm',
  timezone: TZ,
  print_waiter_on_bill: true,
  show_branding: false,
  upi: { vpa: 'cafe@upi', payee_name: 'Spice Route' },
};

const share = (number: number, rupees: number, more: object = {}) => ({
  number,
  amount_paise: rupees * 100,
  moved_paise: 0,
  claimed_at: null,
  claimed_paise: null,
  payment: null,
  ...more,
});
const dish = (id: string, name: string, shareNumber: number | null, more: object = {}) => ({
  id,
  name,
  variant: null,
  addons: [],
  quantity: 1,
  total_paise: 24000,
  share_number: shareNumber,
  ...more,
});
const PAID = { id: 'p1', mode: 'upi', created_at: AT };

/** The owner's example: share 1 received, 2 says paid, 3 not paid. */
const split = {
  mode: 'dishes',
  closed_at: AT,
  shares: [
    share(1, 420, { payment: PAID }),
    share(2, 380, { claimed_at: AT, claimed_paise: 38000 }),
    share(3, 440),
  ],
  dishes: [
    dish('d1', 'Paneer Tikka', 1),
    dish('d2', 'Butter Naan', 1, { quantity: 2 }),
    dish('d3', 'Dal Makhani', 2, { variant: 'Half', addons: ['Butter'] }),
    dish('d4', 'Lassi', null),
  ],
};

const detail = (more: object = {}) =>
  parseBillDetail({
    now: AT,
    bill,
    print,
    updated_at: '2027-01-01T15:12:00.123456+00:00',
    received_paise: 42000,
    split,
    session: { id: 's1', status: 'billed', opened_at: AT },
    payments: [
      {
        id: 'p1',
        mode: 'upi',
        amount_paise: 42000,
        reference: null,
        is_void: false,
        share_number: 1,
        created_at: AT,
        recorded_by_name: 'Priya',
      },
    ],
    audit: [],
    reopen: { allowed: false, blocker: 'window', until: null },
    features: { split_payments: true },
    ...more,
  });

describe('a split bill as staff read it', () => {
  it('parses the shares, their payments and whose each dish is', () => {
    const { split: parsed, payments, receivedPaise, updatedAt } = detail();
    expect(parsed).toMatchObject({ mode: 'dishes', closedAt: AT });
    expect(parsed!.shares[0]).toEqual({
      number: 1,
      amountPaise: 42000,
      movedPaise: 0,
      claimedAt: null,
      claimedPaise: null,
      payment: { id: 'p1', mode: 'upi', createdAt: AT },
    });
    expect(parsed!.dishes[3]).toMatchObject({ id: 'd4', shareNumber: null, totalPaise: 24000 });
    expect(payments[0]!.shareNumber).toBe(1);
    expect(receivedPaise).toBe(42000);
    expect(updatedAt).toBe('2027-01-01T15:12:00.123456+00:00');
  });

  it('reads a bill from before there were shares', () => {
    const {
      split: parsed,
      payments,
      receivedPaise,
    } = detail({
      split: undefined,
      received_paise: undefined,
      payments: [
        {
          id: 'p1',
          mode: 'cash',
          amount_paise: 124000,
          reference: null,
          is_void: false,
          created_at: AT,
          recorded_by_name: null,
        },
      ],
    });
    expect([parsed, receivedPaise, payments[0]!.shareNumber]).toEqual([null, 0, null]);
  });

  it('says what each share is for and how far it is', () => {
    const parsed = detail().split!;
    const [one, two, three] = parsed.shares as [BillShare, BillShare, BillShare];
    expect(parsed.shares.map((s) => shareContents(parsed, s))).toEqual([
      'Paneer Tikka, 2 × Butter Naan',
      'Dal Makhani (Half) + Butter',
      'Only what is shared',
    ]);
    expect(dishesOf(parsed, null)).toBe('Lassi');
    expect(parsed.shares.map((s) => shareStatus(s, false, TZ))).toEqual([
      'Received · UPI',
      'Says paid 8:42 pm',
      'Not paid',
    ]);
    expect(parsed.shares.map(isOwed)).toEqual([false, true, true]);
    // The amount the phone had shown, once it is no longer the share's.
    expect(shareStatus({ ...two, amountPaise: 82000 }, false, TZ)).toBe(
      'Says paid ₹380 at 8:42 pm',
    );
    expect(shareStatus({ ...three, amountPaise: 0 }, false, TZ)).toBe('Nothing to pay');
    expect(isOwed({ ...three, amountPaise: 0 })).toBe(false);
    // Paid in one go, without that share being received.
    expect(shareStatus(two, true, TZ)).toBe('Paid with the rest');
    expect(shareStatus(one, true, TZ)).toBe('Received · UPI');
  });

  it('lists no dishes once the rest is divided equally', () => {
    const parsed = detail({ split: { ...split, mode: 'equal', dishes: [] } }).split!;
    expect(parsed.shares.map((s) => shareContents(parsed, s))).toEqual([
      '',
      'Equal part',
      'Equal part',
    ]);
  });

  it('keeps the dishes of a share that went to the others in sight', () => {
    const parsed = detail({
      split: { ...split, shares: split.shares.filter((s) => s.number !== 2) },
    }).split!;
    expect(leftBehindDishes(parsed)).toBe('Dal Makhani (Half) + Butter');
    expect(leftBehindDishes(detail().split!)).toBe('');
  });

  it('warns before amounts change that a guest paid or that are on paper', () => {
    const parsed = detail().split!;
    expect(changeWarning(parsed)).toBe(
      'Share 2 says ₹380 is paid. Check that money first: the amounts change if you go on.',
    );
    const unclaimed = { ...parsed, shares: [parsed.shares[0]!, parsed.shares[2]!] };
    expect(changeWarning(unclaimed)).toBe(
      'If the shares were printed, the amounts on that paper won’t be right any more.',
    );
    expect(changeWarning({ ...unclaimed, closedAt: null })).toBeNull();
  });

  it('reads out what changed, and nothing when nothing did', () => {
    const before = detail({ split: { ...split, shares: [share(1, 420), share(2, 380)] } }).split!;
    const after = (...shares: object[]) => detail({ split: { ...split, shares } }).split!;
    expect(shareNews(before, before)).toBe('');
    expect(shareNews(before, after(share(1, 420, { payment: PAID }), share(2, 380)))).toBe(
      'Share 1 received.',
    );
    expect(
      shareNews(
        before,
        after(share(1, 420), share(2, 380, { claimed_at: AT, claimed_paise: 38000 })),
      ),
    ).toBe('Share 2 says it is paid.');
    expect(shareNews(before, after(share(1, 300), share(2, 250), share(3, 250)))).toBe(
      'The amounts of the shares changed.',
    );
    expect(shareNews(after(share(1, 420, { payment: PAID }), share(2, 380)), before)).toBe(
      'Share 1 isn’t paid any more.',
    );
    expect(shareNews(null, before)).toBe('The bill is split into 2 shares.');
    expect(shareNews(before, null)).toBe('The bill isn’t split any more.');
    expect(shareNews(null, null)).toBe('');
  });

  it('parses the bills still waiting for payment', () => {
    const parsed = parseBillingSessions(
      {
        now: AT,
        sessions: [],
        unpaid: [
          {
            id: 'b1',
            invoice_number: 'INV/1',
            table_label: '5',
            order_type: 'dine_in',
            generated_at: AT,
            grand_total_paise: 124000,
            received_paise: 42000,
            shares: 3,
            shares_received: 1,
            claimed: [2],
          },
        ],
        unpaid_total: 31,
      },
      1,
    );
    expect(parsed.unpaidTotal).toBe(31);
    expect(parsed.unpaid).toEqual([
      {
        id: 'b1',
        invoiceNumber: 'INV/1',
        tableLabel: '5',
        generatedAt: AT,
        grandTotalPaise: 124000,
        receivedPaise: 42000,
        shares: 3,
        sharesReceived: 1,
        claimed: [2],
      },
    ]);
  });
});

describe('the UPI codes of the shares', () => {
  beforeEach(() => {
    qr.urls.length = 0;
  });

  it('asks each unpaid share for its own amount, naming the bill and the share', async () => {
    const { bill: parsedBill, print: settings, split: parsed } = detail();
    const codes = await shareUpiQrs(parsedBill, settings, parsed);
    expect(Object.keys(codes)).toEqual(['2', '3']);
    expect(qr.urls).toEqual([
      'upi://pay?pa=cafe@upi&pn=Spice%20Route&am=380.00&cu=INR&tn=INV%2F2026-27%2F00042%20Share%202',
      'upi://pay?pa=cafe@upi&pn=Spice%20Route&am=440.00&cu=INR&tn=INV%2F2026-27%2F00042%20Share%203',
    ]);
  });

  it('asks for what is still due on the bill’s own code, and says so under it', async () => {
    const { bill: unpaid, print: settings } = detail();
    const captions: string[] = [];
    for (const [parsedBill, received] of [
      [unpaid, 0],
      [unpaid, 42000],
      [{ ...unpaid, paymentStatus: 'paid' as const }, 124000],
    ] as const) {
      const upi = await billUpiQr(parsedBill, settings, received);
      const html = renderToStaticMarkup(
        createElement(BillDocument, { bill: parsedBill, print: settings, upi }),
      );
      captions.push(/Scan to pay[^<]*/.exec(html)![0]);
    }
    expect(qr.urls.map((url) => /am=([\d.]+)/.exec(url)![1])).toEqual([
      '1240.00',
      '820.00',
      '1240.00',
    ]);
    expect(captions).toEqual([
      'Scan to pay ₹1,240 to Spice Route',
      'Scan to pay the remaining ₹820 to Spice Route',
      'Scan to pay ₹1,240 to Spice Route',
    ]);
  });

  it('makes none without a UPI QR on bills, for a bill that is paid or void, or without a split', async () => {
    const { bill: parsedBill, print: settings, split: parsed } = detail();
    expect(await shareUpiQrs(parsedBill, { ...settings, upi: null }, parsed)).toEqual({});
    expect(await shareUpiQrs(parsedBill, settings, null)).toEqual({});
    expect(await shareUpiQrs({ ...parsedBill, paymentStatus: 'paid' }, settings, parsed)).toEqual(
      {},
    );
    expect(await shareUpiQrs({ ...parsedBill, status: 'void' }, settings, parsed)).toEqual({});
    expect(qr.urls).toEqual([]);
  });
});

describe('what staff send', () => {
  const billId = '0b0f8f6e-6c1c-4a5e-9a39-5b6a2f6f1a11';
  const dishId = '1b0f8f6e-6c1c-4a5e-9a39-5b6a2f6f1a11';

  it('is a split between 2 and 20 people, or dishes for shares 1 to 50', () => {
    expect(splitBillSchema.safeParse({ billId, mode: 'dishes' }).success).toBe(true);
    for (const people of [1, 21, 2.5]) {
      expect(splitBillSchema.safeParse({ billId, mode: 'equal', people }).success).toBe(false);
    }
    const move = (shareNumber: unknown) =>
      moveDishesSchema.safeParse({ billId, dishes: [{ id: dishId, shareNumber }] }).success;
    expect([move(null), move(1), move(50), move(0), move(51)]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(moveDishesSchema.safeParse({ billId, dishes: [] }).success).toBe(false);
  });

  it('is a share’s payment of at least a paisa, with a tidy reference', () => {
    const payment = { billId, shareNumber: 2, amountPaise: 38000, mode: 'upi', reference: ' 42 ' };
    expect(receiveShareSchema.parse(payment).reference).toBe('42');
    expect(receiveShareSchema.safeParse({ ...payment, amountPaise: 0 }).success).toBe(false);
    expect(receiveShareSchema.safeParse({ ...payment, mode: 'cheque' }).success).toBe(false);
    expect(receiveShareSchema.safeParse({ ...payment, reference: 'x'.repeat(101) }).success).toBe(
      false,
    );
    expect(undoPaymentSchema.safeParse({ billId, paymentId: 'p1' }).success).toBe(false);
  });

  it('gets a refusal in words', () => {
    for (const code of [
      'SPLIT_LOCKED',
      'SPLIT_CHANGED',
      'SHARE_RECEIVED',
      'NO_OTHER_SHARE',
      'PAYMENT_UNDONE',
      'SPLIT_PAID',
    ]) {
      expect(dbErrorMessage({ code: 'P0001', message: code })).toMatch(/\.$/);
    }
  });
});
