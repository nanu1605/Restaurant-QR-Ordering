import { expect, test } from '@playwright/test';

import { type Lang, STRINGS } from '../../src/features/ordering/strings';

// Terms and privacy (spec §17, docs/DECISIONS.md P10-5), linked from the login page and the
// customer menu, and the four policies and the contact details: the owner's texts (W-21).

/** The policies' addresses and headings, each with the effective date and no placeholder. */
const POLICIES = [
  ['/terms', 'Terms of service'],
  ['/privacy', 'Privacy policy'],
  ['/refund', 'Refunds and cancellation'],
  ['/shipping', 'Shipping and delivery'],
] as const;

/** What the placeholder texts had: a banner, bracketed outlines and the docx's blanks. */
const PLACEHOLDER = /Placeholder|\[|●/;

test('the login page links to the terms and the privacy policy', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Terms' }).click();
  await expect(page.getByRole('heading', { name: 'Terms of service', level: 1 })).toBeVisible();
  await expect(page.getByText('Effective date: 2 December 2026')).toBeVisible();

  await page.goto('/login');
  await page.getByRole('link', { name: 'Privacy' }).click();
  await expect(page.getByRole('heading', { name: 'Privacy policy', level: 1 })).toBeVisible();
});

test('the four policies are the final texts', async ({ page }) => {
  for (const [path, heading] of POLICIES) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, level: 1 }), path).toBeVisible();
    await expect(page.getByText('Effective date: 2 December 2026'), path).toBeVisible();
    expect(await page.getByRole('main').innerText(), path).not.toMatch(PLACEHOLDER);
  }
});

test('the contact page gives the real contact details, in Hindi too', async ({ page }) => {
  for (const path of ['/contact', '/hi/contact']) {
    await page.goto(path);
    const main = page.getByRole('main');
    await expect(main.getByText('support@menumesh.in'), path).toBeVisible();
    // Phone and WhatsApp share the number.
    await expect(main.getByText('+91 92441 17127'), path).toHaveCount(2);
    await expect(main.getByRole('note'), path).toHaveCount(0);
    expect(await main.innerText(), path).not.toMatch(PLACEHOLDER);
  }
});

test('the customer menu links to them, in Hindi too', async ({ page }) => {
  // Only viewed: the demo seed stays untouched (P3-17).
  await page.goto('/t/DEMO0000TABLE001');
  // The diner notice above the links, in the diner's language (Privacy 2.1, W-21).
  const notice = (lang: Lang) => page.getByText(STRINGS[lang].legal.notice, { exact: true });
  await expect(notice('en'), 'the English notice').toBeVisible();
  await expect(page.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
  await page.getByRole('button', { name: 'हिन्दी' }).click();
  await expect(notice('hi'), 'the Hindi notice').toBeVisible();
  await expect(page.getByRole('link', { name: 'गोपनीयता नीति' })).toHaveAttribute(
    'href',
    '/privacy',
  );
  await page.getByRole('link', { name: 'नियम और शर्तें' }).click();
  await expect(page.getByRole('heading', { name: 'Terms of service', level: 1 })).toBeVisible();
});
