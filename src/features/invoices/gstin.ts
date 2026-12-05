import { GSTIN_PATTERN } from '@/features/settings/schemas';

import { gstState } from './gst-states';

/**
 * A GSTIN as the GST portal issues one to a normal taxpayer (docs/DECISIONS.md SA-105): the
 * pattern, a state code of GST_STATES (old codes 25 and 28 included) and the check character,
 * a Luhn mod 36 over 0-9 and A-Z with weights 1 and 2 from the left. The database's copy is
 * private.gstin_valid (supabase/migrations/20261205100000_gst_billing_details.sql); the unit test
 * and supabase/tests/database/699_billing_details.test.sql run the same cases.
 */

const CHARACTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The 15th character for a GSTIN's first 14, or null if they aren't 14 of 0-9 and A-Z. */
export function gstinCheckCharacter(first14: string): string | null {
  if (!/^[0-9A-Z]{14}$/.test(first14)) return null;
  let sum = 0;
  for (let index = 0; index < 14; index += 1) {
    const product = CHARACTERS.indexOf(first14[index]) * (index % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARACTERS[(36 - (sum % 36)) % 36];
}

export type GstinProblem = 'format' | 'state' | 'check';

/** What is wrong with a GSTIN (already upper case, no spaces), or null for a valid one. */
export function gstinProblem(gstin: string): GstinProblem | null {
  if (!GSTIN_PATTERN.test(gstin)) return 'format';
  if (!gstState(gstin.slice(0, 2))) return 'state';
  if (gstinCheckCharacter(gstin.slice(0, 14)) !== gstin[14]) return 'check';
  return null;
}

export function isValidGstin(gstin: string): boolean {
  return gstinProblem(gstin) === null;
}

/** As the database stores one: upper case, no spaces. */
export function normalizeGstin(text: string): string {
  return text.replace(/\s+/g, '').toUpperCase();
}

/** The state a full, valid GSTIN gives (its first two digits), or null. */
export function gstinStateCode(text: string): string | null {
  const gstin = normalizeGstin(text);
  return isValidGstin(gstin) ? gstin.slice(0, 2) : null;
}

/** A GSTIN field upper-cased as it is typed, the caret kept where it was. */
export function upperCaseAsTyped(input: HTMLInputElement): void {
  const { selectionStart, selectionEnd } = input;
  input.value = input.value.toUpperCase();
  input.setSelectionRange(selectionStart, selectionEnd);
}
