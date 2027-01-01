import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://localhost:${PORT}`;
const isCI = Boolean(process.env.CI);
const MOCK_APIS_PORT = 3190;

/**
 * E2E runs against a production build (`next start`) and the local Supabase
 * stack. CI builds in an earlier step, so only the server is started there.
 */
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  workers: isCI ? 1 : undefined,
  reporter: isCI ? [['github'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    // The read-only checks run after each deploy (playwright.smoke.config.ts); here they
    // check the local build.
    { name: 'smoke', testDir: './tests/smoke', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'] },
      // The customer panel is mobile-first (spec §13.1): it runs on the phone only.
      testIgnore: [
        /customer-.*\.spec\.ts/,
        /super-settings\.spec\.ts/,
        /super-support-email\.spec\.ts/,
        /super-invoice-signature\.spec\.ts/,
      ],
    },
    // The public website, the admin menu sheet and colour contrast are checked on a tablet
    // too (docs/DECISIONS.md W-4, B-6, B-7).
    {
      name: 'tablet',
      use: { ...devices['iPad Mini'], browserName: 'chromium' },
      testMatch: /(site|site-demo|site-hindi|admin-nav|contrast)\.spec\.ts/,
    },
    // Customers use phones; Pixel keeps the run on Chromium only. The admin
    // panel is desktop-first (spec §13.3): only its navigation runs on mobile.
    // Live board specs open their own phone for the customer.
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'] },
      testIgnore: [
        /admin-(menu|tables|staff-waiters|settings|read-only)\.spec\.ts/,
        /(live-orders|offline-queue|new-version|staff-board|staff-hindi|billing|reports|super-admin|super-home|super-money|super-gst|super-invoice-signature|super-restaurant-page|super-restaurants|super-settings|super-support|super-support-email|super-support-session|super-growth|super-lead-intake|super-usage|super-revenue|super-team|super-offers|super-announcements|super-system|super-close-account|menu-import|subscription|razorpay-admin|table-service|takeaway|fair-split|kitchen-tickets|menu-addons|security-headers|site-leads|site-google-ads|panels-responsive)\.spec\.ts/,
      ],
    },
    // It changes the platform settings that the pricing and payment-link specs read,
    // so it runs once every other project is done (docs/DECISIONS.md SA-6).
    {
      name: 'platform-settings',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /super-settings\.spec\.ts/,
      dependencies: ['smoke', 'desktop', 'tablet', 'mobile'],
    },
    // It sets the support address in that same row, so it waits for the settings spec.
    {
      name: 'support-email',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /super-support-email\.spec\.ts/,
      dependencies: ['platform-settings'],
    },
    // It switches how invoices are signed (to the signature image), which every spec that issues
    // an invoice reads, so it runs last, on its own (docs/DECISIONS.md SA-113).
    {
      name: 'invoice-signature',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /super-invoice-signature\.spec\.ts/,
      dependencies: ['support-email'],
    },
  ],
  webServer: [
    // Stand-ins for the menu reader, Razorpay and Resend (tests/e2e/mock-apis.mjs).
    {
      command: `node tests/e2e/mock-apis.mjs`,
      url: `http://127.0.0.1:${MOCK_APIS_PORT}/health`,
      env: { MOCK_APIS_PORT: String(MOCK_APIS_PORT) },
      reuseExistingServer: !isCI,
    },
    {
      command: isCI ? `pnpm start --port ${PORT}` : `pnpm build && pnpm start --port ${PORT}`,
      url: `${baseURL}/api/health`,
      reuseExistingServer: !isCI,
      timeout: 180_000,
      // The server reads these at run time, so the build doesn't need them. A
      // reused dev server lacks them: the photo import, payment and email tests then skip.
      env: {
        MENU_IMPORT_API_KEY: 'e2e-menu-reader-key',
        MENU_IMPORT_BASE_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/v1`,
        MENU_IMPORT_FALLBACK_API_KEY: '',
        CRON_SECRET: 'e2e-cron-secret',
        RAZORPAY_KEY_ID: 'rzp_test_e2e',
        RAZORPAY_KEY_SECRET: 'e2e-razorpay-secret',
        RAZORPAY_WEBHOOK_SECRET: 'e2e-webhook-secret',
        RAZORPAY_API_BASE_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/razorpay/v1`,
        RESEND_API_KEY: 're_e2e_resend_key',
        RESEND_API_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/resend`,
        EMAIL_FROM: 'MenuMesh <billing@menumesh.test>',
        // Every sign-in and refresh goes through the client that names the visitor to Auth, as
        // on the VPS. The local Auth leaves Sb-Forwarded-For off (supabase/config.toml has no
        // setting for it), so logins behave as before.
        SUPABASE_FORWARD_CLIENT_IP: 'true',
        // Cloudflare's always-pass test keys; the browser widget is faked (fakeTurnstile).
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
        TURNSTILE_VERIFY_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/turnstile/siteverify`,
        // Signs the Resend webhook in tests (whsec_ + base64 of a test value).
        RESEND_WEBHOOK_SECRET: 'whsec_ZTJlLXJlc2VuZC13ZWJob29rLXNlY3JldC0zMmJ5dGVz',
        // Turn on the ad lead form intake (docs/DECISIONS.md SA-116): each needs 32 characters.
        LEADS_WEBHOOK_SECRET: 'e2e-leads-webhook-secret-0123456789abcdef',
        GOOGLE_LEADS_KEY: 'e2e-google-leads-key-0123456789abcdef',
        // Meta's webhook: the handshake's token, the app secret that signs the test's
        // notifications, and the Page token the stand-in Graph API takes.
        META_LEADS_VERIFY_TOKEN: 'e2e-meta-verify-token-0123456789abcdef',
        META_LEADS_APP_SECRET: 'e2e-meta-app-secret-0123456789abcdef',
        META_LEADS_PAGE_TOKEN: 'EAAe2emetapagetoken0123456789abcdefABCDEF',
        META_GRAPH_API_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/graph`,
        SENTRY_READ_TOKEN: 'e2e-sentry-token',
        SENTRY_ORG: 'menumesh',
        SENTRY_PROJECT: 'menumesh-web',
        SENTRY_API_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/sentry/api/0`,
        PRODUCTION_APP_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/deploy/production`,
        STAGING_APP_URL: `http://127.0.0.1:${MOCK_APIS_PORT}/deploy/staging`,
      },
    },
  ],
});
