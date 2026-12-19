import { expect, test } from '@playwright/test';

// Google Ads conversions on the website (docs/DECISIONS.md W-24): Google's domains are allowed
// only on the website pages its tag may load on, and the tag itself loads only on menumesh.in.

const GOOGLE_TAG = 'https://www.googletagmanager.com';

test('only the website’s own pages allow Google’s tag; menus, panels and policies don’t', async ({
  request,
}) => {
  const policy = async (path: string) =>
    (await request.get(path, { maxRedirects: 0 })).headers()['content-security-policy']!;

  for (const path of ['/', '/pricing', '/demo', '/contact', '/hi/pricing']) {
    const csp = await policy(path);
    expect(csp, path).toMatch(new RegExp(`script-src [^;]*'strict-dynamic'[^;]*${GOOGLE_TAG}`));
    expect(csp, path).toMatch(/connect-src [^;]*https:\/\/googleads\.g\.doubleclick\.net/);
  }
  for (const path of ['/t/DEMO0000TABLE001', '/login', '/admin', '/super', '/privacy', '/terms']) {
    const csp = await policy(path);
    expect(csp, path).toContain("'strict-dynamic'");
    expect(csp, path).not.toMatch(/google|doubleclick/);
  }
});

test('a visitor from a Google ad gets no Google tag away from menumesh.in', async ({ page }) => {
  const google: string[] = [];
  await page.route(/googletagmanager\.com|doubleclick\.net|googleadservices\.com/, (route) => {
    google.push(route.request().url());
    return route.abort();
  });
  for (const path of ['/pricing?gclid=e2e-ad-click', '/contact?gbraid=e2e-ad-click']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => 'dataLayer' in window || 'gtag' in window), path).toBe(false);
  }

  expect(google).toEqual([]);
  const cookies = await page.context().cookies();
  expect(cookies.map((cookie) => cookie.name).filter((name) => name.startsWith('_gcl'))).toEqual(
    [],
  );
});
