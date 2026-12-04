import { z } from 'zod';

import { gstState, gstStateCodeFromName } from './gst-states';
import { gstinProblem, isValidGstin, normalizeGstin, type GstinProblem } from './gstin';

/**
 * A restaurant's billing details (docs/DECISIONS.md SA-105): the recipient MenuMesh's own GST
 * invoices name, and the place of supply. The owner keeps them on the Subscription page; the team
 * may save them for a restaurant (money.record). The database applies the same rules
 * (public.admin_save_billing_details and platform_save_billing_details, and the table's checks).
 * Required before checkout, a payment link or a payment recorded by hand (the owner's choice,
 * 2026-12-04).
 */

/**
 * Space to tilde: what an invoice prints. Its font has Latin letters only, and an invoice once
 * issued can't be printed again (the plan's issue 4), so Hindi, accents and emoji are refused.
 */
export const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

const NOT_ASCII = 'Use English letters, digits and common punctuation only.';

/** Spaces as the database tidies them (private.tidy_text). */
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

const requiredText = (max: number, missing: string) =>
  z
    .string()
    .transform(tidy)
    .pipe(
      z
        .string()
        .min(1, missing)
        .max(max, `Use ${max} characters or fewer.`)
        .regex(PRINTABLE_ASCII, NOT_ASCII),
    );

const optionalText = (max: number) =>
  z
    .string()
    .transform(tidy)
    .pipe(z.string().max(max, `Use ${max} characters or fewer.`).regex(PRINTABLE_ASCII, NOT_ASCII));

export const GSTIN_PROBLEMS: Record<GstinProblem, string> = {
  format: 'A GSTIN has 15 characters, e.g. 23AAHCJ6800H1ZS.',
  state: 'The first two digits aren’t a GST state code. Check the GSTIN.',
  check: 'The last character doesn’t match the rest. Check the GSTIN.',
};

export const billingDetailsSchema = z
  .object({
    legalName: requiredText(160, 'Enter the legal name, as on the GST or PAN registration.'),
    tradeName: optionalText(160),
    gstin: z
      .string()
      .transform(normalizeGstin)
      .superRefine((gstin, ctx) => {
        const problem = gstin === '' ? null : gstinProblem(gstin);
        if (problem) ctx.addIssue({ code: 'custom', message: GSTIN_PROBLEMS[problem] });
      }),
    addressLine1: requiredText(200, 'Enter the address.'),
    addressLine2: optionalText(200),
    city: requiredText(80, 'Enter the city.'),
    stateCode: z.string().refine((code) => gstState(code) !== undefined, 'Choose the state.'),
    pincode: z
      .string()
      .transform((text) => text.replace(/\s+/g, ''))
      .pipe(z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a 6-digit PIN code.')),
    isSez: z.boolean(),
  })
  // Zod runs these after a field's own issue too, so each waits for the fields it compares.
  .superRefine((details, ctx) => {
    const state = gstState(details.stateCode);
    const validGstin = details.gstin !== '' && gstinProblem(details.gstin) === null;
    if (validGstin && state && details.gstin.slice(0, 2) !== state.code) {
      ctx.addIssue({
        code: 'custom',
        path: ['stateCode'],
        message: `Choose the GSTIN’s state: its first two digits are ${details.gstin.slice(0, 2)}.`,
      });
    }
    if (!details.gstin && state && !state.selectable) {
      ctx.addIssue({ code: 'custom', path: ['stateCode'], message: 'Choose the state.' });
    }
    if (details.isSez && !details.gstin) {
      ctx.addIssue({
        code: 'custom',
        path: ['gstin'],
        message: 'An SEZ unit or developer has a GSTIN of its own. Enter it.',
      });
    }
  });

export type BillingDetailsInput = z.input<typeof billingDetailsSchema>;
export type BillingDetailsValues = z.output<typeof billingDetailsSchema>;

/** The database's keys, for admin_save_billing_details and platform_save_billing_details. */
export function billingDetailsPatch(values: BillingDetailsValues) {
  const empty = (value: string) => (value === '' ? null : value);
  return {
    legal_name: values.legalName,
    trade_name: empty(values.tradeName),
    gstin: empty(values.gstin),
    address_line1: values.addressLine1,
    address_line2: empty(values.addressLine2),
    city: values.city,
    state_code: values.stateCode,
    pincode: values.pincode,
    is_sez: values.isSez,
  };
}

// ─── Reading ────────────────────────────────────────────────────────────────
export const BILLING_DETAILS_COLUMNS =
  'restaurant_id, legal_name, trade_name, gstin, address_line1, address_line2, city, state_code, pincode, is_sez, updated_at';

const billingDetailsRowSchema = z.object({
  restaurant_id: z.string(),
  legal_name: z.string(),
  trade_name: z.string().nullable(),
  gstin: z.string().nullable(),
  address_line1: z.string(),
  address_line2: z.string().nullable(),
  city: z.string(),
  state_code: z.string(),
  pincode: z.string(),
  is_sez: z.boolean(),
  updated_at: z.string(),
});

export type BillingDetails = {
  restaurantId: string;
  legalName: string;
  tradeName: string | null;
  gstin: string | null;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  stateCode: string;
  pincode: string;
  isSez: boolean;
  updatedAt: string;
};

export function parseBillingDetails(row: unknown): BillingDetails {
  const r = billingDetailsRowSchema.parse(row);
  return {
    restaurantId: r.restaurant_id,
    legalName: r.legal_name,
    tradeName: r.trade_name,
    gstin: r.gstin,
    addressLine1: r.address_line1,
    addressLine2: r.address_line2,
    city: r.city,
    stateCode: r.state_code,
    pincode: r.pincode,
    isSez: r.is_sez,
    updatedAt: r.updated_at,
  };
}

/** Saved details as a form edits them. */
export function billingDetailsFormValues(details: BillingDetails): BillingDetailsInput {
  return {
    legalName: details.legalName,
    tradeName: details.tradeName ?? '',
    gstin: details.gstin ?? '',
    addressLine1: details.addressLine1,
    addressLine2: details.addressLine2 ?? '',
    city: details.city,
    stateCode: details.stateCode,
    pincode: details.pincode,
    isSez: details.isSez,
  };
}

// ─── Before the first save ──────────────────────────────────────────────────
/** What the restaurant's own profile already says (its settings: the diner bill's identity). */
export type RestaurantProfile = {
  name: string;
  legal_name: string | null;
  address_line: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  gstin: string | null;
};

/**
 * A first draft from the restaurant's profile, for the owner (or the team) to check: only what
 * passes the rules above is copied, so a name in Hindi or a GSTIN that fails its check starts
 * empty, as does a legal name the profile lacks. The trade name is the restaurant's name, when it
 * differs from the legal name.
 */
export function billingDetailsPrefill(profile: RestaurantProfile): BillingDetailsInput {
  const fits = (value: string | null, max: number) => {
    const text = tidy(value ?? '');
    return text.length <= max && PRINTABLE_ASCII.test(text) ? text : '';
  };
  const name = fits(profile.name, 160);
  const legalName = fits(profile.legal_name, 160);
  const gstin = normalizeGstin(profile.gstin ?? '');
  const validGstin = isValidGstin(gstin) ? gstin : '';
  const pincode = (profile.pincode ?? '').replace(/\s+/g, '');
  return {
    legalName,
    tradeName: name && name !== legalName ? name : '',
    gstin: validGstin,
    addressLine1: fits(profile.address_line, 200),
    addressLine2: '',
    city: fits(profile.city, 80),
    stateCode: validGstin ? validGstin.slice(0, 2) : (gstStateCodeFromName(profile.state) ?? ''),
    pincode: /^[1-9][0-9]{5}$/.test(pincode) ? pincode : '',
    isSez: false,
  };
}
