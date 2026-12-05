import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  billingDetailsFormValues,
  billingDetailsPatch,
  billingDetailsPrefill,
  billingDetailsSchema,
  parseBillingDetails,
  type BillingDetailsInput,
} from '@/features/invoices/billing-details';
import {
  GST_STATE_ALIASES,
  GST_STATES,
  gstState,
  gstStateCodeFromName,
  gstStateLabel,
  SELECTABLE_GST_STATES,
} from '@/features/invoices/gst-states';
import {
  gstinCheckCharacter,
  gstinProblem,
  gstinStateCode,
  isValidGstin,
  normalizeGstin,
} from '@/features/invoices/gstin';
import { dbErrorMessage } from '@/lib/db-errors';

// Billing details for GST invoices (docs/DECISIONS.md SA-105).

const MIGRATION = readFileSync(
  'supabase/migrations/20261205100000_gst_billing_details.sql',
  'utf8',
);

/** A GSTIN with this state code and the right check character. */
const withCode = (code: string) =>
  `${code}AAPFU0939F1Z${gstinCheckCharacter(`${code}AAPFU0939F1Z`)}`;

describe('the GSTIN check', () => {
  // The same cases as supabase/tests/database/699_billing_details.test.sql.
  it('works out the check character', () => {
    expect(gstinCheckCharacter('27AAPFU0939F1Z')).toBe('V');
    expect(gstinCheckCharacter('23AAHCJ6800H1Z')).toBe('S');
    expect(gstinCheckCharacter('27AAPFU0939F1')).toBeNull();
    expect(gstinCheckCharacter('27aapfu0939f1z')).toBeNull();
  });

  it('passes the worked example and MenuMesh’s own GSTIN', () => {
    expect(isValidGstin('27AAPFU0939F1ZV')).toBe(true);
    // As printed on the legal pages (Terms 1.2).
    expect(isValidGstin('23AAHCJ6800H1ZS')).toBe(true);
  });

  it('says what is wrong', () => {
    expect(gstinProblem('27AAPFU0939F1ZW')).toBe('check');
    expect(gstinProblem('23AAHCJ6800H1ZT')).toBe('check');
    expect(gstinProblem(withCode('99'))).toBe('state');
    expect(gstinProblem(withCode('00'))).toBe('state');
    expect(gstinProblem('27aapfu0939f1zv')).toBe('format');
    expect(gstinProblem('27AAPFU0939F1ZV1')).toBe('format');
    expect(gstinProblem('27AAPFU0939F0ZV')).toBe('format');
    expect(gstinProblem('27AAPFU0939F1YV')).toBe('format');
    expect(gstinProblem('')).toBe('format');
  });

  it('accepts the old codes 25 and 28 in a GSTIN', () => {
    expect(isValidGstin(withCode('25'))).toBe(true);
    expect(isValidGstin(withCode('28'))).toBe(true);
  });

  it('accepts exactly the state codes of the list, as the database does', () => {
    const accepted = Array.from({ length: 100 }, (_, n) => String(n).padStart(2, '0')).filter(
      (code) => isValidGstin(withCode(code)),
    );
    expect(accepted).toEqual(GST_STATES.map((state) => state.code));
    const sqlCodes = /left\(p_gstin, 2\) = any \(array\[([\s\S]*?)\]\)/.exec(MIGRATION)?.[1];
    expect([...(sqlCodes ?? '').matchAll(/'(\d{2})'/g)].map((m) => m[1])).toEqual(accepted);
  });

  it('is typed in any case and with spaces', () => {
    expect(normalizeGstin(' 27aapfu 0939f1zv ')).toBe('27AAPFU0939F1ZV');
  });

  it('names its state once it is whole and valid, as the forms lock the state from it', () => {
    expect(gstinStateCode(' 27aapfu0939f1zv')).toBe('27');
    expect(gstinStateCode(withCode('28'))).toBe('28');
    expect(gstinStateCode('27AAPFU0939F1ZW')).toBeNull();
    expect(gstinStateCode('27AAPFU0939')).toBeNull();
    expect(gstinStateCode('')).toBeNull();
  });
});

describe('GST states', () => {
  it('are the database’s, row for row', () => {
    const rows = [
      ...MIGRATION.matchAll(/\('(\d{2})', '([^']+)', '(state|ut|other)', (true|false)\)/g),
    ].map(([, code, name, kind, selectable]) => ({
      code,
      name,
      kind,
      selectable: selectable === 'true',
    }));
    expect(rows).toEqual(GST_STATES);
  });

  it('offer every code but the old 25 and 28', () => {
    expect(GST_STATES).toHaveLength(39);
    expect(GST_STATES.filter((state) => !state.selectable).map((state) => state.code)).toEqual([
      '25',
      '28',
    ]);
    expect(SELECTABLE_GST_STATES).toHaveLength(37);
    expect(GST_STATES.every((state) => /^[\x20-\x7E]+$/.test(state.name))).toBe(true);
  });

  it('print as name and code, so the old codes print plain names', () => {
    expect(gstStateLabel('23')).toBe('Madhya Pradesh (23)');
    expect(gstStateLabel('28')).toBe('Andhra Pradesh (28)');
    expect(gstStateLabel('37')).toBe('Andhra Pradesh (37)');
    expect(gstStateLabel('25')).toBe('Daman and Diu (25)');
    expect(gstState('97')?.kind).toBe('other');
    expect(gstState('99')).toBeUndefined();
    const offered = SELECTABLE_GST_STATES.map((state) => state.name);
    expect(new Set(offered).size).toBe(offered.length);
  });

  it('read from a free-text state', () => {
    expect(gstStateCodeFromName('Madhya Pradesh')).toBe('23');
    expect(gstStateCodeFromName('  madhya   pradesh. ')).toBe('23');
    expect(gstStateCodeFromName('MP')).toBe('23');
    expect(gstStateCodeFromName('Jammu & Kashmir')).toBe('01');
    expect(gstStateCodeFromName('Orissa')).toBe('21');
    expect(gstStateCodeFromName('Andaman & Nicobar Islands')).toBe('35');
    expect(gstStateCodeFromName('Daman and Diu')).toBe('26');
    expect(gstStateCodeFromName('Andhra Pradesh')).toBe('37');
    expect(gstStateCodeFromName('Gujarat\n')).toBe('24');
    expect(gstStateCodeFromName('मध्य प्रदेश')).toBeNull();
    expect(gstStateCodeFromName('Atlantis')).toBeNull();
    expect(gstStateCodeFromName('Constructor')).toBeNull();
    expect(gstStateCodeFromName(null)).toBeNull();
  });

  it('know the same short forms as the database', () => {
    // private.gst_state_code_from_name, for invoices made out from a restaurant's profile.
    const sql = /function private\.gst_state_code_from_name[\s\S]*?\$\$;/.exec(MIGRATION)?.[0];
    const aliases = [...(sql ?? '').matchAll(/\('([a-z ]+)', '(\d{2})'\)/g)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(aliases).toEqual(Object.entries(GST_STATE_ALIASES));
  });
});

describe('billingDetailsSchema', () => {
  const valid: BillingDetailsInput = {
    legalName: 'Sa699 Foods LLP',
    tradeName: 'Sa699 Cafe',
    gstin: '27AAPFU0939F1ZV',
    addressLine1: '1 Mall Road',
    addressLine2: '',
    city: 'Pune',
    stateCode: '27',
    pincode: '411001',
    isSez: false,
  };
  const issues = (input: Partial<BillingDetailsInput>) =>
    billingDetailsSchema
      .safeParse({ ...valid, ...input })
      .error?.issues.map((issue) => [issue.path.join('.'), issue.message]);

  it('tidies what the database tidies, and sends its keys', () => {
    const parsed = billingDetailsSchema.parse({
      ...valid,
      legalName: '  Sa699   Foods  LLP ',
      gstin: ' 27aapfu0939f1zv ',
      pincode: '411 001',
    });
    expect(billingDetailsPatch(parsed)).toEqual({
      legal_name: 'Sa699 Foods LLP',
      trade_name: 'Sa699 Cafe',
      gstin: '27AAPFU0939F1ZV',
      address_line1: '1 Mall Road',
      address_line2: null,
      city: 'Pune',
      state_code: '27',
      pincode: '411001',
      is_sez: false,
    });
  });

  it('takes an unregistered restaurant: no GSTIN, any state on offer', () => {
    expect(issues({ gstin: '', stateCode: '23' })).toBeUndefined();
  });

  it('refuses text an invoice can’t print', () => {
    const notAscii = 'Use English letters, digits and common punctuation only.';
    expect(issues({ legalName: 'आशा फूड्स' })).toEqual([['legalName', notAscii]]);
    expect(issues({ tradeName: 'Café 🌸' })).toEqual([['tradeName', notAscii]]);
    expect(issues({ addressLine1: '1 Mall\u001b[31m Road' })).toEqual([['addressLine1', notAscii]]);
    expect(issues({ city: 'Pune​' })).toEqual([['city', notAscii]]);
  });

  it('asks for the legal name, address and city', () => {
    expect(issues({ legalName: '  ' })?.[0]?.[0]).toBe('legalName');
    expect(issues({ addressLine1: '' })?.[0]?.[0]).toBe('addressLine1');
    expect(issues({ city: '' })?.[0]?.[0]).toBe('city');
    expect(issues({ legalName: 'a'.repeat(161) })).toEqual([
      ['legalName', 'Use 160 characters or fewer.'],
    ]);
  });

  it('says what is wrong with a GSTIN', () => {
    expect(issues({ gstin: '27AAPFU0939F1ZW' })).toEqual([
      ['gstin', 'The last character doesn’t match. Check the GSTIN.'],
    ]);
    expect(issues({ gstin: withCode('99'), stateCode: '23' })).toEqual([
      ['gstin', 'The first two digits aren’t a GST state code. Check the GSTIN.'],
    ]);
    expect(issues({ gstin: '27AAPFU0939' })).toEqual([
      ['gstin', 'A GSTIN has 15 characters, e.g. 23AAHCJ6800H1ZS.'],
    ]);
  });

  it('takes the state from the GSTIN', () => {
    expect(issues({ stateCode: '23' })).toEqual([
      ['stateCode', 'Choose the GSTIN’s state: its first two digits are 27.'],
    ]);
    expect(issues({ gstin: withCode('28'), stateCode: '28' })).toBeUndefined();
    expect(issues({ gstin: '', stateCode: '28' })).toEqual([['stateCode', 'Choose the state.']]);
    expect(issues({ stateCode: '99' })).toEqual([['stateCode', 'Choose the state.']]);
  });

  it('needs an SEZ unit’s GSTIN', () => {
    expect(issues({ isSez: true })).toBeUndefined();
    expect(issues({ isSez: true, gstin: '', stateCode: '23' })).toEqual([
      ['gstin', 'An SEZ unit or developer has a GSTIN of its own. Enter it.'],
    ]);
  });

  it('takes a 6-digit PIN code', () => {
    expect(issues({ pincode: '011001' })).toEqual([['pincode', 'Enter a 6-digit PIN code.']]);
    expect(issues({ pincode: '41100' })).toEqual([['pincode', 'Enter a 6-digit PIN code.']]);
  });
});

describe('reading billing details', () => {
  it('turns a row into the form’s values', () => {
    const details = parseBillingDetails({
      restaurant_id: '00000000-0000-4000-8000-000000000699',
      legal_name: 'Sa699 Foods LLP',
      trade_name: null,
      gstin: null,
      address_line1: '1 Mall Road',
      address_line2: null,
      city: 'Indore',
      state_code: '23',
      pincode: '452001',
      is_sez: false,
      updated_at: '2026-12-04T10:00:00+00:00',
    });
    expect(billingDetailsFormValues(details)).toEqual({
      legalName: 'Sa699 Foods LLP',
      tradeName: '',
      gstin: '',
      addressLine1: '1 Mall Road',
      addressLine2: '',
      city: 'Indore',
      stateCode: '23',
      pincode: '452001',
      isSez: false,
    });
    expect(billingDetailsSchema.safeParse(billingDetailsFormValues(details)).success).toBe(true);
  });
});

describe('billingDetailsPrefill', () => {
  const profile = {
    name: 'Demo Kitchen',
    legal_name: 'Demo Kitchen Foods LLP',
    address_line: '12 MG Road,  Palasia',
    city: 'Indore',
    state: 'Madhya Pradesh',
    pincode: '452001',
    gstin: '23AAHCJ6800H1ZS',
  };

  it('copies what passes the rules from the restaurant’s profile', () => {
    expect(billingDetailsPrefill(profile)).toEqual({
      legalName: 'Demo Kitchen Foods LLP',
      tradeName: 'Demo Kitchen',
      gstin: '23AAHCJ6800H1ZS',
      addressLine1: '12 MG Road, Palasia',
      addressLine2: '',
      city: 'Indore',
      stateCode: '23',
      pincode: '452001',
      isSez: false,
    });
  });

  it('leaves out what an invoice can’t take, for the owner to type', () => {
    expect(
      billingDetailsPrefill({
        ...profile,
        name: 'देसी ढाबा',
        legal_name: null,
        address_line: 'x'.repeat(201),
        state: 'Maharashtra',
        // The pattern the profile allows, but a wrong check character.
        gstin: '23AAACD1234E1Z5',
        pincode: null,
      }),
    ).toEqual({
      legalName: '',
      tradeName: '',
      gstin: '',
      addressLine1: '',
      addressLine2: '',
      city: 'Indore',
      stateCode: '27',
      pincode: '',
      isSez: false,
    });
  });

  it('takes the state from a valid GSTIN over the free-text state', () => {
    expect(
      billingDetailsPrefill({ ...profile, gstin: '27AAPFU0939F1ZV', state: 'Madhya Pradesh' })
        .stateCode,
    ).toBe('27');
    expect(billingDetailsPrefill({ ...profile, gstin: null, state: 'Narnia' }).stateCode).toBe('');
  });

  it('gives no trade name when it is the legal name', () => {
    expect(billingDetailsPrefill({ ...profile, legal_name: 'Demo Kitchen' }).tradeName).toBe('');
  });
});

describe('billing details errors', () => {
  it('say what to do', () => {
    for (const code of ['GSTIN_INVALID', 'GSTIN_STATE_MISMATCH', 'SEZ_NEEDS_GSTIN']) {
      expect(dbErrorMessage({ code: 'P0001', message: code, details: 'gstin' }), code).toBeTruthy();
    }
  });
});
