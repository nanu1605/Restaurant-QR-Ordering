import { withSentryConfig } from '@sentry/nextjs/config';
import type { NextConfig } from 'next';

type RemotePattern = Exclude<
  NonNullable<NextConfig['images']>['remotePatterns'],
  undefined
>[number];

/**
 * Menu photos and logos come from Supabase Storage's public buckets and are
 * resized by next/image for the customer menu (spec §13.1 performance).
 */
function storageImages(): { patterns: RemotePattern[]; local: boolean } {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw) return { patterns: [], local: false };
  const url = new URL(raw);
  return {
    patterns: [
      {
        protocol: url.protocol === 'https:' ? 'https' : 'http',
        hostname: url.hostname,
        port: url.port,
        pathname: '/storage/v1/object/public/**',
        // No `search`: image URLs carry ?v=<updated_at> so replaced photos refresh.
      },
    ],
    local: ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
  };
}

const images = storageImages();

// Set by the Dockerfile only: the web image runs the standalone server (docs/DECISIONS.md VPS-13).
// Without it nothing changes: CI, e2e and smoke keep `next start`, and a Windows build
// makes no symlinks.
const standalone = process.env.NEXT_OUTPUT === 'standalone';

/** Static security headers; the per-request Content-Security-Policy is set in src/proxy.ts. */
const SECURITY_HEADERS = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Screen wake lock (the board tablets) stays allowed.
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  // No includeSubDomains: other subdomains of the domain are not ours to promise.
  { key: 'Strict-Transport-Security', value: 'max-age=63072000' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  output: standalone ? 'standalone' : undefined,
  // One ID per build, set by the VPS build (.github/workflows/vps-build.yml). On Vercel, Skew
  // Protection used it to send a page's server actions to the deployment that served the page
  // (docs/DECISIONS.md P10-11); on the server a page from an older build gets the Refresh
  // prompt instead (VPS-8).
  deploymentId: process.env.DEPLOYMENT_ID,
  async headers() {
    return [{ source: '/:path*', headers: SECURITY_HEADERS }];
  },
  // The policies are English only (src/app/(site)/(en)/(legal)/), so their /hi addresses lead
  // there. Temporary, in case they get Hindi twins (docs/DECISIONS.md W-16).
  async redirects() {
    return [
      {
        source: '/hi/:policy(terms|privacy|refund|shipping)',
        destination: '/:policy',
        permanent: false,
      },
      // Moved into the Money group (docs/SUPER_ADMIN_PLAN.md 12c).
      {
        source: '/super/subscriptions',
        destination: '/super/money/subscriptions',
        permanent: false,
      },
    ];
  },
  images: {
    remotePatterns: images.patterns,
    // Next.js 16 refuses to optimise images from local addresses. Only the
    // local Supabase stack (dev and CI) serves from one.
    dangerouslyAllowLocalIP: images.local,
    // Resized images are kept on the VPS's disk, shared with the database. Next.js's own cap is
    // half of what is free at start (docs/DECISIONS.md VPS-18, VPS-24).
    ...(standalone ? { maximumDiskCacheSize: 500_000_000 } : {}),
  },
  experimental: {
    // A menu CSV may be up to 1 MB (docs/DECISIONS.md P7-16); the default limit is 1 MB.
    serverActions: { bodySizeLimit: '2mb' },
  },
  // GST invoices and credit notes are drawn on the server with pdf-lib and fontkit
  // (docs/DECISIONS.md SA-107). Loaded by Node as they ship, not bundled: the same files the unit
  // tests draw with, so a document's bytes don't depend on how a build bundles them.
  serverExternalPackages: ['pdf-lib', '@pdf-lib/fontkit'],
  // The invoice fonts are read from disk when a PDF is drawn, which file tracing can't follow:
  // every route's trace takes them, so the standalone output has them (the Dockerfile checks).
  outputFileTracingIncludes: { '/*': ['src/features/invoices/fonts/*'] },
};

/**
 * Sentry (docs/DECISIONS.md P10-3): errors only, so tracing, replay and debug
 * code are left out of the bundle. Browsers send to Sentry directly: a relay on
 * our origin would forward our cookies too. Source maps are uploaded only where
 * the Sentry build token is set (the deploy workflow).
 */
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  silent: !process.env.SENTRY_AUTH_TOKEN,
  telemetry: false,
  suppressOnRouterTransitionStartWarning: true,
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeTracing: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true,
  },
});
