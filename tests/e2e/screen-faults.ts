import AxeBuilder from '@axe-core/playwright';
import type { Browser, Page } from '@playwright/test';

import { logInWithCode, TEST_PASSWORD } from './helpers';

/**
 * What is wrong with a screen on a phone, for a feature's own screens (docs/DECISIONS.md P11-22,
 * P11-23): call it in each theme and language, and expect nothing.
 */

const WCAG_22_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** What doesn't fit, can't be read or is too small to tap in one part of the page. */
export async function faults(page: Page, at: string, part: string) {
  const scheme = await page.evaluate(() =>
    matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  // A dialog still growing in measures smaller than it is.
  await page.locator(part).evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined)),
    ).then(() => undefined),
  );
  const layout = await page.locator(part).evaluate((element) => [
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth
      ? ['the page scrolls sideways']
      : []),
    ...(element.scrollWidth > element.clientWidth ? ['it scrolls sideways'] : []),
    ...Array.from(element.querySelectorAll('button, a[href], input:not([type=hidden])')).flatMap(
      (control) => {
        const { width, height } = control.getBoundingClientRect();
        // A link inside a sentence is as tall as its line.
        const inText = getComputedStyle(control).display === 'inline';
        // The input behind a radio button or checkbox of ours is a pixel, never tapped itself.
        return width > 1 && !inText && (width < 44 || height < 44)
          ? [`"${control.textContent}" is ${Math.round(width)}x${Math.round(height)}`]
          : [];
      },
    ),
  ]);
  const axe = new AxeBuilder({ page }).include(part).withTags(WCAG_22_AA);
  const { violations } = await axe.analyze();
  return [
    ...layout,
    ...violations.flatMap(({ id, nodes }) =>
      nodes.map((node) => `${id}: ${node.target.join(' ')}`),
    ),
  ].map((fault) => `${at}, ${scheme}: ${fault}`);
}

/** A 360 px phone, signed in, with no motion. */
export async function openPhone(browser: Browser, slug: string, username: string, baseURL: string) {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 360, height: 740 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await page.goto('/login');
  await logInWithCode(page, slug, username, TEST_PASSWORD);
  await page.waitForURL(/\/(staff|admin)/);
  return { context, page };
}
