import { readFile } from 'node:fs/promises';

import { expect, test, type APIRequestContext } from '@playwright/test';

import { fakeSignaturePng } from '../fake-signature-image';
import { readPdf } from '../unit/pdf-reader';

import { adminClient, createTestRestaurant, runJobs } from './helpers';
import { createPlatformAdmin, logInAsPlatformAdmin, restaurantAction } from './platform-fixtures';

/**
 * Signing with the director's signature image (docs/DECISIONS.md SA-113), and the company's bank
 * account and watermark on the bill (SA-118), end to end: an Admin uploads the image in Platform
 * settings, chooses it and enters the account, the team records a payment, and its tax invoice is
 * drawn with them and goes to the restaurant at once: never "Being signed", its PDF downloads as
 * the restaurant's copy, and its email goes. The image is a made-up squiggle drawn in code
 * (tests/fake-signature-image.ts), and the account is made up too. This changes how every invoice
 * issued from then on is signed, which the other specs read, so it runs as its own project after
 * every other one, and puts the settings back.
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

test('an invoice signed with the signature image goes out at once, its PDF the restaurant’s copy', async ({
  page,
  request,
}) => {
  test.slow();
  const { data: original } = await adminClient()
    .from('platform_settings')
    .select(
      'invoice_signing, invoice_signature_image_id, supplier_bank_account_name, supplier_bank_name, supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc',
    )
    .eq('id', 1)
    .single()
    .throwOnError();
  const owner = `gst-image-${unique()}@e2e.test`;
  const restaurant = await createTestRestaurant({ prefix: 'e2e-sig', ownerEmail: owner });
  const admin = await createPlatformAdmin('e2e-signature');
  // Another size each run, so it is a new version whatever earlier runs uploaded.
  const width = 600 + (Date.now() % 97);
  const png = fakeSignaturePng({ width });

  try {
    await logInAsPlatformAdmin(page, admin);
    await page.goto('/super/settings');
    const section = page.getByRole('region', { name: 'Invoices' });

    // The image: uploaded on its own button, then shown as the route serves it.
    await section.getByLabel('Signature image').setInputFiles({
      name: 'signature.png',
      mimeType: 'image/png',
      buffer: Buffer.from(png),
    });
    await section.getByRole('button', { name: /^(Upload|Replace) image$/ }).click();
    await expect(page.getByText(/^Signature image (uploaded|replaced)$/)).toBeVisible();
    const preview = section.getByRole('img', {
      name: 'The director’s signature image, as uploaded',
    });
    await expect(preview).toBeVisible();
    await expect
      .poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(width);
    await expect(section).toContainText(`${width} × 200 pixels`);
    const served = await page.request.get('/super/settings/invoice-signature');
    expect(served.status()).toBe(200);
    expect(served.headers()['content-type']).toBe('image/png');
    expect(served.headers()['cache-control']).toBe('private, no-store');
    expect(served.headers()['x-content-type-options']).toBe('nosniff');
    expect(new Uint8Array(await served.body())).toEqual(png);

    // Chosen, and saved as every invoice setting is.
    const signing = section.getByLabel('How documents are signed');
    await signing.selectOption({ label: 'Signed with the director’s signature image (no DSC)' });
    await expect(signing).toHaveAccessibleDescription(/drawn with the director’s signature image/);
    const bank = section.getByRole('group', { name: 'Bank details' });
    await bank.getByLabel('Account name').fill('JAINAV INFOTECH PRIVATE LIMITED');
    await bank.getByLabel('Bank', { exact: true }).fill('Sample Bank');
    await bank.getByLabel('Branch (optional)').fill('');
    await bank.getByLabel('Account number').fill('0001 2345 6789');
    await bank.getByLabel('IFSC').fill('samp0000001');
    await section.getByRole('button', { name: 'Save invoice settings' }).click();
    await expect(page.getByText('Invoice settings saved')).toBeVisible();
    const { data: saved } = await adminClient()
      .from('platform_settings')
      .select('invoice_signing, invoice_signature_image_id')
      .eq('id', 1)
      .single()
      .throwOnError();
    expect(saved!.invoice_signing).toBe('image');

    // A payment recorded by hand for a restaurant with billing details: its invoice is issued
    // signed with the image, and is never waiting for a signature.
    await page.goto(`/super/restaurants/${restaurant.restaurantId}/billing`);
    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    await restaurantAction(page, 'Record payment');
    await dialog.getByLabel('Amount received, with GST (₹)').fill('1060.82');
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).toBeHidden();
    const row = main
      .getByRole('table', { name: 'Payments' })
      .getByRole('row')
      .filter({ hasText: '₹1,060.82' });
    await expect(row).toContainText(/MM\/\d{4}-\d{2}\/\d{5}/);
    await expect(row).not.toContainText('Being signed');
    const { data: invoice } = await adminClient()
      .from('tax_invoices')
      .select('id, number, signing_mode, signature_image_id')
      .eq('restaurant_id', restaurant.restaurantId)
      .single()
      .throwOnError();
    expect(invoice).toMatchObject({
      signing_mode: 'image',
      signature_image_id: saved!.invoice_signature_image_id,
    });
    await expect(page.getByRole('main')).not.toContainText('Being signed');

    // Its PDF is drawn at once (the job starts after the answer; the minute job is run here too),
    // and that is the restaurant's copy: its email goes with it.
    await runTaxDocuments(request);
    await expect
      .poll(
        async () =>
          (
            await adminClient()
              .from('tax_document_emails')
              .select('status')
              .eq('invoice_id', invoice!.id)
              .maybeSingle()
              .throwOnError()
          ).data?.status ?? null,
        { timeout: 30_000 },
      )
      .not.toBeNull();
    await page.reload();
    const fileName = `${invoice!.number.replaceAll('/', '-')}.pdf`;
    const link = row.getByRole('link', { name: `Download tax invoice ${invoice!.number} (PDF)` });
    await expect(link).toBeVisible();
    const download = page.waitForEvent('download');
    await link.click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(fileName);
    const pdf = await readFile(await file.path());
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('/Subtype /Image');
    // As a viewer reads it: the account just saved, and the company's name across the page.
    const bill = await readPdf(new Uint8Array(pdf));
    expect(bill.text).toContain(
      'Bank details Account name: JAINAV INFOTECH PRIVATE LIMITED Bank: Sample Bank Account number: 000123456789 IFSC: SAMP0000001',
    );
    expect(bill.turned.map((line) => line.text)).toEqual(['JAINAV INFOTECH PRIVATE LIMITED']);

    await runTaxDocuments(request);
    await expect
      .poll(async () => (await inbox(request, owner)).length, { timeout: 30_000 })
      .toBe(1);
    const [email] = await inbox(request, owner);
    expect(email!.subject).toBe(`Tax invoice ${invoice!.number} from MenuMesh`);
    expect(email!.attachments).toEqual([
      expect.objectContaining({ filename: fileName, size: pdf.length }),
    ]);

    // Nothing waits on To sign for it.
    await page.goto('/super/money/signing');
    await expect(page.getByRole('main')).not.toContainText(invoice!.number);
  } finally {
    await adminClient().from('platform_settings').update(original!).eq('id', 1).throwOnError();
  }
});
