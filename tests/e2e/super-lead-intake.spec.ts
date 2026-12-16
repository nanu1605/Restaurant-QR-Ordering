import { type APIRequestContext, expect, test } from '@playwright/test';

import { adminClient } from './helpers';
import { createPlatformAdmin, logInAsPlatformAdmin } from './platform-fixtures';

// Leads from ad lead forms (docs/DECISIONS.md SA-116): what a bridge and Google Ads send reaches
// /super/leads on the Ad lead form channel, once, and the Ad form log lists every lead an ad form
// sent, added or not. playwright.config.ts gives the server both secrets.

const LEADS_SECRET = 'e2e-leads-webhook-secret-0123456789abcdef';
const GOOGLE_KEY = 'e2e-google-leads-key-0123456789abcdef';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A mobile no other run has: a first digit of its own, the clock and three random digits.
const mobile = (first: string) => {
  const random = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
  return `${first}${Date.now().toString().slice(-6)}${random}`;
};

/** A lead as a bridge posts it (the contract in docs/RUNBOOK.md). */
function sendLead(request: APIRequestContext, lead: object, secret = LEADS_SECRET) {
  return request.post('/api/webhooks/leads', {
    headers: { Authorization: `Bearer ${secret}` },
    data: lead,
  });
}

test.beforeEach(async ({ request }) => {
  const probe = await request.post('/api/webhooks/leads', { data: {} });
  test.skip(
    probe.status() === 503,
    'The running server lacks the E2E env (a reused dev server has no intake secrets).',
  );
});

test('a bridge’s lead is added once, on the Ad lead form channel, and logged', async ({
  page,
  request,
}) => {
  const admin = adminClient();
  const phone = mobile('6');
  const externalId = `e2e-${phone}`;
  const name = `Asha ${phone}`;
  const restaurant = `E2E Ad Cafe ${phone}`;
  const lead = {
    platform: 'IG',
    external_id: externalId,
    name,
    phone: `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`,
    email: 'asha@example.com',
    restaurant_name: restaurant,
    city: 'Indore',
    message: 'Wants a demo next week',
    campaign: 'Diwali offer',
    ad: 'Reel 2',
    form: 'Demo request form',
    test: false,
  };

  try {
    // Without the secret nothing is read.
    const unsigned = await sendLead(request, lead, 'not-the-secret');
    expect(unsigned.status()).toBe(401);

    const sent = await sendLead(request, lead);
    expect(sent.status()).toBe(200);
    const created = (await sent.json()) as { lead_id: string };
    expect(created).toEqual({
      result: 'created',
      lead_id: expect.stringMatching(UUID),
      reason: null,
    });

    // Sent again: a duplicate, still one lead.
    const again = await sendLead(request, lead);
    expect(again.status()).toBe(200);
    expect(await again.json()).toEqual({
      result: 'duplicate',
      lead_id: created.lead_id,
      reason: null,
    });
    const { count } = await admin
      .from('site_leads')
      .select('id', { count: 'exact', head: true })
      .eq('phone', phone)
      .throwOnError();
    expect(count).toBe(1);

    await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-intake'));
    await page.goto('/super/leads');
    await page.getByRole('searchbox', { name: 'Search' }).fill(restaurant);
    await page.getByLabel('Came from').selectOption({ label: 'Ad lead form' });
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/channel=ad_form/);
    const row = page.getByRole('row').filter({ hasText: restaurant });
    await expect(row).toContainText('New');
    await expect(row).toContainText('Ad lead form');
    await expect(row).toContainText('Instagram lead form');
    await expect(row).toContainText('Campaign: Diwali offer');

    // Its page: how it came, their message, and where it came from.
    await row.getByRole('link', { name: new RegExp(name) }).click();
    await expect(
      page.getByRole('heading', { name: `${name}: ${restaurant}`, level: 1 }),
    ).toBeVisible();
    const history = page.getByRole('region', { name: 'Notes and history' });
    await expect(history).toContainText('came in from the Instagram lead form');
    await expect(history).toContainText('Their message');
    await expect(history).toContainText('Wants a demo next week');
    await expect(page.getByRole('region', { name: 'Details' })).toContainText(
      'Instagram lead form. Campaign: Diwali offer. Ad: Reel 2. Form: Demo request form',
    );

    // The Ad form log: added, with the way to its lead.
    await page.goto('/super/leads');
    await page
      .getByRole('navigation', { name: 'Leads sections' })
      .getByRole('link', { name: 'Ad form log' })
      .click();
    await expect(page).toHaveURL(/\/super\/leads\/intake$/);
    const logged = page
      .getByRole('row')
      .filter({ has: page.locator(`a[href="/super/leads/${created.lead_id}"]`) });
    await expect(logged).toContainText('Instagram');
    await expect(logged).toContainText('Added');
    await logged.getByRole('link', { name: 'Open lead' }).click();
    await expect(
      page.getByRole('heading', { name: `${name}: ${restaurant}`, level: 1 }),
    ).toBeVisible();
  } finally {
    // Keeps the hourly cap per platform clear for the next run.
    await admin
      .from('lead_intake')
      .delete()
      .eq('platform', 'instagram')
      .eq('external_id', externalId);
    await admin.from('site_leads').delete().eq('phone', phone);
  }
});

test('one without a valid mobile, and a test, are logged with their details, not added', async ({
  page,
  request,
}) => {
  const admin = adminClient();
  const unique = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const notAddedId = `e2e-not-added-${unique}`;
  const testId = `e2e-test-${unique}`;
  const testPhone = mobile('7');

  try {
    const notAdded = await sendLead(request, {
      platform: 'facebook',
      external_id: notAddedId,
      name: `Meena ${unique}`,
      phone: '12345',
      email: 'Meena@Example.com',
      restaurant: `E2E Bad Cafe ${unique}`,
      city: 'Bhopal',
      campaign: 'Winter offer',
      form: 'Lead form A',
    });
    expect(await notAdded.json()).toEqual({ result: 'rejected', lead_id: null, reason: 'phone' });
    const testLead = await sendLead(request, {
      platform: 'facebook',
      external_id: testId,
      name: `Ravi ${unique}`,
      phone: testPhone,
      test: true,
    });
    expect(await testLead.json()).toEqual({ result: 'test', lead_id: null, reason: null });
    const { count } = await admin
      .from('site_leads')
      .select('id', { count: 'exact', head: true })
      .eq('phone', testPhone)
      .throwOnError();
    expect(count).toBe(0);

    await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-intake'));
    await page.goto('/super/leads/intake');
    await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();
    const rejected = page.getByRole('row').filter({ hasText: `Meena ${unique}` });
    await expect(rejected).toContainText('Facebook');
    await expect(rejected).toContainText('Not added: no valid mobile');
    await expect(rejected).toContainText('Mobile: 12345');
    await expect(rejected).toContainText('meena@example.com');
    await expect(rejected).toContainText(`E2E Bad Cafe ${unique}, Bhopal`);
    await expect(rejected).toContainText('Campaign: Winter offer');
    await expect(rejected).toContainText('Form: Lead form A');
    const tested = page.getByRole('row').filter({ hasText: `Ravi ${unique}` });
    await expect(tested).toContainText('Test');
    await expect(tested).toContainText(`Mobile: ${testPhone}`);
  } finally {
    await admin
      .from('lead_intake')
      .delete()
      .eq('platform', 'facebook')
      .in('external_id', [notAddedId, testId]);
  }
});

test('Google Ads: a lead with the right key is added, one with a wrong key refused', async ({
  page,
  request,
}) => {
  const admin = adminClient();
  const phone = mobile('8');
  const googleId = `e2e-google-${phone}`;
  const restaurant = `E2E Google Cafe ${phone}`;
  const payload = {
    google_key: GOOGLE_KEY,
    lead_id: googleId,
    api_version: '1.0',
    form_id: 40000000001,
    campaign_id: 20000000001,
    adgroup_id: 30000000001,
    creative_id: 50000000001,
    is_test: false,
    user_column_data: [
      { column_id: 'FIRST_NAME', column_name: 'First Name', string_value: 'Kiran' },
      { column_id: 'LAST_NAME', column_name: 'Last Name', string_value: phone },
      { column_id: 'PHONE_NUMBER', column_name: 'User Phone', string_value: `+91${phone}` },
      { column_id: 'COMPANY_NAME', column_name: 'Company Name', string_value: restaurant },
      { column_id: 'CITY', column_name: 'City', string_value: 'Nagpur' },
    ],
  };

  try {
    const wrong = await request.post('/api/webhooks/google-leads', {
      data: { ...payload, google_key: 'not-the-key' },
    });
    expect(wrong.status()).toBe(401);
    expect(await wrong.json()).toEqual({ message: 'Wrong key' });

    const sent = await request.post('/api/webhooks/google-leads', { data: payload });
    expect(sent.status()).toBe(200);
    expect(await sent.text()).toBe('{}');

    const { data: lead } = await admin
      .from('site_leads')
      .select('id, name, restaurant_name, city, channel, source')
      .eq('phone', phone)
      .single()
      .throwOnError();
    expect(lead).toEqual({
      id: expect.stringMatching(UUID),
      name: `Kiran ${phone}`,
      restaurant_name: restaurant,
      city: 'Nagpur',
      channel: 'ad_form',
      source: {
        platform: 'google',
        campaign: '20000000001',
        ad: '50000000001',
        form: '40000000001',
      },
    });

    await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-intake'));
    await page.goto(`/super/leads?channel=ad_form&q=${phone}`);
    const row = page.getByRole('row').filter({ hasText: restaurant });
    await expect(row).toContainText('Ad lead form');
    await expect(row).toContainText('Google Ads lead form');
    await expect(row).toContainText('Campaign: 20000000001');

    await page.goto('/super/leads/intake');
    const logged = page
      .getByRole('row')
      .filter({ has: page.locator(`a[href="/super/leads/${lead.id}"]`) });
    await expect(logged).toContainText('Google Ads');
    await expect(logged).toContainText('Added');
  } finally {
    await admin.from('lead_intake').delete().eq('platform', 'google').eq('external_id', googleId);
    await admin.from('site_leads').delete().eq('phone', phone);
  }
});
