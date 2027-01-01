'use client';

import { useEffect, useEffectEvent } from 'react';

import { checkVersion } from './actions';

export const VERSION_CHECK_MS = 15 * 60_000;

/**
 * For a page that stays open for days without a tap, the kitchen printer's (docs/DECISIONS.md
 * P11-24): every 15 minutes it asks whether a newer build is out. If so, the answer itself refreshes
 * the page (stale.ts). Not while the page is busy, as `isIdle` says at that moment.
 */
export function useVersionCheck(isIdle: () => boolean) {
  const check = useEffectEvent(() => {
    // No answer, or an older build's: both are dealt with elsewhere.
    if (isIdle()) checkVersion().catch(() => {});
  });
  useEffect(() => {
    const timer = setInterval(() => check(), VERSION_CHECK_MS);
    return () => clearInterval(timer);
  }, []);
}
