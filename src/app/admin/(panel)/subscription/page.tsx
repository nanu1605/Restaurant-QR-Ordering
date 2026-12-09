import { cn } from 'cn';
import { Check, Minus } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { Money } from '@/components/shared/money';
import { PageHeader } from '@/components/shared/page-header';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { BillingDetailsCard } from '@/features/invoices/components/billing-details-card';
import { CreditNotesTable, PaymentInvoices } from '@/features/invoices/components/invoice-list';
import { drawnCopyIsFinal } from '@/features/invoices/pdf/snapshot';
import {
  getBillingDetails,
  getBillingDetailsPrefill,
  getRestaurantTaxDocuments,
} from '@/features/invoices/queries';
import { ownerDocumentHref } from '@/features/invoices/restaurant-documents';
import { SIGNING_OVERDUE_DAYS } from '@/features/invoices/signing';
import { FEATURE_KEYS, FEATURE_LABELS } from '@/features/plans/plan-features';
import { getPlanFeatures } from '@/features/plans/queries';
import { autopayStartAt, autopayState, cancelsAtCycleEnd } from '@/features/subscriptions/autopay';
import { withGst } from '@/features/subscriptions/gst';
import {
  AutopayPanel,
  type CancelOptions,
} from '@/features/subscriptions/components/autopay-panel';
import {
  getCheckoutPlans,
  getOwnerPrices,
  getOwnerSubscription,
  getPlanUsage,
  getSubscriptionPayments,
} from '@/features/subscriptions/queries';
import {
  formatDay,
  formatPaidPeriod,
  lastDay,
  PAYMENT_METHOD_LABELS,
  subscriptionSummary,
  type OwnerSubscription,
  type SubscriptionSummary,
} from '@/features/subscriptions/summary';
import { getRestaurantAccess } from '@/lib/auth/access';
import { requireMember } from '@/lib/auth/guards';
import { firstParam } from '@/lib/date-range';
import { razorpayConfig } from '@/lib/razorpay/razorpay';

export const metadata: Metadata = {
  title: 'Subscription',
};

// The Billing details section's heading (Section's id), where checkout's notice leads.
const BILLING_DETAILS_ID = 'section-billing-details';

const TONE_CLASSES: Record<SubscriptionSummary['tone'], string> = {
  ok: 'bg-status-served-fill text-status-served-foreground',
  warning: 'bg-status-preparing-fill text-status-preparing-foreground',
  blocked: 'bg-status-void-fill text-status-void-foreground',
};

export default async function SubscriptionPage({ searchParams }: PageProps<'/admin/subscription'>) {
  // Owner only (spec §13.3).
  const membership = await requireMember(['owner']);
  // Straight after the website's signup (docs/DECISIONS.md W-9).
  const params = await searchParams;
  const welcome = firstParam(params, 'welcome') === '1';
  const chosen = {
    planCode: firstParam(params, 'plan') ?? null,
    cycle: firstParam(params, 'cycle') === 'yearly' ? ('yearly' as const) : ('monthly' as const),
  };
  const restaurantId = membership.restaurant.id;
  const timezone = membership.restaurant.timezone;
  // Paying online needs Razorpay keys (docs/DECISIONS.md P8-1).
  const online = razorpayConfig() !== null;
  const [listed, payments, plan, usage, access, checkoutPlans, prices, billingDetails, documents] =
    await Promise.all([
      getOwnerSubscription(restaurantId),
      getSubscriptionPayments(restaurantId),
      getPlanFeatures(restaurantId),
      getPlanUsage(restaurantId),
      getRestaurantAccess(restaurantId),
      online ? getCheckoutPlans() : Promise.resolve([]),
      getOwnerPrices(restaurantId),
      getBillingDetails(restaurantId),
      getRestaurantTaxDocuments(restaurantId),
    ]);
  // Until they are saved, the form starts from the restaurant's profile (SA-105).
  const prefill = billingDetails ? null : await getBillingDetailsPrefill(restaurantId);
  const day = (value: string) => formatDay(value, timezone);
  // A deal's price instead of the list price (docs/DECISIONS.md SA-77+).
  const subscription = listed && {
    ...listed,
    dealPricePaise: prices.current_price_paise,
    dealCycle: prices.current_price_paise === null ? null : (prices.deal?.billing_cycle ?? null),
    nextPricePaise: prices.next_price_paise ?? listed.nextPricePaise,
  };
  const summary = subscriptionSummary({ subscription, access, timezone });
  const autopay = subscription ? autopayState(subscription) : 'off';
  const canSubscribe =
    online && subscription !== null && access.reason !== 'suspended' && autopay !== 'on';
  const cancel =
    online && subscription && autopay === 'on'
      ? cancelOptions(subscription.razorpayStatus, subscription, timezone)
      : null;

  const choose =
    (canSubscribe && checkoutPlans.length > 0) || cancel ? (
      <Section title={autopay === 'on' ? 'Autopay' : 'Choose a plan'}>
        <AutopayPanel
          plans={checkoutPlans}
          canSubscribe={canSubscribe}
          cancel={cancel}
          firstPayment={subscription ? firstPayment(subscription, timezone) : ''}
          chosen={chosen}
          deal={prices.deal}
          // Checkout needs them first: the invoice is made out to them (SA-105).
          billingDetailsHref={billingDetails ? null : `#${BILLING_DETAILS_ID}`}
        />
      </Section>
    ) : (
      <p className="text-sm text-ink-muted">
        {online
          ? 'To pay or change your plan, contact support.'
          : 'Paying online is coming soon. Until then, contact support to pay by bank transfer or UPI, or to change your plan.'}
      </p>
    );
  const offerAutopay = welcome && canSubscribe && checkoutPlans.length > 0;
  const billing = (
    <Section title="Billing details">
      <BillingDetailsCard
        audience="owner"
        restaurantId={restaurantId}
        details={billingDetails}
        prefill={prefill}
      />
    </Section>
  );
  // Straight after signup they come first, above the plans that need them, and stay there once
  // saved, so the plans don't jump away from under the owner (SA-105).
  const billingFirst = offerAutopay;
  const noInvoice = payments.some(
    (payment) => documents.payments[payment.id]?.missing === 'before_tax_invoices',
  );
  // A document listed here whose PDF is still being signed (SA-108); one signed with the signature
  // image is final as soon as it is drawn (SA-113).
  const waitingForSignature = [
    ...Object.values(documents.payments).flatMap((listed) => listed.invoices),
    ...documents.creditNotes,
  ].some((document) => !document.ready && !drawnCopyIsFinal(document.signingMode));

  return (
    <>
      <PageHeader title="Subscription" />

      {welcome && (
        <section
          aria-labelledby="welcome-title"
          className="flex flex-col items-start gap-2 rounded-lg border border-brand/30 bg-brand/5 p-4"
        >
          <h2 id="welcome-title" className="text-base font-semibold text-ink">
            Your restaurant is ready
          </h2>
          <p className="text-sm text-ink">
            Your free trial has started.{' '}
            {offerAutopay
              ? 'Set up autopay now so ordering keeps running after it: nothing is charged until the trial ends. Or skip this for now.'
              : 'Start with your menu and tables.'}
          </p>
          <Link
            href="/admin"
            className="inline-flex h-11 items-center text-sm font-semibold text-brand underline-offset-2 hover:underline"
          >
            {offerAutopay ? 'Skip for now and go to the dashboard' : 'Go to the dashboard'}
          </Link>
        </section>
      )}
      {billingFirst && billing}
      {offerAutopay && choose}

      <Section title="Your plan">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-2xl font-semibold text-ink">
            {subscription?.plan.name ?? 'No plan'}
          </span>
          <span
            data-testid="subscription-status"
            className={cn(
              'rounded-full px-2.5 py-0.5 text-sm font-medium',
              TONE_CLASSES[summary.tone],
            )}
          >
            {summary.label}
          </span>
          {summary.daysLeft !== null && summary.daysLeft > 0 && (
            <span className="text-sm text-ink-muted">
              <span className="text-lg font-semibold text-ink tabular-nums">
                {summary.daysLeft}
              </span>{' '}
              {summary.daysLeft === 1 ? 'day' : 'days'} left
            </span>
          )}
        </div>
        <p className="text-sm text-ink">{summary.text}</p>
        {subscription && (
          <Facts label="Subscription details" facts={details(subscription, timezone)} />
        )}
      </Section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title="Limits">
          <Facts
            label="Limits"
            facts={[
              ['Tables', limit(usage.tables, plan.maxTables)],
              ['Staff logins', limit(usage.staff, plan.maxStaff)],
            ]}
          />
          <p className="text-xs text-ink-muted">
            The owner&apos;s login and waiter profiles without a login don&apos;t count.
          </p>
        </Section>

        <Section title="Included features">
          <ul aria-label="Included features" className="flex flex-col gap-1.5 text-sm">
            {FEATURE_KEYS.map((key) => {
              const included = plan.features[key];
              const Icon = included ? Check : Minus;
              return (
                <li
                  key={key}
                  data-included={included}
                  className={cn(
                    'flex items-center gap-2',
                    included ? 'text-ink' : 'text-ink-muted',
                  )}
                >
                  <Icon
                    aria-hidden
                    className={cn('size-4', included ? 'text-status-served' : 'text-ink-muted')}
                  />
                  {FEATURE_LABELS[key]}
                  <span className="sr-only">{included ? '(included)' : '(not included)'}</span>
                </li>
              );
            })}
          </ul>
        </Section>
      </div>

      {!billingFirst && billing}

      <Section title="Payments">
        {payments.length === 0 ? (
          <p className="text-sm text-ink-muted">No payments yet.</p>
        ) : (
          <>
            {/* The invoice second: on a phone the table scrolls sideways, and its download, what
                an owner comes here for, stays in view. */}
            <Table label="Payments">
              <TableHeader>
                <TableRow>
                  <TableHead>Paid on</TableHead>
                  <TableHead>Invoice</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Method</TableHead>
                  <TableHead>Covers</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((payment) => (
                  <TableRow key={payment.id}>
                    <TableCell>{day(payment.paidAt)}</TableCell>
                    <TableCell>
                      <PaymentInvoices
                        documents={documents.payments[payment.id]}
                        href={(invoice) => ownerDocumentHref(invoice.id)}
                        pending="Being prepared"
                      />
                    </TableCell>
                    <TableCell>
                      <Money paise={payment.amountPaise} />
                    </TableCell>
                    <TableCell>
                      {PAYMENT_METHOD_LABELS[payment.manualMode ?? payment.source] ??
                        payment.source}
                    </TableCell>
                    <TableCell>
                      {formatPaidPeriod(payment.periodStart, payment.periodEnd, timezone)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="text-xs text-ink-muted">
              Download a tax invoice by its number. Razorpay’s payment receipt is not a tax invoice.
              {waitingForSignature &&
                ` A tax invoice or credit note marked Being signed is signed by MenuMesh, usually within ${SIGNING_OVERDUE_DAYS} days, then emailed to you and downloadable here.`}
              {noInvoice &&
                ' A payment with no invoice number was made before GST invoices began here: its invoice was sent to you separately.'}
            </p>
          </>
        )}
      </Section>

      {documents.creditNotes.length > 0 && (
        <Section title="Credit notes">
          <CreditNotesTable
            creditNotes={documents.creditNotes}
            href={(note) => ownerDocumentHref(note.id)}
            formatDay={day}
          />
        </Section>
      )}

      {!offerAutopay && choose}
    </>
  );
}

/** When the first payment of a new subscription is taken. */
function firstPayment(subscription: OwnerSubscription, timezone: string): string {
  const start = autopayStartAt(subscription, new Date());
  if (!start) return 'You pay for the first period now.';
  const what = subscription.status === 'trialing' ? 'your free trial' : 'your paid period';
  return `The first payment is on ${formatDay(start.toISOString(), timezone)}, when ${what} ends.`;
}

function cancelOptions(
  razorpayStatus: string | null,
  subscription: OwnerSubscription,
  timezone: string,
): CancelOptions {
  const atCycleEnd = cancelsAtCycleEnd(razorpayStatus);
  // A mandate that hasn't charged was set up during a trial or a paid period.
  if (!atCycleEnd && subscription.status === 'trialing') {
    return {
      atCycleEnd,
      running: 'trial',
      until: subscription.trialEndsAt ? formatDay(subscription.trialEndsAt, timezone) : null,
    };
  }
  return {
    atCycleEnd,
    running: 'paid',
    until: subscription.currentPeriodEnd ? lastDay(subscription.currentPeriodEnd, timezone) : null,
  };
}

/** "Starter, monthly: ₹470.82 a month with GST" while autopay waits for its first payment. */
function autopayFact(subscription: OwnerSubscription): [string, ReactNode] | null {
  const { nextPlanName, nextBillingCycle, nextPricePaise } = subscription;
  if (autopayState(subscription) !== 'on' || !nextPlanName || !nextBillingCycle) return null;
  const yearly = nextBillingCycle === 'yearly';
  return [
    'Autopay',
    <>
      {nextPlanName}, {yearly ? 'yearly' : 'monthly'}
      {nextPricePaise !== null && (
        <>
          : <Money paise={withGst(nextPricePaise)} /> {yearly ? 'a year' : 'a month'} with GST
        </>
      )}
    </>,
  ];
}

function details(subscription: OwnerSubscription, timezone: string): [string, ReactNode][] {
  const { plan } = subscription;
  const facts: [string, ReactNode][] = [];

  if (subscription.status === 'trialing') {
    facts.push([
      'Trial ends',
      subscription.trialEndsAt ? formatDay(subscription.trialEndsAt, timezone) : '—',
    ]);
    facts.push(
      autopayFact(subscription) ?? [
        'Price after the trial',
        subscription.dealPricePaise && subscription.dealCycle ? (
          <>
            <Money paise={subscription.dealPricePaise} />{' '}
            {subscription.dealCycle === 'yearly' ? 'a year' : 'a month'} + GST, the price MenuMesh
            set for you
          </>
        ) : (
          <>
            <Money paise={plan.priceMonthlyPaise} /> a month or{' '}
            <Money paise={plan.priceYearlyPaise} /> a year, plus GST
          </>
        ),
      ],
    );
    return facts;
  }

  const yearly = subscription.billingCycle === 'yearly';
  facts.push([
    'Price',
    <>
      <Money
        paise={
          subscription.dealPricePaise ?? (yearly ? plan.priceYearlyPaise : plan.priceMonthlyPaise)
        }
      />{' '}
      {yearly ? 'a year' : 'a month'} + GST
    </>,
  ]);
  facts.push([
    'Payment',
    subscription.source === 'razorpay'
      ? 'Automatic (Razorpay)'
      : subscription.source
        ? 'Paid through support'
        : '—',
  ]);
  facts.push([
    'Paid period',
    formatPaidPeriod(subscription.currentPeriodStart, subscription.currentPeriodEnd, timezone),
  ]);
  const autopay = autopayFact(subscription);
  if (autopay) facts.push(autopay);
  if (subscription.currentPeriodEnd && subscription.status === 'active') {
    facts.push(
      subscription.cancelAtPeriodEnd
        ? ['Ends after', lastDay(subscription.currentPeriodEnd, timezone)]
        : ['Next payment due', formatDay(subscription.currentPeriodEnd, timezone)],
    );
  }
  return facts;
}

function limit(used: number, max: number | null): string {
  return max === null ? `${used} (no limit)` : `${used} of ${max}`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `section-${title.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4"
    >
      <h2 id={id} className="text-base font-semibold text-ink">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Facts({ facts, label }: { facts: [string, ReactNode][]; label: string }) {
  return (
    <dl aria-label={label} className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
      {facts.map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-ink-muted">{term}</dt>
          <dd className="text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
