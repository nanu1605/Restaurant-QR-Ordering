import { CREDIT_REASON_TEXT, paymentLabel } from '@/features/invoices/pdf/layout';
import {
  deliverableSize,
  pdfPath,
  refundLabel,
  restaurantStatus,
  type PdfToRead,
  type RegisterCreditNote,
  type RegisterDocument,
  type RegisterInvoice,
} from '@/features/invoices/register';
import { csvDateTime, paiseToRupees, toCsv, type CsvCell } from '@/features/reports/csv';
import { APP_NAME } from '@/lib/config';
import type { Database } from '@/types/database';

/**
 * What a restaurant's data export holds (docs/DECISIONS.md SA-93). Each table
 * names its columns, so a new column stays out until someone decides it
 * belongs: no logins or user ids, no QR tokens, no device ids. MenuMesh's own
 * tax invoices and credit notes to the restaurant come as two CSVs and their
 * PDFs (SA-103): only the copies the restaurant receives.
 */

type Tables = Database['public']['Tables'];

export const COLUMNS = {
  restaurants: [
    'name',
    'slug',
    'legal_name',
    'address_line',
    'city',
    'state',
    'pincode',
    'phone',
    'email',
    'logo_path',
    'gstin',
    'fssai_license',
    'gst_mode',
    'gst_rate_bps',
    'prices_include_tax',
    'service_charge_enabled',
    'service_charge_bps',
    'packing_charge_paise',
    'invoice_prefix',
    'bill_footer_text',
    'paper_width',
    'show_upi_qr_on_bill',
    'upi_vpa',
    'upi_payee_name',
    'require_first_order_approval',
    'customer_cancel_window_seconds',
    'max_tables_per_waiter',
    'staff_can_remove_served_items',
    'print_waiter_on_bill',
    'reopen_window_minutes',
    'business_day_start_hour',
    'timezone',
    'kitchen_tickets_enabled',
    'status',
    'created_at',
  ],
  restaurant_subscriptions: [
    'id',
    'status',
    'billing_cycle',
    'trial_ends_at',
    'current_period_start',
    'current_period_end',
    'cancel_at_period_end',
  ],
  kitchen_stations: ['id', 'name', 'sort_order'],
  menu_categories: [
    'id',
    'name',
    'name_hi',
    'sort_order',
    'is_active',
    'kitchen_station_id',
    'prints_ticket',
  ],
  menu_items: [
    'id',
    'category_id',
    'name',
    'name_hi',
    'description',
    'price_paise',
    'food_type',
    'image_path',
    'is_available',
    'is_active',
    'sort_order',
  ],
  menu_item_variants: ['id', 'menu_item_id', 'name', 'price_paise', 'sort_order', 'is_active'],
  menu_addon_groups: ['id', 'name', 'min_select', 'max_select'],
  menu_addons: ['id', 'group_id', 'name', 'price_paise', 'is_available', 'sort_order'],
  dining_tables: ['id', 'label', 'sort_order', 'is_active', 'created_at'],
  restaurant_members: ['id', 'display_name', 'username', 'role', 'is_active', 'created_at'],
  waiters: [
    'id',
    'full_name',
    'phone',
    'employee_code',
    'joined_on',
    'notes',
    'on_duty',
    'is_active',
    'deleted_at',
  ],
  table_sessions: ['id', 'table_label_snapshot'],
  orders: [
    'id',
    'session_id',
    'round_number',
    'status',
    'placed_via',
    'customer_note',
    'reject_reason',
    'removed_reason',
    'created_at',
  ],
  order_items: [
    'id',
    'order_id',
    'item_name_snapshot',
    'variant_name_snapshot',
    'food_type_snapshot',
    'unit_price_paise',
    'quantity',
    'addons_snapshot',
    'note',
    'status',
    'served_at',
    'cancelled_at',
    'removed_at',
    'removed_reason',
  ],
  bills: [
    'id',
    'invoice_number',
    'financial_year',
    'document_type',
    'order_type',
    'token_number',
    'table_label_snapshot',
    'waiter_name_snapshot',
    'line_items',
    'restaurant_snapshot',
    'gst_mode',
    'gst_rate_bps',
    'prices_include_tax',
    'subtotal_paise',
    'discount_type',
    'discount_value',
    'discount_paise',
    'discount_reason',
    'service_charge_bps',
    'service_charge_paise',
    'packing_charge_paise',
    'taxable_paise',
    'cgst_paise',
    'sgst_paise',
    'total_tax_paise',
    'round_off_paise',
    'grand_total_paise',
    'payment_status',
    'status',
    'generated_at',
    'paid_at',
    'void_reason',
    'voided_at',
    'split_mode',
  ],
  bill_payments: [
    'id',
    'bill_id',
    'share_id',
    'mode',
    'amount_paise',
    'reference',
    'is_void',
    'created_at',
  ],
  bill_shares: [
    'id',
    'bill_id',
    'share_number',
    'amount_paise',
    'claimed_at',
    'claimed_paise',
    'created_at',
  ],
  bill_share_items: ['id', 'bill_id', 'order_item_id', 'share_number'],
  subscription_payments: [
    'id',
    'purpose',
    'source',
    'manual_mode',
    'amount_paise',
    'base_paise',
    'gst_paise',
    'period_start',
    'period_end',
    'razorpay_payment_id',
    'created_at',
  ],
} as const satisfies { [T in keyof Tables]?: readonly (keyof Tables[T]['Row'])[] };

/**
 * Bytes of memory per row while the ZIP is built (docs/DECISIONS.md SA-93, VPS-6), rounded up
 * from Node on rows shaped as PostgREST sends them: a bill is about 2 KB as a row and 2.7 KB
 * again in bills.json, held as text and as bytes at once (twice that when a name isn't in
 * Latin letters); the others are a row and a CSV line. The menu, tables, staff and subscription
 * payments are too small to count.
 */
export const EXPORT_ROW_BYTES = {
  bills: 10_000,
  order_items: 600,
  orders: 400,
  bill_payments: 400,
  bill_shares: 400,
  bill_share_items: 300,
  table_sessions: 200,
} as const satisfies Partial<Record<keyof typeof COLUMNS, number>>;

/** How many rows of those tables a restaurant has. */
export type ExportCounts = Record<keyof typeof EXPORT_ROW_BYTES, number>;

/** What building the ZIP takes of the heap, from how many rows there are. */
export const exportMemoryEstimate = (counts: ExportCounts) =>
  (Object.keys(EXPORT_ROW_BYTES) as (keyof ExportCounts)[]).reduce(
    (sum, table) => sum + counts[table] * EXPORT_ROW_BYTES[table],
    0,
  );

/**
 * The most one build may take, however large the heap: about 37,000 bills at a usual mix of
 * one bill to 1.5 orders, 5 dishes, a payment and a session, which is a year at 100 bills a
 * day. Its ZIP would be about 15 MiB, inside the bucket's 50 MiB.
 */
export const EXPORT_MEMORY_CAP = 512 * 1024 * 1024;

/**
 * The most bytes of tax invoice and credit note PDFs one export holds (docs/DECISIONS.md SA-103):
 * about 500 signed documents, decades of a restaurant's subscription. With the rest of a large
 * export the ZIP stays well inside the bucket's 50 MiB. PDFs past it are left out and named in
 * pdfs_not_included.txt.
 */
export const EXPORT_PDF_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Bytes of memory a PDF byte takes while the ZIP is built: a few at a time as base64 text and as
 * bytes, then deflated in its entry and again in the finished ZIP.
 */
export const EXPORT_PDF_MEMORY_FACTOR = 3;

/** How many bytes of PDFs a build may take: what its rows leave of its limit, at most the cap. */
export const exportPdfBudget = (rowBytes: number, limit: number) =>
  Math.max(
    0,
    Math.min(EXPORT_PDF_MAX_BYTES, Math.floor((limit - rowBytes) / EXPORT_PDF_MEMORY_FACTOR)),
  );

/** The PDFs an export holds, and the documents whose PDF it leaves out. */
export type ExportPdfPlan = {
  /** Each the copy its restaurant receives, with its place in the ZIP. */
  included: (PdfToRead & { path: string })[];
  /** Numbers of the documents whose PDF didn't fit. */
  leftOut: string[];
};

/**
 * Which PDFs an export holds, by number, up to `maxBytes`: for each document the copy its
 * restaurant receives (the signed one, or the unsigned one of a document that isn't signed), and
 * none for a document still being signed or drawn (its row says so). From the first that doesn't
 * fit on, the PDFs are left out.
 */
export function planExportPdfs(docs: RegisterDocument[], maxBytes: number): ExportPdfPlan {
  const plan: ExportPdfPlan = { included: [], leftOut: [] };
  let bytes = 0;
  for (const doc of docs) {
    const size = deliverableSize(doc);
    if (size === null) continue;
    if (plan.leftOut.length > 0 || bytes + size > maxBytes) {
      plan.leftOut.push(doc.number);
      continue;
    }
    plan.included.push({
      id: doc.id,
      kind: doc.kind,
      number: doc.number,
      size,
      path: pdfPath(doc.kind, doc.number, true),
    });
    bytes += size;
  }
  return plan;
}

type Columns = typeof COLUMNS;
type RowOf<T extends keyof Columns> = Pick<
  Tables[T]['Row'],
  Columns[T][number] & keyof Tables[T]['Row']
>;

export type ExportData = {
  restaurant: RowOf<'restaurants'>;
  subscription: (RowOf<'restaurant_subscriptions'> & { plans: { name: string } | null }) | null;
  categories: RowOf<'menu_categories'>[];
  /** Where kitchen tickets print; a category names its own (docs/DECISIONS.md P11-24). */
  stations: RowOf<'kitchen_stations'>[];
  items: RowOf<'menu_items'>[];
  variants: RowOf<'menu_item_variants'>[];
  addonGroups: (RowOf<'menu_addon_groups'> & {
    menu_item_addon_groups: { menu_item_id: string }[];
  })[];
  addons: RowOf<'menu_addons'>[];
  tables: RowOf<'dining_tables'>[];
  staff: RowOf<'restaurant_members'>[];
  waiters: RowOf<'waiters'>[];
  sessions: RowOf<'table_sessions'>[];
  orders: RowOf<'orders'>[];
  orderItems: RowOf<'order_items'>[];
  bills: RowOf<'bills'>[];
  billPayments: RowOf<'bill_payments'>[];
  /** How split bills were shared out (docs/DECISIONS.md P11-23). */
  billShares: RowOf<'bill_shares'>[];
  billShareItems: RowOf<'bill_share_items'>[];
  subscriptionPayments: RowOf<'subscription_payments'>[];
  /** MenuMesh's tax invoices and credit notes to the restaurant, invoices first, by number. */
  taxDocuments: RegisterDocument[];
};

const rupees = (paise: number | null): CsvCell => (paise === null ? null : paiseToRupees(paise));
const yesNo = (value: boolean) => (value ? 'Yes' : 'No');
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const LEFT_OUT_FILE = 'pdfs_not_included.txt';

/**
 * The files, one at a time, so each can be compressed and let go of. The PDFs `pdfs` plans are
 * read and added by the build; their CSV rows name them.
 */
export function* exportFiles(
  data: ExportData,
  builtAt: Date,
  pdfs: ExportPdfPlan = planExportPdfs(data.taxDocuments, EXPORT_PDF_MAX_BYTES),
) {
  const { restaurant } = data;
  const { timezone } = restaurant;
  const when = (iso: string | null) => (iso ? csvDateTime(iso, timezone) : null);
  const csv = (name: string, headers: string[], rows: CsvCell[][]) => ({
    name,
    text: toCsv({ headers, rows }),
  });
  const paths = new Map(pdfs.included.map((pdf) => [pdf.id, pdf.path]));
  const leftOut = new Set(pdfs.leftOut);
  const pdfCell = (doc: RegisterDocument) =>
    paths.get(doc.id) ?? (leftOut.has(doc.number) ? `Left out: see ${LEFT_OUT_FILE}` : null);

  yield {
    name: 'README.txt',
    text: [
      `${restaurant.name}: a copy of its ${APP_NAME} data, made ${csvDateTime(builtAt.toISOString(), timezone)} (${timezone}).`,
      '',
      'profile.json          The restaurant, its settings and its subscription',
      'menu.json             Categories, dishes, variants, add-ons and kitchen stations',
      'tables.csv            Tables',
      'staff.csv             Staff logins (never passwords)',
      'waiters.csv           Waiters',
      'orders.csv            Orders',
      'order_items.csv       The dishes on each order',
      'bills.csv             Bills and invoices',
      'bills.json            The same, each with its lines and the details printed on it',
      'bill_payments.csv     Payments recorded against bills',
      'bill_shares.csv       The shares of bills that were split',
      'bill_share_dishes.csv  Whose share each dish was on, for bills split by dishes',
      `subscription_payments.csv  What was paid to ${APP_NAME}`,
      `invoices.csv          ${APP_NAME}'s GST tax invoices for those payments`,
      'credit_notes.csv      Their credit notes, for refunds and corrections',
      'invoices/, credit_notes/  Their PDFs, as the restaurant receives them (none while one is being signed)',
      ...(pdfs.leftOut.length > 0
        ? [`${LEFT_OUT_FILE}  The PDFs this copy leaves out, and how to get them`]
        : []),
      '',
      `Amounts in CSV files are in rupees; in JSON files they are in paise. Times in CSV files are in ${timezone}; in JSON files they are in UTC.`,
      'The dates of tax invoices and credit notes are their dates in India.',
      'Kitchen tickets are not here: they only repeat the orders, and are deleted after 30 days.',
      '',
    ].join('\r\n'),
  };
  yield {
    name: 'profile.json',
    text: json({ ...restaurant, subscription: data.subscription }),
  };
  yield {
    name: 'menu.json',
    text: json({
      categories: data.categories,
      dishes: data.items,
      variants: data.variants,
      addon_groups: data.addonGroups.map(({ menu_item_addon_groups: links, ...group }) => ({
        ...group,
        dish_ids: links.map((link) => link.menu_item_id),
      })),
      addons: data.addons,
      kitchen_stations: data.stations,
    }),
  };
  yield csv(
    'tables.csv',
    ['Table', 'Order', 'In use', 'Added'],
    data.tables.map((t) => [t.label, t.sort_order, yesNo(t.is_active), when(t.created_at)]),
  );
  yield csv(
    'staff.csv',
    ['Name', 'Username', 'Role', 'Active', 'Added'],
    data.staff.map((m) => [
      m.display_name,
      m.username,
      m.role,
      yesNo(m.is_active),
      when(m.created_at),
    ]),
  );
  yield csv(
    'waiters.csv',
    ['Name', 'Phone', 'Employee code', 'Joined', 'On duty', 'Working here', 'Removed', 'Notes'],
    data.waiters.map((w) => [
      w.full_name,
      w.phone,
      w.employee_code,
      w.joined_on,
      yesNo(w.on_duty),
      yesNo(w.is_active),
      when(w.deleted_at),
      w.notes,
    ]),
  );
  const tableOf = new Map(data.sessions.map((s) => [s.id, s.table_label_snapshot]));
  yield csv(
    'orders.csv',
    [
      'Order ID',
      'Table',
      'Round',
      'Status',
      'Placed by',
      'Note',
      'Rejected because',
      'Removed because',
      'Placed at',
    ],
    data.orders.map((o) => [
      o.id,
      tableOf.get(o.session_id),
      o.round_number,
      o.status,
      o.placed_via,
      o.customer_note,
      o.reject_reason,
      o.removed_reason,
      when(o.created_at),
    ]),
  );
  yield csv(
    'order_items.csv',
    [
      'Order ID',
      'Dish',
      'Variant',
      'Food type',
      'Unit price',
      'Quantity',
      'Add-ons',
      'Note',
      'Status',
      'Served at',
      'Cancelled at',
      'Removed at',
      'Removed because',
    ],
    data.orderItems.map((i) => [
      i.order_id,
      i.item_name_snapshot,
      i.variant_name_snapshot,
      i.food_type_snapshot,
      rupees(i.unit_price_paise),
      i.quantity,
      JSON.stringify(i.addons_snapshot),
      i.note,
      i.status,
      when(i.served_at),
      when(i.cancelled_at),
      when(i.removed_at),
      i.removed_reason,
    ]),
  );
  const invoiceOf = new Map(data.bills.map((b) => [b.id, b.invoice_number]));
  const receivedOn = new Map<string, number>();
  for (const p of data.billPayments) {
    if (!p.is_void) receivedOn.set(p.bill_id, (receivedOn.get(p.bill_id) ?? 0) + p.amount_paise);
  }
  yield csv(
    'bills.csv',
    [
      'Invoice',
      'Type',
      'Financial year',
      'Order type',
      'Token',
      'Table',
      'Waiter',
      'Subtotal',
      'Discount',
      'Discount reason',
      'Service charge',
      'Packing charge',
      'Taxable',
      'CGST',
      'SGST',
      'Total tax',
      'Round off',
      'Total',
      'Payment',
      'Status',
      'Generated at',
      'Paid at',
      'Voided at',
      'Void reason',
      // Last, so a spreadsheet set up before bills were split still finds its columns.
      'Received',
      'Due',
      'Split',
    ],
    data.bills.map((b) => {
      const received = receivedOn.get(b.id) ?? 0;
      const unpaid = b.payment_status === 'unpaid' && b.status === 'active';
      return [
        b.invoice_number,
        b.document_type,
        b.financial_year,
        b.order_type,
        b.token_number,
        b.table_label_snapshot,
        b.waiter_name_snapshot,
        rupees(b.subtotal_paise),
        rupees(b.discount_paise),
        b.discount_reason,
        rupees(b.service_charge_paise),
        rupees(b.packing_charge_paise),
        rupees(b.taxable_paise),
        rupees(b.cgst_paise),
        rupees(b.sgst_paise),
        rupees(b.total_tax_paise),
        rupees(b.round_off_paise),
        rupees(b.grand_total_paise),
        unpaid && received > 0 ? 'part paid' : b.payment_status,
        b.status,
        when(b.generated_at),
        when(b.paid_at),
        when(b.voided_at),
        b.void_reason,
        rupees(received),
        rupees(unpaid ? b.grand_total_paise - received : 0),
        b.split_mode === 'dishes' ? 'by dishes' : b.split_mode === 'equal' ? 'equally' : null,
      ];
    }),
  );
  yield { name: 'bills.json', text: json(data.bills) };
  const shareOf = new Map(data.billShares.map((s) => [s.id, s.share_number]));
  yield csv(
    'bill_payments.csv',
    ['Invoice', 'Mode', 'Amount', 'Reference', 'Voided', 'Recorded at', 'Share'],
    data.billPayments.map((p) => [
      invoiceOf.get(p.bill_id),
      p.mode,
      rupees(p.amount_paise),
      p.reference,
      yesNo(p.is_void),
      when(p.created_at),
      p.share_id && shareOf.get(p.share_id),
    ]),
  );
  // By invoice, then by share; the dishes shared by all (no number) last.
  const byInvoiceAndShare = (
    a: { bill_id: string; share_number: number | null },
    b: { bill_id: string; share_number: number | null },
  ) =>
    (invoiceOf.get(a.bill_id) ?? '').localeCompare(invoiceOf.get(b.bill_id) ?? '') ||
    (a.share_number ?? Infinity) - (b.share_number ?? Infinity) ||
    0;
  const receivedShares = new Set(data.billPayments.map((p) => (p.is_void ? null : p.share_id)));
  yield csv(
    'bill_shares.csv',
    ['Invoice', 'Share', 'Amount', 'Received', 'Guest said paid', 'Guest said so at'],
    data.billShares
      .toSorted(byInvoiceAndShare)
      .map((s) => [
        invoiceOf.get(s.bill_id),
        s.share_number,
        rupees(s.amount_paise),
        yesNo(receivedShares.has(s.id)),
        rupees(s.claimed_paise),
        when(s.claimed_at),
      ]),
  );
  // The marks outlive a change to equal shares, where they say nothing.
  const byDishes = new Set(data.bills.filter((b) => b.split_mode === 'dishes').map((b) => b.id));
  const dishOf = new Map(data.orderItems.map((i) => [i.id, i]));
  yield csv(
    'bill_share_dishes.csv',
    ['Invoice', 'Share', 'Dish', 'Variant', 'Quantity'],
    data.billShareItems
      .filter((i) => byDishes.has(i.bill_id))
      .toSorted(byInvoiceAndShare)
      .map((i) => {
        const dish = dishOf.get(i.order_item_id);
        return [
          invoiceOf.get(i.bill_id),
          i.share_number ?? 'All',
          dish?.item_name_snapshot,
          dish?.variant_name_snapshot,
          dish?.quantity,
        ];
      }),
  );
  yield csv(
    'subscription_payments.csv',
    [
      'Date',
      'For',
      'Paid by',
      'Mode',
      'Amount',
      'Before GST',
      'GST',
      'Period start',
      'Period end',
      'Razorpay payment',
    ],
    data.subscriptionPayments.map((p) => [
      when(p.created_at),
      p.purpose,
      p.source,
      p.manual_mode,
      rupees(p.amount_paise),
      rupees(p.base_paise),
      rupees(p.gst_paise),
      when(p.period_start),
      when(p.period_end),
      p.razorpay_payment_id,
    ]),
  );
  const invoices = data.taxDocuments.filter(
    (doc): doc is RegisterInvoice => doc.kind === 'invoice',
  );
  yield csv(
    'invoices.csv',
    [
      'Number',
      'Date',
      'For',
      'Billed to',
      'GSTIN',
      'Place of supply',
      'State code',
      'SAC',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Total',
      'Paid by',
      'Razorpay payment ID',
      'Paid on',
      'Credited',
      'Replaces',
      'Status',
      'PDF',
    ],
    invoices.map((doc) => [
      doc.number,
      doc.issueDate,
      doc.description,
      doc.recipient.legalName,
      doc.recipient.gstin,
      doc.placeOfSupply.name,
      doc.placeOfSupply.code,
      doc.sac,
      rupees(doc.taxablePaise),
      rupees(doc.cgstPaise),
      rupees(doc.sgstPaise),
      rupees(doc.igstPaise),
      rupees(doc.totalPaise),
      paymentLabel(doc),
      doc.razorpayPaymentId,
      doc.paidOn,
      rupees(doc.creditedPaise),
      doc.replacesNumber,
      restaurantStatus(doc),
      pdfCell(doc),
    ]),
  );
  const notes = data.taxDocuments.filter(
    (doc): doc is RegisterCreditNote => doc.kind === 'credit_note',
  );
  yield csv(
    'credit_notes.csv',
    [
      'Number',
      'Date',
      'Against invoice',
      'Invoice date',
      'Reason',
      'Billed to',
      'GSTIN',
      'Place of supply',
      'State code',
      'Taxable value',
      'CGST',
      'SGST',
      'IGST',
      'Total',
      'Refunded by',
      'Razorpay refund ID',
      'Razorpay payment ID',
      'Refunded on',
      'Status',
      'PDF',
    ],
    notes.map((note) => [
      note.number,
      note.issueDate,
      note.invoiceNumber,
      note.invoiceIssueDate,
      CREDIT_REASON_TEXT[note.reason],
      note.recipient.legalName,
      note.recipient.gstin,
      note.placeOfSupply.name,
      note.placeOfSupply.code,
      rupees(note.taxablePaise),
      rupees(note.cgstPaise),
      rupees(note.sgstPaise),
      rupees(note.igstPaise),
      rupees(note.totalPaise),
      refundLabel(note),
      note.refund?.razorpayRefundId ?? null,
      note.razorpayPaymentId,
      note.refund?.refundedOn ?? null,
      restaurantStatus(note),
      pdfCell(note),
    ]),
  );
  if (pdfs.leftOut.length > 0) {
    yield {
      name: LEFT_OUT_FILE,
      text: [
        `This copy leaves out the PDFs of these ${APP_NAME} tax invoices and credit notes: with the rest they come to more than one export holds. invoices.csv and credit_notes.csv still list them.`,
        `Download each from the Subscription page while the account is open, or write to support@menumesh.in for them.`,
        '',
        ...pdfs.leftOut,
        '',
      ].join('\r\n'),
    };
  }
}
