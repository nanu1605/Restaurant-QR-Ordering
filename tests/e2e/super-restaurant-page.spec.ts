import { expect, test } from '@playwright/test';

import { adminClient, createTestRestaurant } from './helpers';
import {
  createPlatformAdmin,
  logInAsPlatformAdmin,
  restaurantAction,
  restaurantTab,
} from './platform-fixtures';

// A restaurant's page (docs/SUPER_ADMIN_PLAN.md 13a; DECISIONS SA-33 to SA-40):
// the header, tabs, notes, tags, the account manager and the timeline.

test('the team notes, tags and looks after a restaurant, and its timeline shows it all', async ({
  page,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-page' });
  const admin = await createPlatformAdmin('e2e-page');
  const tagName = `E2E ${restaurant.slug.slice(-8)}`;
  // A reminder the daily cron emailed, for the timeline.
  await adminClient()
    .from('subscription_reminders')
    .insert({
      restaurant_id: restaurant.restaurantId,
      kind: 'trial_ends_3d',
      due_key: new Date().toISOString().slice(0, 10),
    })
    .throwOnError();

  await logInAsPlatformAdmin(page, admin);
  await page.goto(`/super/restaurants/${restaurant.restaurantId}`);
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('heading', { name: restaurant.name, level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 }).locator('..')).toContainText('Trial');
  await expect(main.getByText('Trial till')).toBeVisible();
  const tabs = page.getByRole('navigation', { name: 'Restaurant sections' });
  await expect(tabs.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  // A note from Actions shows on the Overview.
  await restaurantAction(page, 'Add note');
  await dialog.getByLabel('Note').fill('Prefers calls after 4 pm');
  await dialog.getByRole('button', { name: 'Save note' }).click();
  await expect(dialog).toBeHidden();
  const notes = main.getByRole('region', { name: 'Notes' });
  await expect(notes).toContainText('Prefers calls after 4 pm');
  await expect(notes).toContainText(admin.email);

  // A new tag, ticked and saved, is on the header.
  await main.getByRole('button', { name: 'Add tags' }).click();
  await dialog.getByLabel('Name').fill(tagName);
  await dialog.getByRole('radio', { name: 'Teal' }).check();
  await dialog.getByRole('button', { name: 'Add tag' }).click();
  await expect(dialog.getByRole('checkbox', { name: tagName })).toBeChecked();
  await dialog.getByRole('button', { name: 'Save tags' }).click();
  await expect(dialog).toBeHidden();
  await expect(main.getByRole('list', { name: 'Tags' })).toContainText(tagName);

  // This admin looks after it.
  await main.getByRole('button', { name: /^Account manager: none/ }).click();
  await page.getByRole('menuitemradio', { name: admin.email }).click();
  await expect(main.getByRole('button', { name: `Account manager: ${admin.email}` })).toBeVisible();

  // Team actions and a payment, for the timeline.
  await restaurantAction(page, 'Extend trial');
  await dialog.getByLabel('Days to add').fill('5');
  await dialog.getByRole('button', { name: 'Extend trial' }).click();
  await expect(dialog).toBeHidden();
  await restaurantAction(page, 'Record payment');
  await dialog.getByLabel('Amount received, with GST (₹)').fill('399');
  await dialog.getByLabel('Paid by').selectOption({ label: 'UPI' });
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();

  // Notes: pinned, then edited while it may be.
  await restaurantTab(page, 'Notes');
  const note = main.getByRole('region', { name: 'Notes' }).getByRole('listitem').first();
  await note.getByRole('button', { name: 'Pin' }).click();
  await expect(note).toContainText('Pinned');
  await note.getByRole('button', { name: 'Edit' }).click();
  await note.getByLabel('Edit note').fill('Prefers calls after 5 pm');
  await note.getByRole('button', { name: 'Save' }).click();
  await expect(note).toContainText('Prefers calls after 5 pm');
  await expect(note).toContainText('(edited)');

  // The timeline merges every kind, newest first, and filters by one.
  await restaurantTab(page, 'Activity');
  const timeline = main.getByRole('region', { name: 'Timeline' });
  for (const title of [
    'Pinned note',
    'Payment received',
    'Trial extended',
    'Reminder emailed',
    'Onboarded by the team',
  ]) {
    await expect(timeline.getByText(title, { exact: true })).toBeVisible();
  }
  await expect(timeline.getByText('Tags changed', { exact: true })).toBeVisible();
  await expect(timeline.getByText('Account manager changed', { exact: true })).toBeVisible();
  // No restaurant name on each item: they are all this one's.
  await expect(timeline.getByRole('listitem').first()).not.toContainText(restaurant.name);
  await timeline
    .getByRole('navigation', { name: 'Activity kinds' })
    .getByRole('link', { name: 'Notes' })
    .click();
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline.getByRole('listitem')).toContainText('Prefers calls after 5 pm');

  // Billing has the payment with its GST, Documents the profile.
  await restaurantTab(page, 'Billing');
  const payments = main.getByRole('table', { name: 'Payments' });
  await expect(payments).toContainText('₹338.14');
  await expect(payments).toContainText('₹60.86');
  await expect(payments).toContainText('₹399.00');
  await expect(main.getByRole('region', { name: 'Plan and subscription history' })).toContainText(
    'Trial extended by 5 days',
  );
  await restaurantTab(page, 'Documents');
  await expect(main.getByRole('region', { name: 'Profile' })).toBeVisible();

  // On the list: My restaurants, and the tag as a filter and a column.
  await page.goto('/super/restaurants');
  await page
    .getByRole('navigation', { name: 'Views' })
    .getByRole('link', { name: 'My restaurants' })
    .click();
  await expect(page.getByRole('row').filter({ hasText: restaurant.name })).toBeVisible();
  const { data: tag } = await adminClient()
    .from('platform_tags')
    .select('id')
    .eq('name', tagName)
    .single()
    .throwOnError();
  await page.goto(`/super/restaurants?tag=${tag!.id}`);
  const rows = page.getByRole('table', { name: 'Restaurants' }).getByRole('row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1).locator('[data-col="tags"]')).toContainText(tagName);

  await adminClient().from('platform_tags').delete().eq('id', tag!.id).throwOnError();
});

// GST invoices on a restaurant's Billing tab (docs/DECISIONS.md SA-101, SA-105, SA-107, SA-110):
// billing details first, a payment recorded by hand and its invoice, a refund and a credit for an
// invoice issued in error. Numbers are never asserted: the e2e database's series is shared.
test('the team adds billing details, records a payment and credits its invoice', async ({
  page,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-gst', billingDetails: false });
  const admin = await createPlatformAdmin('e2e-gst');
  await logInAsPlatformAdmin(page, admin);
  await page.goto(`/super/restaurants/${restaurant.restaurantId}`);
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');

  // No billing details: the payment's form gives way to them, on the Billing tab.
  await restaurantAction(page, 'Record payment');
  await expect(dialog).toContainText('Add the restaurant’s billing details first');
  await dialog.getByRole('link', { name: 'Add billing details' }).click();
  await expect(page).toHaveURL(/\/billing#section-billing-details$/);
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
  await expect(details).toContainText('Last changed');

  // Recorded by hand, received today: its invoice is issued with it and waits to be signed.
  await restaurantAction(page, 'Record payment');
  await dialog.getByLabel('For').selectOption({ label: 'Setup fee' });
  await dialog.getByLabel('Amount received, with GST (₹)').fill('588.82');
  await dialog.getByLabel('Paid by').selectOption({ label: 'Bank transfer' });
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();
  const payments = main.getByRole('table', { name: 'Payments' });
  const row = payments.getByRole('row').filter({ hasText: '₹588.82' });
  await expect(row).toContainText(/MM\/\d{4}-\d{2}\/\d{5}/);
  await expect(row).toContainText('Being signed');
  await expect(row).toContainText('Email: goes once the restaurant’s copy is ready');

  // The team downloads the unsigned copy, drawn on first use.
  const manage = row.getByRole('button', { name: /^Manage MM\// });
  await manage.click();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Download unsigned copy' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^MM-\d{4}-\d{2}-\d{5}-unsigned\.pdf$/);

  // A refund given back by bank transfer: its credit note, previewed, then issued.
  await manage.click();
  await page.getByRole('menuitem', { name: 'Record refund…' }).click();
  await dialog.getByLabel('Amount refunded, with GST (₹)').fill('300');
  await expect(dialog.getByLabel('The refund’s credit note')).toContainText('₹254.24');
  await expect(dialog.getByLabel('The refund’s credit note')).toContainText('₹22.88');
  await dialog.getByLabel('Why').fill('Paid for one standee too many, UTR 4455');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog).toContainText('This can’t be undone.');
  await dialog.getByRole('button', { name: 'Record refund' }).click();
  await expect(
    page.getByText(/^Refund recorded\. Credit note CN\/\d{4}-\d{2}\/\d{5} issued\.$/),
  ).toBeVisible();
  await expect(row).toContainText('Partly credited');
  const notes = main.getByRole('table', { name: 'Credit notes' });
  await expect(notes).toContainText('Refund of the payment');
  await expect(notes).toContainText('₹300.00');

  // The rest is credited as issued in error.
  await manage.click();
  await page.getByRole('menuitem', { name: 'Credit in error…' }).click();
  await expect(dialog.getByLabel('The credit note')).toContainText('₹288.82');
  await dialog.getByLabel('Why').fill('Recorded against the wrong restaurant');
  await dialog.getByRole('button', { name: 'Credit in error' }).click();
  await expect(page.getByText(/^Credit note CN\/\d{4}-\d{2}\/\d{5} issued\.$/)).toBeVisible();
  await expect(row).not.toContainText('Partly credited');
  await expect(row).toContainText('Credited');
  await expect(notes.getByRole('row')).toHaveCount(3);
  await expect(notes).toContainText('Invoice issued in error');

  const { data: refunds } = await adminClient()
    .from('subscription_refunds')
    .select('amount_paise, manual_mode, source')
    .eq('restaurant_id', restaurant.restaurantId)
    .throwOnError();
  expect(refunds).toEqual([
    { amount_paise: 30000, manual_mode: 'bank_transfer', source: 'manual' },
  ]);
});

test('the team corrects an invoice and issues it again to new billing details', async ({
  page,
}) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-gst-fix' });
  const admin = await createPlatformAdmin('e2e-gst-fix');
  await logInAsPlatformAdmin(page, admin);
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');

  await restaurantAction(page, 'Record payment');
  await dialog.getByLabel('Amount received, with GST (₹)').fill('1060.82');
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();
  const row = main.getByRole('table', { name: 'Payments' }).getByRole('row').filter({
    hasText: '₹1,060.82',
  });
  const first = (await row
    .getByText(/^MM\/\d{4}-\d{2}\/\d{5}$/)
    .first()
    .textContent())!;

  // The restaurant gave its GSTIN after the invoice: a credit note and a new invoice.
  const details = main.getByRole('region', { name: 'Billing details' });
  await details.getByRole('button', { name: 'Edit billing details' }).click();
  await details.getByLabel('GSTIN (optional)').fill('23aabcs1234k1zo');
  await expect(details.getByLabel('State', { exact: true })).toBeDisabled();
  await details.getByRole('button', { name: 'Save billing details' }).click();
  await expect(details).toContainText('23AABCS1234K1ZO');

  await row.getByRole('button', { name: `Manage ${first}` }).click();
  await page.getByRole('menuitem', { name: 'Correct and reissue…' }).click();
  await expect(dialog).toContainText('The new invoice is made out to:');
  await expect(dialog).toContainText('GSTIN 23AABCS1234K1ZO');
  await dialog.getByRole('button', { name: 'Correct and reissue' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await dialog.getByLabel('Why').fill('GSTIN given after the invoice');
  await dialog.getByRole('button', { name: 'Correct and reissue' }).click();
  await expect(
    page.getByText(
      /^Credit note CN\/\d{4}-\d{2}\/\d{5} and invoice MM\/\d{4}-\d{2}\/\d{5} issued\.$/,
    ),
  ).toBeVisible();
  await expect(row).toContainText(
    new RegExp(`${first.replaceAll('/', '\\/')}.*Credited.*Replaced by MM\\/`),
  );
  // The old invoice keeps only its downloads.
  await row.getByRole('button', { name: `Manage ${first}` }).click();
  await expect(page.getByRole('menuitem', { name: /Correct and reissue/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const { data } = await adminClient()
    .from('tax_invoices')
    .select('number, recipient_gstin, replaces_invoice_id')
    .eq('restaurant_id', restaurant.restaurantId)
    .order('issued_at')
    .throwOnError();
  expect(data).toHaveLength(2);
  expect(data![0]).toMatchObject({
    number: first,
    recipient_gstin: null,
    replaces_invoice_id: null,
  });
  expect(data![1]).toMatchObject({ recipient_gstin: '23AABCS1234K1ZO' });
  expect(data![1]!.replaces_invoice_id).not.toBeNull();
});

test('money received before GST invoices began is recorded as invoiced by hand', async ({
  page,
}) => {
  const { data: settings } = await adminClient()
    .from('platform_settings')
    .select('tax_invoices_from')
    .eq('id', 1)
    .single()
    .throwOnError();
  const india = (at: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);
  const firstDay = india(new Date(settings!.tax_invoices_from));
  const before = india(new Date(Date.parse(`${firstDay}T12:00:00+05:30`) - 24 * 60 * 60 * 1000));
  const yearAgo = india(new Date(Date.now() - 364 * 24 * 60 * 60 * 1000));
  test.skip(before < yearAgo, 'GST invoices began more than a year ago on this database');

  const restaurant = await createTestRestaurant({ prefix: 'e2e-mmh' });
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-mmh'));
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
  const dialog = page.getByRole('dialog');

  await restaurantAction(page, 'Record payment');
  await dialog.getByLabel('Amount received, with GST (₹)').fill('588.82');
  await dialog.getByLabel('For').selectOption({ label: 'Setup fee' });
  await dialog.getByLabel('Received on').fill(before);
  const byHand = dialog.getByRole('checkbox', { name: 'Invoiced by hand (MMH series)' });
  await expect(byHand).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toContainText('was invoiced by hand (the MMH series)');
  await byHand.click();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();
  const row = page
    .getByRole('main')
    .getByRole('table', { name: 'Payments' })
    .getByRole('row')
    .filter({ hasText: '₹588.82' });
  await expect(row).toContainText('None: paid before GST invoices began (invoiced by hand)');

  const { data } = await adminClient()
    .from('subscription_payments')
    .select('before_tax_invoices, paid_at')
    .eq('restaurant_id', restaurant.restaurantId)
    .single()
    .throwOnError();
  expect(data!.before_tax_invoices).toBe(true);
  expect(india(new Date(data!.paid_at!))).toBe(before);
});

test('team members who don’t see money see none of a restaurant’s invoicing', async ({ page }) => {
  const restaurant = await createTestRestaurant({ prefix: 'e2e-gst-sales' });
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-gst-sales', 'sales'));
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
  const main = page.getByRole('main');
  await expect(main.getByRole('region', { name: 'Subscription', exact: true })).toBeVisible();
  await expect(main.getByRole('region', { name: 'Billing details' })).toHaveCount(0);
  await expect(main.getByRole('table', { name: 'Payments' })).toHaveCount(0);
  await expect(main.getByRole('region', { name: 'Credit notes' })).toHaveCount(0);
});
