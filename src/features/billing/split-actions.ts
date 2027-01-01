'use server';

import { refresh } from 'next/cache';

import { notePlanLimit } from '@/features/plans/plan-limit-events';
import { actionOk, fromDbError, fromZodError, type ActionResult } from '@/lib/action-result';
import { requireMember } from '@/lib/auth/guards';
import { ADMIN_PANEL_ROLES } from '@/lib/auth/roles';
import type { DbErrorLike } from '@/lib/db-errors';
import { createClient } from '@/lib/supabase/server';

import {
  moveDishesSchema,
  moveShareSchema,
  receiveShareSchema,
  splitBillSchema,
  undoPaymentSchema,
  type MoveDishesInput,
  type MoveShareInput,
  type ReceiveShareInput,
  type SplitBillInput,
  type UndoPaymentInput,
} from './schemas';

/**
 * One bill paid in shares, for managers and owners (spec §9.3, §13.3; docs/DECISIONS.md P11-23).
 * The database functions own the rules and lock the bill; these validate and map errors.
 */

/** Refused or not, the page shows the bill as it is now: a guest or another screen may have changed it. */
async function finish(error: DbErrorLike | null, context: string): Promise<ActionResult> {
  refresh();
  if (!error) return actionOk();
  await notePlanLimit(error);
  return fromDbError(error, context);
}

/** By dishes, equally (the whole bill, or the rest once a share is received), or not at all. */
export async function splitBill(input: SplitBillInput): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = splitBillSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);
  const { billId, mode, people } = parsed.data;
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_split_bill', {
    p_bill_id: billId,
    p_mode: mode,
    p_people: people ?? undefined,
  });
  return finish(error, 'admin_split_bill');
}

/** Gives dishes to other shares, all in one go. */
export async function moveSplitDishes(input: MoveDishesInput): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = moveDishesSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_move_split_dishes', {
    p_bill_id: parsed.data.billId,
    p_dishes: parsed.data.dishes.map((dish) => ({
      order_item_id: dish.id,
      share_number: dish.shareNumber,
    })),
  });
  return finish(error, 'admin_move_split_dishes');
}

/** For a guest who left: the other shares cover this one. */
export async function moveSplitShare(input: MoveShareInput): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = moveShareSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_move_split_share', {
    p_bill_id: parsed.data.billId,
    p_share_number: parsed.data.shareNumber,
  });
  return finish(error, 'admin_move_split_share');
}

/** Before the shares are printed: from then on guests can't change what is on the paper. */
export async function closeSplit(billId: string): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = splitBillSchema.shape.billId.safeParse(billId);
  if (!parsed.success) return fromZodError(parsed.error);
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_close_split', { p_bill_id: parsed.data });
  return finish(error, 'admin_close_split');
}

/** One payment for a share's full amount. */
export async function receiveShare(input: ReceiveShareInput): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = receiveShareSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_receive_share', {
    p_bill_id: parsed.data.billId,
    p_share_number: parsed.data.shareNumber,
    p_amount_paise: parsed.data.amountPaise,
    p_mode: parsed.data.mode,
    p_reference: parsed.data.reference || undefined,
  });
  return finish(error, 'admin_receive_share');
}

/** Takes a share's payment back while the bill is part paid; it stays in the list, marked undone. */
export async function undoSharePayment(input: UndoPaymentInput): Promise<ActionResult> {
  await requireMember(ADMIN_PANEL_ROLES);
  const parsed = undoPaymentSchema.safeParse(input);
  if (!parsed.success) return fromZodError(parsed.error);
  const supabase = await createClient();
  const { error } = await supabase.rpc('admin_undo_share_payment', {
    p_bill_id: parsed.data.billId,
    p_payment_id: parsed.data.paymentId,
  });
  return finish(error, 'admin_undo_share_payment');
}
