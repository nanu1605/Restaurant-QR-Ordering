import { describe, expect, it } from 'vitest';

import {
  emailFailed,
  flagLabel,
  parseRegisterList,
  readRegisterFilters,
  registerArchiveHref,
  registerCopy,
  registerEmptyText,
  registerExportHref,
  registerFinancialYear,
  registerMonths,
  registerParams,
  registerQuery,
  SEARCH_MAX,
  searchText,
} from '@/features/invoices/register-list';
import { REGISTER_FLAGS } from '@/features/invoices/register';

import { decemberRegisterRows, registerId } from './tax-document-fixtures';

// The GST register page (docs/DECISIONS.md SA-112): its filters from the URL, what it asks the
// database, the months to choose from, the CA's links, the flags in words, what the database gives
// back and each number's download.

const TODAY = '2026-12-05';

describe('the filters', () => {
  it('default to this India month, everything in it', () => {
    expect(readRegisterFilters({}, TODAY)).toEqual({
      month: '2026-12',
      kind: undefined,
      q: undefined,
      email: undefined,
      page: 1,
    });
  });

  it('take a month, every month, a kind, a search, the failed emails and a page', () => {
    expect(
      readRegisterFilters(
        { month: '2026-11', kind: 'credit_note', q: '  MM/2026-27  ', email: 'failing', page: '3' },
        TODAY,
      ),
    ).toEqual({
      month: '2026-11',
      kind: 'credit_note',
      q: 'MM/2026-27',
      email: 'failing',
      page: 3,
    });
    expect(readRegisterFilters({ month: 'all' }, TODAY).month).toBe('all');
  });

  it('drop what the database would refuse', () => {
    expect(
      readRegisterFilters(
        { month: '2017-06', kind: 'bill', q: '   ', email: 'sent', page: '0' },
        TODAY,
      ),
    ).toEqual({ month: '2026-12', kind: undefined, q: undefined, email: undefined, page: 1 });
    expect(readRegisterFilters({ month: '2026-13' }, TODAY).month).toBe('2026-12');
    expect(readRegisterFilters({ q: 'x'.repeat(100) }, TODAY).q).toHaveLength(80);
    expect(readRegisterFilters({ page: '10001' }, TODAY).page).toBe(1);
    expect(readRegisterFilters({ kind: ['invoice', 'credit_note'] }, TODAY).kind).toBe('invoice');
  });

  it('say why a register is empty, for a month or every month, filtered or not', () => {
    expect(registerEmptyText('December 2026', true)).toBe(
      'Nothing in December 2026 matches these filters. Clear them, or choose every month.',
    );
    expect(registerEmptyText('December 2026', false)).toBe(
      'None were issued in December 2026. Choose another month, or every month.',
    );
    expect(registerEmptyText(null, true)).toBe('Nothing matches these filters. Clear them.');
    expect(registerEmptyText(null, false)).toBe(
      'No tax invoice or credit note has been issued yet.',
    );
  });

  it('keep a search the database can take: no control characters, no half of an emoji', () => {
    // A NUL or a tab can't travel in the database's JSON: it becomes a space.
    expect(readRegisterFilters({ q: 'a\u0000b' }, TODAY).q).toBe('a b');
    expect(readRegisterFilters({ q: '\tSample\nKitchen\u007f' }, TODAY).q).toBe('Sample Kitchen');
    expect(readRegisterFilters({ q: '\u0000' }, TODAY).q).toBeUndefined();
    // 79 characters and an emoji: cut by characters, the emoji whole or not at all.
    const emoji = '\u{1F37D}';
    expect(searchText(`${'x'.repeat(79)}${emoji}y`)).toBe(`${'x'.repeat(79)}${emoji}`);
    expect(Array.from(searchText(`${'x'.repeat(79)}${emoji}y`)!)).toHaveLength(SEARCH_MAX);
    expect(searchText(`${'x'.repeat(80)}${emoji}`)).toBe('x'.repeat(80));
    // Half a pair alone is dropped; a % or _ stays, for the database to take as written.
    expect(searchText('a\uD83Db')).toBe('ab');
    expect(searchText('50%_off')).toBe('50%_off');
    expect(searchText(undefined)).toBeUndefined();
  });

  it('are asked of the database as it takes them: no month for every month', () => {
    expect(registerQuery(readRegisterFilters({}, TODAY))).toEqual({ month: '2026-12', page: 1 });
    expect(
      registerQuery(
        readRegisterFilters(
          { month: 'all', kind: 'invoice', q: 'Sample', email: 'failing', page: '2' },
          TODAY,
        ),
      ),
    ).toEqual({ kind: 'invoice', q: 'Sample', email: 'failing', page: 2 });
  });

  it('are the page URL’s params, page 1 left out', () => {
    const filters = readRegisterFilters({ month: '2026-11', q: 'Sample' }, TODAY);
    expect(registerParams(filters)).toEqual({
      month: '2026-11',
      kind: undefined,
      q: 'Sample',
      email: undefined,
      page: undefined,
    });
    expect(registerParams({ ...filters, page: 2 }).page).toBe('2');
  });
});

describe('the months to choose from', () => {
  it('run from this month back to the month GST invoices began, newest first', () => {
    expect(registerMonths('2026-10-17', TODAY)).toEqual([
      { value: '2026-12', label: 'December 2026' },
      { value: '2026-11', label: 'November 2026' },
      { value: '2026-10', label: 'October 2026' },
    ]);
  });

  it('cross a year', () => {
    expect(registerMonths('2026-12-04', '2027-02-01').map((month) => month.value)).toEqual([
      '2027-02',
      '2027-01',
      '2026-12',
    ]);
  });

  it('are this month alone when invoices began this month (or would begin later)', () => {
    expect(registerMonths('2026-12-04', TODAY).map((m) => m.value)).toEqual(['2026-12']);
    expect(registerMonths('2027-04-01', TODAY).map((m) => m.value)).toEqual(['2026-12']);
  });

  it('add a month asked for that isn’t among them, in its place', () => {
    expect(registerMonths('2026-12-04', TODAY, '2041-04').map((m) => m.value)).toEqual([
      '2041-04',
      '2026-12',
    ]);
    expect(registerMonths('2026-12-04', TODAY, 'all').map((m) => m.value)).toEqual(['2026-12']);
  });

  it('stop at ten years', () => {
    expect(registerMonths('2017-07-01', TODAY)).toHaveLength(114);
    const months = registerMonths('2017-07-01', '2030-12-05');
    expect(months).toHaveLength(120);
    expect(months.at(-1)!.value).toBe('2021-01');
  });
});

describe('the CA’s files', () => {
  it('are the month’s export and the year’s archive, whole or a month of it', () => {
    expect(registerExportHref('2026-12')).toBe('/super/money/register/export?month=2026-12');
    expect(registerArchiveHref('2026-27')).toBe('/super/money/register/archive?fy=2026-27');
    expect(registerArchiveHref('2026-27', '2027-03')).toBe(
      '/super/money/register/archive?fy=2026-27&month=2027-03',
    );
  });

  it('come from the financial year of the month asked for, or of today', () => {
    expect(registerFinancialYear({ month: '2027-03' }, TODAY)).toBe('2026-27');
    expect(registerFinancialYear({ month: '2027-04' }, TODAY)).toBe('2027-28');
    expect(registerFinancialYear({ month: 'all' }, '2027-03-31')).toBe('2026-27');
  });
});

describe('the flags', () => {
  it('are short words, the review’s reasons with them', () => {
    expect(flagLabel('paid_other_month')).toBe('Paid in another month');
    expect(flagLabel('halves_differ')).toBe('CGST and SGST differ');
    expect(flagLabel('needs_review:no_billing_details')).toBe('Needs review (no billing details)');
    expect(flagLabel('needs_review:no_billing_details+text_replaced')).toBe(
      'Needs review (no billing details, letters replaced)',
    );
    expect(flagLabel('something_new')).toBe('something_new');
  });

  it('have words for every flag the register sets', () => {
    for (const flag of Object.keys(REGISTER_FLAGS)) {
      expect(flagLabel(flag)).not.toBe(flag);
    }
  });
});

// The worked December's documents as the database lists them, with a restaurant and an email each.
function listData(rows = decemberRegisterRows()) {
  return {
    page: 1,
    page_size: 50,
    total: rows.length,
    totals: {
      invoice: {
        count: 7,
        taxable_paise: 1,
        cgst_paise: 2,
        sgst_paise: 3,
        igst_paise: 4,
        total_paise: 10,
      },
      credit_note: {
        count: 3,
        taxable_paise: 5,
        cgst_paise: 6,
        sgst_paise: 7,
        igst_paise: 8,
        total_paise: 26,
      },
    },
    rows: rows.map((document, index) => ({
      document,
      restaurant_name: `Sample Restaurant ${index}`,
      restaurant_slug: `sample-${index}`,
      email:
        index === 0
          ? {
              status: 'sent',
              next_attempt_at: null,
              last_error: null,
              sent_at: '2026-12-01T05:00:00Z',
            }
          : index === 1
            ? {
                status: 'failed',
                next_attempt_at: null,
                last_error: 'Not sent within 23 hours of its first try',
                sent_at: null,
              }
            : index === 2
              ? {
                  status: 'pending',
                  next_attempt_at: '2026-12-05T10:02:00Z',
                  last_error: null,
                  sent_at: null,
                }
              : null,
    })),
  };
}

describe('what the database gives', () => {
  const now = new Date('2026-12-05T10:00:00Z');

  it('is each document as the registers list it, with its restaurant and its email', () => {
    const list = parseRegisterList(listData(), now);
    expect(list).toMatchObject({ page: 1, pageSize: 50, total: 10 });
    expect(list.totals.credit_note).toEqual({
      count: 3,
      taxablePaise: 5,
      cgstPaise: 6,
      sgstPaise: 7,
      igstPaise: 8,
      totalPaise: 26,
    });
    const [first, second, third, fourth] = list.rows;
    expect(first!.document).toMatchObject({ kind: 'invoice', number: 'MM/2026-27/00011' });
    expect(first!.restaurantName).toBe('Sample Restaurant 0');
    expect(first!.restaurantSlug).toBe('sample-0');
    expect(first!.email).toEqual({
      status: 'sent',
      sentAt: '2026-12-01T05:00:00Z',
      nextAttemptAt: null,
      lastError: null,
      canSendAgain: true,
    });
    expect(second!.email?.status).toBe('failed');
    expect(emailFailed(second!.email)).toBe(true);
    // Due within 5 minutes: on its way, so not sent again.
    expect(third!.email?.canSendAgain).toBe(false);
    expect(emailFailed(third!.email)).toBe(false);
    expect(fourth!.email).toBeNull();
    expect(emailFailed(null)).toBe(false);
    expect(list.rows.at(-1)!.document.kind).toBe('credit_note');
  });

  it('refuses an answer that isn’t one', () => {
    const data = listData();
    expect(() =>
      parseRegisterList({ ...data, totals: { invoice: data.totals.invoice } }),
    ).toThrow();
    expect(() =>
      parseRegisterList({ ...data, rows: [{ ...data.rows[0], email: { status: 'bounced' } }] }),
    ).toThrow();
    expect(() =>
      parseRegisterList({
        ...data,
        rows: [{ ...data.rows[0], document: { ...data.rows[0]!.document, number: 'INV/1' } }],
      }),
    ).toThrow();
  });
});

describe('a number’s download', () => {
  const docs = parseRegisterList(listData()).rows.map((row) => row.document);
  const byId = (n: number) => docs.find((doc) => doc.id === registerId(n))!;

  it('is the signed copy once there is one', () => {
    expect(registerCopy(byId(11))).toEqual({
      href: `/super/money/documents/${registerId(11)}?variant=signed`,
      label: 'Download tax invoice MM/2026-27/00011 (PDF)',
    });
  });

  it('is the unsigned copy, said so, while a document is being signed', () => {
    expect(registerCopy(byId(12))).toEqual({
      href: `/super/money/documents/${registerId(12)}?variant=unsigned`,
      label: 'Download tax invoice MM/2026-27/00012 (unsigned PDF)',
    });
  });

  it('is the unsigned copy, the one the restaurant receives, when signing is off', () => {
    const unsignedOnly = { ...byId(12), signingMode: 'none' as const };
    expect(registerCopy(unsignedOnly).label).toBe('Download tax invoice MM/2026-27/00012 (PDF)');
    const note = docs.find((doc) => doc.kind === 'credit_note')!;
    expect(registerCopy(note).label).toMatch(/^Download credit note CN\/2026-27\/\d{5} \(/);
  });

  it('is the copy drawn with the signature image, the restaurant’s own, never called unsigned', () => {
    const image = { ...byId(12), signingMode: 'image' as const };
    expect(registerCopy(image)).toEqual({
      href: `/super/money/documents/${registerId(12)}?variant=unsigned`,
      label: 'Download tax invoice MM/2026-27/00012 (PDF)',
    });
  });
});
