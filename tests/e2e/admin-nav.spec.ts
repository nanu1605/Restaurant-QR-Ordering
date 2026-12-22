import { expect, test } from '@playwright/test';

import {
  createTestRestaurant,
  DEMO_PASSWORD,
  holdPrefetch,
  logInAsOwner,
  logInWithCode,
} from './helpers';

// Spec §13.3: sidebar navigation on wide screens, a menu sheet on phones;
// Subscription is owner-only.

test('admin navigation works on this screen size', async ({ page, isMobile }) => {
  const restaurant = await createTestRestaurant({ prefix: 'nav' });
  await logInAsOwner(page, restaurant);

  if (isMobile) {
    await expect(page.getByRole('navigation', { name: 'Admin sections' })).toBeHidden();
    await page.getByRole('button', { name: 'Open menu' }).click();
  }
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await expect(nav.getByRole('link', { name: 'Subscription' })).toBeVisible();
  await nav.getByRole('link', { name: 'Tables & QR' }).click();
  await expect(page).toHaveURL(/\/admin\/tables$/);
  await expect(page.getByRole('heading', { name: 'Tables & QR', level: 1 })).toBeVisible();

  if (isMobile) {
    // The sheet closes after choosing a section.
    await expect(page.getByRole('navigation', { name: 'Admin sections' })).toBeHidden();
    await page.getByRole('button', { name: 'Open menu' }).click();
  }
  await expect(
    page
      .getByRole('navigation', { name: 'Admin sections' })
      .getByRole('link', { name: 'Tables & QR' }),
  ).toHaveAttribute('aria-current', 'page');
});

// Both have a loading screen of their own, so Next.js 16.5 would leave them blank after a prefetch
// that fails mid-tap; their links send none (docs/DECISIONS.md P10-20).
test('Reports and the worker panel open even if a prefetch fails', async ({ page, isMobile }) => {
  const restaurant = await createTestRestaurant({ prefix: 'nav' });
  const reports = await holdPrefetch(page, '/admin/reports');
  const board = await holdPrefetch(page, '/staff');
  // Menu comes after Reports in the list: once its prefetch is out, one of Reports would be too.
  const menuPrefetch = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/admin/menu' &&
      !!request.headers()['next-router-prefetch'] &&
      !request.headers()['next-router-segment-prefetch'],
  );
  await logInAsOwner(page, restaurant);
  if (isMobile) await page.getByRole('button', { name: 'Open menu' }).click();
  await menuPrefetch;
  await page
    .getByRole('navigation', { name: 'Admin sections' })
    .getByRole('link', { name: 'Reports' })
    .click();
  void reports.prefetch.then((route) => route.abort('connectionreset'));
  await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: /Test Owner/ }).click();
  await page.getByRole('menuitem', { name: 'Worker panel' }).hover();
  await page.getByRole('menuitem', { name: 'Worker panel' }).click();
  void board.prefetch.then((route) => route.abort('connectionreset'));
  await expect(
    page
      .getByRole('navigation', { name: 'Worker panel sections' })
      .getByRole('link', { name: 'Board' }),
  ).toBeVisible();
});

test('the demo manager does not see the owner-only Subscription section', async ({
  page,
  isMobile,
}) => {
  await page.goto('/login');
  await logInWithCode(page, 'demo', 'manager', DEMO_PASSWORD);
  await expect(page).toHaveURL(/\/admin$/);

  if (isMobile) await page.getByRole('button', { name: 'Open menu' }).click();
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Subscription' })).toHaveCount(0);

  await page.goto('/admin/subscription');
  await expect(page).toHaveURL(/\/admin$/);
});
