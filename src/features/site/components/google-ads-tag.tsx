'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';

import { leaveGoogleTagBehind, startGoogleTagIfFromAd } from '../google-ads';

/**
 * Google's tag for visitors from our Google ads (docs/DECISIONS.md W-24), checked on every
 * website page. Moving with it loaded to a page it may not run on, a policy here or, as this
 * layout goes, the login, a panel or a menu (a link, a redirect, the back button), loads that
 * page afresh, so it never runs there.
 */
export function GoogleAdsTag() {
  const pathname = usePathname();

  useEffect(() => {
    leaveGoogleTagBehind(window.location.pathname);
    startGoogleTagIfFromAd();
  }, [pathname]);

  useEffect(() => () => leaveGoogleTagBehind(window.location.pathname), []);

  return null;
}
