import { readdirSync } from 'node:fs';

import { expect, test } from 'vitest';

/**
 * In Next.js 16.5 a page with a loading screen of its own, below the layouts it shares with the page
 * before it, stays blank when its link's prefetch fails while the tap is on its way
 * (docs/DECISIONS.md P10-20). No ordinary test shows it, so each loading screen is listed here, with
 * why no such link leads to it. Let a loading screen higher up cover a new page if it can.
 */
test('no link that prefetches leads into a new loading screen', () => {
  const screens = readdirSync('src/app', { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /(^|\/)loading\.tsx$/.test(file))
    .sort();
  expect(screens).toEqual([
    'admin/(panel)/reports/loading.tsx', // admin-nav.tsx: prefetch off
    'staff/loading.tsx', // from another panel by account-menu.tsx and kitchen-form.tsx: prefetch off
    't/[qrToken]/(table)/loading.tsx', // a table's QR code, never a link
  ]);
});
