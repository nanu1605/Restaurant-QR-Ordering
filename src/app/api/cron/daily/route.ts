import { NextResponse } from 'next/server';

import { sendAnnouncementEmails } from '@/features/announcements/email';
import { removeDuePersonalData, removeOldExports } from '@/features/closure/cleanup';
import { fillHindiNames, HINDI_RUN_MS } from '@/features/menu/hindi-names';
import { todayInIndia } from '@/features/platform/platform';
import { checkRazorpay } from '@/features/platform/razorpay-check';
import { removeOldImportPhotos } from '@/features/menu-import/cleanup';
import { sendSubscriptionReminders } from '@/features/subscriptions/reminders';
import { SCREENSHOT_BUCKET } from '@/features/support/support';
import { cronAuthorised, cronStep } from '@/lib/cron';
import { emailConfig } from '@/lib/email/resend';
import { getPublicEnv } from '@/lib/env';
import { addDays } from '@/lib/date-range';
import { runExclusive } from '@/lib/jobs';
import { razorpayConfig } from '@/lib/razorpay/razorpay';
import { createAdminClient } from '@/lib/supabase/admin';

const noStore = { 'Cache-Control': 'no-store' };

// The Hindi name sweep leases up to 500 names and makes the model calls five at a time; it
// starts none after HINDI_RUN_MS. The announcement emails, after the reminders, start none after
// ANNOUNCEMENT_RUN_MS. What either leaves waits for the minute job or the next night.
export const maxDuration = 300;
const ANNOUNCEMENT_RUN_MS = 150_000;

type Admin = ReturnType<typeof createAdminClient>;

/** One step of the nightly job, recorded in cron_runs (docs/DECISIONS.md SA-11). */
const step = <T>(admin: Admin, name: string, run: () => Promise<T>) =>
  cronStep(admin, 'daily', name, run);

/**
 * Daily housekeeping, called by the server's scheduler (deploy/vps/config/scheduler; spec §14.6,
 * docs/DECISIONS.md P7-20, P8-12, HN-8): the super-admin snapshots (SA-9),
 * first, before signups are cleaned up; then menu import photo cleanup,
 * subscription reminder emails, then announcements on their first day (SA-83,
 * VPS-28; both skipped until Resend is set up), Hindi names that menu edits didn't
 * fill (skipped without a menu import key), website signups older than a
 * week (W-9), the details the ad form log keeps of leads not added, and of
 * tests, after 30 days (SA-116), password resets older than a day (P11-6),
 * storefront photos of signups that never finished (P11-12), support screenshots of requests
 * that were never sent (SA-42), email log rows older than 30 days (SA-87),
 * kitchen tickets older than 30 days (P11-24),
 * personal data of accounts closed for 30 days (SA-97), then data export files
 * past their link's 24 hours or made before that removal (SA-93). Alongside, the
 * Razorpay check flags payments Razorpay took, and refunds it made, that nobody
 * recorded (SA-111; skipped without the Razorpay keys).
 */
export async function GET(request: Request) {
  if (!cronAuthorised(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  }
  const admin = createAdminClient();
  const email = emailConfig();
  if (!email) console.warn('[cron/daily] reminders skipped: RESEND_API_KEY or EMAIL_FROM not set');
  const razorpay = razorpayConfig();

  // Counts today's signups before the cleanup below can delete any.
  const snapshot = await step(admin, 'metrics snapshot', async () => {
    const { data, error } = await admin.rpc('platform_metrics_snapshot', {});
    if (error) throw new Error(error.message);
    return data;
  });
  const today = todayInIndia();
  const reminderEmails = step(admin, 'reminders', async () =>
    email
      ? sendSubscriptionReminders(admin, email, getPublicEnv().NEXT_PUBLIC_APP_URL)
      : { skipped: true },
  );
  const closedAccountRemoval = step(admin, 'closed account removal', () =>
    removeDuePersonalData(admin),
  );
  const [
    usage,
    menuImports,
    reminders,
    announcements,
    hindiNames,
    signups,
    leadIntake,
    passwordResets,
    emailLog,
    kitchenTickets,
    storefrontPhotos,
    supportScreenshots,
    supportSessions,
    closedAccounts,
    dataExports,
    razorpayCheck,
  ] = await Promise.all([
    // Recounts the last few business days (late payments, voids), in its own transaction.
    step(admin, 'usage snapshot', async () => {
      const { data, error } = await admin.rpc('platform_metrics_backfill_usage', {
        p_from: addDays(today, -4),
        p_to: today,
      });
      if (error) throw new Error(error.message);
      return { rows: data };
    }),
    step(admin, 'menu import cleanup', () => removeOldImportPhotos(admin)),
    reminderEmails,
    // After the reminders: one email at a time under Resend's limit (SA-83). After a run already
    // going in this process too (the minute job's leaves out one starting later today).
    reminderEmails.then(() =>
      step(admin, 'announcement emails', async () =>
        email
          ? runExclusive(
              'announcement_emails',
              ANNOUNCEMENT_RUN_MS,
              (run) =>
                sendAnnouncementEmails(admin, email, getPublicEnv().NEXT_PUBLIC_APP_URL, { run }),
              { ifBusy: 'wait' },
            )
          : { skipped: true },
      ),
    ),
    // A run already going in this process (the minute job's) goes once more instead of this one.
    step(admin, 'hindi names', () =>
      runExclusive('hindi_names', HINDI_RUN_MS, (run) =>
        fillHindiNames(admin, { run, maxNames: 500 }),
      ),
    ),
    step(admin, 'signup cleanup', async () => {
      const { data, error } = await admin.rpc('site_signups_cleanup');
      if (error) throw new Error(error.message);
      return { deleted: data };
    }),
    step(admin, 'lead intake tidy', async () => {
      const { data, error } = await admin.rpc('intake_tidy');
      if (error) throw new Error(error.message);
      return { cleared: data };
    }),
    step(admin, 'password reset cleanup', async () => {
      const { data, error } = await admin.rpc('password_resets_cleanup');
      if (error) throw new Error(error.message);
      return { deleted: data };
    }),
    step(admin, 'email log cleanup', async () => {
      const { data, error } = await admin.rpc('email_log_cleanup');
      if (error) throw new Error(error.message);
      return { deleted: data };
    }),
    step(admin, 'kitchen ticket cleanup', async () => {
      const { data, error } = await admin.rpc('kitchen_tickets_cleanup');
      if (error) throw new Error(error.message);
      return { deleted: data };
    }),
    step(admin, 'storefront photo cleanup', async () => {
      const { data: paths, error } = await admin.rpc('storefront_photos_to_remove', {
        p_limit: 500,
      });
      if (error) throw new Error(error.message);
      if (paths.length > 0) {
        const removed = await admin.storage.from('storefront-photos').remove(paths);
        if (removed.error) throw new Error(removed.error.message);
      }
      return { deleted: paths.length };
    }),
    // Pages of 500 until done (at most 10,000 a night).
    step(admin, 'support screenshot cleanup', async () => {
      let deleted = 0;
      for (let round = 0; round < 20; round++) {
        const { data: paths, error } = await admin.rpc('support_screenshots_to_remove', {
          p_limit: 500,
        });
        if (error) throw new Error(error.message);
        if (paths.length > 0) {
          const removed = await admin.storage.from(SCREENSHOT_BUCKET).remove(paths);
          if (removed.error) throw new Error(removed.error.message);
        }
        deleted += paths.length;
        if (paths.length < 500) break;
      }
      return { deleted };
    }),
    // Support windows that ran out (access already ended on time; SA-48).
    step(admin, 'support session cleanup', async () => {
      const { data, error } = await admin.rpc('support_sessions_close_expired');
      if (error) throw new Error(error.message);
      return { closed: data };
    }),
    closedAccountRemoval,
    // After the removal: it also takes the copies made before it.
    closedAccountRemoval.then(() =>
      step(admin, 'data export cleanup', () => removeOldExports(admin)),
    ),
    // Only reads Razorpay and flags; recording stays the team's (Record from Razorpay).
    step(admin, 'razorpay check', async () =>
      razorpay ? checkRazorpay(admin, razorpay) : { skipped: true },
    ),
  ]);
  const ok = [
    snapshot,
    usage,
    menuImports,
    reminders,
    announcements,
    hindiNames,
    signups,
    leadIntake,
    passwordResets,
    emailLog,
    kitchenTickets,
    storefrontPhotos,
    supportScreenshots,
    supportSessions,
    closedAccounts,
    dataExports,
    razorpayCheck,
  ].every((result) => result !== null);
  return NextResponse.json(
    {
      ok,
      snapshot,
      usage,
      menuImports,
      reminders,
      announcements,
      hindiNames,
      signups,
      leadIntake,
      passwordResets,
      emailLog,
      kitchenTickets,
      storefrontPhotos,
      supportScreenshots,
      supportSessions,
      closedAccounts,
      dataExports,
      razorpayCheck,
    },
    { status: ok ? 200 : 500, headers: noStore },
  );
}
