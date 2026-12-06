import { describe, expect, it } from 'vitest';

import {
  financialYear,
  parseTaxDocumentNumber,
  SERIES_MAX,
  SERIES_WARN_AT,
  taxDocumentNumber,
} from '@/features/invoices/numbers';

// MenuMesh's own tax documents' numbers (docs/DECISIONS.md SA-102): pgTAP 696 holds the database
// to the same year boundary.

describe('financialYear', () => {
  it('runs from 1 April to 31 March, India time', () => {
    expect(financialYear('2027-03-31T23:59:59.999+05:30')).toBe('2026-27');
    expect(financialYear('2027-04-01T00:00:00+05:30')).toBe('2027-28');
    // 18:30 on 31 March in UTC is already 1 April in India.
    expect(financialYear('2027-03-31T18:29:59Z')).toBe('2026-27');
    expect(financialYear('2027-03-31T18:30:00Z')).toBe('2027-28');
    expect(financialYear(new Date('2026-12-04T10:00:00+05:30'))).toBe('2026-27');
  });

  it('writes the turn of the century with two digits', () => {
    expect(financialYear('2099-06-01T00:00:00+05:30')).toBe('2099-00');
  });
});

describe('taxDocumentNumber', () => {
  it('is the series, the year and five digits: 16 characters', () => {
    expect(taxDocumentNumber('invoice', '2026-27', 1)).toBe('MM/2026-27/00001');
    expect(taxDocumentNumber('credit_note', '2026-27', 42)).toBe('CN/2026-27/00042');
    expect(taxDocumentNumber('invoice', '2026-27', SERIES_MAX)).toHaveLength(16);
  });

  it('holds 99,999 a year, and warns well before', () => {
    expect(() => taxDocumentNumber('invoice', '2026-27', SERIES_MAX + 1)).toThrow(RangeError);
    expect(() => taxDocumentNumber('invoice', '2026-27', 0)).toThrow(RangeError);
    expect(() => taxDocumentNumber('invoice', '2026', 1)).toThrow(RangeError);
    expect(SERIES_WARN_AT).toBeLessThan(SERIES_MAX);
  });
});

describe('parseTaxDocumentNumber', () => {
  it('reads a number back', () => {
    expect(parseTaxDocumentNumber('MM/2026-27/00001')).toEqual({
      kind: 'invoice',
      financialYear: '2026-27',
      seq: 1,
    });
    expect(parseTaxDocumentNumber('CN/2099-00/99999')).toEqual({
      kind: 'credit_note',
      financialYear: '2099-00',
      seq: 99999,
    });
  });

  it('reads nothing else', () => {
    for (const text of [
      'MM/2026-28/00001',
      'MM/2026-27/00000',
      'MM/2026-27/0001',
      'MMH/2026-27/001',
      'INV/2026-27/00001',
      'mm/2026-27/00001',
      ' MM/2026-27/00001',
    ]) {
      expect(parseTaxDocumentNumber(text)).toBeNull();
    }
  });
});
