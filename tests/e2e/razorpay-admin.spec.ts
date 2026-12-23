import { randomUUID } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { adminClient, createTestRestaurant } from './helpers';
import {
  createPlatformAdmin,
  hasRestaurantAction,
  logInAsPlatformAdmin,
  restaurantAction,
} from './platform-fixtures';
import {
  paymentLinkEvent,
  razorpayId,
  razorpayReady,
  sendWebhook,
  subscriptionEvent,
} from './razorpay-fixtures';

/**
 * MenuMesh's Razorpay tools and reminder emails (spec §13.4, §14.5–14.6,
 * docs/DECISIONS.md P8-11, P8-12), against the mock Razorpay and Resend in
 * tests/e2e/mock-apis.mjs.
 */

const MOCK = 'http://127.0.0.1:3190';
const RAZORPAY_AUTH = `Basic ${Buffer.from('rzp_test_e2e:e2e-razorpay-secret').toString('base64')}`;
const DAY = 24 * 60 * 60 * 1000;

test.beforeEach(async ({ request }) => {
  test.skip(
    !(await razorpayReady(request)),
    'The running server has no Razorpay test keys (reuse of a dev server without the E2E env).',
  );
});

type MockLink = { id: string; amount: number; notes: Record<string, string> };

async function linksFor(
  request: import('@playwright/test').APIRequestContext,
  restaurantId: string,
) {
  const response = await request.get(`${MOCK}/razorpay/v1/payment_links`, {
    headers: { Authorization: RAZORPAY_AUTH },
  });
  const { payment_links } = (await response.json()) as { payment_links: MockLink[] };
  return payment_links.filter((link) => link.notes.restaurant_id === restaurantId);
}

/**
 * Opens the Razorpay check's page that lists a payment flag: oldest first, 50 a page, and the e2e
 * database keeps other runs' open flags, so it needn't be on the first page. The newest are last.
 */
async function openFlagPage(page: Page, razorpayPaymentId: string) {
  const { count } = await adminClient()
    .from('razorpay_unrecorded_payments')
    .select('razorpay_payment_id', { count: 'exact', head: true })
    .is('resolved_at', null)
    .throwOnError();
  const flags = page.getByRole('main').getByRole('table', { name: 'Payments not recorded' });
  for (let n = Math.max(1, Math.ceil((count ?? 0) / 50)); n >= 1; n -= 1) {
    await page.goto(`/super/money/razorpay${n > 1 ? `?page=${n}` : ''}`);
    if ((await flags.getByRole('row').filter({ hasText: razorpayPaymentId }).count()) > 0) return;
  }
  throw new Error(`${razorpayPaymentId} is on no page of the Razorpay check`);
}

async function subscriptionRow(restaurantId: string) {
  const { data } = await adminClient()
    .from('restaurant_subscriptions')
    .select('status, source, razorpay_status, current_period_end')
    .eq('restaurant_id', restaurantId)
    .single()
    .throwOnError();
  return data!;
}

test('MenuMesh sends a subscription link and a setup fee link; a paid link extends access', async ({
  page,
  request,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-link' });
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-link'));
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);

  // Three months of Growth: the amount (with 18% GST) and description follow the months.
  await restaurantAction(page, 'Send payment link');
  const dialog = page.getByRole('dialog', { name: 'Send payment link' });
  await dialog.getByLabel('Months').fill('3');
  await expect(dialog.getByLabel('Amount (₹)')).toHaveValue('3182.46');
  await expect(dialog.getByLabel('Description')).toHaveValue('MenuMesh Growth, 3 months, with GST');
  await dialog.getByRole('button', { name: 'Send link' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Payment link' })).toHaveValue(
    /^https:\/\/rzp\.io\/l\/plink_E2E/,
  );
  // The test restaurant has no email or phone: nobody was sent the link.
  await expect(dialog).toContainText('copy the link and send it yourself');
  await dialog.getByRole('button', { name: 'Done' }).click();

  const [link] = await linksFor(request, restaurant.restaurantId);
  expect(link).toMatchObject({
    amount: 318246,
    notes: { restaurant_id: restaurant.restaurantId, purpose: 'subscription', months: '3' },
  });

  // The setup fee comes from the platform setting and has no months.
  await restaurantAction(page, 'Send payment link');
  await dialog.getByLabel('For').selectOption('setup_fee');
  await expect(dialog.getByLabel('Months')).toHaveCount(0);
  // ₹999 less the ₹500 discount, plus GST.
  await expect(dialog.getByLabel('Amount (₹)')).toHaveValue('588.82');
  await dialog.getByRole('button', { name: 'Send link' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Payment link' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  const links = await linksFor(request, restaurant.restaurantId);
  expect(links[1]).toMatchObject({
    amount: 58882,
    notes: { restaurant_id: restaurant.restaurantId, purpose: 'setup_fee' },
  });
  expect(links[1]!.notes).not.toHaveProperty('months');

  // The restaurant pays the subscription link.
  const paid = await sendWebhook(
    request,
    paymentLinkEvent(link!.notes, { id: razorpayId('pay'), amount: 318246 }, link!.id),
  );
  expect(await paid.json()).toMatchObject({ ok: true, result: 'applied' });
  await page.reload();
  const payments = page.getByRole('table', { name: 'Payments' });
  await expect(payments).toContainText('Payment link');
  await expect(payments).toContainText('₹3,182.46');
  // The Billing tab lists both links, the subscription one paid.
  const sent = page.getByRole('region', { name: 'Payment links sent' });
  await expect(sent.getByRole('listitem')).toHaveCount(2);
  await expect(sent.getByRole('listitem').filter({ hasText: '3 months' })).toContainText('Paid');
  const row = await subscriptionRow(restaurant.restaurantId);
  expect(row).toMatchObject({ status: 'active', source: 'manual' });
  expect(Date.parse(row.current_period_end!)).toBeGreaterThan(Date.now() + 90 * DAY);

  const { count } = await adminClient()
    .from('audit_logs')
    .select('id', { count: 'exact', head: true })
    .eq('restaurant_id', restaurant.restaurantId)
    .eq('action', 'subscription.payment_link_sent');
  expect(count).toBe(2);
});

test('MenuMesh syncs autopay, refuses a second way to pay for it, and cancels it', async ({
  page,
  request,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-sync' });
  // The owner started checkout: a subscription Razorpay knows about.
  const created = await request.post(`${MOCK}/razorpay/v1/subscriptions`, {
    headers: { Authorization: RAZORPAY_AUTH },
    data: {
      plan_id: 'plan_E2EGrowthMonth',
      total_count: 120,
      notes: {
        restaurant_id: restaurant.restaurantId,
        plan_code: 'growth',
        billing_cycle: 'monthly',
      },
    },
  });
  const entity = await created.json();
  const { error } = await adminClient().rpc('razorpay_save_subscription', {
    p_restaurant_id: restaurant.restaurantId,
    p_entity: entity,
  });
  expect(error).toBeNull();

  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-sync'));
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
  expect(await hasRestaurantAction(page, 'Cancel autopay')).toBe(false);
  await restaurantAction(page, 'Sync with Razorpay');
  await expect(page.getByText('Saved what Razorpay says')).toBeVisible();
  await expect(page.getByText('On (first payment for Growth, monthly)')).toBeVisible();

  await restaurantAction(page, 'Send payment link');
  const dialog = page.getByRole('dialog', { name: 'Send payment link' });
  await dialog.getByRole('button', { name: 'Send link' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Autopay is on');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // Set up during the trial, so it is cancelled at once and the trial carries on.
  await restaurantAction(page, 'Cancel autopay');
  const confirm = page.getByRole('alertdialog', { name: /Cancel autopay for/ });
  await confirm.getByRole('button', { name: 'Cancel autopay' }).click();
  await expect(page.getByText('Autopay cancelled')).toBeVisible();
  expect(await subscriptionRow(restaurant.restaurantId)).toMatchObject({
    status: 'trialing',
    razorpay_status: 'cancelled',
  });
});

test('a webhook that failed can be reprocessed from the webhooks page', async ({
  page,
  request,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-hook' });
  const subscriptionId = razorpayId('sub');
  const eventId = razorpayId('evt');
  // The charge names a restaurant that isn't there: it fails and is kept.
  const charged = subscriptionEvent(
    'charged',
    {
      id: subscriptionId,
      status: 'active',
      restaurantId: randomUUID(),
      period: { start: new Date(), end: new Date(Date.now() + 30 * DAY) },
    },
    { id: razorpayId('pay'), amount: 89900 },
  );
  expect(await (await sendWebhook(request, charged, { eventId })).json()).toMatchObject({
    result: 'failed',
  });
  const { error } = await adminClient().rpc('razorpay_save_subscription', {
    p_restaurant_id: restaurant.restaurantId,
    p_entity: {
      id: subscriptionId,
      status: 'created',
      notes: {
        restaurant_id: restaurant.restaurantId,
        plan_code: 'growth',
        billing_cycle: 'monthly',
      },
    },
  });
  expect(error).toBeNull();

  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-hook'));
  await page.goto('/super');
  await page.getByRole('link', { name: 'Webhooks' }).click();
  await expect(page.getByRole('heading', { name: 'Webhooks', level: 1 })).toBeVisible();
  const filter = page.getByRole('navigation', { name: 'Webhook filter' });
  await filter.getByRole('link', { name: 'Failed' }).click();
  await expect(page).toHaveURL(/status=failed/);
  const row = page.locator(`tr[data-event-id="${eventId}"]`);
  await expect(row).toContainText('RESTAURANT_NOT_FOUND');
  await row.getByRole('button', { name: 'Reprocess' }).click();
  await expect(page.getByText('Reprocessed: applied')).toBeVisible();
  await filter.getByRole('link', { name: 'All' }).click();
  await expect(page.locator(`tr[data-event-id="${eventId}"]`)).toContainText('Processed');
  expect(await subscriptionRow(restaurant.restaurantId)).toMatchObject({
    status: 'active',
    source: 'razorpay',
  });
});

// A link made in the Razorpay Dashboard, or a link or subscription of another product on the
// account, names no restaurant in its notes: its payment is ignored, never a failed webhook
// (docs/DECISIONS.md SA-114, SA-120).
for (const [what, paidEvent] of [
  ['link', (payment: { id: string; amount: number }) => paymentLinkEvent({}, payment)],
  [
    'subscription',
    (payment: { id: string; amount: number }) =>
      subscriptionEvent('charged', { id: razorpayId('sub'), status: 'active' }, payment),
  ],
] as const) {
  test(`a paid ${what} that names no restaurant is ignored, not failed`, async ({ request }) => {
    const eventId = razorpayId('evt');
    const paymentId = razorpayId('pay');
    const paid = await sendWebhook(request, paidEvent({ id: paymentId, amount: 100 }), { eventId });
    expect(await paid.json()).toMatchObject({ ok: true, result: 'ignored' });
    const db = adminClient();
    const { data: event } = await db
      .from('webhook_events')
      .select('processed_at, processing_error')
      .eq('event_id', eventId)
      .single()
      .throwOnError();
    expect(event!.processing_error).toBeNull();
    expect(event!.processed_at).not.toBeNull();
    const { count } = await db
      .from('subscription_payments')
      .select('id', { count: 'exact', head: true })
      .eq('razorpay_payment_id', paymentId)
      .throwOnError();
    expect(count).toBe(0);
  });
}

test('the daily cron emails a trial reminder once', async ({ request }) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-mail' });
  const email = `${restaurant.slug}@example.test`;
  const db = adminClient();
  await db.from('restaurants').update({ email }).eq('id', restaurant.restaurantId).throwOnError();
  await db
    .from('restaurant_subscriptions')
    .update({ trial_ends_at: new Date(Date.now() + 2 * DAY).toISOString() })
    .eq('restaurant_id', restaurant.restaurantId)
    .throwOnError();

  const cron = { headers: { Authorization: 'Bearer e2e-cron-secret' } };
  // Run twice (another test may run it at the same time too): one email.
  expect((await request.get('/api/cron/daily', cron)).status()).toBe(200);
  expect((await request.get('/api/cron/daily', cron)).status()).toBe(200);

  const inbox = await request.get(`${MOCK}/resend/inbox?to=${encodeURIComponent(email)}`);
  const { emails } = (await inbox.json()) as {
    emails: { subject: string; text: string; from: string }[];
  };
  expect(emails).toHaveLength(1);
  expect(emails[0]).toMatchObject({
    from: 'MenuMesh <billing@menumesh.test>',
    subject: expect.stringMatching(/^Your MenuMesh free trial ends on /),
  });
  expect(emails[0]!.text).toContain('/admin/subscription');
  const { count } = await db
    .from('subscription_reminders')
    .select('id', { count: 'exact', head: true })
    .eq('restaurant_id', restaurant.restaurantId);
  expect(count).toBe(1);
});

// The Razorpay check (docs/DECISIONS.md SA-111): a payment link paid with no webhook, flagged as the
// nightly check flags it, recorded from the page with its tax invoice; its refund, made with no
// webhook, recorded by its ID with its credit note; and a flag nothing will fix, dismissed with a
// reason. Numbers are never asserted.
test('the Razorpay check records a payment and its refund the webhook missed, and dismisses a flag', async ({
  page,
  request,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-rzp-check' });
  const db = adminClient();
  const headers = { Authorization: RAZORPAY_AUTH };

  // A month's link, paid in Razorpay; its webhook never came.
  const made = await request.post(`${MOCK}/razorpay/v1/payment_links`, {
    headers,
    data: {
      amount: 106082,
      description: 'MenuMesh Growth, 1 month, with GST',
      notes: { restaurant_id: restaurant.restaurantId, purpose: 'subscription', months: '1' },
    },
  });
  const link = (await made.json()) as { id: string };
  const paid = await request.post(`${MOCK}/razorpay/v1/__e2e/pay_link`, {
    headers,
    data: { payment_link_id: link.id },
  });
  const { payment } = (await paid.json()) as { payment: { id: string; created_at: number } };
  // The nightly check flags it, and a payment nothing will fix.
  const stray = razorpayId('pay');
  await db
    .rpc('razorpay_flag_unrecorded', {
      p_found: [
        {
          razorpay_payment_id: payment.id,
          kind: 'payment_link',
          restaurant_id: restaurant.restaurantId,
          razorpay_payment_link_id: link.id,
          amount_paise: 106082,
          paid_at: payment.created_at,
        },
        {
          razorpay_payment_id: stray,
          kind: 'payment_link',
          restaurant_id: restaurant.restaurantId,
          razorpay_payment_link_id: razorpayId('plink'),
          amount_paise: 58882,
          paid_at: payment.created_at,
        },
      ],
    })
    .throwOnError();

  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-rzp-check', 'finance'));
  await page
    .getByRole('navigation', { name: 'Platform sections' })
    .getByRole('link', { name: 'Razorpay check' })
    .click();
  await expect(page).toHaveURL(/\/super\/money\/razorpay$/);
  const main = page.getByRole('main');
  const flags = main.getByRole('table', { name: 'Payments not recorded' });
  await openFlagPage(page, payment.id);
  const row = flags.getByRole('row').filter({ hasText: payment.id });
  await expect(row).toContainText(restaurant.name);
  await expect(row).toContainText('₹1,060.82');
  await expect(row).toContainText('Payment link');

  // Recorded from Razorpay, asked first: its tax invoice is issued with it.
  await row.getByRole('button', { name: `Record from Razorpay: ${payment.id}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Record a payment from Razorpay' });
  await expect(dialog).toContainText('Its tax invoice is issued as it is recorded');
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  const recorded = dialog.getByRole('status');
  await expect(recorded).toContainText('Recorded ₹1,060.82');
  await expect(recorded).toContainText(/Tax invoice MM\/\d{4}-\d{2}\/\d{5} issued\./);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(flags.getByRole('row').filter({ hasText: payment.id })).toHaveCount(0);
  const { data: recordedPayment } = await db
    .from('subscription_payments')
    .select('id, source')
    .eq('razorpay_payment_id', payment.id)
    .single()
    .throwOnError();
  expect(recordedPayment!.source).toBe('payment_link');

  // Rs 300 of it refunded in Razorpay with no webhook: recorded by its ID, with its credit note.
  const refunded = await request.post(`${MOCK}/razorpay/v1/__e2e/refund`, {
    headers,
    data: { payment_id: payment.id, amount: 30000 },
  });
  const { refund } = (await refunded.json()) as { refund: { id: string } };
  const byId = main.getByRole('form', { name: 'Record a Razorpay refund by its ID' });
  await byId.getByLabel('Razorpay refund ID').fill(refund.id);
  await byId.getByRole('button', { name: 'Record refund' }).click();
  await expect(byId.getByRole('status')).toContainText(
    /^Recorded the refund of ₹300\.00, made .+\. Credit note CN\/\d{4}-\d{2}\/\d{5} issued\./,
  );
  // Recorded once: the same ID again is refused on the ID, in words.
  await byId.getByLabel('Razorpay refund ID').fill(refund.id);
  await byId.getByRole('button', { name: 'Record refund' }).click();
  await expect(byId).toContainText('This refund is recorded already. Refresh the page to see it.');
  const { data: refundRow } = await db
    .from('subscription_refunds')
    .select('payment_id, amount_paise')
    .eq('razorpay_refund_id', refund.id)
    .single()
    .throwOnError();
  expect(refundRow).toEqual({ payment_id: recordedPayment!.id, amount_paise: 30000 });

  // The flag nothing will fix: dismissed with a reason, asked first.
  await openFlagPage(page, stray);
  const strayRow = flags.getByRole('row').filter({ hasText: stray });
  await strayRow.getByRole('button', { name: `Dismiss ${stray}` }).click();
  const dismiss = page.getByRole('dialog', { name: 'Dismiss: Payment not recorded' });
  await expect(dismiss).toContainText('This can’t be undone');
  await dismiss.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismiss).toContainText('Say why: the team reads this later.');
  await dismiss.getByLabel('Why').fill('Paid again by bank transfer, recorded by hand');
  await dismiss.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismiss).toBeHidden();
  await expect(flags.getByRole('row').filter({ hasText: stray })).toHaveCount(0);
  const { data: flag } = await db
    .from('razorpay_unrecorded_payments')
    .select('dismiss_reason, resolved_at')
    .eq('razorpay_payment_id', stray)
    .single()
    .throwOnError();
  expect(flag!.dismiss_reason).toBe('Paid again by bank transfer, recorded by hand');
  expect(flag!.resolved_at).not.toBeNull();
});

test('Sales has no Razorpay check', async ({ page }) => {
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-rzp-sales', 'sales'));
  await expect(
    page
      .getByRole('navigation', { name: 'Platform sections' })
      .getByRole('link', { name: 'Razorpay check' }),
  ).toHaveCount(0);
  await page.goto('/super/money/razorpay');
  await expect(page).toHaveURL(/\/super\?denied=1$/);
});
