import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GET as archiveGet,
  HEAD as archiveHead,
} from '@/app/super/(panel)/money/register/archive/route';
import {
  GET as exportGet,
  HEAD as exportHead,
} from '@/app/super/(panel)/money/register/export/route';
import { EXPORT_PDF_MAX_BYTES, planExportPdfs } from '@/features/closure/export-files';
import {
  archivePlan,
  ARCHIVE_MAX_PDF_BYTES,
  B2CL_OVER_PAISE,
  deliverableSize,
  financialYearOfDay,
  financialYearPeriod,
  monthPeriod,
  parseRegisterDocuments,
  parseRegisterPage,
  pdfPages,
  registerFiles,
  registerFlags,
  registerStatus,
  restaurantStatus,
  type RegisterDocument,
  type RegisterPeriod,
} from '@/features/invoices/register';
import { buildRegisterArchive, buildRegisterExport } from '@/features/invoices/register-export';
import { createClient } from '@/lib/supabase/server';

import { readZip, readZipFiles } from '../read-zip';
import {
  decemberRegisterRows,
  GUJARAT_RECIPIENT,
  intraInvoice,
  MAHARASHTRA_GSTIN,
  MP_RECIPIENT,
  refundCreditNote,
  registerId,
  registerRow,
  SEZ_GSTIN,
} from './tax-document-fixtures';

// The registers of MenuMesh's tax invoices and credit notes (docs/DECISIONS.md SA-112): the CA's
// monthly export for GSTR-1 (its five CSVs, on a worked month), the financial year's archive with
// its PDFs, and the two routes. Which rows a period holds, by India date, is the database's
// (pgTAP 702); here the files made of them.

const guards = vi.hoisted(() => ({
  requirePlatformPermission: vi.fn<(permission: string) => Promise<{ id: string }>>(async () => ({
    id: 'u1',
  })),
}));
const db = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/auth/guards', () => guards);
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: db.rpc }) }));

const id = registerId;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A CSV's cells, row by row (the byte-order mark and CRLF taken off, quotes undone). */
function cells(csv: string): string[][] {
  const rows: string[][] = [];
  for (const line of csv
    .slice(csv.charCodeAt(0) === 0xfeff ? 1 : 0)
    .split('\r\n')
    .slice(0, -1)) {
    const row: string[] = [];
    let cell = '';
    let quoted = false;
    for (let at = 0; at < line.length; at++) {
      const char = line[at]!;
      if (quoted) {
        if (char === '"' && line[at + 1] === '"') {
          cell += '"';
          at++;
        } else if (char === '"') quoted = false;
        else cell += char;
      } else if (char === '"') quoted = true;
      else if (char === ',') {
        row.push(cell);
        cell = '';
      } else cell += char;
    }
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** A CSV's rows as objects by header. */
function records(csv: string): Record<string, string>[] {
  const [headers, ...rows] = cells(csv);
  return rows.map((row) => Object.fromEntries(headers!.map((header, at) => [header, row[at]!])));
}

const DECEMBER = monthPeriod('2026-12')!;
const decemberRows = decemberRegisterRows;
const GUJARAT = GUJARAT_RECIPIENT;

const AT = new Date('2027-01-02T04:30:00Z');
const december = () => parseRegisterDocuments(decemberRows());
const files = (period: RegisterPeriod = DECEMBER, archive = false) =>
  Object.fromEntries(
    registerFiles(december(), period, AT, archive).map((file) => [file.name, file.text]),
  );

beforeEach(() => {
  db.rpc.mockReset();
  guards.requirePlatformPermission.mockClear();
});

describe('periods, by India date', () => {
  it('reads a month as its first and last day, from July 2017 on', () => {
    expect(monthPeriod('2026-12')).toEqual({
      kind: 'month',
      label: '2026-12',
      title: 'December 2026',
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect([monthPeriod('2028-02')?.to, monthPeriod('2027-02')?.to]).toEqual([
      '2028-02-29',
      '2027-02-28',
    ]);
    expect(monthPeriod('2017-07')?.from).toBe('2017-07-01');
    for (const bad of [
      '2017-06',
      '2026-13',
      '2026-00',
      '2026-1',
      '26-12',
      '2026-12-01',
      '',
      null,
    ]) {
      expect(monthPeriod(bad)).toBeNull();
    }
  });

  it('reads a financial year as 1 April to 31 March', () => {
    expect(financialYearPeriod('2026-27')).toEqual({
      kind: 'year',
      label: '2026-27',
      title: 'financial year 2026-27',
      from: '2026-04-01',
      to: '2027-03-31',
    });
    expect(financialYearPeriod('2099-00')).toBeNull();
    expect(financialYearPeriod('2098-99')?.to).toBe('2099-03-31');
    for (const bad of ['2026-28', '2016-17', '2026', '2026/27', null]) {
      expect(financialYearPeriod(bad)).toBeNull();
    }
  });

  it('puts 31 March in the year ending, and 1 April in the next', () => {
    expect(financialYearOfDay('2027-03-31')).toBe('2026-27');
    expect(financialYearOfDay('2027-04-01')).toBe('2027-28');
    expect(financialYearOfDay('2026-12-31')).toBe('2026-27');
    expect(financialYearOfDay('2099-12-31')).toBe('2099-00');
  });
});

describe('the CA’s monthly export, on a worked month', () => {
  it('has a README and five CSVs', () => {
    expect(Object.keys(files())).toEqual([
      'README.txt',
      'register.csv',
      'hsn_summary.csv',
      'b2c_by_state.csv',
      'credit_notes.csv',
      'documents_issued.csv',
    ]);
    const readme = files()['README.txt']!;
    expect(readme).toContain(
      'tax invoices and credit notes issued in December 2026, 2026-12-01 to 2026-12-31 (India dates).',
    );
    expect(readme).toContain(
      'Made 2027-01-02 10:00 (Asia/Kolkata): 7 tax invoices, 3 credit notes.',
    );
    expect(readme).toContain('needs_review:');
    expect(readme).toContain('MMH series');
    expect(readme).toContain("register.csv's Invoice type is GSTR-1's for a registered restaurant");
    expect(readme).toContain('Reverse charge is always N.');
    expect(readme).not.toContain('pdfs_missing.txt');
    expect(readme.endsWith('\r\n')).toBe(true);
  });

  it('register.csv: names the invoice a corrected one replaces', () => {
    const reissued = registerRow(
      intraInvoice({
        id: id(18),
        number: 'MM/2026-27/00018',
        issuedAt: '2026-12-07T05:00:00+00:00',
        issueDate: '2026-12-07',
      }),
      { replaces_number: 'MM/2026-27/00009' },
    );
    const register = registerFiles(parseRegisterDocuments([reissued]), DECEMBER, AT).find(
      (file) => file.name === 'register.csv',
    )!;
    expect(records(register.text)).toEqual([
      expect.objectContaining({
        Number: 'MM/2026-27/00018',
        Replaces: 'MM/2026-27/00009',
        'Against invoice': '',
        'Invoice type': 'B2CS',
      }),
    ]);
    expect(records(files()['register.csv']!).map((row) => row.Replaces)).toEqual(
      Array(10).fill(''),
    );
  });

  it('register.csv: every document with its GSTR-1 table, status and flags', () => {
    const rows = records(files()['register.csv']!);
    expect(cells(files()['register.csv']!)[0]).toEqual([
      'Kind',
      'Number',
      'Date',
      'Restaurant legal name',
      'GSTIN',
      'GSTR-1 table',
      'Invoice type',
      'Place of supply',
      'State code',
      'Reverse charge',
      'SAC',
      'Rate (%)',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Total',
      'Against invoice',
      'Against invoice date',
      'Replaces',
      'Reason',
      'Mode',
      'Razorpay payment ID',
      'Paid on',
      'Razorpay refund ID',
      'Refunded on',
      'Status',
      'Flags',
    ]);
    expect(
      rows.map((row) => [row.Number, row['GSTIN'], row['GSTR-1 table'], row.Status, row.Flags]),
    ).toEqual([
      ['MM/2026-27/00011', 'B2C', '7 B2CS', 'Signed', ''],
      ['MM/2026-27/00012', MAHARASHTRA_GSTIN, '4A B2B', 'Being signed', 'paid_other_month'],
      ['MM/2026-27/00013', SEZ_GSTIN, '6B SEZ with payment', 'Being signed', ''],
      ['MM/2026-27/00014', 'B2C', '7 B2CS', 'Being signed', ''],
      [
        'MM/2026-27/00015',
        'B2C',
        '7 B2CS',
        'Being signed',
        'paid_other_month issued_late odd_amount halves_differ',
      ],
      ['MM/2026-27/00016', 'B2C', '5 B2CL', 'Being signed', ''],
      [
        'MM/2026-27/00017',
        'B2C',
        '7 B2CS',
        'Unsigned (signing off)',
        'needs_review:no_billing_details',
      ],
      ['CN/2026-27/00003', 'B2C', '7 B2CS (net)', 'Being signed', ''],
      ['CN/2026-27/00004', MAHARASHTRA_GSTIN, '9B CDNR', 'Being signed', 'refunded_other_month'],
      ['CN/2026-27/00005', 'B2C', '9B CDNUR', 'Being signed', ''],
    ]);
    // GSTR-1's invoice type (a credit note's is its invoice's), and no reverse charge.
    expect(rows.map((row) => [row['Invoice type'], row['Reverse charge']])).toEqual([
      ['B2CS', 'N'],
      ['Regular B2B', 'N'],
      ['SEZ supplies with payment', 'N'],
      ['B2CS', 'N'],
      ['B2CS', 'N'],
      ['B2CL', 'N'],
      ['B2CS', 'N'],
      ['B2CS', 'N'],
      ['Regular B2B', 'N'],
      ['B2CL', 'N'],
    ]);
    expect(rows[0]).toEqual({
      Kind: 'Tax invoice',
      Number: 'MM/2026-27/00011',
      Date: '2026-12-01',
      'Restaurant legal name': 'Sample Kitchen Private Limited',
      GSTIN: 'B2C',
      'GSTR-1 table': '7 B2CS',
      'Invoice type': 'B2CS',
      'Place of supply': 'Madhya Pradesh',
      'State code': '23',
      'Reverse charge': 'N',
      SAC: '998313',
      'Rate (%)': '18',
      'Taxable value': '899.00',
      CGST: '80.91',
      SGST: '80.91',
      IGST: '0.00',
      Total: '1060.82',
      'Against invoice': '',
      'Against invoice date': '',
      Replaces: '',
      Reason: '',
      Mode: 'Razorpay autopay',
      'Razorpay payment ID': 'pay_SampleAutopay01',
      'Paid on': '2026-12-01',
      'Razorpay refund ID': '',
      'Refunded on': '',
      Status: 'Signed',
      Flags: '',
    });
    expect(rows[1]).toMatchObject({ Mode: 'Razorpay payment link', 'Paid on': '2026-11-30' });
    expect(rows[4]).toMatchObject({
      Mode: 'Bank transfer',
      'Paid on': '2026-10-20',
      'Taxable value': '423.73',
      CGST: '38.13',
      SGST: '38.14',
      Total: '500.00',
    });
    expect(rows[5]).toMatchObject({ IGST: '18000.00', Total: '118000.00', Mode: 'Cheque' });
    expect(rows[8]).toEqual({
      Kind: 'Credit note',
      Number: 'CN/2026-27/00004',
      Date: '2026-12-02',
      'Restaurant legal name': 'Sample Foods LLP',
      GSTIN: MAHARASHTRA_GSTIN,
      'GSTR-1 table': '9B CDNR',
      'Invoice type': 'Regular B2B',
      'Place of supply': 'Maharashtra',
      'State code': '27',
      'Reverse charge': 'N',
      SAC: '998313',
      'Rate (%)': '18',
      'Taxable value': '899.00',
      CGST: '0.00',
      SGST: '0.00',
      IGST: '161.82',
      Total: '1060.82',
      'Against invoice': 'MM/2026-27/00012',
      'Against invoice date': '2026-12-01',
      Replaces: '',
      Reason: 'Refund of the payment',
      Mode: 'Razorpay refund',
      'Razorpay payment ID': 'pay_SampleLink02',
      'Paid on': '',
      'Razorpay refund ID': 'rfnd_SampleRefund01',
      'Refunded on': '2026-11-30',
      Status: 'Being signed',
      Flags: 'refunded_other_month',
    });
    expect(rows[7]).toMatchObject({ Mode: 'Bank transfer', 'Refunded on': '2026-12-09' });
  });

  it('hsn_summary.csv: Table 12 in its B2B and B2C tabs, credit notes taken off', () => {
    const csv = cells(files()['hsn_summary.csv']!);
    expect(csv).toEqual([
      [
        'Tab',
        'HSN/SAC',
        'Description',
        'UQC',
        'Total quantity',
        'Total value',
        'Rate (%)',
        'Taxable value',
        'Integrated tax',
        'Central tax',
        'State/UT tax',
        'Cess',
      ],
      [
        'B2B',
        '998313',
        'Information technology (IT) consulting and support services',
        'NA',
        '0',
        '1060.82',
        '18',
        '899.00',
        '161.82',
        '0.00',
        '0.00',
        '0.00',
      ],
      [
        'B2C',
        '998313',
        'Information technology (IT) consulting and support services',
        'NA',
        '0',
        '109110.46',
        '18',
        '92466.49',
        '16289.82',
        '177.07',
        '177.08',
        '0.00',
      ],
    ]);
  });

  it('b2c_by_state.csv: Table 7 by place of supply, without B2CL, net of its credit notes', () => {
    expect(cells(files()['b2c_by_state.csv']!)).toEqual([
      [
        'Type',
        'Place of supply',
        'State code',
        'Rate (%)',
        'Taxable value',
        'Integrated tax',
        'Central tax',
        'State/UT tax',
        'Cess',
      ],
      ['OE', 'Madhya Pradesh', '23', '18', '1967.49', '0.00', '177.07', '177.08', '0.00'],
      ['OE', 'Karnataka', '29', '18', '499.00', '89.82', '0.00', '0.00', '0.00'],
    ]);
  });

  it('credit_notes.csv: Table 9B, CDNR and CDNUR, and those netted in Table 7', () => {
    const csv = cells(files()['credit_notes.csv']!);
    expect(csv[0]).toEqual([
      'GSTR-1 table',
      'Note supply type',
      'Note number',
      'Note date',
      'Note type',
      'GSTIN',
      'Restaurant legal name',
      'Original invoice number',
      'Original invoice date',
      'Place of supply',
      'State code',
      'Reverse charge',
      'Rate (%)',
      'Note value',
      'Taxable value',
      'Integrated tax',
      'Central tax',
      'State/UT tax',
      'Cess',
      'Reason',
      'Refunded on',
      'Flags',
    ]);
    expect(csv.slice(1)).toEqual([
      [
        '7 B2CS (net)',
        'B2CS',
        'CN/2026-27/00003',
        '2026-12-09',
        'C',
        '',
        'Sample Kitchen Private Limited',
        'MM/2026-27/00011',
        '2026-12-01',
        'Madhya Pradesh',
        '23',
        'N',
        '18',
        '300.00',
        '254.24',
        '0.00',
        '22.88',
        '22.88',
        '0.00',
        'Refund of the payment',
        '2026-12-09',
        '',
      ],
      [
        '9B CDNR',
        'Regular B2B',
        'CN/2026-27/00004',
        '2026-12-02',
        'C',
        MAHARASHTRA_GSTIN,
        'Sample Foods LLP',
        'MM/2026-27/00012',
        '2026-12-01',
        'Maharashtra',
        '27',
        'N',
        '18',
        '1060.82',
        '899.00',
        '161.82',
        '0.00',
        '0.00',
        '0.00',
        'Refund of the payment',
        '2026-11-30',
        'refunded_other_month',
      ],
      [
        '9B CDNUR',
        'B2CL',
        'CN/2026-27/00005',
        '2026-12-10',
        'C',
        '',
        'Sample Caterers Private Limited',
        'MM/2026-27/00016',
        '2026-12-06',
        'Gujarat',
        '24',
        'N',
        '18',
        '11800.00',
        '10000.00',
        '1800.00',
        '0.00',
        '0.00',
        '0.00',
        'Refund of the payment',
        '2026-12-10',
        '',
      ],
    ]);
  });

  it('documents_issued.csv: Table 13 for each series, and a line for the hand-made one', () => {
    expect(cells(files()['documents_issued.csv']!)).toEqual([
      [
        'Nature of document',
        'Series',
        'Sr. No. from',
        'Sr. No. to',
        'Total number',
        'Cancelled',
        'Net issued',
        'Note',
      ],
      [
        'Invoices for outward supply',
        'MM/2026-27',
        'MM/2026-27/00011',
        'MM/2026-27/00017',
        '7',
        '0',
        '7',
        '',
      ],
      ['Credit note', 'CN/2026-27', 'CN/2026-27/00003', 'CN/2026-27/00005', '3', '0', '3', ''],
      [
        'Invoices for outward supply',
        'MMH/2026-27',
        '',
        '',
        '',
        '',
        '',
        "Invoices made by hand (the MMH series) are outside MenuMesh's system: add any issued in this period by hand.",
      ],
    ]);
  });

  it('says so when numbers between a series’ first and last are not in the register', () => {
    const rows = decemberRows().filter((row) => row.number !== 'MM/2026-27/00013');
    const table = cells(
      registerFiles(parseRegisterDocuments(rows), DECEMBER, AT).find(
        (file) => file.name === 'documents_issued.csv',
      )!.text,
    );
    expect(table[1]).toEqual([
      'Invoices for outward supply',
      'MM/2026-27',
      'MM/2026-27/00011',
      'MM/2026-27/00017',
      '6',
      '0',
      '6',
      '1 numbers between these are not in this register: ask the developer',
    ]);
  });

  it('a month with nothing issued still has its files: headers, and the hand-made line', () => {
    const empty = Object.fromEntries(
      registerFiles([], monthPeriod('2027-04')!, AT).map((file) => [file.name, file.text]),
    );
    expect(cells(empty['register.csv']!)).toHaveLength(1);
    expect(cells(empty['hsn_summary.csv']!)).toHaveLength(1);
    expect(
      cells(empty['documents_issued.csv']!)
        .slice(1)
        .map((row) => row[1]),
    ).toEqual(['MMH/2027-28']);
    expect(empty['README.txt']).toContain('0 tax invoices, 0 credit notes.');
  });

  it('keeps a spreadsheet from reading a name as a formula', () => {
    const named = (name: string, n: number) =>
      registerRow(
        intraInvoice({
          id: id(200 + n),
          number: `MM/2026-27/0020${n}`,
          recipient: { ...MP_RECIPIENT, legalName: name },
        }),
      );
    const docs = parseRegisterDocuments([
      named('=HYPERLINK("http://example.test")', 1),
      named('+91 Kitchen', 2),
      named('-Dash Foods', 3),
      named('@Home Cafe', 4),
    ]);
    const register = registerFiles(docs, DECEMBER, AT)[1]!.text;
    expect(register).toContain(`"'=HYPERLINK(""http://example.test"")"`);
    expect(records(register).map((row) => row['Restaurant legal name'])).toEqual([
      `'=HYPERLINK("http://example.test")`,
      "'+91 Kitchen",
      "'-Dash Foods",
      "'@Home Cafe",
    ]);
  });

  it('writes CSVs a spreadsheet reads: a byte-order mark and CRLF lines', () => {
    for (const [name, text] of Object.entries(files())) {
      if (!name.endsWith('.csv')) continue;
      expect(text.charCodeAt(0)).toBe(0xfeff);
      expect(text.endsWith('\r\n')).toBe(true);
      expect(text.replace(/\r\n/g, '')).not.toContain('\n');
    }
  });
});

describe('the flags', () => {
  const flags = (row: Record<string, unknown>) => registerFlags(parseRegisterDocuments([row])[0]!);
  const invoice = (paidAt: string, issueDate: string) =>
    registerRow(intraInvoice({ issueDate, issuedAt: `${issueDate}T05:00:00+00:00`, paidAt }));

  it('compares India days: paid at 23:59 on the last of the month is that month', () => {
    // 30 November 23:59 India; invoice 1 December.
    expect(flags(invoice('2026-11-30T18:29:00+00:00', '2026-12-01'))).toEqual(['paid_other_month']);
    // 1 December 00:00 India, though 30 November in UTC.
    expect(flags(invoice('2026-11-30T18:30:00+00:00', '2026-12-01'))).toEqual([]);
    // 31 March 23:59 and 1 April: the year changes too.
    expect(flags(invoice('2027-03-31T18:29:00+00:00', '2027-04-01'))).toEqual(['paid_other_month']);
  });

  it('flags an invoice dated more than 30 days after its money', () => {
    expect(flags(invoice('2026-11-01T00:00:00+05:30', '2026-12-01'))).toEqual(['paid_other_month']);
    expect(flags(invoice('2026-10-31T00:00:00+05:30', '2026-12-01'))).toEqual([
      'paid_other_month',
      'issued_late',
    ]);
  });

  it('flags only an amount that isn’t 118% of whole rupees, and CGST and SGST apart', () => {
    // Rs 899 + 18% = Rs 1,060.82, not whole rupees: no flag.
    expect(flags(registerRow(intraInvoice()))).toEqual([]);
    const typed = registerRow(
      intraInvoice({ taxablePaise: 42373, cgstPaise: 3813, sgstPaise: 3814, totalPaise: 50000 }),
    );
    expect(flags(typed)).toEqual(['odd_amount', 'halves_differ']);
    // Rs 1,180 typed by hand is Rs 1,000 + 18%: no flag.
    expect(
      flags(
        registerRow(
          intraInvoice({
            taxablePaise: 100000,
            cgstPaise: 9000,
            sgstPaise: 9000,
            totalPaise: 118000,
          }),
        ),
      ),
    ).toEqual([]);
  });

  it('names why a document needs review', () => {
    expect(
      flags(
        registerRow(intraInvoice(), { review_reasons: ['no_billing_details', 'text_replaced'] }),
      ),
    ).toEqual(['needs_review:no_billing_details+text_replaced']);
  });
});

describe('Table 5 and Table 7', () => {
  /** The GSTR-1 table of an invoice of this total to an unregistered restaurant. */
  const table = (totalPaise: number, supplyType: 'intra' | 'inter') => {
    const docs = parseRegisterDocuments([
      registerRow(intraInvoice({ recipient: GUJARAT, supplyType, totalPaise })),
    ]);
    return records(registerFiles(docs, DECEMBER, AT)[1]!.text)[0]!['GSTR-1 table'];
  };

  it('puts an inter-State invoice to an unregistered restaurant in Table 5 only over Rs 1,00,000', () => {
    expect(B2CL_OVER_PAISE).toBe(10_000_000);
    expect(table(10_000_000, 'inter')).toBe('7 B2CS');
    expect(table(10_000_001, 'inter')).toBe('5 B2CL');
    // Within the state it stays in Table 7, however large.
    expect(table(11_800_000, 'intra')).toBe('7 B2CS');
  });
});

describe('the pages a reader asks for', () => {
  it('reads PDFs a few at a time: at most so many bytes and documents, one too large alone', () => {
    const sized = (sizes: number[]) => sizes.map((size, at) => ({ id: `p${at}`, size }));
    expect(pdfPages(sized([4, 4, 4, 4]), 8, 10).map((page) => page.map((pdf) => pdf.id))).toEqual([
      ['p0', 'p1'],
      ['p2', 'p3'],
    ]);
    expect(pdfPages(sized([20, 1, 1]), 8, 10).map((page) => page.length)).toEqual([1, 2]);
    expect(pdfPages(sized([1, 1, 1, 1, 1]), 100, 2).map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pdfPages([], 8, 10)).toEqual([]);
  });

  it('reads a page of the register and the number the next follows', () => {
    expect(
      parseRegisterPage({ documents: decemberRows().slice(0, 2), next: 'MM/2026-27/00012' }),
    ).toMatchObject({ next: 'MM/2026-27/00012', documents: [{ id: id(11) }, { id: id(12) }] });
    expect(() => parseRegisterPage({ documents: [], next: 'MM-2026-27-00012' })).toThrow();
  });
});

// ─── The routes ──────────────────────────────────────────────────────────────

/** The database answers each function by name. */
function answer(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  db.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    const handler = handlers[name];
    if (!handler) throw new Error(`Unexpected call to ${name}`);
    return { data: handler(args), error: null };
  });
}

/** The register in pages of `size`, as public.platform_tax_register gives it. */
function registerPages(rows: Record<string, unknown>[], size: number) {
  return (args: Record<string, unknown>) => {
    const start = args.p_after ? rows.findIndex((row) => row.number === args.p_after) + 1 : 0;
    const page = rows.slice(start, start + size);
    return {
      documents: page,
      next: start + size < rows.length ? (page.at(-1)!.number as string) : null,
    };
  };
}

const pdfBytes = (number: string, variant: string) =>
  new TextEncoder().encode(`%PDF-1.7\n% ${number} ${variant}\n%%EOF\n`);

/** The stored PDFs public.platform_tax_document_pdfs gives: the signed copy where there is one. */
function storedPdfs(rows: Record<string, unknown>[]) {
  return (args: Record<string, unknown>) =>
    (args.p_ids as string[]).flatMap((wanted) => {
      const row = rows.find((candidate) => candidate.id === wanted);
      if (!row || (row.signed_size === null && row.unsigned_size === null)) return [];
      const variant = row.signed_size !== null ? 'signed' : 'unsigned';
      const bytes = pdfBytes(row.number as string, variant);
      return [
        {
          kind: row.kind,
          id: row.id,
          number: row.number,
          variant,
          deliverable: variant === (row.signing_mode === 'none' ? 'unsigned' : 'signed'),
          sha256: sha256(bytes),
          pdf: Buffer.from(bytes).toString('base64'),
        },
      ];
    });
}

describe('GET /super/money/register/export (money.view)', () => {
  it('reads the month and gives its ZIP, never cached or sniffed', async () => {
    const rows = decemberRows();
    answer({ platform_tax_register: registerPages(rows, 1000) });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const response = await exportGet(
      new Request('https://menumesh.test/super/money/register/export?month=2026-12'),
    );
    expect(guards.requirePlatformPermission).toHaveBeenCalledWith('money.view');
    expect(db.rpc.mock.calls).toEqual([
      ['platform_tax_register', { p_from: '2026-12-01', p_to: '2026-12-31', p_limit: 1000 }],
    ]);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="menumesh-gst-2026-12.zip"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    const zip = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get('content-length')).toBe(String(zip.length));
    const unzipped = readZip(zip);
    expect(Object.keys(unzipped)).toEqual(Object.keys(files()));
    expect(unzipped['register.csv']).toBe(files()['register.csv']);
    expect(unzipped['hsn_summary.csv']).toBe(files()['hsn_summary.csv']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual([
      '[gst-export]',
      JSON.stringify({ month: '2026-12', invoices: 7, creditNotes: 3, bytes: zip.length }),
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain('Sample');
  });

  it('follows the register’s pages to the last', async () => {
    // Pages of four, as a register longer than a page comes: the reader asks after each page's
    // last number until none follows.
    answer({ platform_tax_register: registerPages(decemberRows(), 4) });
    const built = await buildRegisterExport((await createClient()) as never, DECEMBER, AT);
    expect(db.rpc.mock.calls.map(([, args]) => (args as { p_after?: string }).p_after)).toEqual([
      undefined,
      'MM/2026-27/00014',
      'CN/2026-27/00003',
    ]);
    expect(readZip(built.zip)['register.csv']).toBe(files()['register.csv']);
    expect([built.invoices, built.creditNotes]).toEqual([7, 3]);
  });

  it('stops on a page that doesn’t move on, rather than reading for ever', async () => {
    answer({
      platform_tax_register: () => ({
        documents: decemberRows().slice(0, 1),
        next: 'MM/2026-27/00011',
      }),
    });
    await expect(
      buildRegisterExport((await createClient()) as never, DECEMBER, AT),
    ).rejects.toThrow('did not move on');
    expect(db.rpc).toHaveBeenCalledTimes(2);
  });

  it('dates its files by India’s clock', async () => {
    answer({ platform_tax_register: () => ({ documents: [], next: null }) });
    // 20:31 UTC on 31 December is 02:01 on 1 January in India.
    const built = await buildRegisterExport(
      (await createClient()) as never,
      DECEMBER,
      new Date('2026-12-31T20:31:58Z'),
    );
    const [time, date] = [built.zip.readUInt16LE(10), built.zip.readUInt16LE(12)];
    expect([(date >> 9) + 1980, (date >> 5) & 15, date & 31]).toEqual([2027, 1, 1]);
    expect([time >> 11, (time >> 5) & 63]).toEqual([2, 1]);
  });

  it('refuses a month it can’t read, reading nothing', async () => {
    for (const month of ['', '2026-13', '2026-1', '2017-06', '2026-12-01']) {
      const response = await exportGet(
        new Request(`https://menumesh.test/super/money/register/export?month=${month}`),
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Ask for month=YYYY-MM, a month from 2017-07 on.');
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
    const none = await exportGet(new Request('https://menumesh.test/super/money/register/export'));
    expect(none.status).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('is the team’s with money.view only: nothing is read without it', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(
      exportGet(new Request('https://menumesh.test/super/money/register/export?month=2026-12')),
    ).rejects.toThrow('NEXT_REDIRECT');
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('answers HEAD without reading anything', () => {
    const response = exportHead();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(db.rpc).not.toHaveBeenCalled();
    expect(guards.requirePlatformPermission).not.toHaveBeenCalled();
  });
});

describe('GET /super/money/register/archive (money.view)', () => {
  it('holds the year’s CSVs and each document’s stored PDF, signed where it is', async () => {
    // Of December's documents, four have a PDF stored: MM/2026-27/00011 signed (both copies),
    // 00012 and CN/2026-27/00003 waiting to be signed (unsigned only), and 00017, which isn't signed.
    const rows = decemberRows();
    answer({
      platform_tax_register: registerPages(rows, 1000),
      platform_tax_document_pdfs: storedPdfs(rows),
    });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const response = await archiveGet(
      new Request('https://menumesh.test/super/money/register/archive?fy=2026-27'),
    );
    expect(db.rpc.mock.calls[0]).toEqual([
      'platform_tax_register',
      { p_from: '2026-04-01', p_to: '2027-03-31', p_limit: 1000 },
    ]);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="menumesh-gst-archive-2026-27.zip"',
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const unzipped = readZipFiles(Buffer.from(await response.arrayBuffer()));
    expect(Object.keys(unzipped)).toEqual([
      'README.txt',
      'register.csv',
      'hsn_summary.csv',
      'b2c_by_state.csv',
      'credit_notes.csv',
      'documents_issued.csv',
      'invoices/MM-2026-27-00011.pdf',
      'invoices/MM-2026-27-00012-unsigned.pdf',
      'invoices/MM-2026-27-00017.pdf',
      'credit_notes/CN-2026-27-00003-unsigned.pdf',
      'pdfs_missing.txt',
    ]);
    expect(unzipped['invoices/MM-2026-27-00011.pdf']).toEqual(
      Buffer.from(pdfBytes('MM/2026-27/00011', 'signed')),
    );
    expect(unzipped['invoices/MM-2026-27-00012-unsigned.pdf']).toEqual(
      Buffer.from(pdfBytes('MM/2026-27/00012', 'unsigned')),
    );
    expect(unzipped['pdfs_missing.txt']!.toString().split('\r\n').slice(2, -1)).toEqual([
      'MM/2026-27/00013',
      'MM/2026-27/00014',
      'MM/2026-27/00015',
      'MM/2026-27/00016',
      'CN/2026-27/00004',
      'CN/2026-27/00005',
    ]);
    expect(unzipped['README.txt']!.toString()).toContain('invoices/, credit_notes/');
    // MM/2026-27/00017 isn't signed: its unsigned copy is the one it receives, under the plain name.
    expect(unzipped['README.txt']!.toString()).toContain(
      "named by its number (MM-2026-27-00001.pdf): the copy the restaurant receives (signed, or unsigned for a document that isn't signed); for a document still waiting to be signed, its unsigned copy, named ...-unsigned.pdf",
    );
    expect(unzipped['README.txt']!.toString()).toContain(
      'financial year 2026-27, 2026-04-01 to 2027-03-31',
    );
    // Only the documents with a PDF stored are asked for, in the register's order.
    expect(db.rpc.mock.calls[1]).toEqual([
      'platform_tax_document_pdfs',
      { p_ids: [id(11), id(12), id(17), id(103)] },
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]![1]))).toMatchObject({
      period: '2026-27',
      documents: 10,
      pdfs: 4,
      missing: 6,
    });
  });

  it('takes a month of the year, and refuses one of another year', async () => {
    answer({
      platform_tax_register: () => ({ documents: [], next: null }),
      platform_tax_document_pdfs: () => [],
    });
    const march = await archiveGet(
      new Request('https://menumesh.test/super/money/register/archive?fy=2026-27&month=2027-03'),
    );
    expect(march.status).toBe(200);
    expect(march.headers.get('content-disposition')).toBe(
      'attachment; filename="menumesh-gst-archive-2027-03.zip"',
    );
    expect(db.rpc.mock.calls[0]![1]).toEqual({
      p_from: '2027-03-01',
      p_to: '2027-03-31',
      p_limit: 1000,
    });
    db.rpc.mockClear();
    for (const month of ['2027-04', '2026-03', 'x']) {
      const response = await archiveGet(
        new Request(`https://menumesh.test/super/money/register/archive?fy=2026-27&month=${month}`),
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(
        'Ask for a month of 2026-27: month=2026-04 to month=2027-03.',
      );
    }
    for (const fy of ['2026-28', '2026', '']) {
      const response = await archiveGet(
        new Request(`https://menumesh.test/super/money/register/archive?fy=${fy}`),
      );
      expect(response.status).toBe(400);
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('is weighed first: too many PDFs for one download is refused before any is read', async () => {
    const rows = decemberRows().map((row, at) =>
      at < 2 ? { ...row, signed_size: ARCHIVE_MAX_PDF_BYTES / 2 + 1 } : row,
    );
    answer({ platform_tax_register: registerPages(rows, 1000) });
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const year = await archiveGet(
      new Request('https://menumesh.test/super/money/register/archive?fy=2026-27'),
    );
    expect(year.status).toBe(413);
    expect(await year.text()).toBe(
      'The financial year 2026-27 archive would hold about 101 MB of PDFs, more than the 100 MB one download may hold. Download it a month at a time: add &month=2026-04 and so on, to &month=2027-03.',
    );
    const month = await archiveGet(
      new Request('https://menumesh.test/super/money/register/archive?fy=2026-27&month=2026-12'),
    );
    expect(month.status).toBe(413);
    expect(await month.text()).toContain('The December 2026 archive would hold about 101 MB');
    expect(db.rpc.mock.calls.map(([name]) => name)).toEqual([
      'platform_tax_register',
      'platform_tax_register',
    ]);
    expect(JSON.parse(String(log.mock.calls[0]![1]))).toMatchObject({ refused: 'too_large' });
  });

  it('reads the PDFs in pages, and names one that didn’t come in pdfs_missing.txt', async () => {
    const rows = decemberRows().map((row) => ({
      ...row,
      unsigned_size: 3 * 1024 * 1024,
      signed_size: null,
    }));
    answer({
      platform_tax_register: registerPages(rows, 1000),
      // The database gives all but one.
      platform_tax_document_pdfs: (args) =>
        storedPdfs(rows)({ p_ids: (args.p_ids as string[]).filter((wanted) => wanted !== id(14)) }),
    });
    const built = await buildRegisterArchive(
      (await createClient()) as never,
      financialYearPeriod('2026-27')!,
      AT,
    );
    if (built.tooLarge) throw new Error('not built');
    // Ten PDFs of 3 MiB, at most 8 MiB a call: pages of two.
    expect(
      db.rpc.mock.calls
        .filter(([name]) => name === 'platform_tax_document_pdfs')
        .map(([, args]) => (args as { p_ids: string[] }).p_ids.length),
    ).toEqual([2, 2, 2, 2, 2]);
    expect(built.missing).toEqual(['MM/2026-27/00014']);
    expect(built.pdfs).toBe(9);
  });

  it('refuses a PDF that didn’t arrive whole', async () => {
    const rows = decemberRows();
    answer({
      platform_tax_register: registerPages(rows, 1000),
      platform_tax_document_pdfs: (args) =>
        storedPdfs(rows)(args).map((pdf) => ({ ...pdf, sha256: '0'.repeat(64) })),
    });
    await expect(
      buildRegisterArchive((await createClient()) as never, DECEMBER, AT),
    ).rejects.toThrow('did not arrive whole');
  });

  it('is the team’s with money.view only, and answers HEAD without reading anything', async () => {
    guards.requirePlatformPermission.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));
    await expect(
      archiveGet(new Request('https://menumesh.test/super/money/register/archive?fy=2026-27')),
    ).rejects.toThrow('NEXT_REDIRECT');
    const head = archiveHead();
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('GET');
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

describe('a document signed with the director’s signature image', () => {
  // Signed as its PDF is drawn (docs/DECISIONS.md SA-113): that PDF is the restaurant's copy.
  const [drawn, waiting, note] = parseRegisterDocuments([
    registerRow(
      intraInvoice({
        id: id(21),
        number: 'MM/2026-27/00021',
        signingMode: 'image',
        signatureImageId: '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e',
      }),
      { unsigned_size: 31_000 },
    ),
    registerRow(
      intraInvoice({
        id: id(22),
        number: 'MM/2026-27/00022',
        signingMode: 'image',
        signatureImageId: '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e',
      }),
    ),
    registerRow(
      refundCreditNote({
        id: id(121),
        number: 'CN/2026-27/00021',
        signingMode: 'image',
        signatureImageId: '9b1f3c2d-4e5a-4b6c-8d7e-0f1a2b3c4d5e',
      }),
      { invoice_total_paise: 58882, unsigned_size: 29_000 },
    ),
  ]) as [RegisterDocument, RegisterDocument, RegisterDocument];

  it('is signed once its PDF is drawn, never being signed', () => {
    expect([registerStatus(drawn), registerStatus(waiting), registerStatus(note)]).toEqual([
      'Signed',
      'PDF not drawn yet',
      'Signed',
    ]);
    expect([restaurantStatus(drawn), restaurantStatus(waiting)]).toEqual([
      'Issued',
      'Being prepared',
    ]);
    expect(
      cells(registerFiles([drawn, note], DECEMBER, AT)[1]!.text)
        .slice(1)
        .map((row) => row.at(-2)),
    ).toEqual(['Signed', 'Signed']);
  });

  it('gives that PDF as the restaurant’s copy: the archive and the data export, named by its number', () => {
    expect([deliverableSize(drawn), deliverableSize(waiting), deliverableSize(note)]).toEqual([
      31_000,
      null,
      29_000,
    ]);
    expect(archivePlan([drawn, waiting]).pdfs).toEqual([
      { id: id(21), kind: 'invoice', number: 'MM/2026-27/00021', size: 31_000 },
    ]);
    expect(
      planExportPdfs([drawn, waiting, note], EXPORT_PDF_MAX_BYTES).included.map((pdf) => pdf.path),
    ).toEqual(['invoices/MM-2026-27-00021.pdf', 'credit_notes/CN-2026-27-00021.pdf']);
  });
});
