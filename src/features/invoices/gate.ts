import 'server-only';

import { actionError } from '@/lib/action-result';
import { GENERIC_ERROR } from '@/lib/db-errors';
import { createAdminClient } from '@/lib/supabase/admin';

import { BILLING_DETAILS_FIRST, BILLING_DETAILS_REQUIRED } from './billing-details';

/**
 * Checkout, a payment link and a payment recorded by hand need the restaurant's billing details
 * first (docs/DECISIONS.md SA-105; the owner's choice, 2026-12-04): its GST invoice is made out to
 * them, and one made out wrongly costs a credit note and a new invoice. The database still issues
 * an invoice for a payment that arrives without them, marked for review. The callers have checked
 * who is asking, so this reads with the service role. Null when the details are there, else the
 * action's refusal, with BILLING_DETAILS_REQUIRED as its code.
 */
export async function refuseWithoutBillingDetails(restaurantId: string, asker: 'owner' | 'team') {
  const { count, error } = await createAdminClient()
    .from('restaurant_billing_details')
    .select('restaurant_id', { count: 'exact', head: true })
    .eq('restaurant_id', restaurantId);
  if (error) {
    console.error('[invoices] could not check the billing details', restaurantId, error.message);
    return actionError(GENERIC_ERROR);
  }
  if (count) return null;
  return { ...actionError(BILLING_DETAILS_FIRST[asker]), code: BILLING_DETAILS_REQUIRED };
}
