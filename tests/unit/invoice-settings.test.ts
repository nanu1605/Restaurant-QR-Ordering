import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { isValidGstin } from '@/features/invoices/gstin';
import {
  INVOICE_SIGNING_LABELS,
  INVOICE_SIGNING_MODES,
  invoiceSettingsFormValues,
  invoiceSettingsPatch,
  invoiceSettingsSchema,
  parseInvoiceSettings,
  signingModesOffered,
  type InvoiceSettingsInput,
} from '@/features/invoices/supplier';
import { dbErrorMessage } from '@/lib/db-errors';

// The invoices' supplier, bank account, SACs and signing in Platform settings (docs/DECISIONS.md
// SA-106, SA-108, SA-118).

const MIGRATION = readFileSync('supabase/migrations/20261205100100_supplier_settings.sql', 'utf8');

/** What the migration seeds, column by column. */
const seeded = Object.fromEntries(
  [...MIGRATION.matchAll(/^\s*(?:set\s+)?(supplier_[a-z0-9_]+) = '([^']*)'/gm)].map((m) => [
    m[1],
    m[2],
  ]),
);

/** No bank account is saved until an Admin enters one. */
const NO_BANK = {
  supplier_bank_account_name: null,
  supplier_bank_name: null,
  supplier_bank_branch: null,
  supplier_bank_account_number: null,
  supplier_bank_ifsc: null,
};

const ROW = {
  ...seeded,
  ...NO_BANK,
  invoice_sac_subscription: '998313',
  invoice_sac_setup_fee: '998313',
  invoice_signing: 'pc_batch',
  invoice_signing_none_allowed: false,
};

describe('the seeded supplier', () => {
  it('is MenuMesh as the legal and contact pages print it', () => {
    const terms = readFileSync('src/app/(site)/(en)/(legal)/terms/page.tsx', 'utf8').replace(
      /\s+/g,
      ' ',
    );
    const site = readFileSync('src/features/site/structured-data.tsx', 'utf8');
    expect(Object.keys(seeded)).toHaveLength(12);
    expect(terms).toContain(
      `${seeded.supplier_legal_name}, a company incorporated under the Companies Act, 2013, having its registered office at ${seeded.supplier_address_line1}, ${seeded.supplier_address_line2}, ${seeded.supplier_city}, Madhya Pradesh ${seeded.supplier_pincode}, India, CIN ${seeded.supplier_cin}, GSTIN ${seeded.supplier_gstin}`,
    );
    expect(terms).toContain(
      `${seeded.supplier_email} (support and billing), ${seeded.supplier_phone}`,
    );
    expect(site).toContain(`email: '${seeded.supplier_email}'`);
    expect(site).toContain(`telephone: '${seeded.supplier_phone.replace(/ /g, '-')}'`);
    expect(seeded.supplier_trade_name).toBe('MenuMesh');
    expect(seeded.supplier_website).toBe('menumesh.in');
  });

  it('has a valid GSTIN in its own state, Madhya Pradesh', () => {
    expect(isValidGstin(seeded.supplier_gstin)).toBe(true);
    expect(seeded.supplier_state_code).toBe('23');
    expect(seeded.supplier_gstin.slice(0, 2)).toBe(seeded.supplier_state_code);
  });

  it('passes the form’s rules as saved', () => {
    const values = invoiceSettingsFormValues(parseInvoiceSettings(ROW));
    expect(invoiceSettingsSchema.safeParse(values).success).toBe(true);
  });
});

describe('reading the invoice settings', () => {
  it('names the supplier’s state for the invoice', () => {
    const settings = parseInvoiceSettings(ROW);
    expect(settings.supplier.stateName).toBe('Madhya Pradesh');
    expect(settings.supplier.addressLine2).toBe('Near Bangali Square');
    expect(settings.signing).toBe('pc_batch');
    expect(settings.unsignedAllowed).toBe(false);
  });

  it('refuses a signing mode it doesn’t know', () => {
    expect(() => parseInvoiceSettings({ ...ROW, invoice_signing: 'paper' })).toThrow();
  });
});

describe('invoiceSettingsSchema', () => {
  const valid = invoiceSettingsFormValues(parseInvoiceSettings(ROW));
  const issues = (input: Partial<InvoiceSettingsInput>) =>
    invoiceSettingsSchema
      .safeParse({ ...valid, ...input })
      .error?.issues.map((issue) => [issue.path.join('.'), issue.message]);

  it('tidies what the database tidies, and sends its keys', () => {
    const parsed = invoiceSettingsSchema.parse({
      ...valid,
      supplierLegalName: '  JAINAV   INFOTECH PRIVATE LIMITED ',
      supplierAddressLine2: ' ',
      supplierPincode: '452 016',
      supplierGstin: '23aahcj6800h1zs',
      supplierCin: 'u62099mp2026ptc087972',
      supplierPhone: ' +91 92441  17127 ',
      supplierWebsite: 'https://MenuMesh.in/',
      sacSubscription: ' 998314 ',
    });
    expect(invoiceSettingsPatch(parsed, true)).toEqual({
      supplier_legal_name: 'JAINAV INFOTECH PRIVATE LIMITED',
      supplier_trade_name: 'MenuMesh',
      supplier_address_line1: '8A Brejeshwary Annex',
      supplier_address_line2: null,
      supplier_city: 'Indore',
      supplier_pincode: '452016',
      supplier_state_code: '23',
      supplier_gstin: '23AAHCJ6800H1ZS',
      supplier_cin: 'U62099MP2026PTC087972',
      supplier_phone: '+91 92441 17127',
      supplier_email: 'support@menumesh.in',
      supplier_website: 'menumesh.in',
      ...NO_BANK,
      invoice_sac_subscription: '998314',
      invoice_sac_setup_fee: '998313',
      invoice_signing: 'pc_batch',
    });
  });

  it('refuses particulars an invoice can’t print or the GST portal wouldn’t take', () => {
    const notAscii = 'Use English letters, digits and common punctuation only.';
    expect(issues({ supplierLegalName: 'जैनव इन्फोटेक' })).toEqual([
      ['supplierLegalName', notAscii],
    ]);
    expect(issues({ supplierCity: 'Indore ✓' })).toEqual([['supplierCity', notAscii]]);
    expect(issues({ supplierTradeName: ' ' })).toEqual([
      ['supplierTradeName', 'Enter the name it trades under.'],
    ]);
    expect(issues({ supplierGstin: '23AAHCJ6800H1ZT' })).toEqual([
      ['supplierGstin', 'Check the GSTIN: it isn’t valid.'],
    ]);
    expect(issues({ supplierCin: 'U62099MP2026PTC08797' })?.[0]?.[0]).toBe('supplierCin');
    expect(issues({ supplierPincode: '45201' })?.[0]?.[0]).toBe('supplierPincode');
    expect(issues({ supplierPhone: 'call us' })?.[0]?.[0]).toBe('supplierPhone');
    expect(issues({ supplierEmail: 'support' })?.[0]?.[0]).toBe('supplierEmail');
    expect(issues({ supplierWebsite: 'menumesh' })?.[0]?.[0]).toBe('supplierWebsite');
    expect(issues({ supplierStateCode: '25' })).toEqual([
      ['supplierStateCode', 'Choose the state.'],
    ]);
  });

  it('takes the state from the GSTIN', () => {
    expect(issues({ supplierStateCode: '27' })).toEqual([
      ['supplierStateCode', 'Choose the GSTIN’s state: its first two digits are 23.'],
    ]);
    expect(issues({ supplierGstin: '27AAPFU0939F1ZV', supplierStateCode: '27' })).toBeUndefined();
  });

  it('takes a 6-digit SAC from chapter 99 for each charge', () => {
    const message = 'A SAC has 6 digits and starts with 99, e.g. 998313.';
    expect(issues({ sacSubscription: '123456' })).toEqual([['sacSubscription', message]]);
    expect(issues({ sacSetupFee: '99831' })).toEqual([['sacSetupFee', message]]);
    expect(issues({ sacSetupFee: '998314' })).toBeUndefined();
  });

  /** Made up: no bank has the code SAMP. */
  const bank = {
    bankAccountName: 'JAINAV INFOTECH PRIVATE LIMITED',
    bankName: 'Sample Bank',
    bankBranch: 'Sample Branch, Indore',
    bankAccountNumber: '000123456789',
    bankIfsc: 'SAMP0000001',
  };

  it('takes a bank account, tidied, and reads it back as an invoice prints it', () => {
    expect(issues(bank)).toBeUndefined();
    const patch = invoiceSettingsPatch(
      invoiceSettingsSchema.parse({
        ...valid,
        bankAccountName: ' JAINAV  INFOTECH PRIVATE LIMITED ',
        bankName: ' Sample   Bank ',
        bankBranch: 'Sample Branch, Indore ',
        bankAccountNumber: ' 0001 2345 6789 ',
        bankIfsc: ' samp0000001 ',
      }),
      true,
    );
    const saved = {
      supplier_bank_account_name: 'JAINAV INFOTECH PRIVATE LIMITED',
      supplier_bank_name: 'Sample Bank',
      supplier_bank_branch: 'Sample Branch, Indore',
      supplier_bank_account_number: '000123456789',
      supplier_bank_ifsc: 'SAMP0000001',
    };
    expect(patch).toMatchObject(saved);
    const settings = parseInvoiceSettings({ ...ROW, ...saved });
    expect(settings.bank).toEqual({
      accountName: 'JAINAV INFOTECH PRIVATE LIMITED',
      bankName: 'Sample Bank',
      branch: 'Sample Branch, Indore',
      accountNumber: '000123456789',
      ifsc: 'SAMP0000001',
    });
    expect(invoiceSettingsFormValues(settings)).toMatchObject(bank);
    expect(parseInvoiceSettings(ROW).bank).toBeNull();
    // The branch may be left out; blank fields are sent as none.
    expect(issues({ ...bank, bankBranch: '' })).toBeUndefined();
    expect(
      invoiceSettingsPatch(invoiceSettingsSchema.parse({ ...valid, bankName: '  ' }), true),
    ).toMatchObject(NO_BANK);
  });

  it('sends the bank details only when they were edited, so an old page can’t undo them', () => {
    // A page opened before the account was saved still has it empty: saving a SAC there must not
    // empty it, and the database leaves a key it isn't sent as it is.
    const stale = invoiceSettingsPatch(
      invoiceSettingsSchema.parse({ ...valid, sacSetupFee: '998314' }),
      false,
    );
    expect(Object.keys(stale).filter((key) => key.startsWith('supplier_bank_'))).toEqual([]);
    expect(stale).toMatchObject({ invoice_sac_setup_fee: '998314', supplier_city: 'Indore' });
  });

  it('takes all of a bank account or none of it, and says what is missing', () => {
    expect(issues({ bankBranch: 'Sample Branch' })).toEqual([
      ['bankAccountName', 'Enter the account’s name, or empty all the bank details.'],
      ['bankName', 'Enter the bank’s name, or empty all the bank details.'],
      ['bankAccountNumber', 'Enter the account number, or empty all the bank details.'],
      ['bankIfsc', 'Enter the IFSC, or empty all the bank details.'],
    ]);
    expect(issues({ ...bank, bankIfsc: ' ' })).toEqual([
      ['bankIfsc', 'Enter the IFSC, or empty all the bank details.'],
    ]);
  });

  it('refuses an account number or an IFSC no bank would have', () => {
    const number = 'An account number has 9 to 18 digits.';
    const ifsc = 'An IFSC has 11 characters, and its fifth is a zero, e.g. ABCD0123456.';
    for (const typed of ['12345678', '1'.repeat(19), '00012345678X', '0001-2345-6789']) {
      expect(issues({ ...bank, bankAccountNumber: typed }), typed).toEqual([
        ['bankAccountNumber', number],
      ]);
    }
    for (const typed of [
      'SAMP000001',
      'SAMP00000012',
      'SAMP1000001',
      '1234O000001',
      'SAMPO000001',
    ]) {
      expect(issues({ ...bank, bankIfsc: typed }), typed).toEqual([['bankIfsc', ifsc]]);
    }
    expect(issues({ ...bank, bankName: 'बैंक' })).toEqual([
      ['bankName', 'Use English letters, digits and common punctuation only.'],
    ]);
    expect(issues({ ...bank, bankName: 'B'.repeat(101) })).toEqual([
      ['bankName', 'Use 100 characters or fewer.'],
    ]);
  });

  it('refuses a signing service until one is set up', () => {
    expect(issues({ signing: 'remote' })).toEqual([
      ['signing', 'No signing service is set up yet. Keep the daily PC batches.'],
    ]);
    // Unsigned is the database's to refuse: only it knows whether this one allows it.
    expect(issues({ signing: 'none' })).toBeUndefined();
  });

  it('takes the signature image, and sends it as the database names it', () => {
    // Whether one is uploaded is the form's and the database's to say (SIGNATURE_IMAGE_MISSING).
    expect(issues({ signing: 'image' })).toBeUndefined();
    expect(
      invoiceSettingsPatch(invoiceSettingsSchema.parse({ ...valid, signing: 'image' }), false),
    ).toMatchObject({ invoice_signing: 'image' });
    expect(parseInvoiceSettings({ ...ROW, invoice_signing: 'image' }).signing).toBe('image');
  });
});

describe('signing modes', () => {
  it('offer PC batches, the signature image once one is uploaded, and unsigned only where the database allows it', () => {
    expect(signingModesOffered(false, false)).toEqual(['pc_batch']);
    expect(signingModesOffered(false, true)).toEqual(['pc_batch', 'image']);
    expect(signingModesOffered(true, false)).toEqual(['pc_batch', 'none']);
    expect(signingModesOffered(true, true)).toEqual(['pc_batch', 'image', 'none']);
  });

  it('are the four the database takes, each with its label', () => {
    expect(INVOICE_SIGNING_MODES).toEqual(['pc_batch', 'image', 'remote', 'none']);
    expect(INVOICE_SIGNING_LABELS.image).toBe(
      'Signed with the director’s signature image (no DSC)',
    );
    const migration = readFileSync(
      'supabase/migrations/20261210100100_image_signing_mode.sql',
      'utf8',
    );
    for (const table of ['platform_settings', 'tax_invoices', 'tax_credit_notes']) {
      expect(migration).toMatch(
        new RegExp(`alter table public\\.${table}[^;]*'pc_batch', 'image', 'remote', 'none'`),
      );
    }
  });

  it('say why one can’t be chosen', () => {
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNING_MODE_UNAVAILABLE', details: 'none' }),
    ).toBe('Unsigned invoices are for local testing only. Keep the daily PC batches.');
    expect(
      dbErrorMessage({ code: 'P0001', message: 'SIGNING_MODE_UNAVAILABLE', details: 'remote' }),
    ).toBe('No signing service is set up yet. Keep the daily PC batches.');
    expect(
      dbErrorMessage({
        code: 'P0001',
        message: 'SIGNATURE_IMAGE_MISSING',
        details: 'invoice_signing',
      }),
    ).toBe(
      'Upload the director’s signature image first: documents signed with it are drawn with it.',
    );
  });
});

describe('the seed', () => {
  it('allows unsigned invoices on local and CI databases only', () => {
    const seed = readFileSync('supabase/seed.sql', 'utf8');
    expect(seed).toContain(
      'update public.platform_settings set invoice_signing_none_allowed = true where id = 1;',
    );
    // No migration turns it on: staging and production never run the seed.
    expect(MIGRATION).toContain('invoice_signing_none_allowed boolean not null default false');
    for (const migration of readdirSync('supabase/migrations')) {
      expect(readFileSync(`supabase/migrations/${migration}`, 'utf8'), migration).not.toMatch(
        /invoice_signing_none_allowed\s*=\s*true/,
      );
    }
  });
});
