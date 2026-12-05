import { readdirSync, readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  creditTaxInvoiceInError,
  recordRefund,
  reissueTaxInvoice,
} from '@/features/invoices/actions';
import {
  CREDIT_NOTE_HOLD_LABELS,
  CREDIT_NOTE_HOLDS,
  CREDIT_NOTE_REASON_LABELS,
  CREDIT_NOTE_REASONS,
  creditNoteLastDay,
  creditNoteTimeLimitPassed,
  invoiceCorrectionPatch,
  invoiceCorrectionSchema,
  parseCreditNoteIssued,
  parseInvoiceReissued,
  parseRefundRecorded,
  refundPatch,
  refundSchema,
  type RefundInput,
} from '@/features/invoices/credit-notes';
import {
  creditNoteSplit,
  creditNoteSplits,
  taxSplit,
  type TaxSplit,
} from '@/features/invoices/tax';
import { todayInIndia } from '@/features/platform/platform';
import { addDays } from '@/lib/date-range';
import { dbErrorMessage, GENERIC_ERROR } from '@/lib/db-errors';
import { formatINR } from '@/lib/money';

// Refunds and credit notes (docs/DECISIONS.md SA-110; the plan's issues 3 and 10). The database
// issues them (pgTAP 697 runs these same split cases); these are the previews, the forms' rules,
// the results' shapes and the team's three actions.

const auth = vi.hoisted(() => ({ requirePlatformPermission: vi.fn(async () => ({ id: 'u1' })) }));
const db = vi.hoisted(() => ({ rpc: vi.fn() }));
const cache = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/cache', () => cache);
// What an action leaves for after its answer: the tax documents job (docs/DECISIONS.md SA-109).
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
vi.mock('@/lib/auth/guards', () => auth);
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: db.rpc }) }));

const MIGRATION = readFileSync(
  'supabase/migrations/20261205100400_credit_notes_refunds.sql',
  'utf8',
);
const MIGRATIONS = readdirSync('supabase/migrations')
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(`supabase/migrations/${name}`, 'utf8'));
/** A public function's latest definition across the migrations, or '' when none has it. */
function latestDefinition(name: string): string {
  for (const text of [...MIGRATIONS].reverse()) {
    const start = text.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
    if (start >= 0) return text.slice(start, text.indexOf('\n$$;', start));
  }
  return '';
}

const PAYMENT = '0b6f6f0e-7d0a-4c55-9d0e-2a6d8f4f1a01';
const INVOICE = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const REFUND = '7e9a1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c';
const NOTE = '9f8e7d6c-5b4a-4392-8170-6e5d4c3b2a10';
const REQUEST = '2b4d6f80-1a3c-4e5f-9a7b-c9d1e3f5a7b9';

const split = (taxable: number, cgst: number, sgst: number, igst: number): TaxSplit => ({
  taxablePaise: taxable,
  cgstPaise: cgst,
  sgstPaise: sgst,
  igstPaise: igst,
});
const sum = (notes: TaxSplit[]): TaxSplit =>
  notes.reduce(
    (total, note) =>
      split(
        total.taxablePaise + note.taxablePaise,
        total.cgstPaise + note.cgstPaise,
        total.sgstPaise + note.sgstPaise,
        total.igstPaise + note.igstPaise,
      ),
    split(0, 0, 0, 0),
  );
const totalOf = (note: TaxSplit) =>
  note.taxablePaise + note.cgstPaise + note.sgstPaise + note.igstPaise;

describe('the cumulative split', () => {
  it('credits a 300 refund of the setup fee’s 588.82, then exactly what is left', () => {
    expect(creditNoteSplits([30000, 28882], true)).toEqual([
      split(25424, 2288, 2288, 0),
      split(24476, 2203, 2203, 0),
    ]);
    expect(creditNoteSplit(30000, 28882, true)).toEqual(split(24476, 2203, 2203, 0));
  });

  it('does the same for an IGST invoice', () => {
    expect(creditNoteSplits([30000, 28882], false)).toEqual([
      split(25424, 0, 0, 4576),
      split(24476, 0, 0, 4406),
    ]);
  });

  it('credits Growth’s 1060.82 refunded in four parts of odd sizes, to exactly the invoice', () => {
    const notes = creditNoteSplits([1, 999, 50000, 55082], true);
    expect(notes).toEqual([
      split(1, 0, 0, 0),
      split(846, 76, 77, 0),
      split(42373, 3814, 3813, 0),
      split(46680, 4201, 4201, 0),
    ]);
    expect(sum(notes)).toEqual(taxSplit(106082, true));
  });

  it('never goes below nothing, totals each refund, and adds up to the invoice', () => {
    // The refunds pgTAP 697 tries: a payment refunded in three parts, within and outside the state.
    for (let total = 3; total <= 30000; total += 37) {
      const third = Math.floor(total / 3);
      const intra = total % 2 === 0;
      const refunds = [third, third, total - 2 * third];
      const notes = creditNoteSplits(refunds, intra);
      notes.forEach((note, index) => {
        expect(Math.min(...Object.values(note))).toBeGreaterThanOrEqual(0);
        expect(totalOf(note)).toBe(refunds[index]);
        expect(Math.abs(note.cgstPaise - note.sgstPaise)).toBeLessThanOrEqual(1);
        if (!intra) expect(note.cgstPaise + note.sgstPaise).toBe(0);
      });
      expect(sum(notes)).toEqual(taxSplit(total, intra));
    }
  });

  it('refuses what isn’t a refund in paise', () => {
    expect(() => creditNoteSplit(0, -1, true)).toThrow(RangeError);
    expect(() => creditNoteSplit(0, 1.5, true)).toThrow(RangeError);
    expect(() => creditNoteSplit(-1, 100, true)).toThrow(RangeError);
  });
});

describe('the 30 November time limit', () => {
  it('is 30 November after the invoice’s financial year', () => {
    expect(creditNoteLastDay('2026-27')).toBe('2027-11-30');
    expect(creditNoteLastDay('2025-26')).toBe('2026-11-30');
    expect(creditNoteLastDay('2099-00')).toBe('2100-11-30');
    expect(MIGRATION).toContain('make_date(left(p_financial_year, 4)::int + 1, 11, 30)');
  });

  it('passes at midnight in India, whatever the instant', () => {
    expect(creditNoteTimeLimitPassed('2026-27', new Date('2027-11-30T23:59:59+05:30'))).toBe(false);
    expect(creditNoteTimeLimitPassed('2026-27', new Date('2027-12-01T00:00:00+05:30'))).toBe(true);
    // 18:30 on 30 November in UTC is already 1 December in India.
    expect(creditNoteTimeLimitPassed('2026-27', new Date('2027-11-30T18:29:59Z'))).toBe(false);
    expect(creditNoteTimeLimitPassed('2026-27', new Date('2027-11-30T18:30:00Z'))).toBe(true);
    expect(creditNoteTimeLimitPassed('2026-27', new Date('2026-12-04T10:00:00+05:30'))).toBe(false);
  });

  it('refuses what isn’t a financial year', () => {
    for (const year of ['2026', '26-27', '2026-2027', '']) {
      expect(() => creditNoteLastDay(year), year).toThrow(RangeError);
    }
  });
});

describe('reasons and holds', () => {
  it('are the database’s', () => {
    const listed = (pattern: RegExp) =>
      [...(MIGRATION.match(pattern)?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(listed(/reason text not null check \(reason in \(([^)]*)\)\)/)).toEqual([
      ...CREDIT_NOTE_REASONS,
    ]);
    expect(listed(/hold text check \(hold in \(([^)]*)\)\)/)).toEqual([...CREDIT_NOTE_HOLDS]);
  });

  it('each have words', () => {
    for (const reason of CREDIT_NOTE_REASONS)
      expect(CREDIT_NOTE_REASON_LABELS[reason]).toBeTruthy();
    for (const hold of CREDIT_NOTE_HOLDS) expect(CREDIT_NOTE_HOLD_LABELS[hold]).toBeTruthy();
  });
});

const refund = (overrides: Partial<RefundInput> = {}): RefundInput => ({
  amount: '300',
  mode: 'upi',
  reason: 'Onboarding not begun',
  clientRequestId: REQUEST,
  ...overrides,
});
const issues = (input: unknown, schema: typeof refundSchema | typeof invoiceCorrectionSchema) => {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? {}
    : Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.'), issue.message]));
};

describe('refundSchema', () => {
  it('takes a refund made by hand, as platform_record_refund wants it', () => {
    const parsed = refundSchema.parse(refund({ reason: '  Onboarding not begun ' }));
    expect(refundPatch(parsed)).toEqual({
      amount_paise: 30000,
      mode: 'upi',
      refunded_on: null,
      reason: 'Onboarding not begun',
      client_request_id: REQUEST,
    });
    const today = todayInIndia();
    expect(
      refundPatch(refundSchema.parse(refund({ amount: '₹1,000.50', refundedOn: today }))),
    ).toMatchObject({ amount_paise: 100050, refunded_on: today });
  });

  it('refuses nothing to refund, a mode it doesn’t know, no reason and no request', () => {
    expect(issues(refund({ amount: '0' }), refundSchema)).toHaveProperty('amount');
    expect(issues(refund({ amount: '3.005' }), refundSchema)).toHaveProperty('amount');
    expect(issues(refund({ amount: 'three hundred' }), refundSchema)).toHaveProperty('amount');
    expect(issues(refund({ mode: 'card' as RefundInput['mode'] }), refundSchema)).toEqual({
      mode: 'Choose how the money went back.',
    });
    expect(issues(refund({ reason: '   ' }), refundSchema)).toEqual({
      reason: 'Say why, for the audit log.',
    });
    expect(issues(refund({ reason: 'x'.repeat(501) }), refundSchema)).toHaveProperty('reason');
    expect(issues(refund({ clientRequestId: 'again' }), refundSchema)).toHaveProperty(
      'clientRequestId',
    );
  });

  it('takes the day it went back up to today in India, within the last year', () => {
    const today = todayInIndia();
    expect(issues(refund({ refundedOn: addDays(today, 1) }), refundSchema)).toEqual({
      refundedOn: 'Choose today or an earlier day.',
    });
    expect(issues(refund({ refundedOn: addDays(today, -400) }), refundSchema)).toEqual({
      refundedOn: 'Choose a day in the last year.',
    });
    expect(issues(refund({ refundedOn: 'soon' }), refundSchema)).toEqual({
      refundedOn: 'Choose a date.',
    });
    // Emptied by hand, it is asked for rather than taken as today.
    expect(issues(refund({ refundedOn: '' }), refundSchema)).toEqual({
      refundedOn: 'Choose a date.',
    });
    expect(issues(refund({ refundedOn: addDays(today, -365) }), refundSchema)).toEqual({});
  });
});

describe('invoiceCorrectionSchema', () => {
  it('takes why, and the request', () => {
    const parsed = invoiceCorrectionSchema.parse({
      reason: ' The GSTIN was missing ',
      clientRequestId: REQUEST,
    });
    expect(invoiceCorrectionPatch(parsed)).toEqual({
      reason: 'The GSTIN was missing',
      client_request_id: REQUEST,
    });
  });

  it('refuses no reason and no request', () => {
    expect(issues({ reason: '', clientRequestId: REQUEST }, invoiceCorrectionSchema)).toEqual({
      reason: 'Say why, for the audit log.',
    });
    expect(issues({ reason: 'Wrong name' }, invoiceCorrectionSchema)).toHaveProperty(
      'clientRequestId',
    );
  });
});

const recorded = {
  refund_id: REFUND,
  credit_note_id: NOTE,
  credit_note_number: 'CN/2026-27/00001',
  credit_note: 'issued',
  hold: null,
};

describe('what the database says back', () => {
  it('reads a refund recorded, with its credit note issued, waiting or held', () => {
    expect(parseRefundRecorded(recorded)).toEqual({
      refundId: REFUND,
      creditNoteId: NOTE,
      creditNoteNumber: 'CN/2026-27/00001',
      creditNote: 'issued',
      hold: null,
    });
    expect(
      parseRefundRecorded({
        ...recorded,
        credit_note_id: null,
        credit_note_number: null,
        credit_note: 'held',
        hold: 'time_limit',
      }),
    ).toMatchObject({ creditNote: 'held', hold: 'time_limit', creditNoteId: null });
    expect(() => parseRefundRecorded({ ...recorded, credit_note: 'lost' })).toThrow();
    expect(() => parseRefundRecorded({ ...recorded, hold: 'later' })).toThrow();
  });

  it('reads a reissue and a credit for an invoice issued in error', () => {
    expect(
      parseInvoiceReissued({
        credit_note_id: NOTE,
        credit_note_number: 'CN/2026-27/00002',
        invoice_id: INVOICE,
        invoice_number: 'MM/2026-27/00009',
      }),
    ).toEqual({
      creditNoteId: NOTE,
      creditNoteNumber: 'CN/2026-27/00002',
      invoiceId: INVOICE,
      invoiceNumber: 'MM/2026-27/00009',
    });
    expect(
      parseCreditNoteIssued({ credit_note_id: NOTE, credit_note_number: 'CN/2026-27/00003' }),
    ).toEqual({ creditNoteId: NOTE, creditNoteNumber: 'CN/2026-27/00003' });
    expect(() => parseCreditNoteIssued({ credit_note_id: null })).toThrow();
  });
});

const refused = (message: string, details = '') => ({
  data: null,
  error: { code: 'P0001', message, details },
});

describe('the errors', () => {
  it('say how much is left to refund', () => {
    const left = (details: string) =>
      dbErrorMessage({ code: 'P0001', message: 'REFUND_EXCEEDS_PAYMENT', details });
    expect(left('28882')).toBe(`Only ${formatINR(28882)} of this payment is left to refund.`);
    expect(left('0')).toBe('This payment has been refunded in full already.');
    expect(left('')).toBe('That’s more than is left of this payment to refund.');
  });

  it('name the last day for credit notes, as the screens print a day', () => {
    expect(
      dbErrorMessage({ code: 'P0001', message: 'CREDIT_NOTE_TIME_LIMIT', details: '2027-11-30' }),
    ).toBe(
      'Credit notes against this invoice could be issued until 30 Nov 2027. Ask the CA how to adjust it.',
    );
    expect(
      dbErrorMessage({ code: 'P0001', message: 'CREDIT_NOTE_TIME_LIMIT', details: '' }),
    ).toContain('until 30 November after its financial year');
  });

  it('name the year an invoice that can’t be reissued is from', () => {
    expect(
      dbErrorMessage({ code: 'P0001', message: 'REISSUE_YEAR_CLOSED', details: '2026-27' }),
    ).toBe(
      'This invoice is from financial year 2026-27, which has ended, so it can’t be reissued here. Ask the CA how to correct it.',
    );
  });

  it('cover every refusal the team’s three functions give', () => {
    const codes = new Set<string>();
    for (const name of [
      'platform_record_refund',
      'platform_reissue_tax_invoice',
      'platform_credit_tax_invoice_in_error',
    ]) {
      const body = latestDefinition(name);
      expect(body, name).not.toBe('');
      for (const m of body.matchAll(/private\.fail\('([A-Z_]+)'/g)) codes.add(m[1]);
    }
    expect([...codes].sort()).toEqual([
      'BILLING_DETAILS_REQUIRED',
      'CREDIT_NOTE_TIME_LIMIT',
      'INVALID_INPUT',
      'INVOICE_ALREADY_CREDITED',
      'INVOICE_FULLY_CREDITED',
      'INVOICE_REPLACED',
      'NOT_FOUND',
      'REASON_REQUIRED',
      'REFUND_EXCEEDS_PAYMENT',
      'REFUND_IN_RAZORPAY',
      'REISSUE_YEAR_CLOSED',
    ]);
    for (const code of codes) {
      expect(dbErrorMessage({ code: 'P0001', message: code, details: '' }), code).toBeTruthy();
    }
  });
});

describe('the team’s actions', () => {
  beforeEach(() => {
    db.rpc.mockReset();
    cache.refresh.mockReset();
    auth.requirePlatformPermission.mockClear();
    next.tasks = [];
  });

  it('record a refund made by hand, with money.record', async () => {
    db.rpc.mockResolvedValue({ data: recorded, error: null });
    await expect(recordRefund(PAYMENT, refund())).resolves.toEqual({
      ok: true,
      data: parseRefundRecorded(recorded),
    });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(db.rpc).toHaveBeenCalledWith('platform_record_refund', {
      p_payment_id: PAYMENT,
      p_refund: {
        amount_paise: 30000,
        mode: 'upi',
        refunded_on: null,
        reason: 'Onboarding not begun',
        client_request_id: REQUEST,
      },
    });
    expect(cache.refresh).toHaveBeenCalled();
    // Its credit note was issued (or waits): the tax documents job starts after the answer.
    expect(next.tasks).toHaveLength(1);
  });

  it('send nothing for a payment that isn’t one, or a form with mistakes', async () => {
    await expect(recordRefund('pay_1', refund())).resolves.toEqual({
      ok: false,
      error: GENERIC_ERROR,
    });
    await expect(recordRefund(PAYMENT, refund({ amount: '0' }))).resolves.toMatchObject({
      ok: false,
      fieldErrors: { amount: expect.any(String) },
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('show a refusal on the field it is about', async () => {
    db.rpc.mockResolvedValue(refused('REFUND_EXCEEDS_PAYMENT', '28882'));
    const tooMuch = await recordRefund(PAYMENT, refund());
    const left = `Only ${formatINR(28882)} of this payment is left to refund.`;
    expect(tooMuch).toMatchObject({ ok: false, error: left, fieldErrors: { amount: left } });

    db.rpc.mockResolvedValue(refused('INVALID_INPUT', 'refunded_on'));
    expect(await recordRefund(PAYMENT, refund())).toHaveProperty('fieldErrors.refundedOn');

    db.rpc.mockResolvedValue(refused('REFUND_IN_RAZORPAY'));
    const razorpay = await recordRefund(PAYMENT, refund());
    expect(razorpay).toMatchObject({ ok: false, code: 'REFUND_IN_RAZORPAY' });
    expect(razorpay).not.toHaveProperty('fieldErrors.amount');
    expect(cache.refresh).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
  });

  it('correct and reissue an invoice', async () => {
    const reissued = {
      credit_note_id: NOTE,
      credit_note_number: 'CN/2026-27/00002',
      invoice_id: INVOICE,
      invoice_number: 'MM/2026-27/00009',
    };
    db.rpc.mockResolvedValue({ data: reissued, error: null });
    const input = { reason: 'The GSTIN was missing', clientRequestId: REQUEST };
    await expect(reissueTaxInvoice(INVOICE, input)).resolves.toEqual({
      ok: true,
      data: parseInvoiceReissued(reissued),
    });
    expect(db.rpc).toHaveBeenCalledWith('platform_reissue_tax_invoice', {
      p_invoice_id: INVOICE,
      p_request: { reason: 'The GSTIN was missing', client_request_id: REQUEST },
    });
    expect(next.tasks).toHaveLength(1);

    db.rpc.mockResolvedValue(refused('REASON_REQUIRED'));
    expect(await reissueTaxInvoice(INVOICE, input)).toHaveProperty('fieldErrors.reason');
    db.rpc.mockResolvedValue(refused('INVOICE_ALREADY_CREDITED'));
    expect(await reissueTaxInvoice(INVOICE, input)).toMatchObject({
      ok: false,
      code: 'INVOICE_ALREADY_CREDITED',
    });
    // Only the one that went through started it.
    expect(next.tasks).toHaveLength(1);
  });

  it('credit in full an invoice issued in error', async () => {
    const issued = { credit_note_id: NOTE, credit_note_number: 'CN/2026-27/00003' };
    db.rpc.mockResolvedValue({ data: issued, error: null });
    const input = { reason: 'Recorded for the wrong restaurant', clientRequestId: REQUEST };
    await expect(creditTaxInvoiceInError(INVOICE, input)).resolves.toEqual({
      ok: true,
      data: parseCreditNoteIssued(issued),
    });
    expect(db.rpc).toHaveBeenCalledWith('platform_credit_tax_invoice_in_error', {
      p_invoice_id: INVOICE,
      p_request: { reason: 'Recorded for the wrong restaurant', client_request_id: REQUEST },
    });
    expect(auth.requirePlatformPermission).toHaveBeenCalledWith('money.record');
    expect(next.tasks).toHaveLength(1);

    await expect(creditTaxInvoiceInError('MM/2026-27/00009', input)).resolves.toEqual({
      ok: false,
      error: GENERIC_ERROR,
    });
  });

  it('hide what the database didn’t expect', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.rpc.mockResolvedValue({
      data: null,
      error: { code: '23514', message: 'violates check constraint', details: 'Failing row' },
    });
    await expect(
      creditTaxInvoiceInError(INVOICE, { reason: 'x', clientRequestId: REQUEST }),
    ).resolves.toEqual({ ok: false, error: GENERIC_ERROR });
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
