import 'server-only';

import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';

import {
  BILLING_DETAILS_COLUMNS,
  billingDetailsPrefill,
  parseBillingDetails,
  type BillingDetails,
  type BillingDetailsInput,
} from './billing-details';
import {
  INVOICE_SETTINGS_COLUMNS,
  parseInvoiceSettings,
  type InvoiceSettings,
  type SupplierParticulars,
} from './supplier';

/**
 * A restaurant's billing details (docs/DECISIONS.md SA-105), or null before the first save. Read
 * as the signed-in user: its owners and the team members who see money (money.view) get them,
 * anyone else null.
 */
export async function getBillingDetails(restaurantId: string): Promise<BillingDetails | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('restaurant_billing_details')
    .select(BILLING_DETAILS_COLUMNS)
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the billing details: ${error.message}`);
  return data ? parseBillingDetails(data) : null;
}

/** A first draft of the details from the restaurant's own profile, for a form with none saved. */
export async function getBillingDetailsPrefill(restaurantId: string): Promise<BillingDetailsInput> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('restaurants')
    .select('name, legal_name, address_line, city, state, pincode, gstin')
    .eq('id', restaurantId)
    .single();
  if (error) throw new Error(`Could not load the restaurant: ${error.message}`);
  return billingDetailsPrefill(data);
}

/**
 * The invoice section of Platform settings (docs/DECISIONS.md SA-106, SA-108), read as the
 * signed-in team member (platform admins read the settings row).
 */
export async function getInvoiceSettings(): Promise<InvoiceSettings> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('platform_settings')
    .select(INVOICE_SETTINGS_COLUMNS)
    .eq('id', 1)
    .single();
  if (error) throw new Error(`Could not load the invoice settings: ${error.message}`);
  return parseInvoiceSettings(data);
}

/**
 * MenuMesh's particulars as the supplier, for documents made where no one is signed in (the
 * invoice job, a sample PDF): read with the service role. An issued invoice keeps its own copy.
 */
export async function getSupplierParticulars(): Promise<SupplierParticulars> {
  const { data, error } = await createAdminClient()
    .from('platform_settings')
    .select(INVOICE_SETTINGS_COLUMNS)
    .eq('id', 1)
    .single();
  if (error) throw new Error(`Could not load the supplier's particulars: ${error.message}`);
  return parseInvoiceSettings(data).supplier;
}
