import { expect, test } from '@playwright/test';

import { adminClient, createTestRestaurant } from './helpers';
import { createPlatformAdmin, logInAsPlatformAdmin } from './platform-fixtures';

/**
 * Home (docs/SUPER_ADMIN_PLAN.md 12e; docs/DECISIONS.md SA-27 to SA-31): key
 * numbers, Needs attention and its snoozes, the alerts bell and the stream,
 * and the daily digest going out once.
 */

const MOCK = 'http://127.0.0.1:3190';
const HOUR = 3600 * 1000;

test('Home lists a failed payment, and a snooze puts it aside', async ({ page }) => {
  const restaurant = await createTestRestaurant({ prefix: 'home' });
  const db = adminClient();
  // Grace ends in five minutes: first in its group.
  await db
    .from('restaurant_subscriptions')
    .update({
      status: 'past_due',
      source: 'razorpay',
      razorpay_status: 'pending',
      billing_cycle: 'monthly',
      trial_ends_at: null,
      current_period_end: new Date(Date.now() - 24 * HOUR).toISOString(),
      grace_until: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    })
    .eq('restaurant_id', restaurant.restaurantId)
    .throwOnError();

  try {
    await logInAsPlatformAdmin(page, await createPlatformAdmin('home'));
    await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
    const numbers = page.getByRole('region', { name: 'Key numbers' });
    await expect(numbers.getByRole('link', { name: 'Collected today' })).toBeVisible();
    await numbers.getByRole('link', { name: 'This month' }).click();
    await expect(numbers.getByRole('link', { name: 'Collected this month' })).toBeVisible();
    await expect(page).toHaveURL(/period=month/);

    const failed = page.getByRole('region', { name: /^Payment failed \(\d+\)$/ });
    const row = failed.getByRole('listitem').filter({ hasText: restaurant.name });
    await expect(row).toContainText('₹1,060.82 with GST');
    await row.getByRole('button', { name: `Snooze ${restaurant.name}` }).click();
    await page.getByRole('menuitem', { name: 'For 1 day' }).click();
    await expect(page.getByText('Snoozed for 1 day')).toBeVisible();
    await expect(row).toHaveCount(0);

    // The charts load after the page, each with its numbers as a table. A fresh
    // database (CI) has no orders yet, so the chart is a note instead.
    const usage = page.getByRole('region', { name: 'GMV and orders, 30 days' });
    const chart = usage.getByRole('img', { name: /^GMV and orders for the 30 days/ });
    await expect(chart.or(usage.getByText('No orders in the last 30 days.'))).toBeVisible();
    if (await chart.isVisible()) {
      await usage.getByText('Show as a table').click();
      await expect(usage.getByRole('columnheader', { name: 'Orders' })).toBeVisible();
    }
  } finally {
    // Paid, so it leaves everyone else's Payment failed group.
    await db
      .from('restaurant_subscriptions')
      .update({
        status: 'active',
        source: 'manual',
        razorpay_status: null,
        grace_until: null,
        current_period_end: new Date(Date.now() + 60 * 24 * HOUR).toISOString(),
      })
      .eq('restaurant_id', restaurant.restaurantId)
      .throwOnError();
  }
});

test('a new payment raises an alert and shows in the activity', async ({ page }) => {
  const restaurant = await createTestRestaurant({ prefix: 'alert' });
  // The first look is quiet; it sets what counts as new. It can come before the
  // login helper returns, so the wait starts first.
  const firstLook = page.waitForResponse((response) => response.url().endsWith('/super/alerts'));
  await logInAsPlatformAdmin(page, await createPlatformAdmin('alerts'));
  await firstLook;

  await adminClient()
    .from('subscription_payments')
    .insert({
      restaurant_id: restaurant.restaurantId,
      source: 'manual',
      amount_paise: 118000,
      manual_mode: 'upi',
      period_start: new Date().toISOString(),
      period_end: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
      // The column's default reads a private function only the database's own functions may call.
      gst_bps: 1800,
    })
    .throwOnError();
  // Coming back to the tab looks again at once, instead of within the minute.
  const looked = page.waitForResponse((response) => response.url().endsWith('/super/alerts'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await looked;
  await expect(page.getByText('Payment received').first()).toBeVisible();
  await expect(page.getByText(`${restaurant.name}, ₹1,180`).first()).toBeVisible();

  const bell = page.getByRole('button', { name: /^Alerts, \d+ new$/ });
  await bell.click();
  await expect(
    page.getByRole('menuitem').filter({ hasText: restaurant.name }).first(),
  ).toContainText('Payment received');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Alerts', exact: true })).toBeVisible();

  await page.goto('/super?kind=payment#activity');
  const activity = page.getByRole('region', { name: 'Activity' });
  await expect(activity.getByRole('link', { name: 'Payments', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(
    activity.getByRole('listitem').filter({ hasText: restaurant.name }).first(),
  ).toContainText('₹1,000 + GST ₹180');
});

test('the daily digest goes out once a day', async ({ request }) => {
  const secret = { Authorization: 'Bearer e2e-cron-secret' };
  expect((await request.get('/api/cron/digest')).status()).toBe(401);
  // Locally the digest may have gone out in an earlier run today.
  const db = adminClient();
  await db.from('cron_runs').delete().eq('job', 'digest').throwOnError();
  test.skip(
    (await request.get('/api/cron/digest', { headers: secret })).status() === 401,
    'The running server has no CRON_SECRET for E2E (reuse of a dev server without the E2E env).',
  );
  await db.from('cron_runs').delete().eq('job', 'digest').throwOnError();
  const admin = await createPlatformAdmin('digest');

  const first = await request.get('/api/cron/digest', { headers: secret });
  expect(first.status()).toBe(200);
  const body = (await first.json()) as { digest: { day: string; sent?: number } };
  expect(body.digest.sent).toBeGreaterThan(0);
  const again = await request.get('/api/cron/digest', { headers: secret });
  expect(((await again.json()) as { digest: { skipped?: string } }).digest.skipped).toBe(
    'already sent',
  );

  const inbox = (await (
    await fetch(`${MOCK}/resend/inbox?to=${encodeURIComponent(admin.email)}`)
  ).json()) as {
    emails: { subject: string; text: string }[];
  };
  const digests = inbox.emails.filter((email) => email.subject.startsWith('MenuMesh on '));
  expect(digests).toHaveLength(1);
  expect(digests[0]!.text).toContain('Needs attention today');
  expect(digests[0]!.text).toMatch(/Home: http.*\/super/);
  const runs = await db.from('cron_runs').select('ok, detail').eq('job', 'digest').throwOnError();
  expect(runs.data).toHaveLength(2);
  expect(runs.data!.every((run) => run.ok)).toBe(true);
});

test('GST invoice work shows on Home for money, and an invoice to review leaves once corrected', async ({
  page,
}) => {
  // Paid by hand, straight into the table, by a restaurant with no billing details: its tax invoice
  // is issued with it, made out from its profile, and waits for the PC (the e2e database signs in
  // PC batches). Numbers are never asserted: the e2e database's series is shared.
  const restaurant = await createTestRestaurant({ prefix: 'home-gst', billingDetails: false });
  const db = adminClient();
  const { data: payment } = await db
    .from('subscription_payments')
    .insert({
      restaurant_id: restaurant.restaurantId,
      source: 'manual',
      manual_mode: 'upi',
      amount_paise: 106082,
      paid_at: new Date().toISOString(),
      gst_bps: 1800,
    })
    .select('id')
    .single()
    .throwOnError();
  const { data: invoice } = await db
    .from('tax_invoices')
    .select('number, needs_review')
    .eq('payment_id', payment!.id)
    .single()
    .throwOnError();
  expect(invoice!.needs_review).toBe(true);

  // Home lists the oldest 5 invoices to review, and the e2e database keeps other runs' leftovers:
  // those are snoozed for this member, so this test's own invoice is among the rows.
  const finance = await createPlatformAdmin('home-gst', 'finance');
  const { data: others } = await db
    .from('tax_invoices')
    .select('id')
    .eq('needs_review', true)
    .neq('payment_id', payment!.id)
    .order('issued_at')
    .throwOnError();
  if (others!.length > 0) {
    await db
      .from('platform_snoozes')
      .insert(
        others!.map((other) => ({
          admin_id: finance.userId,
          item_key: `invoice_review:${other.id}`,
          until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })),
      )
      .throwOnError();
  }
  await logInAsPlatformAdmin(page, finance);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();

  // A summary, with the page that lists them.
  const documents = page.getByRole('region', { name: /^GST invoices and credit notes \(\d+\)$/ });
  const toSign = documents
    .getByRole('listitem')
    .filter({ hasText: 'Invoices and credit notes to sign' });
  await expect(toSign).toContainText(/\d+ waiting/);
  await expect(
    toSign.getByRole('link', { name: 'Open To sign: invoices and credit notes to sign' }),
  ).toHaveAttribute('href', '/super/money/signing');

  // The invoice made out from the profile, with its restaurant and what to do.
  const review = page.getByRole('region', {
    name: /^Invoices made out without billing details \(\d+\)$/,
  });
  const row = review.getByRole('listitem').filter({ hasText: restaurant.name });
  await expect(row).toContainText(`Tax invoice ${invoice!.number}`);
  await expect(row).toContainText('Needs review (no billing details)');
  await row.getByRole('link', { name: `Open billing: ${restaurant.name}` }).click();
  await expect(page).toHaveURL(/\/billing#section-billing-details$/);

  // Its billing details, then Correct and reissue.
  const main = page.getByRole('main');
  const details = main.getByRole('region', { name: 'Billing details' });
  await details.getByRole('button', { name: 'Add billing details' }).click();
  const form = details.getByRole('form', { name: 'Billing details' });
  await form.getByLabel('Legal name').fill('Sample Kitchen Private Limited');
  await form.getByLabel('Address line 1').fill('12 MG Road');
  await form.getByLabel('City').fill('Indore');
  await form.getByLabel('State', { exact: true }).selectOption({ label: 'Madhya Pradesh (23)' });
  await form.getByLabel('PIN code').fill('452001');
  await form.getByRole('button', { name: 'Save billing details' }).click();
  await expect(details).toContainText('Madhya Pradesh (23)');
  const paid = main
    .getByRole('table', { name: 'Payments' })
    .getByRole('row')
    .filter({ hasText: invoice!.number });
  await paid.getByRole('button', { name: `Manage ${invoice!.number}` }).click();
  await page.getByRole('menuitem', { name: 'Correct and reissue…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Why').fill('Made out before the billing details came');
  await dialog.getByRole('button', { name: 'Correct and reissue' }).click();
  await expect(
    page.getByText(
      /^Credit note CN\/\d{4}-\d{2}\/\d{5} and invoice MM\/\d{4}-\d{2}\/\d{5} issued\.$/,
    ),
  ).toBeVisible();

  // Corrected, it is no longer to review.
  await page.goto('/super');
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: /^Invoices made out without billing details \(\d+\)$/ })
      .getByRole('listitem')
      .filter({ hasText: restaurant.name }),
  ).toHaveCount(0);

  // A summary is snoozed as it was seen: gone, unless what it says changes (another test's document
  // to sign brings it back with another count, which is what such a snooze is for).
  const summary = page
    .getByRole('region', { name: /^GST invoices and credit notes \(\d+\)$/ })
    .getByRole('listitem')
    .filter({ hasText: 'Invoices and credit notes to sign' });
  const seen = (await summary.locator('p').textContent())!;
  expect(seen).toMatch(/\d+ waiting/);
  await summary.getByRole('button', { name: 'Snooze Invoices and credit notes to sign' }).click();
  await page.getByRole('menuitem', { name: 'For 1 day' }).click();
  await expect(page.getByText('Snoozed for 1 day')).toBeVisible();
  await expect(summary.filter({ hasText: seen })).toHaveCount(0);
});

test('Sales sees no GST invoice work on Home', async ({ page }) => {
  await logInAsPlatformAdmin(page, await createPlatformAdmin('home-gst-sales', 'sales'));
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Needs attention/ })).toBeVisible();
  for (const name of [
    /^Razorpay money not recorded/,
    /^GST invoices and credit notes/,
    /^Invoices and credit notes not issued/,
    /^Invoices made out without billing details/,
  ]) {
    await expect(page.getByRole('region', { name })).toHaveCount(0);
  }
});
