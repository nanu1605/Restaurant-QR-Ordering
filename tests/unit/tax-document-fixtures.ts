import { gstinCheckCharacter } from '@/features/invoices/gstin';
import type {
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
    layoutVersion: 1,
    supplier: SUPPLIER,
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
    description: 'MenuMesh setup fee (onboarding and printed QR codes)',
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
    layoutVersion: 1,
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
 * a city of 80, the settings' email of 254 and website of 100, a line of 300, the widest letters,
 * and the largest amount a payment may be (Rs 10,00,000).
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
