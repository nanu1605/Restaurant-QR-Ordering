import { describe, expect, it } from 'vitest';

import { isIntraState, placeOfSupply, taxSplit, type TaxSplit } from '@/features/invoices/tax';
import { splitGst, withGst } from '@/features/subscriptions/gst';

// How a tax invoice splits what was paid (docs/DECISIONS.md SA-104; the plan's section B). The
// database's private.tax_split is the source of truth: pgTAP 520 runs these same cases.

const split = (taxable: number, cgst: number, sgst: number, igst: number): TaxSplit => ({
  taxablePaise: taxable,
  cgstPaise: cgst,
  sgstPaise: sgst,
  igstPaise: igst,
});

describe('taxSplit', () => {
  it.each([
    ['Growth at 899 a month, in Madhya Pradesh', 106082, true, split(89900, 8091, 8091, 0)],
    ['the same in Maharashtra', 106082, false, split(89900, 0, 0, 16182)],
    ['the setup fee, 999 less 500, in Madhya Pradesh', 58882, true, split(49900, 4491, 4491, 0)],
    [
      '500 typed by hand: the paisa left over goes to SGST',
      50000,
      true,
      split(42373, 3813, 3814, 0),
    ],
    ['500 typed by hand, another state', 50000, false, split(42373, 0, 0, 7627)],
    ['a 300 refund of the setup fee', 30000, true, split(25424, 2288, 2288, 0)],
    ['nothing', 0, true, split(0, 0, 0, 0)],
    ['one paisa', 1, true, split(1, 0, 0, 0)],
  ])('%s', (_, total, intra, expected) => {
    expect(taxSplit(total, intra)).toEqual(expected);
  });

  it('leaves what a 300 refund doesn’t take of the setup fee’s invoice', () => {
    const invoice = taxSplit(58882, true);
    const refund = taxSplit(30000, true);
    expect([
      invoice.taxablePaise - refund.taxablePaise,
      invoice.cgstPaise - refund.cgstPaise,
      invoice.sgstPaise - refund.sgstPaise,
    ]).toEqual([24476, 2203, 2203]);
  });

  it('adds up to what was paid, and its taxable value is the payment’s base', () => {
    for (let total = 0; total <= 30_000; total += 1) {
      for (const intra of [true, false]) {
        const { taxablePaise, cgstPaise, sgstPaise, igstPaise } = taxSplit(total, intra);
        expect(taxablePaise + cgstPaise + sgstPaise + igstPaise).toBe(total);
        expect(taxablePaise).toBe(splitGst(total).basePaise);
      }
    }
  });

  it('grows part by part with the amount, so credit notes never go below nothing', () => {
    const samples = [
      ...Array.from({ length: 30_000 }, (_, index) => index),
      ...Array.from({ length: 2_000 }, (_, index) => 99_000_000 + index * 499),
    ];
    for (const total of samples) {
      for (const intra of [true, false]) {
        const now = taxSplit(total, intra);
        const next = taxSplit(total + 1, intra);
        expect(next.taxablePaise).toBeGreaterThanOrEqual(now.taxablePaise);
        expect(next.cgstPaise).toBeGreaterThanOrEqual(now.cgstPaise);
        expect(next.sgstPaise).toBeGreaterThanOrEqual(now.sgstPaise);
        expect(next.igstPaise).toBeGreaterThanOrEqual(now.igstPaise);
      }
    }
  });

  it('gives a whole-rupee price back with exactly 9% CGST and SGST', () => {
    for (let rupees = 1; rupees <= 20_000; rupees += 7) {
      const base = rupees * 100;
      expect(taxSplit(withGst(base), true)).toEqual(split(base, rupees * 9, rupees * 9, 0));
    }
  });

  it('refuses what isn’t an amount in paise', () => {
    expect(() => taxSplit(-1, true)).toThrow(RangeError);
    expect(() => taxSplit(1.5, true)).toThrow(RangeError);
  });
});

describe('the place of supply', () => {
  const MP = '23';

  it('is the GSTIN’s state, else the billing state, else the supplier’s', () => {
    expect(placeOfSupply({ gstin: '27AAPFU0939F1ZV', stateCode: '27', isSez: false }, MP)).toBe(
      '27',
    );
    expect(placeOfSupply({ gstin: null, stateCode: '24', isSez: false }, MP)).toBe('24');
    expect(placeOfSupply(null, MP)).toBe('23');
  });

  it('takes CGST and SGST only within the supplier’s state, and never for an SEZ', () => {
    expect(isIntraState({ gstin: null, stateCode: '23', isSez: false }, MP)).toBe(true);
    expect(isIntraState(null, MP)).toBe(true);
    expect(isIntraState({ gstin: '27AAPFU0939F1ZV', stateCode: '27', isSez: false }, MP)).toBe(
      false,
    );
    expect(isIntraState({ gstin: '23AAHCJ6800H1ZS', stateCode: '23', isSez: true }, MP)).toBe(
      false,
    );
  });
});
