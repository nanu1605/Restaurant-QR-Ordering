import { describe, expect, it } from 'vitest';

import {
  parseFindings,
  readFindingFilters,
  recordedPaymentLines,
  recordedRefundLine,
} from '@/features/platform/razorpay-findings';
import type {
  RecordedFromRazorpay,
  RefundRecordedFromRazorpay,
} from '@/features/platform/razorpay-recovery';

// The Razorpay check page (docs/DECISIONS.md SA-111): the list asked for, what the database gives
// back, and what Record from Razorpay and Record refund from Razorpay did, in words.

const RESTAURANT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const PAYMENT = '11111111-1111-4111-8111-111111111111';

function finding(over: Record<string, unknown> = {}) {
  return {
    kind: 'unrecorded_payment',
    razorpay_id: 'pay_Sample01',
    restaurant_id: RESTAURANT,
    restaurant_name: 'Sample Kitchen',
    restaurant_slug: 'sample-kitchen',
    flag_kind: 'payment_link',
    razorpay_subscription_id: null,
    razorpay_invoice_id: null,
    razorpay_payment_link_id: 'plink_Sample01',
    razorpay_payment_id: null,
    amount_paise: 58882,
    at: '2026-12-04T10:00:00Z',
    found_at: '2026-12-04T21:30:00Z',
    paid_count: null,
    recorded: null,
    ...over,
  };
}

function data(rows: unknown[] = [finding()], kind = 'unrecorded_payment') {
  return {
    kind,
    page: 1,
    page_size: 50,
    total: rows.length,
    counts: { unrecorded_payment: 1, unrecorded_refund: 0, unmatched_refund: 2, paid_count_gap: 3 },
    rows,
  };
}

describe('the list asked for', () => {
  it('is the payments not recorded by default, page 1', () => {
    expect(readFindingFilters({})).toEqual({ kind: 'unrecorded_payment', page: 1 });
  });

  it('takes the other kinds and a page, and drops anything else', () => {
    expect(readFindingFilters({ kind: 'paid_count_gap', page: '3' })).toEqual({
      kind: 'paid_count_gap',
      page: 3,
    });
    expect(readFindingFilters({ kind: 'payment', page: 'two' })).toEqual({
      kind: 'unrecorded_payment',
      page: 1,
    });
  });
});

describe('what the database gives', () => {
  it('is each finding with whose it is, when, and what Razorpay counts', () => {
    const parsed = parseFindings(data());
    expect(parsed).toMatchObject({
      kind: 'unrecorded_payment',
      page: 1,
      pageSize: 50,
      total: 1,
      counts: {
        unrecorded_payment: 1,
        unrecorded_refund: 0,
        unmatched_refund: 2,
        paid_count_gap: 3,
      },
    });
    expect(parsed.rows[0]).toEqual({
      kind: 'unrecorded_payment',
      razorpayId: 'pay_Sample01',
      restaurant: { id: RESTAURANT, name: 'Sample Kitchen', slug: 'sample-kitchen' },
      flagKind: 'payment_link',
      razorpaySubscriptionId: null,
      razorpayInvoiceId: null,
      razorpayPaymentLinkId: 'plink_Sample01',
      razorpayPaymentId: null,
      amountPaise: 58882,
      at: '2026-12-04T10:00:00Z',
      foundAt: '2026-12-04T21:30:00Z',
      paidCount: null,
      recorded: null,
    });
  });

  it('has no restaurant for a refund matching no payment', () => {
    const [row] = parseFindings(
      data(
        [
          finding({
            kind: 'unmatched_refund',
            razorpay_id: 'rfnd_Sample01',
            restaurant_id: null,
            restaurant_name: null,
            restaurant_slug: null,
            flag_kind: null,
            razorpay_payment_link_id: null,
            razorpay_payment_id: 'pay_Sample02',
            amount_paise: 500,
          }),
        ],
        'unmatched_refund',
      ),
    ).rows;
    expect(row!.restaurant).toBeNull();
    expect(row!.razorpayPaymentId).toBe('pay_Sample02');
  });

  it('refuses an answer that isn’t one', () => {
    expect(() => parseFindings(data([], 'payment'))).toThrow();
    expect(() => parseFindings(data([finding({ flag_kind: 'cash' })]))).toThrow();
    expect(() => parseFindings({ ...data(), counts: { unrecorded_payment: 1 } })).toThrow();
  });
});

const recorded = (over: Partial<RecordedFromRazorpay> = {}): RecordedFromRazorpay => ({
  result: 'applied',
  paymentId: PAYMENT,
  restaurantId: RESTAURANT,
  amountPaise: 106082,
  paidAt: '2026-12-04T10:00:00Z',
  beforeTaxInvoices: false,
  invoice: 'issued',
  invoiceNumber: 'MM/2026-27/00042',
  refundedPaise: 0,
  razorpayRefundedPaise: 0,
  synced: null,
  refundsToRecord: [],
  ...over,
});

describe('a payment recorded from Razorpay, in words', () => {
  it('says what was recorded and the tax invoice issued', () => {
    expect(recordedPaymentLines(recorded())).toEqual([
      'Recorded ₹1,060.82, paid 4 Dec 2026.',
      'The restaurant’s subscription follows it, as if the webhook had come.',
      'Tax invoice MM/2026-27/00042 issued.',
    ]);
  });

  it('says why the subscription stays as it is', () => {
    expect(recordedPaymentLines(recorded({ result: 'stale' }))[1]).toBe(
      'MenuMesh already knew of a later change to this autopay, so its state stays as it is: the money and the period it paid for are recorded.',
    );
    expect(recordedPaymentLines(recorded({ result: 'not_current' }))[1]).toBe(
      'It was a charge of an autopay the restaurant has since left, so its subscription stays as it is: the money is recorded.',
    );
    expect(recordedPaymentLines(recorded({ result: 'unexpected' }))).toHaveLength(2);
  });

  it('says when there is no invoice yet, or none at all', () => {
    expect(recordedPaymentLines(recorded({ invoice: 'pending', invoiceNumber: null }))).toContain(
      'Its tax invoice isn’t issued yet: it is tried again by itself (see Pending and held).',
    );
    expect(
      recordedPaymentLines(
        recorded({ invoice: 'none', invoiceNumber: null, beforeTaxInvoices: true, paidAt: null }),
      ),
    ).toEqual([
      'Recorded ₹1,060.82.',
      'The restaurant’s subscription follows it, as if the webhook had come.',
      'No MM tax invoice: the money came before GST invoices began, so it was invoiced by hand (MMH series).',
    ]);
  });

  it('says whether the autopay was saved after, the refunds matched, and refunds unknown', () => {
    expect(recordedPaymentLines(recorded({ synced: true }))).toContain(
      'What Razorpay says of the autopay now is saved too.',
    );
    expect(recordedPaymentLines(recorded({ synced: false }))).toContain(
      'What Razorpay says of the autopay now couldn’t be saved: use Sync from Razorpay on the restaurant’s page.',
    );
    expect(recordedPaymentLines(recorded({ refundedPaise: 30000 }))).toContain(
      'Refunds Razorpay reported before it was recorded (₹300.00) are now matched to it, with their credit notes.',
    );
    expect(recordedPaymentLines(recorded({ refundsToRecord: null }))).toContain(
      'Razorpay couldn’t be asked about its refunds: check them in the Razorpay Dashboard, and record any by its refund ID.',
    );
  });
});

describe('a refund recorded from Razorpay, in words', () => {
  const refund = (over: Partial<RefundRecordedFromRazorpay> = {}): RefundRecordedFromRazorpay => ({
    result: 'applied',
    refundId: '22222222-2222-4222-8222-222222222222',
    paymentId: PAYMENT,
    restaurantId: RESTAURANT,
    amountPaise: 30000,
    refundedAt: '2026-12-05T04:00:00Z',
    creditNoteId: '33333333-3333-4333-8333-333333333333',
    creditNoteNumber: 'CN/2026-27/00007',
    creditNote: 'issued',
    hold: null,
    ...over,
  });

  it('names its credit note', () => {
    expect(recordedRefundLine(refund())).toBe(
      'Recorded the refund of ₹300.00, made 5 Dec 2026. Credit note CN/2026-27/00007 issued.',
    );
  });

  it('says why there is none, or that it follows', () => {
    expect(
      recordedRefundLine(
        refund({
          creditNote: 'held',
          hold: 'fully_credited',
          creditNoteId: null,
          creditNoteNumber: null,
        }),
      ),
    ).toBe(
      'Recorded the refund of ₹300.00, made 5 Dec 2026. No credit note: Its invoice is credited in full already.',
    );
    expect(
      recordedRefundLine(
        refund({ creditNote: 'pending', creditNoteId: null, creditNoteNumber: null }),
      ),
    ).toBe(
      'Recorded the refund of ₹300.00, made 5 Dec 2026. Its credit note isn’t issued yet: it is tried again by itself.',
    );
  });
});
