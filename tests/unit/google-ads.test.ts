// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://menumesh.in/pricing?gclid=ad-click" }
import { afterEach, describe, expect, it, vi } from 'vitest';

// Google Ads conversions on the website (docs/DECISIONS.md W-24).

/** The module afresh: it remembers on its own whether the tag started. */
async function fresh() {
  vi.resetModules();
  return import('@/features/site/google-ads');
}

const visit = {
  pathname: '/pricing',
  hostname: 'menumesh.in',
  landingSearch: '?gclid=ad-click',
  cookie: '',
  dnt: false,
};
const REAL_ID = 'AW-123456789';

afterEach(() => {
  delete window.dataLayer;
  delete window.gtag;
  document.head.innerHTML = '';
});

describe('who gets Google’s tag', () => {
  it('knows a visit from a Google ad by its click id or a kept click', async () => {
    const { fromGoogleAd } = await fresh();
    for (const search of ['?gclid=abc', '?utm_source=google&gbraid=x', '?wbraid=y'])
      expect(fromGoogleAd(search, ''), search).toBe(true);
    for (const cookie of ['_gcl_aw=GCL.1.abc', 'theme=dark; _gcl_gb=GCL.1.x'])
      expect(fromGoogleAd('', cookie), cookie).toBe(true);
    for (const [search, cookie] of [
      ['', ''],
      ['?gclid=', ''],
      ['?utm_source=google&utm_medium=cpc', ''],
      ['?fbclid=abc', ''],
      // _gcl_au is kept for any visitor with the tag, not only for an ad click.
      ['', '_gcl_au=1.1.123'],
      ['', 'my_gcl_aw=1'],
    ])
      expect(fromGoogleAd(search!, cookie!), `${search} ${cookie}`).toBe(false);
  });

  it('loads it on the website’s pages, but not on the policies, menus or panels', async () => {
    const { isGoogleTagPath } = await fresh();
    for (const path of [
      '/',
      '/features',
      '/pricing',
      '/demo',
      '/contact',
      '/signup',
      '/signup/verify',
      '/hi',
      '/hi/pricing',
      '/hi/signup/verify',
    ])
      expect(isGoogleTagPath(path), path).toBe(true);
    for (const path of [
      '/privacy',
      '/terms',
      '/refund',
      '/shipping',
      '/hi/privacy',
      '/t/DEMO0000TABLE001',
      '/admin',
      '/admin/subscription',
      '/staff',
      '/super',
      '/login',
      '/no-such-page',
    ])
      expect(isGoogleTagPath(path), path).toBe(false);
  });

  it('needs menumesh.in, no Do Not Track, an ad click and the real id', async () => {
    const { shouldLoadGoogleTag } = await fresh();
    expect(shouldLoadGoogleTag(visit, REAL_ID)).toBe(true);
    expect(shouldLoadGoogleTag({ ...visit, landingSearch: '', cookie: '_gcl_aw=x' }, REAL_ID)).toBe(
      true,
    );
    expect(shouldLoadGoogleTag({ ...visit, landingSearch: '' }, REAL_ID)).toBe(false);
    for (const hostname of ['staging.menumesh.in', 'localhost', '127.0.0.1', 'www.menumesh.in'])
      expect(shouldLoadGoogleTag({ ...visit, hostname }, REAL_ID), hostname).toBe(false);
    expect(shouldLoadGoogleTag({ ...visit, dnt: true }, REAL_ID)).toBe(false);
    expect(shouldLoadGoogleTag({ ...visit, pathname: '/privacy' }, REAL_ID)).toBe(false);
    expect(shouldLoadGoogleTag({ ...visit, pathname: '/t/DEMO0000TABLE001' }, REAL_ID)).toBe(false);
    // A placeholder id loads nothing; the committed id is the real one.
    expect(shouldLoadGoogleTag(visit, 'AW-0000000000')).toBe(false);
    expect(shouldLoadGoogleTag(visit)).toBe(true);
  });

  it('tells placeholders from real values, and has the real ones', async () => {
    const { isConfigured, GOOGLE_ADS_ID, DEMO_CONVERSION_LABEL, SIGNUP_CONVERSION_LABEL } =
      await fresh();
    expect(isConfigured(REAL_ID)).toBe(true);
    expect(isConfigured('AbC-D_efG-h12_34-567')).toBe(true);
    for (const value of ['AW-0000000000', 'DEMO_LABEL_PLACEHOLDER', 'SIGNUP_LABEL_PLACEHOLDER'])
      expect(isConfigured(value), value).toBe(false);
    expect(GOOGLE_ADS_ID).toMatch(/^AW-\d{9,11}$/);
    expect(isConfigured(GOOGLE_ADS_ID)).toBe(true);
    for (const label of [DEMO_CONVERSION_LABEL, SIGNUP_CONVERSION_LABEL]) {
      expect(isConfigured(label), label).toBe(true);
      expect(label).toMatch(/^[\w-]{10,40}$/);
    }
    expect(DEMO_CONVERSION_LABEL).not.toBe(SIGNUP_CONVERSION_LABEL);
  });

  it('loads it with the committed id for an ad click on menumesh.in', async () => {
    const google = await fresh();
    expect(window.location.href).toBe('https://menumesh.in/pricing?gclid=ad-click');
    google.startGoogleTagIfFromAd();
    expect(google.googleTagLoaded()).toBe(true);
    expect(document.querySelector('script')?.getAttribute('src')).toBe(
      `https://www.googletagmanager.com/gtag/js?id=${google.GOOGLE_ADS_ID}`,
    );
  });
});

describe('the tag’s settings', () => {
  it('denies everything in the EEA, the UK and Switzerland, and personalisation everywhere', async () => {
    const { CONSENT_DEFAULTS, CONSENT_IN_EUROPE, EEA_UK_CH, GOOGLE_ADS_CONFIG } = await fresh();
    expect(CONSENT_DEFAULTS).toEqual({
      ad_storage: 'granted',
      ad_user_data: 'granted',
      ad_personalization: 'denied',
      analytics_storage: 'denied',
    });
    expect(CONSENT_IN_EUROPE).toEqual({
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: 'denied',
      region: EEA_UK_CH,
    });
    // The 27 EU countries, Iceland, Liechtenstein and Norway, the UK and Switzerland.
    expect(new Set(EEA_UK_CH).size).toBe(32);
    expect(EEA_UK_CH).toEqual(expect.arrayContaining(['DE', 'FR', 'IE', 'NO', 'GB', 'CH']));
    expect(EEA_UK_CH).not.toContain('IN');
    expect(GOOGLE_ADS_CONFIG).toEqual({
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    });
  });

  it('queues consent first, then the settings and the config, and adds Google’s script', async () => {
    const google = await fresh();
    google.startGoogleTag(REAL_ID);
    const queue = window.dataLayer!.map((entry) => Array.from(entry as IArguments));
    expect(queue).toEqual([
      ['consent', 'default', google.CONSENT_IN_EUROPE],
      ['consent', 'default', google.CONSENT_DEFAULTS],
      ['set', 'ads_data_redaction', true],
      ['set', 'url_passthrough', false],
      ['js', expect.any(Date)],
      ['config', REAL_ID, google.GOOGLE_ADS_CONFIG],
    ]);
    // Google's tag reads arguments objects, not arrays.
    expect(Object.prototype.toString.call(window.dataLayer![0])).toBe('[object Arguments]');
    const scripts = document.querySelectorAll('script');
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.src).toBe('https://www.googletagmanager.com/gtag/js?id=AW-123456789');
    expect(scripts[0]!.async).toBe(true);
    // Once a page load.
    google.startGoogleTag(REAL_ID);
    expect(document.querySelectorAll('script')).toHaveLength(1);
    expect(google.googleTagLoaded()).toBe(true);
  });
});

describe('conversions', () => {
  it('sends nothing before the tag has started', async () => {
    const google = await fresh();
    const gtag = vi.fn();
    window.gtag = gtag;
    await google.reportConversion('AbC-123');
    await google.reportDemoRequest();
    await google.reportTrialSignup();
    expect(gtag).not.toHaveBeenCalled();
  });

  it('sends only where the conversion goes, once, and waits for Google’s tag', async () => {
    const google = await fresh();
    google.startGoogleTag(REAL_ID);
    const gtag = vi.fn((...args: unknown[]) => {
      (args[2] as { event_callback: () => void }).event_callback();
    });
    window.gtag = gtag;
    await google.reportConversion('AbC-123');
    await google.reportConversion('AbC-123');
    expect(gtag).toHaveBeenCalledTimes(1);
    expect(gtag).toHaveBeenCalledWith('event', 'conversion', {
      send_to: `${google.GOOGLE_ADS_ID}/AbC-123`,
      event_callback: expect.any(Function),
    });
    expect(Object.keys(gtag.mock.calls[0]![2] as object).sort()).toEqual([
      'event_callback',
      'send_to',
    ]);
  });

  it('goes on after 1.5 s when Google’s tag never answers (blocked)', async () => {
    vi.useFakeTimers();
    try {
      const google = await fresh();
      google.startGoogleTag(REAL_ID);
      window.gtag = vi.fn();
      let done = false;
      void google.reportConversion('AbC-123').then(() => (done = true));
      await vi.advanceTimersByTimeAsync(1400);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no conversion whose label is a placeholder', async () => {
    const google = await fresh();
    google.startGoogleTag(REAL_ID);
    const gtag = vi.fn();
    window.gtag = gtag;
    await google.reportConversion('DEMO_LABEL_PLACEHOLDER');
    await google.reportConversion('SIGNUP_LABEL_PLACEHOLDER');
    expect(gtag).not.toHaveBeenCalled();
  });

  it('sends a demo request and a trial account to their own actions', async () => {
    const google = await fresh();
    google.startGoogleTag(REAL_ID);
    const gtag = vi.fn((...args: unknown[]) => {
      (args[2] as { event_callback: () => void }).event_callback();
    });
    window.gtag = gtag;
    await google.reportDemoRequest();
    await google.reportTrialSignup();
    expect(gtag.mock.calls.map((call) => (call[2] as { send_to: string }).send_to)).toEqual([
      `${google.GOOGLE_ADS_ID}/${google.DEMO_CONVERSION_LABEL}`,
      `${google.GOOGLE_ADS_ID}/${google.SIGNUP_CONVERSION_LABEL}`,
    ]);
  });
});

describe('leaving the tag behind', () => {
  it('loads a page the tag may not run on afresh, only once it was started', async () => {
    const google = await fresh();
    const reload = vi.fn();
    google.leaveGoogleTagBehind('/login', reload);
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();

    google.startGoogleTag(REAL_ID);
    for (const path of ['/pricing', '/hi/contact', '/signup/verify']) {
      google.leaveGoogleTagBehind(path, reload);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reload).not.toHaveBeenCalled();
    for (const path of ['/privacy', '/login', '/admin/subscription', '/t/DEMO0000TABLE001']) {
      google.leaveGoogleTagBehind(path, reload);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reload).toHaveBeenCalledTimes(4);
  });

  it('waits for a conversion in flight first', async () => {
    vi.useFakeTimers();
    try {
      const google = await fresh();
      google.startGoogleTag(REAL_ID);
      window.gtag = vi.fn();
      void google.reportConversion('AbC-123');
      const reload = vi.fn();
      google.leaveGoogleTagBehind('/login', reload);
      await vi.advanceTimersByTimeAsync(1000);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
