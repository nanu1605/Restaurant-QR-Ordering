'use client';

import { cn } from 'cn';
import { Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { Money } from '@/components/shared/money';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FEATURE_KEYS, FEATURE_LABELS } from '@/features/plans/plan-features';

import { CANCEL_REASON_LABELS, CANCEL_REASONS, type CancelReason } from '../cancel-reasons';
import { withGst } from '../gst';

import {
  cancelAutopay,
  confirmCheckout,
  previewOffer,
  startSubscription,
  type CheckoutStart,
} from '../actions';
import type { BillingCycle, CheckoutPlan } from '../autopay';
import { forCycles, specialPrice, type OfferPreview, type TeamDeal } from '../offers';

/**
 * Paying online (spec §14.3, docs/DECISIONS.md P8-7): plan cards with a
 * monthly/yearly choice that open Razorpay Checkout, or, once autopay is set
 * up, a way to cancel it.
 */

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';

type CheckoutReply = {
  razorpay_payment_id: string;
  razorpay_subscription_id: string;
  razorpay_signature: string;
};

type RazorpayCheckout = {
  open(): void;
  on(event: 'payment.failed', handler: (reply: { error?: { description?: string } }) => void): void;
};

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayCheckout;
  }
}

let checkoutScript: Promise<void> | null = null;

/** Loads Checkout on first use, so the page itself never waits for Razorpay. */
function loadCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  checkoutScript ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = CHECKOUT_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      checkoutScript = null;
      script.remove();
      reject(new Error('Checkout did not load'));
    };
    document.body.append(script);
  });
  return checkoutScript;
}

type AutopayPanelProps = {
  plans: CheckoutPlan[];
  /** Plan cards are shown while nothing will charge (or autopay is ending). */
  canSubscribe: boolean;
  /** Autopay is on and can be cancelled. */
  cancel: CancelOptions | null;
  /** Text about when the first payment happens, for the cards. */
  firstPayment: string;
  /** The plan and cycle chosen on the website before signing up (docs/DECISIONS.md W-9). */
  chosen?: { planCode: string | null; cycle: BillingCycle };
  /** The price the MenuMesh team set for this restaurant (docs/DECISIONS.md SA-77+). */
  deal?: TeamDeal | null;
  /**
   * Where to add the billing details checkout needs first (docs/DECISIONS.md SA-105; the server
   * refuses without them too); null or absent once they are saved.
   */
  billingDetailsHref?: string | null;
};

export function AutopayPanel({
  plans,
  canSubscribe,
  cancel,
  firstPayment,
  chosen,
  deal = null,
  billingDetailsHref = null,
}: AutopayPanelProps) {
  const router = useRouter();
  const [cycle, setCycle] = useState<BillingCycle>(
    deal?.billing_cycle ?? chosen?.cycle ?? 'monthly',
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [offer, setOffer] = useState<OfferPreview | null>(null);

  async function subscribe(plan: CheckoutPlan) {
    setBusy(plan.code);
    let opened = false;
    // The code goes along only where it gives this plan and cycle a price.
    const code =
      !deal && offer && specialPrice(plan.code, cycle, null, offer) ? offer.code : undefined;
    try {
      const result = await startSubscription({ planCode: plan.code, cycle, code });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      try {
        await loadCheckout();
      } catch {
        toast.error('Razorpay Checkout could not load. Check the connection and try again.');
        return;
      }
      openCheckout(result.data);
      opened = true;
    } catch {
      toast.error('Something went wrong. Try again.');
    } finally {
      // Once Checkout is open, closing it or paying clears the busy state.
      if (!opened) setBusy(null);
    }
  }

  async function confirm(reply: CheckoutReply) {
    setActivating(true);
    try {
      const confirmed = await confirmCheckout({
        paymentId: reply.razorpay_payment_id,
        subscriptionId: reply.razorpay_subscription_id,
        signature: reply.razorpay_signature,
      });
      if (confirmed.ok) toast.success('Autopay is set up');
      else toast.error(confirmed.error);
    } catch {
      toast.error('Autopay is being confirmed. Refresh the page in a minute.');
    } finally {
      setActivating(false);
      setBusy(null);
      router.refresh();
    }
  }

  function openCheckout(start: CheckoutStart) {
    const Razorpay = window.Razorpay!;
    const checkout = new Razorpay({
      key: start.keyId,
      subscription_id: start.subscriptionId,
      name: start.name,
      description: start.description,
      prefill: start.prefill,
      handler: (reply: CheckoutReply) => void confirm(reply),
      modal: { ondismiss: () => setBusy(null) },
    });
    checkout.on('payment.failed', (reply) => {
      toast.error(reply.error?.description ?? 'The payment failed. Try another card or UPI app.');
    });
    checkout.open();
  }

  if (activating) {
    return (
      <p role="status" className="text-sm text-ink">
        Activating your subscription…
      </p>
    );
  }

  const gated = billingDetailsHref !== null;

  return (
    <div className="flex flex-col gap-4">
      {cancel && <CancelAutopay {...cancel} />}
      {canSubscribe && plans.length > 0 && (
        <>
          {gated && (
            <p
              id="billing-details-first"
              className="rounded-lg border border-line bg-surface p-3 text-sm text-ink"
            >
              <a
                href={billingDetailsHref}
                className="font-semibold text-brand underline underline-offset-4 hover:no-underline"
              >
                Add billing details first
              </a>
              : your GST invoice is made out to them. Then choose a plan.
            </p>
          )}
          {deal ? (
            <p className="rounded-lg border border-brand/30 bg-brand/5 p-3 text-sm text-ink">
              MenuMesh has set a price for you on{' '}
              {plans.find((plan) => plan.code === deal.plan_code)?.name ?? 'your plan'},{' '}
              {deal.billing_cycle}: <Money paise={deal.price_paise} />{' '}
              {deal.billing_cycle === 'yearly' ? 'a year' : 'a month'} + GST
              {deal.cycles !== null && ` ${forCycles(deal.cycles, deal.billing_cycle)}`}.
            </p>
          ) : (
            <OfferCode
              offer={offer}
              onChange={(next) => {
                setOffer(next);
                const covered = next?.prices.map((price) => price.billing_cycle) ?? [];
                if (covered.length > 0 && !covered.includes(cycle)) setCycle(covered[0]!);
              }}
            />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-ink-muted">{firstPayment}</p>
            <div
              role="group"
              aria-label="Billing cycle"
              className="flex rounded-lg border border-line p-0.5"
            >
              {(['monthly', 'yearly'] as const).map((value) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={cycle === value ? 'default' : 'ghost'}
                  aria-pressed={cycle === value}
                  onClick={() => setCycle(value)}
                >
                  {value === 'monthly' ? 'Monthly' : 'Yearly'}
                </Button>
              ))}
            </div>
          </div>
          <ul aria-label="Plans" className="grid gap-3 md:grid-cols-3">
            {plans.map((plan) => {
              const available = plan.cycles.includes(cycle);
              const picked = plan.code === chosen?.planCode;
              const list = cycle === 'monthly' ? plan.monthlyPaise : plan.yearlyPaise;
              const special = specialPrice(plan.code, cycle, deal, offer);
              const per = cycle === 'monthly' ? 'a month' : 'a year';
              return (
                <li
                  key={plan.code}
                  aria-label={plan.name}
                  className={cn(
                    'flex flex-col gap-3 rounded-lg border p-4',
                    picked ? 'border-brand ring-2 ring-brand/25' : 'border-line',
                  )}
                >
                  <div>
                    {picked && (
                      <p className="text-xs font-semibold tracking-wide text-brand uppercase">
                        Your choice
                      </p>
                    )}
                    <h3 className="text-base font-semibold text-ink">{plan.name}</h3>
                    <p className="text-sm text-ink-muted">
                      <span className="text-xl font-semibold text-ink">
                        <Money paise={special?.pricePaise ?? list} />
                      </span>{' '}
                      {per} + GST
                    </p>
                    {special && (
                      <p className="text-sm font-medium text-brand">
                        {special.cycles === null ? (
                          <>
                            Instead of <Money paise={list} />
                          </>
                        ) : (
                          <>
                            {forCycles(special.cycles, cycle)}, then <Money paise={list} />, when
                            you set up autopay again
                          </>
                        )}
                      </p>
                    )}
                    <p className="text-sm text-ink-muted">
                      You pay <Money paise={withGst(special?.pricePaise ?? list)} /> {per} with 18%
                      GST
                    </p>
                  </div>
                  <ul className="flex flex-col gap-1 text-sm text-ink">
                    <li>
                      {plan.maxTables === null
                        ? 'Unlimited tables'
                        : `Up to ${plan.maxTables} tables`}
                    </li>
                    <li>
                      {plan.maxStaff === null
                        ? 'Unlimited staff logins'
                        : `Up to ${plan.maxStaff} staff logins`}
                    </li>
                    {FEATURE_KEYS.filter((key) => plan.features[key]).map((key) => (
                      <li key={key} className="flex items-center gap-1.5">
                        <Check aria-hidden className="size-4 text-status-served" />
                        {FEATURE_LABELS[key]}
                      </li>
                    ))}
                  </ul>
                  <Button
                    className="mt-auto"
                    size="touch"
                    disabled={!available || busy !== null || gated}
                    aria-describedby={gated ? 'billing-details-first' : undefined}
                    onClick={() => subscribe(plan)}
                  >
                    {available
                      ? busy === plan.code
                        ? 'Opening Razorpay…'
                        : `Subscribe to ${plan.name}`
                      : `Not available ${cycle}`}
                  </Button>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-ink-muted">
            Payments go through Razorpay by UPI Autopay or card, include 18% GST and renew
            automatically. You can cancel any time; it stops at the end of the paid period. A
            special price for some months stops after them, and we remind you to set up autopay
            again.
          </p>
        </>
      )}
    </div>
  );
}

/** An offer code: its prices show on the plan cards until it's removed. */
function OfferCode({
  offer,
  onChange,
}: {
  offer: OfferPreview | null;
  onChange: (offer: OfferPreview | null) => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (offer) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="text-sm text-ink">
          Offer <span className="font-semibold">{offer.code}</span> applied
          {offer.description && `: ${offer.description}`}.
        </p>
        <Button variant="outline" size="touch" onClick={() => onChange(null)}>
          Remove offer
        </Button>
      </div>
    );
  }
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const result = await previewOffer(code);
          if (!result.ok) setError(result.error);
          else if (result.data.prices.length === 0) {
            setError('That code isn’t for a plan you can pay for here.');
          } else {
            setError(null);
            onChange(result.data);
          }
        });
      }}
    >
      <label className="flex flex-col gap-1 text-sm text-ink">
        Offer code
        <Input
          value={code}
          onChange={(event) => setCode(event.target.value)}
          maxLength={20}
          autoComplete="off"
          className="h-11 w-40 uppercase md:h-9"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'offer-code-error' : undefined}
        />
      </label>
      <Button type="submit" variant="outline" size="touch" disabled={pending || !code.trim()}>
        {pending ? 'Checking…' : 'Apply'}
      </Button>
      {error && (
        <p id="offer-code-error" role="alert" className="w-full text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

export type CancelOptions = {
  /** Charged already, so it stops at the end of the paid cycle; otherwise now. */
  atCycleEnd: boolean;
  /** The last day of the trial or paid period still running. */
  until: string | null;
  running: 'trial' | 'paid';
};

function CancelAutopay({ atCycleEnd, until, running }: CancelOptions) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [reason, setReason] = useState<CancelReason | null>(null);
  const [detail, setDetail] = useState('');
  const ready = reason !== null && (reason !== 'other' || detail.trim() !== '');

  function confirm() {
    if (!reason) return;
    startTransition(async () => {
      const result = await cancelAutopay({ reason, detail });
      if (result.ok) {
        toast.success(
          atCycleEnd ? 'Autopay will stop at the end of the paid period' : 'Autopay cancelled',
        );
        setOpen(false);
      } else {
        toast.error(result.error);
      }
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="text-sm text-ink">Autopay is on.</p>
      <Button variant="outline" size="touch" onClick={() => setOpen(true)}>
        {atCycleEnd ? 'Cancel at period end' : 'Cancel autopay'}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel autopay?</AlertDialogTitle>
            <AlertDialogDescription>
              {atCycleEnd
                ? `Nothing more will be charged. Ordering stays on until ${until ?? 'the paid period ends'}.`
                : `Nothing will be charged.${until ? ` Your ${running === 'trial' ? 'free trial' : 'paid period'} still runs until ${until}.` : ''}`}{' '}
              This can&apos;t be undone, but you can subscribe again at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium text-ink">Why are you cancelling?</legend>
            {CANCEL_REASONS.map((value) => (
              <label key={value} className="flex min-h-9 items-center gap-2 text-sm text-ink">
                <input
                  type="radio"
                  name="cancel-reason"
                  className="size-4"
                  checked={reason === value}
                  onChange={() => setReason(value)}
                />
                {CANCEL_REASON_LABELS[value]}
              </label>
            ))}
            {reason === 'other' && (
              <label className="flex flex-col gap-1 text-sm text-ink">
                Tell us a little more
                <textarea
                  rows={2}
                  maxLength={300}
                  value={detail}
                  onChange={(event) => setDetail(event.target.value)}
                  className="rounded-lg border border-input bg-surface px-2.5 py-2 text-base text-ink outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm"
                />
              </label>
            )}
          </fieldset>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep autopay</AlertDialogCancel>
            <AlertDialogAction onClick={confirm} disabled={pending || !ready}>
              Cancel autopay
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
