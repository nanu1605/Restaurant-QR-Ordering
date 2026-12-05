import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { fakeSign } from '../fake-signature';

import { adminClient, createTestRestaurant, runJobs } from './helpers';
import { createPlatformAdmin, logInAsPlatformAdmin, restaurantAction } from './platform-fixtures';

/**
 * The team's GST pages in the Money group (docs/DECISIONS.md SA-108, SA-109, SA-110, SA-112): the
 * PDFs signed on the PC uploaded on To sign, the GST register with its filters, statuses, emails
 * and the CA's export, an email sent again, and Pending and held. Invoices here are signed on the
 * PC (the e2e database's mode); each test signs only its own with a made-up signature
 * (tests/fake-signature.ts). Numbers are never asserted: the e2e database's series is shared.
 */

const MOCK = 'http://127.0.0.1:3190';

const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** The minute job's tax documents run, or a skip where the server has no cron secret for E2E. */
async function runTaxDocuments(request: APIRequestContext) {
  const response = await runJobs(request, 'tax_documents');
  test.skip(
    response.status() === 401,
    'The running server has no CRON_SECRET for E2E (reuse of a dev server without the E2E env).',
  );
  expect(response.status()).toBe(200);
}

type InboxEmail = {
  subject: string;
  attachments?: { filename: string; size: number; sha256: string }[];
};

async function inbox(request: APIRequestContext, to: string): Promise<InboxEmail[]> {
  const response = await request.get(`${MOCK}/resend/inbox?to=${encodeURIComponent(to)}`);
  return ((await response.json()) as { emails: InboxEmail[] }).emails;
}

/** A payment recorded by hand, straight into the table: its tax invoice is issued with it. */
async function paidByHand(restaurantId: string, amountPaise = 106082) {
  const db = adminClient();
  const { data: payment } = await db
    .from('subscription_payments')
    .insert({
      restaurant_id: restaurantId,
      source: 'manual',
      manual_mode: 'upi',
      amount_paise: amountPaise,
      paid_at: new Date().toISOString(),
      // The column's default reads a private function only the database's own functions may call.
      gst_bps: 1800,
    })
    .select('id')
    .single()
    .throwOnError();
  const { data: invoice } = await db
    .from('tax_invoices')
    .select('id, number')
    .eq('payment_id', payment!.id)
    .single()
    .throwOnError();
  return invoice!;
}

/** The PDF's file name, as the batch names it: MM-2026-27-00001.pdf. */
const fileName = (number: string) => `${number.replaceAll('/', '-')}.pdf`;

/** The unsigned PDF the team downloads (drawn on first use), and the same signed on "the PC". */
async function signedCopy(page: Page, documentId: string) {
  const response = await page.request.get(`/super/money/documents/${documentId}?variant=unsigned`);
  expect(response.status()).toBe(200);
  const unsigned = new Uint8Array(await response.body());
  return { unsigned, signed: await fakeSign(unsigned) };
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Platform sections' });

test('the team signs an invoice on the PC, uploads it, and it is emailed with its PDF', async ({
  page,
  request,
}) => {
  test.slow();
  const owner = `gst-sign-${unique()}@e2e.test`;
  const restaurant = await createTestRestaurant({ prefix: 'e2e-sign', ownerEmail: owner });
  const invoice = await paidByHand(restaurant.restaurantId);
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-sign', 'finance'));

  // To sign lists it with how long it has waited; the batch is a plain download.
  await nav(page).getByRole('link', { name: 'To sign' }).click();
  await expect(page).toHaveURL(/\/super\/money\/signing$/);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'To sign' })).toBeVisible();
  const batch = main.getByRole('link', { name: 'Download batch' });
  await expect(batch).toHaveAttribute('href', '/super/money/signing/batch');
  await expect(batch).toHaveAttribute('download', '');
  const waiting = main.getByRole('table', { name: 'Waiting to be signed' });
  const row = waiting.getByRole('row').filter({ hasText: invoice.number });
  await expect(row).toContainText('Tax invoice');
  await expect(row).toContainText('Under a day');

  // The unsigned file uploaded as it is is refused; the signed one is stored, its email queued.
  const { unsigned, signed } = await signedCopy(page, invoice.id);
  const form = main.getByRole('form', { name: 'Upload signed PDFs' });
  await form.getByLabel('Signed PDFs').setInputFiles([
    {
      name: `unsigned-${fileName(invoice.number)}`,
      mimeType: 'application/pdf',
      buffer: Buffer.from(unsigned),
    },
    { name: fileName(invoice.number), mimeType: 'application/pdf', buffer: Buffer.from(signed) },
  ]);
  await form.getByRole('button', { name: 'Upload' }).click();
  const lines = main.getByRole('list', { name: 'Uploaded files' }).getByRole('listitem');
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toContainText('Refused');
  await expect(lines.nth(0)).toContainText('with a signature added after it');
  await expect(lines.nth(1)).toContainText(invoice.number);
  await expect(lines.nth(1)).toContainText('Stored, email queued.');
  await expect(main.getByText('1 stored, 1 refused.')).toBeVisible();
  await expect(waiting.getByRole('row').filter({ hasText: invoice.number })).toHaveCount(0);

  // The email goes with the signed PDF attached.
  await runTaxDocuments(request);
  await expect.poll(async () => (await inbox(request, owner)).length, { timeout: 30_000 }).toBe(1);
  const [email] = await inbox(request, owner);
  expect(email!.subject).toBe(`Tax invoice ${invoice.number} from MenuMesh`);
  expect(email!.attachments).toEqual([
    expect.objectContaining({ filename: fileName(invoice.number), size: signed.length }),
  ]);

  // The register shows it signed and sent; its number downloads the signed copy.
  await nav(page).getByRole('link', { name: 'GST register' }).click();
  const search = main.getByRole('search', { name: 'GST register' });
  await search.getByLabel('Month').selectOption({ label: 'Every month' });
  await search.getByLabel('Search').fill(restaurant.slug);
  await search.getByRole('button', { name: 'Apply' }).click();
  // A GET form sends every field, the empty Kind too: each filter is checked on its own.
  await expect(page).toHaveURL(/month=all/);
  await expect(page).toHaveURL(new RegExp(`q=${restaurant.slug}`));
  const params = new URL(page.url()).searchParams;
  expect(params.get('month')).toBe('all');
  expect(params.get('q')).toBe(restaurant.slug);
  const register = main.getByRole('table', { name: 'Tax invoices and credit notes' });
  const listed = register.getByRole('row').filter({ hasText: invoice.number });
  await expect(listed).toContainText('Signed');
  await expect(listed).toContainText('Email:Sent');
  await expect(listed).toContainText('Madhya Pradesh (23)');
  await expect(listed).toContainText('B2C');
  const download = page.waitForEvent('download');
  await listed.getByRole('link', { name: `Download tax invoice ${invoice.number} (PDF)` }).click();
  expect((await download).suggestedFilename()).toBe(fileName(invoice.number));

  // Credit notes alone: this restaurant has none.
  await search.getByLabel('Kind').selectOption({ label: 'Credit notes' });
  await search.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL(/kind=credit_note/);
  await expect(main.getByText('No tax invoices or credit notes here')).toBeVisible();

  // A month's export for the CA: a plain download of its ZIP.
  const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })
    .format(new Date())
    .slice(0, 7);
  await page.goto(`/super/money/register?month=${month}`);
  const exported = main.getByRole('link', { name: /^Export .+ for the CA$/ });
  await expect(exported).toHaveAttribute('href', `/super/money/register/export?month=${month}`);
  const zip = page.waitForEvent('download');
  await exported.click();
  expect((await zip).suggestedFilename()).toBe(`menumesh-gst-${month}.zip`);
  await expect(
    main.getByRole('link', { name: /^Archive of financial year \d{4}-\d{2}, with PDFs$/ }),
  ).toHaveAttribute('href', /^\/super\/money\/register\/archive\?fy=\d{4}-\d{2}$/);
});

test('an email that found no one to send to is sent again from the GST register', async ({
  page,
  request,
}) => {
  test.slow();
  // No owner email and no restaurant email: no one to send to.
  const restaurant = await createTestRestaurant({ prefix: 'e2e-resend' });
  const invoice = await paidByHand(restaurant.restaurantId);
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-resend', 'finance'));
  const main = page.getByRole('main');

  await page.goto('/super/money/signing');
  const { signed } = await signedCopy(page, invoice.id);
  const form = main.getByRole('form', { name: 'Upload signed PDFs' });
  await form.getByLabel('Signed PDFs').setInputFiles({
    name: fileName(invoice.number),
    mimeType: 'application/pdf',
    buffer: Buffer.from(signed),
  });
  await form.getByRole('button', { name: 'Upload' }).click();
  await expect(main.getByText('1 stored.')).toBeVisible();
  await runTaxDocuments(request);
  const db = adminClient();
  await expect
    .poll(
      async () =>
        (
          await db
            .from('tax_document_emails')
            .select('status')
            .eq('invoice_id', invoice.id)
            .single()
            .throwOnError()
        ).data?.status,
      { timeout: 30_000 },
    )
    .toBe('no_recipient');

  // Only the documents whose email failed, in every month.
  await page.goto(`/super/money/register?month=all&email=failing&q=${restaurant.slug}`);
  const row = main
    .getByRole('table', { name: 'Tax invoices and credit notes' })
    .getByRole('row')
    .filter({ hasText: invoice.number });
  await expect(row).toContainText('No recipient');
  const again = row.getByRole('button', { name: `Send again: ${invoice.number}` });

  // Still no one: said in words.
  await again.click();
  await expect(page.getByText(`There’s no one to send ${invoice.number} to`)).toBeVisible();

  // With the restaurant's address added, it goes.
  const address = `gst-resend-${unique()}@e2e.test`;
  await db
    .from('restaurants')
    .update({ email: address })
    .eq('id', restaurant.restaurantId)
    .throwOnError();
  await again.click();
  await expect(page.getByText(`${invoice.number} will be emailed again shortly`)).toBeVisible();
  await runTaxDocuments(request);
  await expect
    .poll(async () => (await inbox(request, address)).length, { timeout: 30_000 })
    .toBe(1);
  await page.reload();
  await expect(main.getByText('No tax invoices or credit notes here')).toBeVisible();
});

test('a refund of money invoiced by hand is held for the CA, on Pending and held', async ({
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

  const restaurant = await createTestRestaurant({ prefix: 'e2e-held' });
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-held', 'finance'));
  await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
  const main = page.getByRole('main');
  const dialog = page.getByRole('dialog');

  // Money from before GST invoices began, invoiced by hand (the MMH series), then refunded.
  await restaurantAction(page, 'Record payment');
  await dialog.getByLabel('For').selectOption({ label: 'Setup fee' });
  await dialog.getByLabel('Amount received, with GST (₹)').fill('588.82');
  await dialog.getByLabel('Received on').fill(before);
  await dialog.getByRole('checkbox', { name: 'Invoiced by hand (MMH series)' }).click();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(dialog).toBeHidden();
  const payment = main
    .getByRole('table', { name: 'Payments' })
    .getByRole('row')
    .filter({ hasText: '₹588.82' });
  await payment.getByRole('button', { name: 'Manage this payment' }).click();
  await page.getByRole('menuitem', { name: 'Record refund…' }).click();
  await dialog.getByLabel('Amount refunded, with GST (₹)').fill('100');
  await dialog.getByLabel('Why').fill('Charged twice for one standee');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('button', { name: 'Record refund' }).click();
  await expect(dialog).toBeHidden();

  // Pending and held: under Credit notes held, with why, for the CA.
  await nav(page).getByRole('link', { name: 'Pending and held' }).click();
  await expect(page).toHaveURL(/\/super\/money\/pending$/);
  const lists = main.getByRole('navigation', { name: 'Pending and held' });
  await lists.getByRole('link', { name: /^Credit notes held/ }).click();
  await expect(page).toHaveURL(/list=held/);
  const held = main.getByRole('table', { name: 'Credit notes held' });
  const row = held.getByRole('row').filter({ hasText: restaurant.name });
  await expect(row).toContainText('₹100.00');
  await expect(row).toContainText('None: invoiced by hand (MMH)');
  await expect(row).toContainText(
    'Paid before GST invoices began, so there is no MM invoice to credit. Ask the CA.',
  );
  await expect(row.getByRole('link', { name: restaurant.name })).toHaveAttribute(
    'href',
    `/super/restaurants/${restaurant.restaurantId}/billing#section-payments`,
  );
});

test('Sales has none of the GST pages', async ({ page }) => {
  await logInAsPlatformAdmin(page, await createPlatformAdmin('e2e-gst-pages', 'sales'));
  for (const name of ['GST register', 'To sign', 'Pending and held']) {
    await expect(nav(page).getByRole('link', { name })).toHaveCount(0);
  }
  for (const path of ['/super/money/register', '/super/money/signing', '/super/money/pending']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/super\?denied=1$/);
  }
});
