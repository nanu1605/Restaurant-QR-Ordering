'use server';

import { refresh } from 'next/cache';
import { z } from 'zod';

import { refuseWithoutBillingDetails } from '@/features/invoices/gate';
import { actionError, actionOk, fromDbError, type ActionResult } from '@/lib/action-result';
import { requireMember, requireUser } from '@/lib/auth/guards';
import { APP_NAME } from '@/lib/config';
import { GENERIC_ERROR } from '@/lib/db-errors';
import {
  cancelSubscription,
  createPlan,
  createSubscription,
  fetchSubscription,
  razorpayConfig,
  verifyCheckoutSignature,
  type RazorpayConfig,
  type SubscriptionEntity,
} from '@/lib/razorpay/razorpay';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';

import { autopayStartAt, autopayState, TOTAL_COUNT } from './autopay';
import { cancelReasonSchema, type CancelReasonInput } from './cancel-reasons';
import { withGst } from './gst';
import {
  checkoutDealSchema,
  offerCodeSchema,
  offerPreviewSchema,
  type OfferPreview,
} from './offers';
import { loadSubscription, razorpayFailed, saveSubscription, stopAutopay } from './razorpay-sync';

/**
 * The owner's Razorpay autopay (spec §14.3, docs/DECISIONS.md P8-6, P8-7):
 * start a subscription for Checkout, confirm Checkout's reply, cancel. The
 * server checks the owner, talks to Razorpay, then saves what Razorpay says
 * through razorpay_save_subscription (service role only). Webhooks remain
 * the source of truth for payments.
 */

const NOT_SET_UP = 'Paying online is not set up yet. Contact support to pay.';

export type CheckoutStart = {
  keyId: string;
  subscriptionId: string;
  name: string;
  description: string;
  prefill: { name?: string; email?: string; contact?: string };
};

const startSchema = z.object({
  planCode: z.string().regex(/^[a-z_]{2,30}$/),
  cycle: z.enum(['monthly', 'yearly']),
  // An offer code the owner applied (docs/DECISIONS.md SA-77+).
  code: offerCodeSchema.optional(),
});

const confirmSchema = z.object({
  paymentId: z.string().regex(/^pay_[A-Za-z0-9]{1,40}$/),
  subscriptionId: z.string().regex(/^sub_[A-Za-z0-9]{1,40}$/),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});

type Owner = { userId: string; restaurantId: string; config: RazorpayConfig };

async function ownerWithRazorpay(): Promise<Owner | null> {
  const user = await requireUser();
  const membership = await requireMember(['owner']);
  const config = razorpayConfig();
  if (!config) return null;
  return { userId: user.id, restaurantId: membership.restaurant.id, config };
}

function save(owner: Owner, entity: SubscriptionEntity) {
  return saveSubscription(owner.restaurantId, owner.userId, entity);
}

/**
 * Creates the Razorpay subscription Checkout will authorise. The first charge
 * waits for the end of a running trial or paid period. A subscription left
 * unfinished, or one whose payments are failing, is cancelled first.
 */
export async function startSubscription(input: unknown): Promise<ActionResult<CheckoutStart>> {
  const owner = await ownerWithRazorpay();
  if (!owner) return actionError(NOT_SET_UP);
  const parsed = startSchema.safeParse(input);
  if (!parsed.success) return actionError(GENERIC_ERROR);
  const { planCode, cycle, code } = parsed.data;

  const admin = createAdminClient();
  const [subscription, plan, restaurant] = await Promise.all([
    loadSubscription(owner.restaurantId),
    admin
      .from('plans')
      .select('name, is_active, razorpay_plan_id_monthly, razorpay_plan_id_yearly')
      .eq('code', planCode)
      .maybeSingle(),
    admin
      .from('restaurants')
      .select('name, email, phone, status')
      .eq('id', owner.restaurantId)
      .single(),
  ]);
  if (plan.error || restaurant.error) {
    console.error(
      '[subscriptions] could not load plan or restaurant',
      plan.error,
      restaurant.error,
    );
    return actionError(GENERIC_ERROR);
  }
  const planId =
    cycle === 'monthly' ? plan.data?.razorpay_plan_id_monthly : plan.data?.razorpay_plan_id_yearly;
  if (!plan.data?.is_active || !planId) {
    return actionError('This plan can’t be paid online yet. Choose another or contact support.');
  }
  if (restaurant.data.status === 'suspended') {
    return actionError('This restaurant is suspended. Contact support to restore it first.');
  }
  if (autopayState(subscription) === 'on') {
    return actionError('Autopay is already set up. Refresh the page to see it.');
  }
  // Each charge is invoiced as it arrives (docs/DECISIONS.md SA-101).
  const refused = await refuseWithoutBillingDetails(owner.restaurantId, 'owner');
  if (refused) return refused;

  try {
    // An unfinished checkout, or a mandate that keeps failing, makes way.
    const old = subscription.razorpaySubscriptionId;
    if (old && ['created', 'pending', 'halted'].includes(subscription.razorpayStatus ?? '')) {
      // Razorpay won't cancel one it has ended itself (a code's checkout
      // expires after a day, with no webhook): then save what it has.
      const cancelled = await cancelSubscription(owner.config, old, false).catch(async (error) => {
        const current = await fetchSubscription(owner.config, old).catch(() => null);
        if (current && ['cancelled', 'completed', 'expired'].includes(current.status)) {
          return current;
        }
        throw error;
      });
      const saved = await save(owner, cancelled);
      if (!saved.ok) return saved;
    }

    // The team's price for this plan and cycle, or the code's, with the charges
    // it has left; none: the list price.
    const taken = await admin.rpc('subscription_checkout_deal', {
      p_restaurant_id: owner.restaurantId,
      p_plan_code: planCode,
      p_cycle: cycle,
      p_code: code,
    });
    if (taken.error) return fromDbError(taken.error, 'Take an offer');
    const deal = checkoutDealSchema.parse(taken.data);

    // A special price is a Razorpay plan of its own, charged for the deal's
    // cycles (docs/DECISIONS.md SA-77+); one plan serves every deal at that price.
    let dealPlanId = deal?.razorpay_plan_id ?? null;
    if (deal && !dealPlanId) {
      dealPlanId = (
        await createPlan(owner.config, {
          cycle,
          name: `${APP_NAME} ${plan.data.name} — ${cycle} at ₹${deal.price_paise / 100}`,
          amountPaise: withGst(deal.price_paise),
          notes: { plan_code: planCode, deal_id: deal.deal_id },
        })
      ).id;
      const stored = await admin.rpc('subscription_deal_plan', {
        p_deal_id: deal.deal_id,
        p_razorpay_plan_id: dealPlanId,
      });
      if (stored.error) return fromDbError(stored.error, 'Save the deal plan');
    }

    const entity = await createSubscription(owner.config, {
      planId: dealPlanId ?? planId,
      totalCount: deal?.cycles ?? TOTAL_COUNT[cycle],
      startAt: autopayStartAt(subscription, new Date()),
      // A code holds its place for a day: so does the checkout made with it.
      ...(code && deal && { expireBy: new Date(Date.now() + 24 * 60 * 60 * 1000) }),
      notes: {
        restaurant_id: owner.restaurantId,
        plan_code: planCode,
        billing_cycle: cycle,
        ...(deal && { deal_id: deal.deal_id }),
      },
    });
    const saved = await save(owner, entity);
    if (!saved.ok) {
      await cancelSubscription(owner.config, entity.id, false).catch((error) =>
        console.error('[subscriptions] could not cancel an unsaved subscription', entity.id, error),
      );
      return saved;
    }

    return actionOk({
      keyId: owner.config.keyId,
      subscriptionId: entity.id,
      name: APP_NAME,
      description: `${plan.data.name}, ${cycle}`,
      prefill: {
        name: restaurant.data.name,
        email: restaurant.data.email ?? undefined,
        contact: restaurant.data.phone ?? undefined,
      },
    });
  } catch (error) {
    return razorpayFailed(error, 'could not start a subscription');
  }
}

/** An offer code's prices for each plan, before the owner subscribes. */
export async function previewOffer(code: string): Promise<ActionResult<OfferPreview>> {
  const membership = await requireMember(['owner']);
  const parsed = offerCodeSchema.safeParse(code);
  if (!parsed.success) return actionError(parsed.error.issues[0]!.message);
  const { data, error } = await createAdminClient().rpc('subscription_offer_preview', {
    p_restaurant_id: membership.restaurant.id,
    p_code: parsed.data,
  });
  if (error) return fromDbError(error, 'Preview an offer');
  return actionOk(offerPreviewSchema.parse(data));
}

/**
 * Checkout's success reply: the signature proves it came from Razorpay; the
 * subscription is then fetched and saved, so the page shows autopay at once
 * even before the webhook arrives.
 */
export async function confirmCheckout(input: unknown): Promise<ActionResult<void>> {
  const owner = await ownerWithRazorpay();
  if (!owner) return actionError(NOT_SET_UP);
  const parsed = confirmSchema.safeParse(input);
  if (!parsed.success || !verifyCheckoutSignature(parsed.data, owner.config.keySecret)) {
    return actionError(
      'The payment could not be confirmed here. If money was taken, it will show on this page within a few minutes.',
    );
  }
  const subscription = await loadSubscription(owner.restaurantId);
  if (subscription.razorpaySubscriptionId !== parsed.data.subscriptionId) {
    return actionError('This checkout is out of date. Refresh the page.');
  }
  try {
    const entity = await fetchSubscription(owner.config, parsed.data.subscriptionId);
    const saved = await save(owner, entity);
    refresh();
    return saved;
  } catch (error) {
    return razorpayFailed(error, 'could not confirm checkout');
  }
}

/**
 * Stops autopay: at the end of the paid period once it has charged, at once
 * while it hasn't (a trial's mandate). The owner says why first (SA-15).
 */
export async function cancelAutopay(input: CancelReasonInput): Promise<ActionResult<void>> {
  const owner = await ownerWithRazorpay();
  if (!owner) return actionError(NOT_SET_UP);
  const why = cancelReasonSchema.safeParse(input);
  if (!why.success) return actionError(why.error.issues[0]?.message ?? GENERIC_ERROR);
  const saved = await stopAutopay(owner.config, owner.restaurantId, owner.userId);
  if (saved.ok) {
    const supabase = await createClient();
    const { error } = await supabase.rpc('admin_record_cancel_reason', {
      p_reason: why.data.reason,
      p_detail: why.data.detail || undefined,
    });
    // Autopay is off either way; the reason is only for MenuMesh.
    if (error) console.error('[subscriptions] cancel reason not recorded:', error.message);
  }
  refresh();
  return saved;
}
