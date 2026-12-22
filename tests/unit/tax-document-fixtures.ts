import { gstinCheckCharacter } from '@/features/invoices/gstin';
import type {
  BankDetails,
  CreditNoteSnapshot,
  InvoiceSnapshot,
  Recipient,
  SupplierParticulars,
  TaxDocumentSnapshot,
} from '@/features/invoices/pdf/snapshot';

/**
 * Issued documents as their copies keep them, for the PDF tests and the sample PDFs: MenuMesh as
 * seeded from the legal pages (supabase/migrations/20261205100100_supplier_settings.sql) and
 * fictional recipients, with GSTINs the other tests use. Amounts are the plan's worked cases
 * (final.md B): Growth at Rs 899 a month, the setup fee less its launch discount, a partial refund.
 */

export const SUPPLIER: SupplierParticulars = {
  legalName: 'JAINAV INFOTECH PRIVATE LIMITED',
  tradeName: 'MenuMesh',
  addressLine1: '8A Brejeshwary Annex',
  addressLine2: 'Near Bangali Square',
  city: 'Indore',
  pincode: '452016',
  stateCode: '23',
  stateName: 'Madhya Pradesh',
  gstin: '23AAHCJ6800H1ZS',
  cin: 'U62099MP2026PTC087972',
  phone: '+91 92441 17127',
  email: 'support@menumesh.in',
  website: 'menumesh.in',
};

/** A made-up bank account (no bank has the code SAMP), as Platform settings would keep one. */
export const BANK: BankDetails = {
  accountName: 'JAINAV INFOTECH PRIVATE LIMITED',
  bankName: 'Sample Bank',
  branch: 'Sample Branch, Indore',
  accountNumber: '000123456789',
  ifsc: 'SAMP0000001',
};

/** An SEZ unit's GSTIN in Madhya Pradesh, as pgTAP 695 makes it. */
export const SEZ_GSTIN = `23AABCS1696K1Z${gstinCheckCharacter('23AABCS1696K1Z')}`;
/** A Maharashtra GSTIN (the portal's own example, used across the tests). */
export const MAHARASHTRA_GSTIN = '27AAPFU0939F1ZV';

/** Unregistered, in Madhya Pradesh. */
export const MP_RECIPIENT: Recipient = {
  legalName: 'Sample Kitchen Private Limited',
  tradeName: 'Sample Kitchen',
  gstin: null,
  addressLine1: '12 MG Road',
  addressLine2: 'Near the Clock Tower',
  city: 'Indore',
  pincode: '452001',
  stateCode: '23',
  stateName: 'Madhya Pradesh',
  isSez: false,
};

/** Registered in Maharashtra. */
export const MH_RECIPIENT: Recipient = {
  legalName: 'Sample Foods LLP',
  tradeName: null,
  gstin: MAHARASHTRA_GSTIN,
  addressLine1: '1 FC Road',
  addressLine2: null,
  city: 'Pune',
  pincode: '411004',
  stateCode: '27',
  stateName: 'Maharashtra',
  isSez: false,
};

/** An SEZ unit in Madhya Pradesh. */
export const SEZ_RECIPIENT: Recipient = {
  legalName: 'Sample SEZ Kitchens Private Limited',
  tradeName: null,
  gstin: SEZ_GSTIN,
  addressLine1: 'Plot 4, IT SEZ',
  addressLine2: null,
  city: 'Indore',
  pincode: '452010',
  stateCode: '23',
  stateName: 'Madhya Pradesh',
  isSez: true,
};

/** Growth for a month, paid by autopay, in Madhya Pradesh: 899.00 + CGST 80.91 + SGST 80.91. */
export function intraInvoice(overrides: Partial<InvoiceSnapshot> = {}): InvoiceSnapshot {
  return {
    kind: 'invoice',
    id: '0f6b3c7e-2d4a-4e1b-9c8f-5a7d6e3b2c10',
    number: 'MM/2026-27/00001',
    issuedAt: '2026-12-04T05:31:12.345678+00:00',
    issueDate: '2026-12-04',
    signingMode: 'pc_batch',
    signatureImageId: null,
    layoutVersion: 3,
    supplier: SUPPLIER,
    bank: BANK,
    recipient: MP_RECIPIENT,
    placeOfSupply: { code: '23', name: 'Madhya Pradesh' },
    supplyType: 'intra',
    purpose: 'subscription',
    description: 'MenuMesh Growth plan subscription (monthly), 4 Dec 2026 to 3 Jan 2027',
    sac: '998313',
    grossPaise: 89900,
    discountPaise: 0,
    taxablePaise: 89900,
    rateBps: 1800,
    cgstPaise: 8091,
    sgstPaise: 8091,
    igstPaise: 0,
    totalPaise: 106082,
    paymentSource: 'razorpay',
    paymentMode: null,
    razorpayPaymentId: 'pay_SampleAutopay01',
    paidAt: '2026-12-04T05:30:55+00:00',
    ...overrides,
  };
}

/** The same, for a GSTIN in Maharashtra: IGST 161.82. */
export function interInvoice(overrides: Partial<InvoiceSnapshot> = {}): InvoiceSnapshot {
  return intraInvoice({
    id: '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d',
    number: 'MM/2026-27/00002',
    recipient: MH_RECIPIENT,
    placeOfSupply: { code: '27', name: 'Maharashtra' },
    supplyType: 'inter',
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: 16182,
    ...overrides,
  });
}

/** The setup fee less the launch discount, paid by link: 999.00 - 500.00 = 499.00 taxable. */
export function setupFeeInvoice(overrides: Partial<InvoiceSnapshot> = {}): InvoiceSnapshot {
  return intraInvoice({
    id: '2b3c4d5e-6f7a-4b1c-9d2e-4f5a6b7c8d9e',
    number: 'MM/2026-27/00003',
    purpose: 'setup_fee',
    description: 'MenuMesh setup fee (onboarding)',
    grossPaise: 99900,
    discountPaise: 50000,
    taxablePaise: 49900,
    cgstPaise: 4491,
    sgstPaise: 4491,
    igstPaise: 0,
    totalPaise: 58882,
    paymentSource: 'payment_link',
    razorpayPaymentId: 'pay_SampleLink01',
    ...overrides,
  });
}

/** A refund of 300.00 of the setup fee, by bank transfer: 254.24 + CGST 22.88 + SGST 22.88. */
export function refundCreditNote(overrides: Partial<CreditNoteSnapshot> = {}): CreditNoteSnapshot {
  const invoice = setupFeeInvoice({ paymentSource: 'manual', paymentMode: 'bank_transfer' });
  return {
    kind: 'credit_note',
    id: '3c4d5e6f-7a8b-4c1d-8e2f-5a6b7c8d9e0f',
    number: 'CN/2026-27/00001',
    issuedAt: '2026-12-09T09:12:00+00:00',
    issueDate: '2026-12-09',
    signingMode: 'pc_batch',
    signatureImageId: null,
    layoutVersion: 3,
    supplier: invoice.supplier,
    recipient: invoice.recipient,
    placeOfSupply: invoice.placeOfSupply,
    supplyType: invoice.supplyType,
    purpose: invoice.purpose,
    description: invoice.description,
    sac: invoice.sac,
    taxablePaise: 25424,
    rateBps: 1800,
    cgstPaise: 2288,
    sgstPaise: 2288,
    igstPaise: 0,
    totalPaise: 30000,
    invoiceNumber: invoice.number,
    invoiceIssueDate: invoice.issueDate,
    reason: 'refund',
    refund: {
      source: 'manual',
      razorpayRefundId: null,
      mode: 'bank_transfer',
      refundedAt: '2026-12-08T18:30:00+00:00',
    },
    ...overrides,
  };
}

/**
 * The longest values the copies and billing details allow: names of 160, address lines of 200,
 * a city of 80, the settings' email of 254, website of 100 and bank account, a line of 300, the
 * widest letters, and the largest amount a payment may be (Rs 10,00,000).
 */
export function worstCaseInvoice(): InvoiceSnapshot {
  const wide = (length: number) => 'W'.repeat(length);
  const words = (length: number) =>
    'WWWWWWW MMMMMMM '
      .repeat(Math.ceil(length / 16))
      .slice(0, length)
      .trim();
  return intraInvoice({
    id: '4d5e6f7a-8b9c-4d1e-9f2a-6b7c8d9e0f1a',
    number: 'MM/2026-27/99999',
    supplier: {
      legalName: wide(160),
      tradeName: words(160),
      addressLine1: words(200),
      addressLine2: wide(200),
      city: wide(80),
      pincode: '452016',
      stateCode: '23',
      stateName: 'Madhya Pradesh',
      gstin: '23AAHCJ6800H1ZS',
      cin: 'U62099MP2026PTC087972',
      phone: '+91 9244 1171 279999',
      email: `${'w'.repeat(64)}@${'w'.repeat(63)}.${'w'.repeat(63)}.${'w'.repeat(57)}.in`,
      website: `${'w'.repeat(63)}.${'w'.repeat(33)}.in`,
    },
    bank: {
      accountName: wide(160),
      bankName: words(100),
      branch: wide(100),
      accountNumber: '9'.repeat(18),
      ifsc: 'WWWW0WWWWWW',
    },
    recipient: {
      legalName: wide(160),
      tradeName: words(160),
      gstin: SEZ_GSTIN,
      addressLine1: words(200),
      addressLine2: wide(200),
      city: wide(80),
      pincode: '452010',
      stateCode: '23',
      stateName: 'Madhya Pradesh',
      isSez: true,
    },
    placeOfSupply: { code: '23', name: 'Madhya Pradesh' },
    supplyType: 'inter',
    description: words(300),
    grossPaise: 100_000_000,
    discountPaise: 15_254_237,
    taxablePaise: 84_745_763,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: 15_254_237,
    totalPaise: 100_000_000,
    paymentSource: 'razorpay',
    razorpayPaymentId: `pay_${'W'.repeat(40)}`,
  });
}

/**
 * A document's copy as the database returns it: snake_case, the columns its PDF reads
 * (TAX_INVOICE_PDF_COLUMNS, TAX_CREDIT_NOTE_PDF_COLUMNS), for fakes of public.tax_invoices and
 * public.tax_credit_notes.
 */
export function documentRow(doc: TaxDocumentSnapshot): Record<string, unknown> {
  const s = doc.supplier;
  const r = doc.recipient;
  const common = {
    id: doc.id,
    number: doc.number,
    issued_at: doc.issuedAt,
    issue_date: doc.issueDate,
    signing_mode: doc.signingMode,
    signature_image_id: doc.signatureImageId,
    layout_version: doc.layoutVersion,
    supplier_legal_name: s.legalName,
    supplier_trade_name: s.tradeName,
    supplier_address_line1: s.addressLine1,
    supplier_address_line2: s.addressLine2,
    supplier_city: s.city,
    supplier_pincode: s.pincode,
    supplier_state_code: s.stateCode,
    supplier_state_name: s.stateName,
    supplier_gstin: s.gstin,
    supplier_cin: s.cin,
    supplier_phone: s.phone,
    supplier_email: s.email,
    supplier_website: s.website,
    recipient_legal_name: r.legalName,
    recipient_trade_name: r.tradeName,
    recipient_gstin: r.gstin,
    recipient_address_line1: r.addressLine1,
    recipient_address_line2: r.addressLine2,
    recipient_city: r.city,
    recipient_pincode: r.pincode,
    recipient_state_code: r.stateCode,
    recipient_state_name: r.stateName,
    recipient_is_sez: r.isSez,
    place_of_supply_code: doc.placeOfSupply.code,
    place_of_supply_name: doc.placeOfSupply.name,
    supply_type: doc.supplyType,
    reverse_charge: false,
    purpose: doc.purpose,
    description: doc.description,
    sac: doc.sac,
    taxable_paise: doc.taxablePaise,
    rate_bps: doc.rateBps,
    cgst_paise: doc.cgstPaise,
    sgst_paise: doc.sgstPaise,
    igst_paise: doc.igstPaise,
    total_paise: doc.totalPaise,
  };
  if (doc.kind === 'invoice') {
    return {
      ...common,
      supplier_bank_account_name: doc.bank?.accountName ?? null,
      supplier_bank_name: doc.bank?.bankName ?? null,
      supplier_bank_branch: doc.bank?.branch ?? null,
      supplier_bank_account_number: doc.bank?.accountNumber ?? null,
      supplier_bank_ifsc: doc.bank?.ifsc ?? null,
      gross_paise: doc.grossPaise,
      discount_paise: doc.discountPaise,
      payment_source: doc.paymentSource,
      payment_mode: doc.paymentMode,
      razorpay_payment_id: doc.razorpayPaymentId,
      paid_at: doc.paidAt,
    };
  }
  return {
    ...common,
    invoice_number: doc.invoiceNumber,
    invoice_issue_date: doc.invoiceIssueDate,
    reason: doc.reason,
    refund_source: doc.refund?.source ?? null,
    razorpay_refund_id: doc.refund?.razorpayRefundId ?? null,
    refund_mode: doc.refund?.mode ?? null,
    refunded_at: doc.refund?.refundedAt ?? null,
  };
}

/** The restaurant the register rows here belong to. */
export const REGISTER_RESTAURANT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';

/**
 * A document as the registers list it (public.platform_tax_register and
 * public.restaurant_export_tax_documents): its copy, its payment or refund by India day, and which
 * PDFs are stored (none, unless `extra` gives their sizes). `extra` sets any other key: a credit
 * note's invoice_total_paise is its own total unless set.
 */
export function registerRow(
  doc: TaxDocumentSnapshot,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const india = (at: string) => new Date(Date.parse(at) + 330 * 60_000).toISOString().slice(0, 10);
  const common = {
    kind: doc.kind,
    id: doc.id,
    number: doc.number,
    financial_year: doc.number.slice(3, 10),
    issue_date: doc.issueDate,
    issued_at: doc.issuedAt,
    restaurant_id: REGISTER_RESTAURANT,
    recipient_legal_name: doc.recipient.legalName,
    recipient_trade_name: doc.recipient.tradeName,
    recipient_gstin: doc.recipient.gstin,
    recipient_is_sez: doc.recipient.isSez,
    place_of_supply_code: doc.placeOfSupply.code,
    place_of_supply_name: doc.placeOfSupply.name,
    supply_type: doc.supplyType,
    purpose: doc.purpose,
    description: doc.description,
    sac: doc.sac,
    rate_bps: doc.rateBps,
    taxable_paise: doc.taxablePaise,
    cgst_paise: doc.cgstPaise,
    sgst_paise: doc.sgstPaise,
    igst_paise: doc.igstPaise,
    total_paise: doc.totalPaise,
    signing_mode: doc.signingMode,
    review_reasons: [],
    unsigned_size: null,
    signed_size: null,
  };
  const none = {
    payment_source: null,
    payment_mode: null,
    paid_on: null,
    replaces_number: null,
    credited_paise: null,
    invoice_number: null,
    invoice_issue_date: null,
    invoice_total_paise: null,
    reason: null,
    refund_source: null,
    razorpay_refund_id: null,
    refund_mode: null,
    refunded_on: null,
  };
  if (doc.kind === 'invoice') {
    return {
      ...common,
      ...none,
      razorpay_payment_id: doc.razorpayPaymentId,
      payment_source: doc.paymentSource,
      payment_mode: doc.paymentMode,
      paid_on: doc.paidAt ? india(doc.paidAt) : null,
      credited_paise: 0,
      ...extra,
    };
  }
  return {
    ...common,
    ...none,
    razorpay_payment_id: null,
    invoice_number: doc.invoiceNumber,
    invoice_issue_date: doc.invoiceIssueDate,
    invoice_total_paise: doc.totalPaise,
    reason: doc.reason,
    refund_source: doc.refund?.source ?? null,
    razorpay_refund_id: doc.refund?.razorpayRefundId ?? null,
    refund_mode: doc.refund?.mode ?? null,
    refunded_on: doc.refund ? india(doc.refund.refundedAt) : null,
    ...extra,
  };
}

/** The ids of the register rows here: 00000000-0000-4000-8000-000000000011 for 11. */
export const registerId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** An unregistered restaurant in another state. */
const unregistered = (name: string, code: string, state: string) => ({
  ...MP_RECIPIENT,
  legalName: name,
  tradeName: null,
  addressLine2: null,
  city: state,
  stateCode: code,
  stateName: state,
});
export const KARNATAKA_RECIPIENT = unregistered('Sample Bistro Private Limited', '29', 'Karnataka');
export const GUJARAT_RECIPIENT = unregistered('Sample Caterers Private Limited', '24', 'Gujarat');

/**
 * The register of a worked December 2026 (the CA's export tests and its sample): an autopay invoice in Madhya Pradesh (unregistered), one paid in
 * November by link to a registered restaurant in Maharashtra, one to an SEZ unit, a setup fee to an
 * unregistered restaurant in Karnataka (inter-State, under Rs 1 lakh), an amount typed by hand paid
 * in October, an inter-State invoice of Rs 1,18,000 to an unregistered restaurant (B2CL), and one
 * made without billing details; then a partial refund of the first, a full refund of the second by
 * Razorpay in November, and a partial refund of the large one.
 */
export function decemberRegisterRows(): Record<string, unknown>[] {
  return [
    registerRow(
      intraInvoice({
        id: registerId(11),
        number: 'MM/2026-27/00011',
        issuedAt: '2026-12-01T04:00:00+00:00',
        issueDate: '2026-12-01',
        paidAt: '2026-12-01T03:59:00+00:00',
      }),
      { unsigned_size: 26_250, signed_size: 38_095, credited_paise: 30000 },
    ),
    registerRow(
      interInvoice({
        id: registerId(12),
        number: 'MM/2026-27/00012',
        issuedAt: '2026-12-01T05:00:00+00:00',
        issueDate: '2026-12-01',
        paymentSource: 'payment_link',
        razorpayPaymentId: 'pay_SampleLink02',
        // 30 November, 23:59 in India.
        paidAt: '2026-11-30T18:29:00+00:00',
      }),
      { unsigned_size: 25_806, credited_paise: 106082 },
    ),
    registerRow(
      intraInvoice({
        id: registerId(13),
        number: 'MM/2026-27/00013',
        issuedAt: '2026-12-02T05:00:00+00:00',
        issueDate: '2026-12-02',
        recipient: SEZ_RECIPIENT,
        supplyType: 'inter',
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 16182,
        razorpayPaymentId: 'pay_SampleAutopay13',
        paidAt: '2026-12-02T04:00:00+00:00',
      }),
    ),
    registerRow(
      setupFeeInvoice({
        id: registerId(14),
        number: 'MM/2026-27/00014',
        issuedAt: '2026-12-03T05:00:00+00:00',
        issueDate: '2026-12-03',
        recipient: KARNATAKA_RECIPIENT,
        placeOfSupply: { code: '29', name: 'Karnataka' },
        supplyType: 'inter',
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 8982,
        paidAt: '2026-12-03T04:00:00+00:00',
      }),
    ),
    registerRow(
      intraInvoice({
        id: registerId(15),
        number: 'MM/2026-27/00015',
        issuedAt: '2026-12-05T05:00:00+00:00',
        issueDate: '2026-12-05',
        grossPaise: 42373,
        taxablePaise: 42373,
        cgstPaise: 3813,
        sgstPaise: 3814,
        totalPaise: 50000,
        paymentSource: 'manual',
        paymentMode: 'bank_transfer',
        razorpayPaymentId: null,
        // 20 October, midnight in India: 46 days before the invoice.
        paidAt: '2026-10-19T18:30:00+00:00',
      }),
    ),
    registerRow(
      intraInvoice({
        id: registerId(16),
        number: 'MM/2026-27/00016',
        issuedAt: '2026-12-06T05:00:00+00:00',
        issueDate: '2026-12-06',
        recipient: GUJARAT_RECIPIENT,
        placeOfSupply: { code: '24', name: 'Gujarat' },
        supplyType: 'inter',
        grossPaise: 10_000_000,
        taxablePaise: 10_000_000,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 1_800_000,
        totalPaise: 11_800_000,
        paymentSource: 'manual',
        paymentMode: 'cheque',
        razorpayPaymentId: null,
        paidAt: '2026-12-06T04:00:00+00:00',
      }),
      { credited_paise: 1_180_000 },
    ),
    registerRow(
      intraInvoice({
        id: registerId(17),
        number: 'MM/2026-27/00017',
        issuedAt: '2026-12-31T18:29:59+00:00',
        issueDate: '2026-12-31',
        recipient: { ...MP_RECIPIENT, legalName: 'Sample Tiffin Centre', tradeName: null },
        signingMode: 'none',
        razorpayPaymentId: 'pay_SampleAutopay17',
        paidAt: '2026-12-31T18:00:00+00:00',
      }),
      { review_reasons: ['no_billing_details'], unsigned_size: 26_438 },
    ),
    registerRow(
      refundCreditNote({
        id: registerId(103),
        number: 'CN/2026-27/00003',
        invoiceNumber: 'MM/2026-27/00011',
        invoiceIssueDate: '2026-12-01',
        issuedAt: '2026-12-09T09:12:00+00:00',
        issueDate: '2026-12-09',
        description: 'MenuMesh Growth plan subscription (monthly), 1 Dec 2026 to 31 Dec 2026',
        purpose: 'subscription',
      }),
      { invoice_total_paise: 106082, unsigned_size: 25_657 },
    ),
    registerRow(
      refundCreditNote({
        id: registerId(104),
        number: 'CN/2026-27/00004',
        invoiceNumber: 'MM/2026-27/00012',
        invoiceIssueDate: '2026-12-01',
        issuedAt: '2026-12-02T09:00:00+00:00',
        issueDate: '2026-12-02',
        recipient: MH_RECIPIENT,
        placeOfSupply: { code: '27', name: 'Maharashtra' },
        supplyType: 'inter',
        taxablePaise: 89900,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 16182,
        totalPaise: 106082,
        refund: {
          source: 'razorpay',
          razorpayRefundId: 'rfnd_SampleRefund01',
          mode: null,
          refundedAt: '2026-11-30T12:00:00+00:00',
        },
      }),
      { invoice_total_paise: 106082, razorpay_payment_id: 'pay_SampleLink02' },
    ),
    registerRow(
      refundCreditNote({
        id: registerId(105),
        number: 'CN/2026-27/00005',
        invoiceNumber: 'MM/2026-27/00016',
        invoiceIssueDate: '2026-12-06',
        issuedAt: '2026-12-10T09:00:00+00:00',
        issueDate: '2026-12-10',
        recipient: GUJARAT_RECIPIENT,
        placeOfSupply: { code: '24', name: 'Gujarat' },
        supplyType: 'inter',
        taxablePaise: 1_000_000,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 180_000,
        totalPaise: 1_180_000,
        refund: {
          source: 'manual',
          razorpayRefundId: null,
          mode: 'cheque',
          refundedAt: '2026-12-10T05:00:00+00:00',
        },
      }),
      { invoice_total_paise: 11_800_000 },
    ),
  ];
}
