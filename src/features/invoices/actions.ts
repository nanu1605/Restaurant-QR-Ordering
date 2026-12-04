'use server';

import { refresh } from 'next/cache';
import { z } from 'zod';

import {
  actionError,
  actionOk,
  fromDbError,
  fromZodError,
  type ActionResult,
} from '@/lib/action-result';
import { requireMember, requirePlatformPermission } from '@/lib/auth/guards';
import { dbErrorCode, GENERIC_ERROR, type DbErrorLike } from '@/lib/db-errors';
import { createClient } from '@/lib/supabase/server';

import {
  billingDetailsPatch,
  billingDetailsSchema,
  type BillingDetailsInput,
} from './billing-details';

/**
 * Saving a restaurant's billing details (docs/DECISIONS.md SA-105): its owner on the Subscription
 * page, or the team for it (money.record). The database checks the role again, refuses a closed
 * account, and audits what changed.
 */

// The database's field (its error's detail) → the form's.
const BILLING_FIELDS: Record<string, string> = {
  legal_name: 'legalName',
  trade_name: 'tradeName',
  gstin: 'gstin',
  address_line1: 'addressLine1',
  address_line2: 'addressLine2',
  city: 'city',
  state_code: 'stateCode',
  pincode: 'pincode',
  is_sez: 'isSez',
};

function billingDetailsError(error: DbErrorLike, context: string) {
  const result = fromDbError(error, context);
  const field = dbErrorCode(error) ? BILLING_FIELDS[error.details?.trim() ?? ''] : undefined;
  return field ? actionError(result.error, { [field]: result.error }) : result;
}

/** The owner saves their restaurant's details: also while it is read-only, so that it can pay. */
export async function saveBillingDetails(input: BillingDetailsInput): Promise<ActionResult> {
  await requireMember(['owner']);
  const parsed = billingDetailsSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_save_billing_details', {
    p_details: billingDetailsPatch(parsed.data),
  });
  if (error) return billingDetailsError(error, 'admin_save_billing_details');
  refresh();
  return actionOk();
}

/** The team saves a restaurant's details, as its owner gave them. */
export async function platformSaveBillingDetails(
  restaurantId: string,
  input: BillingDetailsInput,
): Promise<ActionResult> {
  await requirePlatformPermission('money.record');
  const id = z.uuid().safeParse(restaurantId);
  const parsed = billingDetailsSchema.safeParse(input);
  if (!id.success) return actionError(GENERIC_ERROR);
  if (!parsed.success) return fromZodError(parsed.error);

  const supabase = await createClient();
  const { error } = await supabase.rpc('platform_save_billing_details', {
    p_restaurant_id: id.data,
    p_details: billingDetailsPatch(parsed.data),
  });
  if (error) return billingDetailsError(error, 'platform_save_billing_details');
  refresh();
  return actionOk();
}
