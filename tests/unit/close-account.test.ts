import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeAccountSchema, parseClosure, parseExportRow } from '@/features/closure/closure';
import { closureEmail } from '@/features/closure/email';
import { buildExport, exportMemoryLimit } from '@/features/closure/export';
import {
  COLUMNS,
  EXPORT_MEMORY_CAP,
  EXPORT_PDF_MAX_BYTES,
  EXPORT_ROW_BYTES,
  exportFiles,
  exportMemoryEstimate,
  exportPdfBudget,
  planExportPdfs,
  type ExportCounts,
  type ExportData,
} from '@/features/closure/export-files';
import { parseRegisterDocuments } from '@/features/invoices/register';
import { mandateCanCharge } from '@/features/subscriptions/autopay';
import { jobRun } from '@/lib/jobs';
import { zipArchive, zipEntry } from '@/lib/zip';

import { readZip } from '../read-zip';
import {
  interInvoice,
  intraInvoice,
  refundCreditNote,
  registerRow,
  setupFeeInvoice,
} from './tax-document-fixtures';

// Closing an account (docs/SUPER_ADMIN_PLAN.md 14e, docs/DECISIONS.md SA-93+).

// The heap this process was given, which sizes the most an export may take: a big one, as
// Node's own on a large machine, unless a test says otherwise.
const heap = vi.hoisted(() => ({ big: 4 * 1024 ** 3, limit: 4 * 1024 ** 3 }));
vi.mock('node:v8', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:v8')>()),
  getHeapStatistics: () => ({ heap_size_limit: heap.limit }),
}));

describe('the ZIP writer', () => {
  it('writes files any reader can open, whatever their language', async () => {
    const files = { 'a.txt': 'hello ₹500', 'b/c.csv': 'नमस्ते,'.repeat(5000), 'empty.txt': '' };
    const entries = await Promise.all(
      Object.entries(files).map(([name, text]) => zipEntry(name, text)),
    );
    const zip = zipArchive(entries, new Date('2026-11-01T10:20:30Z'));
    expect(readZip(zip)).toEqual(files);
    // Compressed, and the first file's header holds the time it was given.
    expect(zip.length).toBeLessThan(files['b/c.csv'].length);
    expect(zip.readUInt16LE(10)).toBe((10 << 11) | (20 << 5) | 15);
    expect(zip.readUInt16LE(12)).toBe((46 << 9) | (11 << 5) | 1);
  });
});

const row = (overrides: object) => overrides as never;

const data: ExportData = {
  restaurant: row({ name: 'Spice Cafe', slug: 'spice', timezone: 'Asia/Kolkata', phone: '98765' }),
  subscription: null,
  categories: [
    row({ id: 'c1', name: 'Starters', kitchen_station_id: 'k2', prints_ticket: true }),
    row({ id: 'c2', name: 'Water', kitchen_station_id: null, prints_ticket: false }),
  ],
  stations: [row({ id: 'k1', name: 'Main kitchen' }), row({ id: 'k2', name: 'Tandoor' })],
  items: [row({ id: 'i1', name: 'Paneer Tikka', price_paise: 28000 })],
  variants: [],
  addonGroups: [
    row({ id: 'g1', name: 'Extras', menu_item_addon_groups: [{ menu_item_id: 'i1' }] }),
  ],
  addons: [],
  // More than the columns ask for, as a guard on what each file picks.
  tables: [
    row({ id: 't1', label: 'T1', sort_order: 1, is_active: true, qr_token: 'SECRETQRTOKEN' }),
  ],
  staff: [
    row({
      id: 'm1',
      display_name: 'Ravi',
      username: 'ravi',
      role: 'waiter',
      is_active: true,
      user_id: 'SECRETUSERID',
    }),
  ],
  waiters: [row({ id: 'w1', full_name: 'Ravi', notes: '=HYPERLINK("x")', on_duty: true })],
  sessions: [row({ id: 's1', table_label_snapshot: 'T1' })],
  orders: [
    row({
      id: 'o1',
      session_id: 's1',
      round_number: 2,
      created_at: '2026-10-31T18:30:00Z',
      client_device_id: 'SECRETDEVICE',
      idempotency_key: 'SECRETKEY',
    }),
  ],
  orderItems: [
    row({
      order_id: 'o1',
      item_name_snapshot: 'Paneer Tikka',
      unit_price_paise: 28000,
      quantity: 2,
      addons_snapshot: [],
    }),
  ],
  bills: [
    row({
      id: 'b1',
      invoice_number: 'INV/1',
      subtotal_paise: 56000,
      discount_paise: 0,
      service_charge_paise: 0,
      order_type: 'takeaway',
      token_number: 23,
      table_label_snapshot: 'Takeaway 23',
      packing_charge_paise: 1250,
      taxable_paise: 56000,
      cgst_paise: 1400,
      sgst_paise: 1400,
      total_tax_paise: 2800,
      round_off_paise: 0,
      grand_total_paise: 58800,
      line_items: [{ name: 'Paneer Tikka' }],
    }),
  ],
  billPayments: [row({ bill_id: 'b1', mode: 'upi', amount_paise: 58800, is_void: false })],
  billShares: [],
  billShareItems: [],
  subscriptionPayments: [row({ purpose: 'setup_fee', amount_paise: 58882, base_paise: null })],
  taxDocuments: [],
};

const files = () =>
  Object.fromEntries(
    [...exportFiles(data, new Date('2026-11-01T00:00:00Z'))].map((f) => [f.name, f.text]),
  );

describe('what an export holds (SA-93)', () => {
  it('has the plan’s files', () => {
    expect(Object.keys(files())).toEqual([
      'README.txt',
      'profile.json',
      'menu.json',
      'tables.csv',
      'staff.csv',
      'waiters.csv',
      'orders.csv',
      'order_items.csv',
      'bills.csv',
      'bills.json',
      'bill_payments.csv',
      'bill_shares.csv',
      'bill_share_dishes.csv',
      'subscription_payments.csv',
      'invoices.csv',
      'credit_notes.csv',
    ]);
  });

  it('asks for no secrets, and writes none it is handed', () => {
    const asked: string[] = Object.values(COLUMNS).flat();
    for (const secret of [
      'qr_token',
      'user_id',
      'client_device_id',
      'idempotency_key',
      'placed_by_user_id',
      'generated_by',
      'recorded_by',
      'razorpay_customer_id',
      'razorpay_subscription_id',
      'storefront_photo_path',
      'signup_source',
      'suspended_reason',
    ]) {
      expect(asked).not.toContain(secret);
    }
    const csvs = Object.entries(files())
      .filter(([name]) => name.endsWith('.csv'))
      .map(([, text]) => text)
      .join('');
    expect(csvs).not.toContain('SECRET');
  });

  it('writes rupees, local times and safe text in CSV, paise in JSON', () => {
    const { 'bills.csv': bills, 'bills.json': billsJson, ...rest } = files();
    expect(bills).toContain('INV/1');
    expect(bills).toContain('588.00');
    expect(JSON.parse(billsJson!)[0].grand_total_paise).toBe(58800);
    // Each value under its own heading.
    const [headings, billRow] = bills!.split('\r\n').map((row) => row.split(','));
    const cell = (heading: string) => billRow![headings!.indexOf(heading)];
    expect(cell('Order type')).toBe('takeaway');
    expect(cell('Token')).toBe('23');
    expect(cell('Table')).toBe('Takeaway 23');
    expect(cell('Packing charge')).toBe('12.50');
    expect(cell('Taxable')).toBe('560.00');
    expect(rest['orders.csv']).toContain('2026-11-01 00:00');
    expect(rest['orders.csv']).toContain('T1');
    expect(rest['bill_payments.csv']).toContain('INV/1,upi,588.00');
    expect(rest['waiters.csv']).toContain(`"'=HYPERLINK(""x"")"`);
    const menu = JSON.parse(rest['menu.json']!);
    expect(menu.addon_groups).toEqual([{ id: 'g1', name: 'Extras', dish_ids: ['i1'] }]);
    // Each category's kitchen station (P11-24); the tickets themselves only repeat the orders.
    expect(menu.kitchen_stations).toEqual(data.stations);
    expect(menu.categories).toEqual(data.categories);
    expect(rest['README.txt']).toContain('Kitchen tickets are not here');
    expect(rest['README.txt']).toContain('Spice Cafe');
  });

  it('says how a bill was split, and what is still due on it (P11-23)', () => {
    const lines = (text: string) => text.replace('\uFEFF', '').trimEnd().split('\r\n');
    const dish = (id: string, name: string, quantity = 1) =>
      row({ id, item_name_snapshot: name, unit_price_paise: 10000, quantity, addons_snapshot: [] });
    const bill = (id: string, overrides: object) =>
      row({
        id,
        invoice_number: `INV/${id}`,
        grand_total_paise: 100000,
        payment_status: 'unpaid',
        status: 'active',
        ...overrides,
      });
    const split: ExportData = {
      ...data,
      orderItems: [dish('i1', 'Dal Makhani'), dish('i2', 'Butter Naan', 2), dish('i3', 'Lassi')],
      bills: [
        bill('b1', { split_mode: 'dishes' }),
        bill('b2', { split_mode: 'equal', payment_status: 'paid' }),
        bill('b3', { split_mode: null }),
      ],
      billShares: [
        row({
          id: 's2',
          bill_id: 'b1',
          share_number: 2,
          amount_paise: 60000,
          claimed_paise: null,
          claimed_at: null,
        }),
        row({
          id: 's1',
          bill_id: 'b1',
          share_number: 1,
          amount_paise: 40000,
          claimed_paise: 40000,
          claimed_at: '2026-10-31T18:30:00Z',
        }),
        row({
          id: 's3',
          bill_id: 'b2',
          share_number: 1,
          amount_paise: 100000,
          claimed_paise: null,
          claimed_at: null,
        }),
      ],
      billShareItems: [
        row({ bill_id: 'b1', order_item_id: 'i2', share_number: null }),
        row({ bill_id: 'b1', order_item_id: 'i1', share_number: 1 }),
        // From a time the bill was split by dishes: it says nothing now.
        row({ bill_id: 'b2', order_item_id: 'i3', share_number: 1 }),
      ],
      billPayments: [
        row({ bill_id: 'b1', share_id: 's1', mode: 'upi', amount_paise: 40000, is_void: false }),
        row({ bill_id: 'b1', share_id: 's2', mode: 'card', amount_paise: 60000, is_void: true }),
        row({ bill_id: 'b2', share_id: null, mode: 'cash', amount_paise: 100000, is_void: false }),
      ],
    };
    const made = Object.fromEntries(
      [...exportFiles(split, new Date('2026-11-01T00:00:00Z'))].map((f) => [f.name, f.text]),
    );
    const [headings, ...rows] = lines(made['bills.csv']!).map((line) => line.split(','));
    const column = (heading: string) => rows.map((cells) => cells[headings!.indexOf(heading)]);
    expect(headings!.slice(-3)).toEqual(['Received', 'Due', 'Split']);
    expect(column('Payment')).toEqual(['part paid', 'paid', 'unpaid']);
    expect(column('Received')).toEqual(['400.00', '1000.00', '0.00']);
    expect(column('Due')).toEqual(['600.00', '0.00', '1000.00']);
    expect(column('Split')).toEqual(['by dishes', 'equally', '']);
    expect(lines(made['bill_payments.csv']!).map((line) => line.split(',').at(-1))).toEqual([
      'Share',
      '1',
      '2',
      '',
    ]);
    expect(lines(made['bill_shares.csv']!)).toEqual([
      'Invoice,Share,Amount,Received,Guest said paid,Guest said so at',
      'INV/b1,1,400.00,Yes,400.00,2026-11-01 00:00',
      'INV/b1,2,600.00,No,,',
      'INV/b2,1,1000.00,No,,',
    ]);
    expect(lines(made['bill_share_dishes.csv']!)).toEqual([
      'Invoice,Share,Dish,Variant,Quantity',
      'INV/b1,1,Dal Makhani,,1',
      'INV/b1,All,Butter Naan,,2',
    ]);
  });
});

describe('MenuMesh’s tax invoices and credit notes in an export (SA-103)', () => {
  const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  /**
   * An invoice signed on the PC (both copies stored), one waiting to be signed (its unsigned copy
   * only), one waiting for a signing service (the same), one that isn't signed (its unsigned copy is
   * the one the restaurant receives), one not drawn yet, a credit note signed and one waiting.
   */
  const taxDocuments = parseRegisterDocuments([
    registerRow(intraInvoice({ id: ids(1) }), {
      unsigned_size: 26_250,
      signed_size: 38_095,
      credited_paise: 30000,
    }),
    registerRow(interInvoice({ id: ids(2) }), { unsigned_size: 25_806 }),
    registerRow(intraInvoice({ id: ids(3), number: 'MM/2026-27/00003', signingMode: 'remote' }), {
      unsigned_size: 26_000,
    }),
    registerRow(
      setupFeeInvoice({
        id: ids(4),
        number: 'MM/2026-27/00004',
        signingMode: 'none',
        paymentSource: 'manual',
        paymentMode: 'upi',
        razorpayPaymentId: null,
      }),
      { unsigned_size: 26_468, replaces_number: 'MM/2026-27/00003' },
    ),
    registerRow(intraInvoice({ id: ids(5), number: 'MM/2026-27/00005', signingMode: 'none' })),
    registerRow(refundCreditNote({ id: ids(6), invoiceNumber: 'MM/2026-27/00001' }), {
      unsigned_size: 25_657,
      signed_size: 37_000,
      invoice_total_paise: 106082,
    }),
    registerRow(refundCreditNote({ id: ids(7), number: 'CN/2026-27/00002' }), {
      unsigned_size: 25_000,
    }),
  ]);
  const exported = (pdfs = planExportPdfs(taxDocuments, EXPORT_PDF_MAX_BYTES)) =>
    Object.fromEntries(
      [...exportFiles({ ...data, taxDocuments }, new Date('2026-12-10T00:00:00Z'), pdfs)].map(
        (f) => [f.name, f.text],
      ),
    );
  const lines = (csv: string) =>
    csv
      .slice(csv.charCodeAt(0) === 0xfeff ? 1 : 0)
      .split('\r\n')
      .slice(0, -1);

  it('holds only the copies the restaurant receives: never the unsigned copy of one waiting to be signed', () => {
    const plan = planExportPdfs(taxDocuments, EXPORT_PDF_MAX_BYTES);
    expect(plan.included.map((pdf) => [pdf.number, pdf.size, pdf.path])).toEqual([
      ['MM/2026-27/00001', 38_095, 'invoices/MM-2026-27-00001.pdf'],
      ['MM/2026-27/00004', 26_468, 'invoices/MM-2026-27-00004.pdf'],
      ['CN/2026-27/00001', 37_000, 'credit_notes/CN-2026-27-00001.pdf'],
    ]);
    expect(plan.leftOut).toEqual([]);
  });

  it('lists every invoice and credit note: its status, and its PDF where it has one', () => {
    const files = exported();
    expect(Object.keys(files)).not.toContain('pdfs_not_included.txt');
    expect(lines(files['invoices.csv']!)).toEqual([
      'Number,Date,For,Billed to,GSTIN,Place of supply,State code,SAC,Taxable value,CGST,SGST,IGST,Total,Paid by,Razorpay payment ID,Paid on,Credited,Replaces,Status,PDF',
      'MM/2026-27/00001,2026-12-04,"MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027",Sample Kitchen Private Limited,,Madhya Pradesh,23,998313,899.00,80.91,80.91,0.00,1060.82,Razorpay autopay,pay_SampleAutopay01,2026-12-04,300.00,,Issued,invoices/MM-2026-27-00001.pdf',
      'MM/2026-27/00002,2026-12-04,"MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027",Sample Foods LLP,27AAPFU0939F1ZV,Maharashtra,27,998313,899.00,0.00,0.00,161.82,1060.82,Razorpay autopay,pay_SampleAutopay01,2026-12-04,0.00,,Being signed,',
      'MM/2026-27/00003,2026-12-04,"MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027",Sample Kitchen Private Limited,,Madhya Pradesh,23,998313,899.00,80.91,80.91,0.00,1060.82,Razorpay autopay,pay_SampleAutopay01,2026-12-04,0.00,,Being signed,',
      'MM/2026-27/00004,2026-12-04,MenuMesh setup fee (onboarding),Sample Kitchen Private Limited,,Madhya Pradesh,23,998313,499.00,44.91,44.91,0.00,588.82,UPI,,2026-12-04,0.00,MM/2026-27/00003,Issued,invoices/MM-2026-27-00004.pdf',
      'MM/2026-27/00005,2026-12-04,"MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027",Sample Kitchen Private Limited,,Madhya Pradesh,23,998313,899.00,80.91,80.91,0.00,1060.82,Razorpay autopay,pay_SampleAutopay01,2026-12-04,0.00,,Being prepared,',
    ]);
    expect(lines(files['credit_notes.csv']!)).toEqual([
      'Number,Date,Against invoice,Invoice date,Reason,Billed to,GSTIN,Place of supply,State code,Taxable value,CGST,SGST,IGST,Total,Refunded by,Razorpay refund ID,Razorpay payment ID,Refunded on,Status,PDF',
      'CN/2026-27/00001,2026-12-09,MM/2026-27/00001,2026-12-04,Refund of the payment,Sample Kitchen Private Limited,,Madhya Pradesh,23,254.24,22.88,22.88,0.00,300.00,Bank transfer,,,2026-12-09,Issued,credit_notes/CN-2026-27-00001.pdf',
      'CN/2026-27/00002,2026-12-09,MM/2026-27/00003,2026-12-04,Refund of the payment,Sample Kitchen Private Limited,,Madhya Pradesh,23,254.24,22.88,22.88,0.00,300.00,Bank transfer,,,2026-12-09,Being signed,',
    ]);
    expect(files['README.txt']).toContain('invoices.csv');
    expect(files['README.txt']).toContain('invoices/, credit_notes/');
    expect(files['README.txt']).toContain(
      'The dates of tax invoices and credit notes are their dates in India.',
    );
  });

  it('leaves out the PDFs past its limit, from the first that doesn’t fit on, and says so', () => {
    const plan = planExportPdfs(taxDocuments, 38_095 + 26_468 + 100);
    expect(plan.included.map((pdf) => pdf.number)).toEqual([
      'MM/2026-27/00001',
      'MM/2026-27/00004',
    ]);
    expect(plan.leftOut).toEqual(['CN/2026-27/00001']);
    // A smaller one after the first that didn't fit stays out too: the cut is one place.
    expect(planExportPdfs(taxDocuments, 38_095 + 100).leftOut).toEqual([
      'MM/2026-27/00004',
      'CN/2026-27/00001',
    ]);
    const files = exported(plan);
    expect(lines(files['credit_notes.csv']!)[1]).toMatch(
      /,Issued,Left out: see pdfs_not_included\.txt$/,
    );
    expect(files['pdfs_not_included.txt']!.split('\r\n')).toEqual([
      'This copy leaves out the PDFs of these MenuMesh tax invoices and credit notes: with the rest they come to more than one export holds. invoices.csv and credit_notes.csv still list them.',
      'Download each from the Subscription page while the account is open, or write to support@menumesh.in for them.',
      '',
      'CN/2026-27/00001',
      '',
    ]);
    expect(files['README.txt']).toContain(
      'pdfs_not_included.txt  The PDFs this copy leaves out, and how to get them',
    );
    expect(Object.keys(files).at(-1)).toBe('pdfs_not_included.txt');
  });

  it('gives the PDFs what memory the rows leave, at most their cap', () => {
    expect(EXPORT_PDF_MAX_BYTES).toBe(20 * MIB);
    expect(exportPdfBudget(0, EXPORT_MEMORY_CAP)).toBe(EXPORT_PDF_MAX_BYTES);
    expect(exportPdfBudget(EXPORT_MEMORY_CAP - 3_000, EXPORT_MEMORY_CAP)).toBe(1_000);
    expect(exportPdfBudget(EXPORT_MEMORY_CAP, EXPORT_MEMORY_CAP)).toBe(0);
    expect(planExportPdfs(taxDocuments, 0)).toEqual({
      included: [],
      leftOut: ['MM/2026-27/00001', 'MM/2026-27/00004', 'CN/2026-27/00001'],
    });
  });
});

const MIB = 1024 ** 2;
const NO_ROWS: ExportCounts = {
  bills: 0,
  order_items: 0,
  orders: 0,
  bill_payments: 0,
  bill_shares: 0,
  bill_share_items: 0,
  table_sessions: 0,
};
/** A restaurant of this many bills, at the usual mix of orders, dishes, payments and sessions. */
const usualMix = (bills: number): ExportCounts => ({
  bills,
  orders: bills * 1.5,
  order_items: bills * 5,
  bill_payments: bills,
  // One bill in five is split, between three.
  bill_shares: bills * 0.6,
  bill_share_items: bills,
  table_sessions: bills,
});

describe('the export size guard (SA-93, VPS-6)', () => {
  afterEach(() => {
    heap.limit = heap.big;
  });

  it('weighs each table’s rows and adds them up', () => {
    expect(exportMemoryEstimate({ ...NO_ROWS, bills: 1 })).toBe(EXPORT_ROW_BYTES.bills);
    expect(
      exportMemoryEstimate({
        bills: 2,
        order_items: 3,
        orders: 4,
        bill_payments: 5,
        table_sessions: 6,
        bill_shares: 7,
        bill_share_items: 8,
      }),
    ).toBe(2 * 10_000 + 3 * 600 + 4 * 400 + 5 * 400 + 6 * 200 + 7 * 400 + 8 * 300);
  });

  it('brackets about 37,000 bills at the usual mix', () => {
    expect(exportMemoryEstimate(usualMix(35_000))).toBeLessThan(EXPORT_MEMORY_CAP);
    expect(exportMemoryEstimate(usualMix(40_000))).toBeGreaterThan(EXPORT_MEMORY_CAP);
  });

  it('allows half the heap, and no more than the cap', () => {
    // Measured in the image: heap_size_limit is the --max-old-space-size the VPS sets plus a young
    // generation that Node sizes from the container's memory (VPS-6).
    expect(exportMemoryLimit(4288 * MIB)).toBe(EXPORT_MEMORY_CAP); // Node's own on a big machine
    expect(exportMemoryLimit(1096 * MIB)).toBe(EXPORT_MEMORY_CAP); // web: 1000 in 1536m
    expect(exportMemoryLimit(1024 * MIB)).toBe(512 * MIB);
    expect(exportMemoryLimit(548 * MIB)).toBe(274 * MIB); // web-staging: 500 in 768m
    expect(exportMemoryLimit(100 * MIB)).toBe(50 * MIB);
    heap.limit = 548 * MIB;
    expect(exportMemoryLimit()).toBe(274 * MIB);
  });

  /** An admin whose tables hold these counts, and that fails the moment a row is read. */
  function adminWith(counts: Partial<ExportCounts>) {
    const select = (table: string) => (_columns: string, options?: { head?: boolean }) => {
      if (!options?.head) throw new Error(`a row of ${table} was read`);
      const counted = { count: counts[table as keyof ExportCounts] ?? 0, error: null };
      return { eq: () => ({ abortSignal: async () => counted }) };
    };
    const rpc = vi.fn(() => ({ abortSignal: async () => ({ data: true, error: null }) }));
    const storage = { from: vi.fn() };
    const admin = {
      from: (table: string) => ({ select: select(table) }),
      rpc,
      storage,
    } as unknown as Parameters<typeof buildExport>[0];
    return { admin, rpc, storage };
  }

  const claim = { exportId: 'e1', restaurantId: 'r1', claimId: 'c1' };

  it('refuses an export too big for memory before reading a row', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { admin, rpc, storage } = adminWith({ bills: 100_000 });

    await expect(buildExport(admin, claim, jobRun(60_000))).resolves.toBe('failed');

    // It ends as any failed build does: failed by its claim, nothing uploaded.
    expect(rpc).toHaveBeenCalledWith('restaurant_export_fail', {
      p_export_id: 'e1',
      p_claim_id: 'c1',
      p_error: expect.stringContaining('too big to build in memory'),
    });
    expect(storage.from).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      '[closure] export failed',
      'r1',
      'e1',
      expect.objectContaining({ message: expect.stringContaining('too big to build in memory') }),
    );
  });

  it('weighs the build against this process’s heap', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const counts = usualMix(2_000);

    // About 27 MiB of rows: more than half of a 40 MiB heap, nothing to a large one.
    heap.limit = 40 * MIB;
    await buildExport(adminWith(counts).admin, claim, jobRun(60_000));
    expect(error.mock.calls.at(-1)![3]).toMatchObject({
      message: expect.stringContaining('too big to build in memory'),
    });

    heap.limit = heap.big;
    await buildExport(adminWith(counts).admin, claim, jobRun(60_000));
    // The guard let it through: it went on to read the first table.
    expect(error.mock.calls.at(-1)![3]).toMatchObject({
      message: expect.stringContaining('a row of'),
    });
  });
});

describe('closing', () => {
  it('asks for a reason and the code', () => {
    expect(closeAccountSchema.safeParse({ reason: 'Asked to', code: ' spice ' }).data).toEqual({
      reason: 'Asked to',
      code: 'spice',
    });
    expect(closeAccountSchema.safeParse({ reason: ' ', code: 'spice' }).success).toBe(false);
    expect(closeAccountSchema.safeParse({ reason: 'x', code: '' }).success).toBe(false);
  });

  it('tells the owner the last day, and whom to ask', () => {
    const closed = {
      name: 'Spice <Cafe>',
      timezone: 'Asia/Kolkata',
      removal_due_at: '2026-11-30T20:00:00Z',
      recipients: ['owner@spice.test'],
    };
    const email = closureEmail(closed, { email: 'help@menumesh.test', phone: null });
    expect(email.subject).toContain('Spice <Cafe>');
    expect(email.text).toContain('help@menumesh.test by 1 Dec 2026');
    expect(email.html).toContain('Spice &lt;Cafe&gt;');
    expect(closureEmail(closed, { email: null, phone: null }).text).toContain(
      'MenuMesh support by',
    );
    expect(closureEmail(closed, { email: 'help@menumesh.test', phone: '98765' }).text).toContain(
      'at help@menumesh.test or 98765 by',
    );
  });

  it('stops every mandate that could still charge', () => {
    const can = (razorpayStatus: string | null, cancelAtPeriodEnd = false) =>
      mandateCanCharge({ razorpayStatus, cancelAtPeriodEnd });
    for (const status of ['created', 'authenticated', 'active', 'pending', 'halted']) {
      expect(can(status)).toBe(true);
    }
    // Set to end with the paid period: nothing more to stop. A retry still charges.
    expect(can('active', true)).toBe(false);
    expect(can('pending', true)).toBe(true);
    for (const status of ['cancelled', 'completed', 'expired', null]) {
      expect(can(status)).toBe(false);
    }
  });

  it('reads what the database returns', () => {
    expect(parseClosure(null)).toBeNull();
    expect(
      parseClosure({
        closed_at: 'x',
        closed_by: null,
        reason: 'Asked',
        removal_due_at: 'y',
        removed_at: null,
      })?.removal_due_at,
    ).toBe('y');
    expect(parseExportRow(null)).toBeNull();
    expect(() => parseExportRow({ status: 'done', path: 'x' })).toThrow();
  });
});
