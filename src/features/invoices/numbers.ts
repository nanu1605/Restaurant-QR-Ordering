import { DEFAULT_TIMEZONE } from '@/lib/config';

/**
 * The numbers of MenuMesh's own tax documents (docs/DECISIONS.md SA-102): a series a kind of
 * document a financial year, MM for tax invoices and CN for credit notes, as MM/2026-27/00001.
 * Rule 46(b) allows at most 16 characters, so a series holds 99,999 a year; Health warns from
 * 90,000. The database gives the numbers (private.next_tax_document_number), without gaps; these
 * helpers read and show them.
 */

export const TAX_DOCUMENT_PREFIXES = { invoice: 'MM', credit_note: 'CN' } as const;
export type TaxDocumentKind = keyof typeof TAX_DOCUMENT_PREFIXES;

export const SERIES_MAX = 99_999;
export const SERIES_WARN_AT = 90_000;

const NUMBER_PATTERN = /^(MM|CN)\/([0-9]{4})-([0-9]{2})\/([0-9]{5})$/;

/**
 * The financial year an instant falls in, India time: 1 April to 31 March, as '2026-27'. The
 * database's private.financial_year(at, 'Asia/Kolkata') is the same.
 */
export function financialYear(at: Date | string): string {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIMEZONE }).format(
    new Date(at),
  );
  const [year, month] = date.split('-').map(Number) as [number, number];
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** A document's number from its series and serial: MM/2026-27/00001. */
export function taxDocumentNumber(kind: TaxDocumentKind, year: string, seq: number): string {
  if (!/^[0-9]{4}-[0-9]{2}$/.test(year)) throw new RangeError(`Not a financial year: ${year}`);
  if (!Number.isInteger(seq) || seq < 1 || seq > SERIES_MAX) {
    throw new RangeError(`Not a serial of a series: ${seq}`);
  }
  return `${TAX_DOCUMENT_PREFIXES[kind]}/${year}/${String(seq).padStart(5, '0')}`;
}

/** A number's series, year and serial, or null for anything else. */
export function parseTaxDocumentNumber(
  number: string,
): { kind: TaxDocumentKind; financialYear: string; seq: number } | null {
  const match = NUMBER_PATTERN.exec(number);
  if (!match) return null;
  const [prefix, start, end, serial] = match.slice(1) as [string, string, string, string];
  if ((Number(start) + 1) % 100 !== Number(end) || Number(serial) < 1) return null;
  return {
    kind: prefix === 'MM' ? 'invoice' : 'credit_note',
    financialYear: `${start}-${end}`,
    seq: Number(serial),
  };
}
