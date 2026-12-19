import { doNotTrack } from '@/features/analytics/attribution';
import { isWebsitePath, withoutHindi } from '@/features/analytics/website-paths';
import { APP_DOMAIN } from '@/lib/config';

/**
 * Google Ads conversions on the website (docs/DECISIONS.md W-24). Google's tag loads only for a
 * visitor who came from one of our Google ads, on menumesh.in's own website pages, and never
 * under Do Not Track or Global Privacy Control. It counts two conversions: a demo request taken
 * and a trial account made. Nothing typed into a form ever goes to Google.
 */

/**
 * The Google Ads tag id and the labels of its conversion actions "Demo request" and "Trial
 * sign-up" (Google Ads → Goals → Conversions → the action → Data sources → Show setup). Public
 * values: they are in every page that loads the tag. A placeholder in their place
 * (`AW-0000000000`, or a label with `PLACEHOLDER` in it) loads nothing and sends no conversion.
 */
export const GOOGLE_ADS_ID = 'AW-18640655326';
export const DEMO_CONVERSION_LABEL = 'wgACCOWots8dEN6nx7hF';
export const SIGNUP_CONVERSION_LABEL = 'C-fdCPrVl9AdEN6nx7hF';

/** False for a placeholder. */
export const isConfigured = (value: string) => !/^AW-0+$|PLACEHOLDER/.test(value);

/** The countries of the European Economic Area, the United Kingdom and Switzerland (ISO 3166). */
export const EEA_UK_CH = [
  ...['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE'],
  ...['IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'],
  ...['IS', 'LI', 'NO', 'GB', 'CH'],
];

/**
 * Consent mode's defaults, set before anything else: the ad click may be kept in first-party
 * cookies and the conversion sent, but nothing is used for personalised ads and no analytics
 * cookie is kept. In the EEA, the UK and Switzerland everything is denied, so the tag runs there
 * without cookies.
 */
export const CONSENT_DEFAULTS = {
  ad_storage: 'granted',
  ad_user_data: 'granted',
  ad_personalization: 'denied',
  analytics_storage: 'denied',
} as const;
export const CONSENT_IN_EUROPE = {
  ad_storage: 'denied',
  ad_user_data: 'denied',
  ad_personalization: 'denied',
  analytics_storage: 'denied',
  region: EEA_UK_CH,
} as const;

/** No Google signals (no cross-device data) and no ad personalisation (no remarketing). */
export const GOOGLE_ADS_CONFIG = {
  allow_google_signals: false,
  allow_ad_personalization_signals: false,
} as const;

/** Where Google's tag puts the ad click on the landing address: gclid, or gbraid and wbraid. */
const AD_CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid'];
/** The first-party cookies Google's tag keeps an earlier ad click in. */
const AD_CLICK_COOKIE = /(?:^|;\s*)_gcl_(?:aw|gb)=/;

/** Whether the visit came from a Google ad: an ad click on the landing address, or kept from one. */
export function fromGoogleAd(landingSearch: string, cookie: string): boolean {
  const params = new URLSearchParams(landingSearch);
  return AD_CLICK_PARAMS.some((key) => params.get(key)) || AD_CLICK_COOKIE.test(cookie);
}

/**
 * The website pages the tag may load on: every one but the policies, which every menu links to,
 * and on which nothing is counted.
 */
export function isGoogleTagPath(pathname: string) {
  return (
    isWebsitePath(pathname) && !/^\/(terms|privacy|refund|shipping)$/.test(withoutHindi(pathname))
  );
}

export type Visit = {
  pathname: string;
  hostname: string;
  /** The query of the visit's first page, where an ad click arrives. */
  landingSearch: string;
  cookie: string;
  /** Do Not Track or Global Privacy Control. */
  dnt: boolean;
};

/** Whether Google's tag may load for this visit: menumesh.in only, so never staging or a test. */
export function shouldLoadGoogleTag(visit: Visit, id: string = GOOGLE_ADS_ID): boolean {
  return (
    isConfigured(id) &&
    visit.hostname === APP_DOMAIN &&
    isGoogleTagPath(visit.pathname) &&
    !visit.dnt &&
    fromGoogleAd(visit.landingSearch, visit.cookie)
  );
}

type Gtag = (...args: unknown[]) => void;

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: Gtag;
  }
}

let loaded = false;
let landingSearch: string | undefined;
const sent = new Set<string>();
/** Settles once every conversion reported so far is sent, or given up on. */
let inFlight: Promise<unknown> = Promise.resolve();

/** Whether Google's tag was started on this page load. */
export const googleTagLoaded = () => loaded;

/**
 * Google's snippet, without an inline script: the queue and the consent defaults, then the tag
 * from Google, added by this nonced code, so the policy's 'strict-dynamic' lets it run.
 */
export function startGoogleTag(id: string = GOOGLE_ADS_ID) {
  if (loaded) return;
  loaded = true;
  const queue = (window.dataLayer ??= []);
  // Google's tag reads `arguments` objects from the queue, not arrays.
  const gtag: Gtag = function () {
    // eslint-disable-next-line prefer-rest-params
    queue.push(arguments);
  };
  window.gtag = gtag;
  gtag('consent', 'default', CONSENT_IN_EUROPE);
  gtag('consent', 'default', CONSENT_DEFAULTS);
  gtag('set', 'ads_data_redaction', true);
  gtag('set', 'url_passthrough', false);
  gtag('js', new Date());
  gtag('config', id, GOOGLE_ADS_CONFIG);
  const script = document.createElement('script');
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`;
  script.async = true;
  document.head.append(script);
}

/** On each website page: starts Google's tag once the visit qualifies (shouldLoadGoogleTag). */
export function startGoogleTagIfFromAd() {
  // The first page's query: an ad click leaves it once the visitor moves on.
  landingSearch ??= window.location.search;
  if (loaded) return;
  const visit: Visit = {
    pathname: window.location.pathname,
    hostname: window.location.hostname,
    landingSearch,
    cookie: document.cookie,
    dnt: doNotTrack(),
  };
  if (shouldLoadGoogleTag(visit)) startGoogleTag();
}

/**
 * One conversion, only with the tag started and its label set, at most once per page load, with
 * nothing but where it goes. Resolves once Google's tag has sent it, or after 1.5 s.
 */
export function reportConversion(label: string): Promise<void> {
  const gtag = window.gtag;
  if (!loaded || !gtag || !isConfigured(label) || sent.has(label)) return Promise.resolve();
  sent.add(label);
  const done = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1500);
    gtag('event', 'conversion', {
      send_to: `${GOOGLE_ADS_ID}/${label}`,
      event_callback: () => {
        clearTimeout(timer);
        resolve();
      },
    });
  });
  inFlight = Promise.all([inFlight, done]);
  return done;
}

/** A demo request was taken (the contact form). */
export const reportDemoRequest = () => reportConversion(DEMO_CONVERSION_LABEL);
/** A trial account was made (the signup's code step, before the owner is signed in). */
export const reportTrialSignup = () => reportConversion(SIGNUP_CONVERSION_LABEL);

/**
 * The tag runs only on the pages it may load on: on any other page it moved to in this page load
 * (a policy, the login, a panel, a menu), that page is loaded afresh, without it, once any
 * conversion in flight is sent.
 */
export function leaveGoogleTagBehind(
  pathname: string,
  reload: () => void = () => window.location.reload(),
) {
  if (loaded && !isGoogleTagPath(pathname)) void inFlight.then(reload);
}
