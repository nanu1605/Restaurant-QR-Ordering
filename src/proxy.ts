import { NextResponse, type NextRequest } from 'next/server';

import { withDeviceCookie } from '@/features/ordering/device';
import { isGoogleTagPath } from '@/features/site/google-ads';
import { SITE_LANG_HEADER, siteLangOf } from '@/features/site/i18n';
import { APP_DOMAIN, STAFF_PANEL_HEADER } from '@/lib/config';
import { contentSecurityPolicy } from '@/lib/csp';
import { getPublicEnv } from '@/lib/env';
import { requestHostname } from '@/lib/request-host';
import { updateSession } from '@/lib/supabase/proxy';

/** A bill's own link, /t/<code>/bill (docs/DECISIONS.md P11-20). */
const BILL_LINK = /^\/t\/[^/]+\/bill$/;

export async function proxy(request: NextRequest) {
  // A fresh nonce per request: Next.js reads it from the request's policy and
  // puts it on its scripts (docs/DECISIONS.md P9-9). Each step below forwards
  // the request's headers.
  const env = getPublicEnv();
  const csp = contentSecurityPolicy({
    nonce: btoa(crypto.randomUUID()),
    appUrl: env.NEXT_PUBLIC_APP_URL,
    supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL,
    sentryDsn: env.NEXT_PUBLIC_SENTRY_DSN,
    posthogHost: env.NEXT_PUBLIC_POSTHOG_KEY
      ? (env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://us.i.posthog.com')
      : undefined,
    // Google's domains only on the website pages its tag may load on (docs/DECISIONS.md W-24).
    googleAds: isGoogleTagPath(request.nextUrl.pathname),
    dev: process.env.NODE_ENV === 'development',
  });
  request.headers.set('Content-Security-Policy', csp);
  // The website's language for <html lang>: Hindi under /hi. Always set, so a visitor's own
  // header is never trusted.
  request.headers.set(SITE_LANG_HEADER, siteLangOf(request.nextUrl.pathname));
  // The worker panel takes its login's language (docs/DECISIONS.md P11-15). Always set too.
  request.headers.set(
    STAFF_PANEL_HEADER,
    /^\/staff(\/|$)/.test(request.nextUrl.pathname) ? '1' : '0',
  );

  // Customer pages (/t/<qr token>/…) have no staff session: they only need the
  // signed device cookie, which keeps them fast. A bill's own link doesn't need
  // that either: whoever opens it gets no cookie.
  const { pathname } = request.nextUrl;
  const response = BILL_LINK.test(pathname)
    ? NextResponse.next({ request })
    : pathname.startsWith('/t/')
      ? await withDeviceCookie(request)
      : await updateSession(request);
  response.headers.set('Content-Security-Policy', csp);
  // Only menumesh.in is for search engines: not staging, Vercel's own addresses or local runs
  // (docs/DECISIONS.md W-12). Judged by the host the visitor asked for: under next start and
  // the standalone server, request.nextUrl is the server's own address (VPS-2).
  if (requestHostname(request.headers) !== APP_DOMAIN) {
    response.headers.set('X-Robots-Tag', 'noindex');
  }
  return response;
}

export const config = {
  matcher: [
    // Everything except static assets, the install and search-engine files and API routes
    // (they authenticate themselves).
    // Server actions post to their page's path, so /t/* actions pass through here too.
    '/((?!_next/static|_next/image|favicon.ico|icon/|apple-icon|sw\\.js|app\\.webmanifest|robots\\.txt|sitemap\\.xml|opengraph-image|api/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
