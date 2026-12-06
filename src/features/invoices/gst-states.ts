/**
 * GST state and union territory codes (docs/DECISIONS.md SA-105): a GSTIN's first two digits, and
 * the place of supply on MenuMesh's own invoices. The database's copy is public.gst_states
 * (supabase/migrations/20261205100000_gst_billing_details.sql); tests/unit/billing-details.test.ts
 * holds the two together. 25 and 28 are old codes, still accepted in a GSTIN but never offered.
 * They have the plain names a document prints; the code printed beside the name tells 28 from 37.
 */

export type GstStateKind = 'state' | 'ut' | 'other';

export type GstState = {
  code: string;
  name: string;
  kind: GstStateKind;
  /** Offered for an address; false only for the old codes. */
  selectable: boolean;
};

export const GST_STATES: readonly GstState[] = [
  { code: '01', name: 'Jammu and Kashmir', kind: 'ut', selectable: true },
  { code: '02', name: 'Himachal Pradesh', kind: 'state', selectable: true },
  { code: '03', name: 'Punjab', kind: 'state', selectable: true },
  { code: '04', name: 'Chandigarh', kind: 'ut', selectable: true },
  { code: '05', name: 'Uttarakhand', kind: 'state', selectable: true },
  { code: '06', name: 'Haryana', kind: 'state', selectable: true },
  { code: '07', name: 'Delhi', kind: 'ut', selectable: true },
  { code: '08', name: 'Rajasthan', kind: 'state', selectable: true },
  { code: '09', name: 'Uttar Pradesh', kind: 'state', selectable: true },
  { code: '10', name: 'Bihar', kind: 'state', selectable: true },
  { code: '11', name: 'Sikkim', kind: 'state', selectable: true },
  { code: '12', name: 'Arunachal Pradesh', kind: 'state', selectable: true },
  { code: '13', name: 'Nagaland', kind: 'state', selectable: true },
  { code: '14', name: 'Manipur', kind: 'state', selectable: true },
  { code: '15', name: 'Mizoram', kind: 'state', selectable: true },
  { code: '16', name: 'Tripura', kind: 'state', selectable: true },
  { code: '17', name: 'Meghalaya', kind: 'state', selectable: true },
  { code: '18', name: 'Assam', kind: 'state', selectable: true },
  { code: '19', name: 'West Bengal', kind: 'state', selectable: true },
  { code: '20', name: 'Jharkhand', kind: 'state', selectable: true },
  { code: '21', name: 'Odisha', kind: 'state', selectable: true },
  { code: '22', name: 'Chhattisgarh', kind: 'state', selectable: true },
  { code: '23', name: 'Madhya Pradesh', kind: 'state', selectable: true },
  { code: '24', name: 'Gujarat', kind: 'state', selectable: true },
  { code: '25', name: 'Daman and Diu', kind: 'ut', selectable: false },
  { code: '26', name: 'Dadra and Nagar Haveli and Daman and Diu', kind: 'ut', selectable: true },
  { code: '27', name: 'Maharashtra', kind: 'state', selectable: true },
  { code: '28', name: 'Andhra Pradesh', kind: 'state', selectable: false },
  { code: '29', name: 'Karnataka', kind: 'state', selectable: true },
  { code: '30', name: 'Goa', kind: 'state', selectable: true },
  { code: '31', name: 'Lakshadweep', kind: 'ut', selectable: true },
  { code: '32', name: 'Kerala', kind: 'state', selectable: true },
  { code: '33', name: 'Tamil Nadu', kind: 'state', selectable: true },
  { code: '34', name: 'Puducherry', kind: 'ut', selectable: true },
  { code: '35', name: 'Andaman and Nicobar Islands', kind: 'ut', selectable: true },
  { code: '36', name: 'Telangana', kind: 'state', selectable: true },
  { code: '37', name: 'Andhra Pradesh', kind: 'state', selectable: true },
  { code: '38', name: 'Ladakh', kind: 'ut', selectable: true },
  { code: '97', name: 'Other Territory', kind: 'other', selectable: true },
];

/** What a state or union territory list offers. */
export const SELECTABLE_GST_STATES: readonly GstState[] = GST_STATES.filter(
  (state) => state.selectable,
);

const BY_CODE = new Map(GST_STATES.map((state) => [state.code, state]));

/** The state with this code, old codes included. */
export function gstState(code: string): GstState | undefined {
  return BY_CODE.get(code);
}

/** "Madhya Pradesh (23)", as an invoice prints a place of supply. */
export function gstStateLabel(code: string): string {
  const state = gstState(code);
  return state ? `${state.name} (${state.code})` : code;
}

/**
 * A state as people write it in the restaurant's free-text address: case, spacing, "&" and
 * punctuation don't matter, and the usual short forms are known. The database's
 * private.gst_state_code_from_name has the same short forms.
 */
export const GST_STATE_ALIASES: Readonly<Record<string, string>> = {
  'andaman and nicobar': '35',
  'dadra and nagar haveli': '26',
  'daman and diu': '26',
  'jammu kashmir': '01',
  mp: '23',
  'new delhi': '07',
  'nct of delhi': '07',
  orissa: '21',
  pondicherry: '34',
  uttaranchal: '05',
  up: '09',
};

const simplified = (text: string) =>
  text
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z]+/g, ' ')
    .trim();

/** The code a free-text state names, if it names one the form offers; otherwise null. */
export function gstStateCodeFromName(name: string | null | undefined): string | null {
  if (!name) return null;
  const wanted = simplified(name);
  if (!wanted) return null;
  // Own keys only: "Constructor" names no state.
  if (Object.hasOwn(GST_STATE_ALIASES, wanted)) return GST_STATE_ALIASES[wanted] ?? null;
  return SELECTABLE_GST_STATES.find((state) => simplified(state.name) === wanted)?.code ?? null;
}
