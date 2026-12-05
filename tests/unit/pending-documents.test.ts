import { describe, expect, it } from 'vitest';

import {
  parsePendingDocuments,
  paymentHow,
  pendingReason,
  readPendingFilters,
  refundHow,
} from '@/features/invoices/pending-documents';

// Pending and held (docs/DECISIONS.md SA-101, SA-110): the list asked for, what the database gives
// back, and why each document waits, in words, never a bare code.

const RESTAURANT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const PAYMENT = '11111111-1111-4111-8111-111111111111';
const REFUND = '22222222-2222-4222-8222-222222222222';
const PENDING = '33333333-3333-4333-8333-333333333333';

function row(over: Record<string, unknown> = {}) {
  return {
    pending_id: PENDING,
    payment_id: PAYMENT,
    refund_id: null,
    restaurant_id: RESTAURANT,
    restaurant_name: 'Sample Kitchen',
    restaurant_slug: 'sample-kitchen',
    payment: {
      amount_paise: 106082,
      source: 'manual',
      manual_mode: 'upi',
      razorpay_payment_id: null,
      paid_at: '2026-12-04T18:30:00Z',
    },
    refund: null,
    invoice_number: null,
    error: 'SERIES_FULL (MM/2026-27)',
    hold: null,
    attempts: 2,
    since: '2026-12-05T04:00:00Z',
    last_attempt_at: '2026-12-05T04:01:00Z',
    next_attempt_at: '2026-12-05T04:06:00Z',
    ...over,
  };
}

function data(rows: unknown[] = [row()], list = 'invoices') {
  return {
    list,
    page: 1,
    page_size: 50,
    total: rows.length,
    counts: { invoices: 1, credit_notes: 2, held: 3, refunds: 0 },
    rows,
  };
}

describe('the list asked for', () => {
  it('is the invoices not issued by default, page 1', () => {
    expect(readPendingFilters({})).toEqual({ list: 'invoices', page: 1 });
  });

  it('takes the other lists and a page, and drops anything else', () => {
    expect(readPendingFilters({ list: 'held', page: '2' })).toEqual({ list: 'held', page: 2 });
    expect(readPendingFilters({ list: 'emails', page: '-1' })).toEqual({
      list: 'invoices',
      page: 1,
    });
  });
});

describe('what the database gives', () => {
  it('is each row with its restaurant, payment, refund and tries', () => {
    const parsed = parsePendingDocuments(
      data([
        row(),
        row({
          pending_id: null,
          error: null,
          attempts: null,
          last_attempt_at: null,
          next_attempt_at: null,
        }),
      ]),
    );
    expect(parsed).toMatchObject({
      list: 'invoices',
      page: 1,
      pageSize: 50,
      total: 2,
      counts: { invoices: 1, credit_notes: 2, held: 3, refunds: 0 },
    });
    expect(parsed.rows[0]).toEqual({
      pendingId: PENDING,
      paymentId: PAYMENT,
      refundId: null,
      restaurant: { id: RESTAURANT, name: 'Sample Kitchen', slug: 'sample-kitchen' },
      payment: {
        amountPaise: 106082,
        source: 'manual',
        manualMode: 'upi',
        razorpayPaymentId: null,
        paidAt: '2026-12-04T18:30:00Z',
      },
      refund: null,
      invoiceNumber: null,
      error: 'SERIES_FULL (MM/2026-27)',
      hold: null,
      attempts: 2,
      since: '2026-12-05T04:00:00Z',
      lastAttemptAt: '2026-12-05T04:01:00Z',
      nextAttemptAt: '2026-12-05T04:06:00Z',
    });
    expect(parsed.rows[1]!.pendingId).toBeNull();
  });

  it('carries a refund for a credit note', () => {
    const parsed = parsePendingDocuments(
      data(
        [
          row({
            refund_id: REFUND,
            refund: {
              amount_paise: 30000,
              source: 'razorpay',
              manual_mode: null,
              razorpay_refund_id: 'rfnd_Sample01',
              refunded_at: '2026-12-05T03:00:00Z',
            },
            invoice_number: 'MM/2026-27/00042',
            error: 'INVOICE_FULLY_CREDITED',
            hold: 'fully_credited',
            next_attempt_at: null,
          }),
        ],
        'held',
      ),
    );
    expect(parsed.rows[0]!.refund).toEqual({
      amountPaise: 30000,
      source: 'razorpay',
      manualMode: null,
      razorpayRefundId: 'rfnd_Sample01',
      refundedAt: '2026-12-05T03:00:00Z',
    });
    expect(parsed.rows[0]!.invoiceNumber).toBe('MM/2026-27/00042');
  });

  it('refuses an answer that isn’t one', () => {
    expect(() => parsePendingDocuments(data([], 'emails'))).toThrow();
    expect(() => parsePendingDocuments(data([row({ hold: 'lost' })]))).toThrow();
    expect(() => parsePendingDocuments({ ...data(), counts: { invoices: 1 } })).toThrow();
  });
});

describe('why a document waits', () => {
  it('words the database’s codes as the app does', () => {
    expect(
      pendingReason({ pendingId: PENDING, error: 'SERIES_FULL (MM/2026-27)', hold: null }),
    ).toBe(
      'The MM/2026-27 series has used all 99,999 numbers. Contact the developer to add a series.',
    );
    expect(pendingReason({ pendingId: PENDING, error: 'INVOICE_PENDING', hold: null })).toBe(
      'Its invoice isn’t issued yet: the credit note follows it.',
    );
    expect(
      pendingReason({
        pendingId: PENDING,
        error: 'SQLSTATE 23514 (tax_invoices_printable)',
        hold: null,
      }),
    ).toBe(
      'Issuing it failed (SQLSTATE 23514 (tax_invoices_printable)). It is tried again by itself; if it keeps failing, ask the developer.',
    );
  });

  it('says why a credit note is held, for the CA', () => {
    expect(
      pendingReason({ pendingId: PENDING, error: 'NO_TAX_INVOICE', hold: 'no_tax_invoice' }),
    ).toBe('Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.');
    expect(
      pendingReason({
        pendingId: PENDING,
        error: 'CREDIT_NOTE_TIME_LIMIT (2027-11-30)',
        hold: 'time_limit',
      }),
    ).toBe('Past 30 November after the invoice’s financial year. Ask the CA.');
  });

  it('says when nothing will try again', () => {
    expect(pendingReason({ pendingId: null, error: null, hold: null })).toBe(
      'Nothing will try it again: ask the developer.',
    );
  });
});

describe('how the money moved', () => {
  it('came: autopay, a link, or the mode recorded by hand', () => {
    const payment = parsePendingDocuments(data()).rows[0]!.payment;
    expect(paymentHow(payment)).toBe('UPI');
    expect(paymentHow({ ...payment, source: 'razorpay', manualMode: null })).toBe('Autopay');
    expect(paymentHow({ ...payment, source: 'payment_link', manualMode: null })).toBe(
      'Payment link',
    );
  });

  it('went back: through Razorpay, or the mode recorded by hand', () => {
    const refund = {
      amountPaise: 100,
      source: 'manual' as const,
      manualMode: 'bank_transfer' as const,
      razorpayRefundId: null,
      refundedAt: '2026-12-05T03:00:00Z',
    };
    expect(refundHow(refund)).toBe('Bank transfer');
    expect(refundHow({ ...refund, source: 'razorpay', manualMode: null })).toBe('Razorpay refund');
  });
});
