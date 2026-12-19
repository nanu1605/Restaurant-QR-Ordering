import { describe, expect, it } from 'vitest';

import { isGoogleTagPath } from '@/features/site/google-ads';
import { contentSecurityPolicy } from '@/lib/csp';

const directives = (policy: string) =>
  Object.fromEntries(policy.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));

describe('content security policy (docs/DECISIONS.md P9-9)', () => {
  it('allows scripts by nonce only, and Supabase over https and wss', () => {
    const policy = directives(
      contentSecurityPolicy({
        nonce: 'abc',
        appUrl: 'https://menumesh.in',
        supabaseUrl: 'https://x.supabase.co',
        dev: false,
      }),
    );
    expect(policy['script-src']).toEqual([
      "'self'",
      "'nonce-abc'",
      "'strict-dynamic'",
      'https://*.razorpay.com',
      'https://challenges.cloudflare.com',
    ]);
    expect(policy['frame-src']).toEqual([
      'https://*.razorpay.com',
      'https://challenges.cloudflare.com',
    ]);
    expect(policy['connect-src']).toEqual([
      "'self'",
      'https://x.supabase.co',
      'wss://x.supabase.co',
      'https://*.razorpay.com',
    ]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    expect(policy['object-src']).toEqual(["'none'"]);
    expect(policy['upgrade-insecure-requests']).toEqual([]);
  });

  it('keeps local http working and adds eval only in development', () => {
    const local = directives(
      contentSecurityPolicy({
        nonce: 'n',
        appUrl: 'http://localhost:3000',
        supabaseUrl: 'http://127.0.0.1:54321',
        dev: true,
      }),
    );
    expect(local['connect-src']).toContain('ws://127.0.0.1:54321');
    expect(local['img-src']).toContain('http://127.0.0.1:54321');
    expect(local['script-src']).toContain("'unsafe-eval'");
    expect(local).not.toHaveProperty('upgrade-insecure-requests');
  });

  it('lets the browser reach Sentry and PostHog only when they are on', () => {
    const on = directives(
      contentSecurityPolicy({
        nonce: 'n',
        appUrl: 'https://menumesh.in',
        supabaseUrl: 'https://x.supabase.co',
        sentryDsn: 'https://abc@o12.ingest.de.sentry.io/34',
        posthogHost: 'https://eu.i.posthog.com',
        dev: false,
      }),
    );
    expect(on['connect-src']).toEqual(
      expect.arrayContaining([
        'https://o12.ingest.de.sentry.io',
        'https://eu.i.posthog.com',
        'https://eu-assets.i.posthog.com',
      ]),
    );
    const off = directives(
      contentSecurityPolicy({
        nonce: 'n',
        appUrl: 'https://menumesh.in',
        supabaseUrl: 'https://x.supabase.co',
        dev: false,
      }),
    );
    expect(off['connect-src']!.join(' ')).not.toMatch(/sentry|posthog/);
  });

  it('adds Google’s tag and Google Ads only on the website pages the tag may load on', () => {
    const base = {
      nonce: 'n',
      appUrl: 'https://menumesh.in',
      supabaseUrl: 'https://x.supabase.co',
      sentryDsn: 'https://abc@o12.ingest.de.sentry.io/34',
      posthogHost: 'https://eu.i.posthog.com',
      dev: false,
    };
    const today = contentSecurityPolicy(base);
    // Menus, panels, the login and the policies keep the policy byte for byte (W-24).
    for (const path of [
      '/t/DEMO0000TABLE001',
      '/admin',
      '/admin/subscription',
      '/staff',
      '/super',
      '/login',
      '/privacy',
      '/terms',
      '/refund',
      '/shipping',
    ]) {
      expect(contentSecurityPolicy({ ...base, googleAds: isGoogleTagPath(path) }), path).toBe(
        today,
      );
    }

    const before = directives(today);
    for (const path of ['/', '/pricing', '/contact', '/signup', '/signup/verify', '/hi/pricing']) {
      const policy = directives(
        contentSecurityPolicy({ ...base, googleAds: isGoogleTagPath(path) }),
      );
      expect(policy['script-src'], path).toEqual([
        ...before['script-src']!,
        'https://www.googletagmanager.com',
        'https://www.googleadservices.com',
        'https://www.google.com',
      ]);
      expect(policy['img-src'], path).toEqual([
        ...before['img-src']!,
        'https://www.googletagmanager.com',
        'https://www.googleadservices.com',
        'https://googleads.g.doubleclick.net',
        'https://pagead2.googlesyndication.com',
        'https://www.google.com',
        'https://www.google.co.in',
      ]);
      expect(policy['connect-src'], path).toEqual([
        ...before['connect-src']!,
        'https://www.googletagmanager.com',
        'https://www.googleadservices.com',
        'https://googleads.g.doubleclick.net',
        'https://pagead2.googlesyndication.com',
        'https://www.google.com',
        'https://www.google.co.in',
        'https://ad.doubleclick.net',
      ]);
      expect(policy['frame-src'], path).toEqual([
        ...before['frame-src']!,
        'https://www.googletagmanager.com',
      ]);
      // Nothing else moves: scripts still need the nonce, and nothing may frame the site.
      for (const name of Object.keys(before).filter(
        (key) => !['script-src', 'img-src', 'connect-src', 'frame-src'].includes(key),
      )) {
        expect(policy[name], `${path} ${name}`).toEqual(before[name]);
      }
      expect(policy['script-src']).toContain("'strict-dynamic'");
    }
    // Eval in development stays last.
    expect(
      contentSecurityPolicy({ ...base, dev: true, googleAds: true }).match(/script-src [^;]+/)![0],
    ).toMatch(/https:\/\/www\.google\.com 'unsafe-eval'$/);
  });

  it('upgrades requests only when the app itself is on https', () => {
    // A phone on the LAN testing an http build against a hosted Supabase.
    const lan = directives(
      contentSecurityPolicy({
        nonce: 'n',
        appUrl: 'http://192.168.1.20:3000',
        supabaseUrl: 'https://x.supabase.co',
        dev: false,
      }),
    );
    expect(lan['connect-src']).toContain('wss://x.supabase.co');
    expect(lan).not.toHaveProperty('upgrade-insecure-requests');
  });
});
