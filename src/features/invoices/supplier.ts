import { z } from 'zod';

import { gstState } from './gst-states';
import { gstinProblem, normalizeGstin } from './gstin';
import { SIGNING_MODES, type BankDetails } from './pdf/snapshot';
import { NOT_PRINTABLE, PRINTABLE_ASCII, printableText, tidy } from './printable';

/**
 * MenuMesh as the supplier on its own invoices, the bank account they print, the SAC for each kind
 * of charge, and how invoices are signed (docs/DECISIONS.md SA-106, SA-108, SA-113, SA-118):
 * Platform settings' invoice section, saved through platform_update_settings (settings.manage),
 * which applies the same rules (supabase/migrations/20261205100100_supplier_settings.sql,
 * 20261210100100_image_signing_mode.sql, 20261222100000_invoice_branding_bank_details.sql).
 * The GST rate stays in code (FEE_GST_BPS), so a SAC changed here leaves the 18% as it is.
 */

// ─── Signing ────────────────────────────────────────────────────────────────
/**
 * pc_batch: the director signs each day's invoices on the owner's PC with the USB-token DSC (the
 * owner's choice, 2026-12-04), now the fallback. image: the director's signature image is drawn
 * into each document as its PDF is drawn, with no DSC (the owner's choice, 2026-12-10, SA-113),
 * once an image is uploaded. remote: a signing service, which no vendor provides yet. none:
 * unsigned, only where the database allows it (the local seed: local and CI databases).
 */
export const INVOICE_SIGNING_MODES = SIGNING_MODES;
export type InvoiceSigningMode = (typeof INVOICE_SIGNING_MODES)[number];

export const INVOICE_SIGNING_LABELS: Record<InvoiceSigningMode, string> = {
  pc_batch: 'Signed in daily batches on the PC, with the director’s DSC',
  image: 'Signed with the director’s signature image (no DSC)',
  remote: 'Signed by a signing service',
  none: 'Not signed (local testing only)',
};

/**
 * Whether a signing service is set up. None is: no vendor has been chosen, so remote is refused
 * here and by the database until the vendor's code lands with it (SA-108). It is the server's
 * registry's answer (remote-signer.ts, remoteSigner()), kept here as a constant for the forms; a
 * unit test holds the two together.
 */
export const REMOTE_SIGNER_CONFIGURED = false;

/**
 * The modes Platform settings may offer: the signature image once one is uploaded, remote once a
 * service is set up, none where allowed.
 */
export function signingModesOffered(
  unsignedAllowed: boolean,
  signatureImage: boolean,
): InvoiceSigningMode[] {
  return INVOICE_SIGNING_MODES.filter(
    (mode) =>
      mode === 'pc_batch' ||
      (mode === 'image' && signatureImage) ||
      (mode === 'remote' && REMOTE_SIGNER_CONFIGURED) ||
      (mode === 'none' && unsignedAllowed),
  );
}

// ─── The rules ──────────────────────────────────────────────────────────────
/** L or U, the industry, the state, the year, the company type, the registration number. */
export const CIN_PATTERN = /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/;
/** Services' accounting codes are six digits from chapter 99 (998313 is IT consulting). */
export const SAC_PATTERN = /^99[0-9]{4}$/;
export const SUPPLIER_PHONE_PATTERN = /^\+?[0-9][0-9 -]{6,17}[0-9]$/;
/** A host name as printed, e.g. menumesh.in. */
export const WEBSITE_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** A bank account's number in India. */
export const BANK_ACCOUNT_PATTERN = /^[0-9]{9,18}$/;
/** The bank's four letters, a zero, the branch's six letters or digits. */
export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const withoutSpaces = (text: string) => text.replace(/\s+/g, '');

const sacSchema = z
  .string()
  .trim()
  .regex(SAC_PATTERN, 'A SAC has 6 digits and starts with 99, e.g. 998313.');

/** The form's bank details, saved together or not at all. */
export const BANK_FIELDS = [
  'bankAccountName',
  'bankName',
  'bankBranch',
  'bankAccountNumber',
  'bankIfsc',
] as const;

/** What a bank account can't be printed without, and what the form says when one is missing. */
const BANK_FIELDS_NEEDED = [
  ['bankAccountName', 'Enter the account’s name, or empty all the bank details.'],
  ['bankName', 'Enter the bank’s name, or empty all the bank details.'],
  ['bankAccountNumber', 'Enter the account number, or empty all the bank details.'],
  ['bankIfsc', 'Enter the IFSC, or empty all the bank details.'],
] as const;

export const invoiceSettingsSchema = z
  .object({
    supplierLegalName: printableText(160, 'Enter the company’s legal name.'),
    supplierTradeName: printableText(160, 'Enter the name it trades under.'),
    supplierAddressLine1: printableText(200, 'Enter the registered office.'),
    supplierAddressLine2: printableText(200),
    supplierCity: printableText(80, 'Enter the city.'),
    supplierPincode: z
      .string()
      .transform(withoutSpaces)
      .pipe(z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a 6-digit PIN code.')),
    supplierStateCode: z
      .string()
      .refine((code) => gstState(code)?.selectable === true, 'Choose the state.'),
    supplierGstin: z
      .string()
      .transform(normalizeGstin)
      .refine((gstin) => gstinProblem(gstin) === null, 'Check the GSTIN: it isn’t valid.'),
    supplierCin: z
      .string()
      .transform((text) => withoutSpaces(text).toUpperCase())
      .pipe(z.string().regex(CIN_PATTERN, 'A CIN has 21 characters, e.g. U62099MP2026PTC087972.')),
    supplierPhone: z
      .string()
      .transform(tidy)
      .pipe(
        z.string().regex(SUPPLIER_PHONE_PATTERN, 'Enter a phone number, e.g. +91 92441 17127.'),
      ),
    supplierEmail: z
      .string()
      .trim()
      .max(254, 'Use 254 characters or fewer.')
      .regex(PRINTABLE_ASCII, NOT_PRINTABLE)
      .refine((value) => z.email().safeParse(value).success, 'Enter a valid email.'),
    // Typed as an address or a link: printed as the host name.
    supplierWebsite: z
      .string()
      .transform((text) =>
        text
          .trim()
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/\/$/, ''),
      )
      .pipe(
        z
          .string()
          .max(100, 'Use 100 characters or fewer.')
          .regex(WEBSITE_PATTERN, 'Enter the website, e.g. menumesh.in.'),
      ),
    // The account an invoice prints (SA-118): all of it, but for the branch, or none.
    bankAccountName: printableText(160),
    bankName: printableText(100),
    bankBranch: printableText(100),
    bankAccountNumber: z
      .string()
      .transform(withoutSpaces)
      .refine(
        (number) => number === '' || BANK_ACCOUNT_PATTERN.test(number),
        'An account number has 9 to 18 digits.',
      ),
    bankIfsc: z
      .string()
      .transform((text) => withoutSpaces(text).toUpperCase())
      .refine(
        (ifsc) => ifsc === '' || IFSC_PATTERN.test(ifsc),
        'An IFSC has 11 characters, and its fifth is a zero, e.g. ABCD0123456.',
      ),
    sacSubscription: sacSchema,
    sacSetupFee: sacSchema,
    signing: z.enum(INVOICE_SIGNING_MODES),
  })
  // Zod runs these after a field's own issue too, so each waits for the fields it compares.
  .superRefine((settings, ctx) => {
    const state = gstState(settings.supplierStateCode);
    if (
      state?.selectable &&
      gstinProblem(settings.supplierGstin) === null &&
      settings.supplierGstin.slice(0, 2) !== state.code
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['supplierStateCode'],
        message: `Choose the GSTIN’s state: its first two digits are ${settings.supplierGstin.slice(0, 2)}.`,
      });
    }
    if (BANK_FIELDS.some((field) => settings[field] !== '')) {
      for (const [field, message] of BANK_FIELDS_NEEDED) {
        if (settings[field] === '') ctx.addIssue({ code: 'custom', path: [field], message });
      }
    }
    if (settings.signing === 'remote' && !REMOTE_SIGNER_CONFIGURED) {
      ctx.addIssue({
        code: 'custom',
        path: ['signing'],
        message: 'No signing service is set up yet. Keep the daily PC batches.',
      });
    }
  });

export type InvoiceSettingsInput = z.input<typeof invoiceSettingsSchema>;
export type InvoiceSettingsValues = z.output<typeof invoiceSettingsSchema>;

/**
 * platform_update_settings' keys. Unsigned invoices are refused there unless allowed, and the
 * signature image until one is uploaded (SIGNATURE_IMAGE_MISSING). The bank details go only when
 * they were edited: left out, the account stays as saved, so a page opened before it was entered or
 * changed can't empty it, or bring the old one back, by saving something else.
 */
export function invoiceSettingsPatch(values: InvoiceSettingsValues, bankEdited: boolean) {
  return {
    supplier_legal_name: values.supplierLegalName,
    supplier_trade_name: values.supplierTradeName,
    supplier_address_line1: values.supplierAddressLine1,
    supplier_address_line2: values.supplierAddressLine2 === '' ? null : values.supplierAddressLine2,
    supplier_city: values.supplierCity,
    supplier_pincode: values.supplierPincode,
    supplier_state_code: values.supplierStateCode,
    supplier_gstin: values.supplierGstin,
    supplier_cin: values.supplierCin,
    supplier_phone: values.supplierPhone,
    supplier_email: values.supplierEmail,
    supplier_website: values.supplierWebsite,
    ...(bankEdited && {
      supplier_bank_account_name: values.bankAccountName || null,
      supplier_bank_name: values.bankName || null,
      supplier_bank_branch: values.bankBranch || null,
      supplier_bank_account_number: values.bankAccountNumber || null,
      supplier_bank_ifsc: values.bankIfsc || null,
    }),
    invoice_sac_subscription: values.sacSubscription,
    invoice_sac_setup_fee: values.sacSetupFee,
    invoice_signing: values.signing,
  };
}

// ─── Reading ────────────────────────────────────────────────────────────────
export const INVOICE_SETTINGS_COLUMNS =
  'supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2, supplier_city, supplier_pincode, supplier_state_code, supplier_gstin, supplier_cin, supplier_phone, supplier_email, supplier_website, supplier_bank_account_name, supplier_bank_name, supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc, invoice_sac_subscription, invoice_sac_setup_fee, invoice_signing, invoice_signing_none_allowed';

const invoiceSettingsRowSchema = z.object({
  supplier_legal_name: z.string(),
  supplier_trade_name: z.string(),
  supplier_address_line1: z.string(),
  supplier_address_line2: z.string().nullable(),
  supplier_city: z.string(),
  supplier_pincode: z.string(),
  supplier_state_code: z.string(),
  supplier_gstin: z.string(),
  supplier_cin: z.string(),
  supplier_phone: z.string(),
  supplier_email: z.string(),
  supplier_website: z.string(),
  supplier_bank_account_name: z.string().nullable(),
  supplier_bank_name: z.string().nullable(),
  supplier_bank_branch: z.string().nullable(),
  supplier_bank_account_number: z.string().nullable(),
  supplier_bank_ifsc: z.string().nullable(),
  invoice_sac_subscription: z.string(),
  invoice_sac_setup_fee: z.string(),
  invoice_signing: z.enum(INVOICE_SIGNING_MODES),
  invoice_signing_none_allowed: z.boolean(),
});

/** Everything an invoice prints about MenuMesh as the supplier (Rule 46(a), Companies Act s.12(3)(c)). */
export type SupplierParticulars = {
  legalName: string;
  tradeName: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  pincode: string;
  stateCode: string;
  /** For "State: Madhya Pradesh (23)". */
  stateName: string;
  gstin: string;
  cin: string;
  phone: string;
  email: string;
  website: string;
};

export type InvoiceSettings = {
  supplier: SupplierParticulars;
  /** The account new invoices print, or null while none is saved. */
  bank: BankDetails | null;
  sacSubscription: string;
  sacSetupFee: string;
  signing: InvoiceSigningMode;
  /** Whether this database may choose unsigned invoices (local and CI only). */
  unsignedAllowed: boolean;
};

export function parseInvoiceSettings(row: unknown): InvoiceSettings {
  const r = invoiceSettingsRowSchema.parse(row);
  // The table keeps them together: all four, or none.
  const bank =
    r.supplier_bank_account_name &&
    r.supplier_bank_name &&
    r.supplier_bank_account_number &&
    r.supplier_bank_ifsc
      ? {
          accountName: r.supplier_bank_account_name,
          bankName: r.supplier_bank_name,
          branch: r.supplier_bank_branch,
          accountNumber: r.supplier_bank_account_number,
          ifsc: r.supplier_bank_ifsc,
        }
      : null;
  return {
    supplier: {
      legalName: r.supplier_legal_name,
      tradeName: r.supplier_trade_name,
      addressLine1: r.supplier_address_line1,
      addressLine2: r.supplier_address_line2,
      city: r.supplier_city,
      pincode: r.supplier_pincode,
      stateCode: r.supplier_state_code,
      stateName: gstState(r.supplier_state_code)?.name ?? r.supplier_state_code,
      gstin: r.supplier_gstin,
      cin: r.supplier_cin,
      phone: r.supplier_phone,
      email: r.supplier_email,
      website: r.supplier_website,
    },
    bank,
    sacSubscription: r.invoice_sac_subscription,
    sacSetupFee: r.invoice_sac_setup_fee,
    signing: r.invoice_signing,
    unsignedAllowed: r.invoice_signing_none_allowed,
  };
}

/** Saved settings as the invoice section's form edits them. */
export function invoiceSettingsFormValues(settings: InvoiceSettings): InvoiceSettingsInput {
  const { supplier, bank } = settings;
  return {
    supplierLegalName: supplier.legalName,
    supplierTradeName: supplier.tradeName,
    supplierAddressLine1: supplier.addressLine1,
    supplierAddressLine2: supplier.addressLine2 ?? '',
    supplierCity: supplier.city,
    supplierPincode: supplier.pincode,
    supplierStateCode: supplier.stateCode,
    supplierGstin: supplier.gstin,
    supplierCin: supplier.cin,
    supplierPhone: supplier.phone,
    supplierEmail: supplier.email,
    supplierWebsite: supplier.website,
    bankAccountName: bank?.accountName ?? '',
    bankName: bank?.bankName ?? '',
    bankBranch: bank?.branch ?? '',
    bankAccountNumber: bank?.accountNumber ?? '',
    bankIfsc: bank?.ifsc ?? '',
    sacSubscription: settings.sacSubscription,
    sacSetupFee: settings.sacSetupFee,
    signing: settings.signing,
  };
}
