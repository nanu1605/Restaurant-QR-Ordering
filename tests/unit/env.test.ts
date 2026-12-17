import { describe, expect, it } from 'vitest';

import { parsePublicEnv } from '@/lib/env';
import { parseServerEnv } from '@/lib/env.server';

const validPublic = {
  NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
};

const validServer = {
  SUPABASE_SECRET_KEY: 'sb_secret_test',
  CUSTOMER_COOKIE_SECRET: 'x'.repeat(32),
};

describe('parsePublicEnv', () => {
  it('accepts the required variables and treats empty optionals as unset', () => {
    const env = parsePublicEnv({ ...validPublic, NEXT_PUBLIC_POSTHOG_HOST: '' });
    expect(env.NEXT_PUBLIC_APP_URL).toBe('http://localhost:3000');
    expect(env.NEXT_PUBLIC_POSTHOG_HOST).toBeUndefined();
  });

  it('names every missing or invalid variable', () => {
    expect(() =>
      parsePublicEnv({ NEXT_PUBLIC_APP_URL: 'not a url', NEXT_PUBLIC_SUPABASE_URL: undefined }),
    ).toThrow(
      /NEXT_PUBLIC_APP_URL[\s\S]*NEXT_PUBLIC_SUPABASE_URL[\s\S]*NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY/,
    );
  });
});

describe('parseServerEnv', () => {
  it('applies defaults for optional settings', () => {
    const env = parseServerEnv({ ...validServer, PLATFORM_TRIAL_DAYS: '' });
    expect(env.PLATFORM_TRIAL_DAYS).toBe(14);
    expect(env.PLATFORM_GRACE_DAYS).toBe(7);
    expect(env.MENU_IMPORT_MODEL).toBe('google/gemini-3.8-flash');
    expect(env.MENU_IMPORT_BASE_URL).toBe('https://api.commandcode.ai/provider/v1');
    expect(env.MENU_IMPORT_FALLBACK_BASE_URL).toBe('https://openrouter.ai/api/v1');
    expect(env.MENU_IMPORT_API_KEY).toBeUndefined();
    expect(env.RAZORPAY_API_BASE_URL).toBe('https://api.razorpay.com/v1');
    expect(env.RAZORPAY_KEY_ID).toBeUndefined();
    expect(env.RESEND_API_URL).toBe('https://api.resend.com');
    // System health (14d): optional, with the real addresses by default.
    expect(env.RESEND_WEBHOOK_SECRET).toBeUndefined();
    // Leads from ad lead forms (SA-116): off until set, and Meta's Graph API by default.
    expect(env.LEADS_WEBHOOK_SECRET).toBeUndefined();
    expect(env.GOOGLE_LEADS_KEY).toBeUndefined();
    expect(env.META_LEADS_VERIFY_TOKEN).toBeUndefined();
    expect(env.META_LEADS_APP_SECRET).toBeUndefined();
    expect(env.META_LEADS_PAGE_TOKEN).toBeUndefined();
    expect(env.META_GRAPH_API_URL).toBe('https://graph.facebook.com');
    expect(env.SENTRY_READ_TOKEN).toBeUndefined();
    expect(env.SENTRY_API_URL).toBe('https://sentry.io/api/0');
    expect(env.PRODUCTION_APP_URL).toBe('https://menumesh.in');
    expect(env.STAGING_APP_URL).toBe('https://staging.menumesh.in');
  });

  it('coerces numeric settings and rejects a short cookie secret', () => {
    expect(parseServerEnv({ ...validServer, PLATFORM_GRACE_DAYS: '10' }).PLATFORM_GRACE_DAYS).toBe(
      10,
    );
    expect(() => parseServerEnv({ ...validServer, CUSTOMER_COOKIE_SECRET: 'short' })).toThrow(
      /CUSTOMER_COOKIE_SECRET/,
    );
  });

  it('starts with a short lead intake secret: its route stays off instead (docs/DECISIONS.md SA-116)', () => {
    const env = parseServerEnv({
      ...validServer,
      LEADS_WEBHOOK_SECRET: 'short',
      GOOGLE_LEADS_KEY: '',
      META_LEADS_VERIFY_TOKEN: 'short',
      META_LEADS_APP_SECRET: '',
      META_LEADS_PAGE_TOKEN: 'EAA',
    });
    expect(env.LEADS_WEBHOOK_SECRET).toBe('short');
    expect(env.GOOGLE_LEADS_KEY).toBeUndefined();
    expect(env.META_LEADS_VERIFY_TOKEN).toBe('short');
    expect(env.META_LEADS_APP_SECRET).toBeUndefined();
    expect(env.META_LEADS_PAGE_TOKEN).toBe('EAA');
  });

  it('takes another Graph API address, as the tests’ mock, but only an http one', () => {
    expect(
      parseServerEnv({ ...validServer, META_GRAPH_API_URL: 'http://127.0.0.1:3190/graph' })
        .META_GRAPH_API_URL,
    ).toBe('http://127.0.0.1:3190/graph');
    expect(parseServerEnv({ ...validServer, META_GRAPH_API_URL: '' }).META_GRAPH_API_URL).toBe(
      'https://graph.facebook.com',
    );
    for (const META_GRAPH_API_URL of ['graph.facebook.com', 'ftp://graph.facebook.com']) {
      expect(() => parseServerEnv({ ...validServer, META_GRAPH_API_URL })).toThrow(
        /META_GRAPH_API_URL/,
      );
    }
  });

  it('requires the secret key and the cookie secret', () => {
    expect(() => parseServerEnv({})).toThrow(/SUPABASE_SECRET_KEY[\s\S]*CUSTOMER_COOKIE_SECRET/);
  });

  it('takes an internal Supabase address as an option (docs/DECISIONS.md VPS-20)', () => {
    expect(parseServerEnv(validServer).SUPABASE_INTERNAL_URL).toBeUndefined();
    expect(
      parseServerEnv({ ...validServer, SUPABASE_INTERNAL_URL: '' }).SUPABASE_INTERNAL_URL,
    ).toBeUndefined();
    expect(
      parseServerEnv({ ...validServer, SUPABASE_INTERNAL_URL: 'http://api-gw:8000' })
        .SUPABASE_INTERNAL_URL,
    ).toBe('http://api-gw:8000');
    for (const SUPABASE_INTERNAL_URL of ['api-gw:8000', 'ftp://api-gw', 'not a url']) {
      expect(() => parseServerEnv({ ...validServer, SUPABASE_INTERNAL_URL })).toThrow(
        /SUPABASE_INTERNAL_URL/,
      );
    }
  });

  it('names the visitor to Supabase Auth only when asked (docs/DECISIONS.md VPS-4)', () => {
    expect(parseServerEnv(validServer).SUPABASE_FORWARD_CLIENT_IP).toBe(false);
    expect(
      parseServerEnv({ ...validServer, SUPABASE_FORWARD_CLIENT_IP: '' }).SUPABASE_FORWARD_CLIENT_IP,
    ).toBe(false);
    expect(
      parseServerEnv({ ...validServer, SUPABASE_FORWARD_CLIENT_IP: 'true' })
        .SUPABASE_FORWARD_CLIENT_IP,
    ).toBe(true);
    expect(() =>
      parseServerEnv({ ...validServer, SUPABASE_FORWARD_CLIENT_IP: 'sometimes' }),
    ).toThrow(/SUPABASE_FORWARD_CLIENT_IP/);
  });
});
