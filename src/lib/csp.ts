import { posthogHosts } from './posthog-hosts';

/**
 * Google's tag and Google Ads conversions (docs/DECISIONS.md W-24), as Google's CSP guide lists
 * them for Google Ads (developers.google.com/tag-platform/security/guides/csp), with
 * www.google.co.in as the country domain of our visitors. Scripts load by 'strict-dynamic'; the
 * script hosts are for browsers without it, as Razorpay's and Turnstile's are.
 */
const GOOGLE_ADS = {
  script: [
    'https://www.googletagmanager.com',
    'https://www.googleadservices.com',
    'https://www.google.com',
  ],
  img: [
    'https://www.googletagmanager.com',
    'https://www.googleadservices.com',
    'https://googleads.g.doubleclick.net',
    'https://pagead2.googlesyndication.com',
    'https://www.google.com',
    'https://www.google.co.in',
  ],
  connect: [
    'https://www.googletagmanager.com',
    'https://www.googleadservices.com',
    'https://googleads.g.doubleclick.net',
    'https://pagead2.googlesyndication.com',
    'https://www.google.com',
    'https://www.google.co.in',
    'https://ad.doubleclick.net',
  ],
  frame: ['https://www.googletagmanager.com'],
};

/**
 * The Content-Security-Policy every page gets (spec §19 Phase 9,
 * docs/DECISIONS.md P9-9). Scripts run only with this request's nonce (Next.js
 * adds it to its own) or when a nonced script loads them, as Razorpay Checkout
 * is. Styles stay 'unsafe-inline': the UI kit and toasts set inline styles.
 */
export function contentSecurityPolicy({
  nonce,
  appUrl,
  supabaseUrl,
  sentryDsn,
  posthogHost,
  googleAds = false,
  dev,
}: {
  nonce: string;
  appUrl: string;
  supabaseUrl: string;
  /** Where the browser sends errors, when Sentry is on (docs/DECISIONS.md P10-3). */
  sentryDsn?: string;
  /** PostHog's region API host, when the panels' analytics are on (P10-4). */
  posthogHost?: string;
  /** A website page Google's tag may load on (W-24); every other page keeps the policy as it was. */
  googleAds?: boolean;
  /** React needs eval in development for its error overlays. */
  dev: boolean;
}): string {
  const supabase = new URL(supabaseUrl);
  // Realtime is a WebSocket on the Supabase host.
  const realtime = `${supabase.protocol === 'https:' ? 'wss' : 'ws'}://${supabase.host}`;
  const razorpay = 'https://*.razorpay.com';
  // Cloudflare Turnstile on the website's forms (docs/DECISIONS.md W-6).
  const turnstile = 'https://challenges.cloudflare.com';
  const monitoring = [
    ...(sentryDsn ? [new URL(sentryDsn).origin] : []),
    ...(posthogHost ? Object.values(posthogHosts(posthogHost)) : []),
  ];
  // Appended at the end of their directives, so other pages' policy stays byte for byte.
  const google = (sources: string[]) => (googleAds ? ` ${sources.join(' ')}` : '');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' ${razorpay} ${turnstile}${google(GOOGLE_ADS.script)}${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${supabase.origin} ${razorpay}${google(GOOGLE_ADS.img)}`,
    "font-src 'self'",
    ['connect-src', "'self'", supabase.origin, realtime, razorpay, ...monitoring].join(' ') +
      google(GOOGLE_ADS.connect),
    `frame-src ${razorpay} ${turnstile}${google(GOOGLE_ADS.frame)}`,
    // The service worker and the PDF reader for menu imports.
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Local, LAN and CI runs serve the app over http (as the device cookie allows).
    ...(new URL(appUrl).protocol === 'https:' ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}
