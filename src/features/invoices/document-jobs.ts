import 'server-only';

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';
import { z } from 'zod';

import { emailConfig, sendEmail, sendFailure, type EmailConfig } from '@/lib/email/resend';
import { getPublicEnv } from '@/lib/env';
import { runExclusive, type JobRun } from '@/lib/jobs';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

import { drawAndStoreUnsignedPdf, getTaxDocumentSnapshot, TAX_DOCUMENT_KINDS } from './documents';
import { taxDocumentEmail, taxDocumentEmailKey } from './email';
import { taxDocumentFilename, type TaxDocumentSnapshot } from './pdf/snapshot';

/**
 * The tax documents job (docs/DECISIONS.md SA-109, VPS-25; job kind 'tax_documents'): each run
 * tries again the invoices and credit notes whose issuing failed, draws the unsigned PDF of every
 * document that has none (for one that isn't signed, that queues its email), and sends the emails
 * due, one at a time, at least 600 ms apart (Resend takes two a second), each with the PDF the
 * restaurant receives attached. The database decides what is due and when an email is tried again
 * (public.tax_document_email_claim, public.tax_document_email_outcome); a run takes one row at a
 * time with `for update skip locked` and a lease, so two runs never send the same email. The three
 * steps go whatever happened in the one before, and what goes wrong with one document is that
 * document's alone, so no document holds back another's PDF or email. A run logs one line, of
 * counts and document numbers, when it did anything.
 */

type Admin = SupabaseClient<Database>;

/**
 * How long a run keeps starting work (docs/DECISIONS.md VPS-25): what it started then finishes,
 * well inside the minute job's 300 s.
 */
export const TAX_DOCUMENTS_RUN_MS = 120_000;
/** What one run starts at most of each step; the next run takes the rest. */
export const TAX_DOCUMENT_RUN_LIMITS = { retries: 20, draws: 20, sends: 50 };
/**
 * No email is sent 23 hours or more after its first try: Resend keeps an idempotency key for 24
 * hours. The database's claim keeps to it; the run checks again by its own clock before sending.
 */
export const EMAIL_WINDOW_MS = 23 * 60 * 60_000;
/** Resend's trouble answers in a row that end a run's sends: the next run tries again. */
const UNAVAILABLE_TO_STOP = 3;
/** Refusals in a row that point at the setup (EMAIL_FROM) rather than at addresses. */
const REFUSALS_TO_PAUSE = 3;
const PAUSE_MS = 30 * 60_000;
/**
 * How long this server leaves alone a document it couldn't draw, for whatever reason (most likely
 * a bug, which Health's PDFs waiting shows): it is tried again after, and no other waits on it.
 */
const UNDRAWABLE_WAIT_MS = 6 * 60 * 60_000;

// In this process, as the job gates are (on globalThis: Next can bundle this file more than once):
// until when emails wait after refusals in a row, and the documents that couldn't be drawn.
const STATE = Symbol.for('menumesh.taxDocumentJobs');
type State = { emailsPausedUntil: number; undrawable: Map<string, number> };
function state(): State {
  const holder = globalThis as { [STATE]?: State };
  return (holder[STATE] ??= { emailsPausedUntil: -Infinity, undrawable: new Map() });
}

const NUMBER = /^(MM|CN)\/[0-9]{4}-[0-9]{2}\/[0-9]{5}$/;

const retriedSchema = z
  .object({
    kind: z.enum(TAX_DOCUMENT_KINDS),
    outcome: z.enum(['issued', 'pending', 'held', 'unmatched']),
  })
  .nullable();

const toDrawSchema = z.array(
  z.object({ kind: z.enum(TAX_DOCUMENT_KINDS), id: z.uuid(), number: z.string().regex(NUMBER) }),
);

const claimSchema = z.object({
  failed: z.number().int().min(0),
  no_recipient: z.number().int().min(0),
  email: z
    .object({
      id: z.uuid(),
      kind: z.enum(TAX_DOCUMENT_KINDS),
      document_id: z.uuid(),
      number: z.string().regex(NUMBER),
      generation: z.number().int().min(1),
      attempt: z.number().int().min(1),
      first_attempt_at: z.string().min(1),
      recipients: z.array(z.string().min(1)).min(1),
      reply_to: z.string().nullable(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      pdf: z.string().min(1),
    })
    .nullable(),
});
type ClaimedEmail = NonNullable<z.infer<typeof claimSchema>['email']>;

const statusSchema = z.enum(['sent', 'refused', 'pending', 'failed', 'no_recipient', 'stale']);

export type TaxDocumentsRun = {
  /** Documents whose issuing failed, tried again: issued, still failing, or held for the CA. */
  issued: { tried: number; issued: number; pending: number; held: number };
  /** Unsigned PDFs drawn and stored, and the numbers of those that couldn't be drawn. */
  pdfs: { drawn: number; failed: string[] };
  /**
   * Emails sent, sent already (Resend had the key), refused, to be tried again, failed (out of
   * time, or nothing to attach) and with no one to send to.
   */
  emails: {
    sent: number;
    alreadySent: number;
    refused: number;
    retried: number;
    failed: number;
    noRecipient: number;
  };
  /**
   * Why a step ended early: a database call failed (issuing again or drawing ended there, and the
   * steps after still ran), Resend kept failing, or it refused three in a row.
   */
  stopped?: 'database' | 'unavailable' | 'refused';
};

/** Step 1: documents whose issuing failed and are due again, one at a time. False: the database. */
async function retryIssuing(
  admin: Admin,
  run: JobRun,
  limit: number,
  counts: TaxDocumentsRun['issued'],
): Promise<boolean> {
  while (counts.tried < limit && !run.stopping()) {
    const { data, error } = await admin.rpc('tax_document_pending_retry', {});
    const tried = retriedSchema.safeParse(data);
    if (error || !tried.success) return false;
    if (!tried.data) break;
    counts.tried += 1;
    counts[tried.data.outcome === 'unmatched' ? 'pending' : tried.data.outcome] += 1;
  }
  return true;
}

/**
 * Step 2: documents with no unsigned PDF, drawn from their copies and stored. False only when the
 * list of them can't be had: whatever stops one document (the renderer refusing its text or layout,
 * a drawing that changed, a bug, the database refusing or failing to store it) is that document's,
 * which this server then leaves alone for 6 hours, naming it in the round's line, and draws the
 * rest. (Signing on the PC draws a document's PDF itself when it has none, so none waits on this.)
 */
async function drawPdfs(
  admin: Admin,
  run: JobRun,
  limit: number,
  at: number,
  counts: TaxDocumentsRun['pdfs'],
): Promise<boolean> {
  const { undrawable: skipped } = state();
  for (const [id, until] of skipped) if (until <= at) skipped.delete(id);
  if (run.stopping()) return true;
  const { data, error } = await admin.rpc('tax_documents_to_draw', {
    p_limit: limit,
    p_exclude: [...skipped.keys()],
  });
  const listed = toDrawSchema.safeParse(data);
  if (error || !listed.success) return false;
  for (const doc of listed.data) {
    if (run.stopping()) break;
    try {
      const snapshot = await getTaxDocumentSnapshot(admin, doc.id, doc.kind);
      // Documents are never deleted: none is missing unless it was a moment ago.
      if (!snapshot) continue;
      await drawAndStoreUnsignedPdf(snapshot, admin);
      counts.drawn += 1;
    } catch {
      skipped.set(doc.id, at + UNDRAWABLE_WAIT_MS);
      counts.failed.push(doc.number);
    }
  }
  return true;
}

type Outcome = {
  outcome: 'sent' | 'refused' | 'retry' | 'expired' | 'no_recipient';
  /** How the try went, for the run's own counts. */
  why:
    | 'sent'
    | 'already_sent'
    | 'refused'
    | 'unavailable'
    | 'in_flight'
    | 'unreadable'
    | 'expired'
    | 'no_recipient';
  providerId?: string;
  error?: string;
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Whether text is an address (zod's pattern, which the database's list of recipients keeps to). */
const isAddress = (text: string | null) => z.email().safeParse(text ?? '').success;

/** The reply address when it is one: it becomes a header (Resend's reply_to). */
const replyTo = (address: string | null) => (isAddress(address) ? address! : undefined);

const UNREADABLE = 'The document’s copy could not be read';

/**
 * One try of a claimed email: sent under its key with its PDF, or why not. `started` marks a send
 * starting, for the pacing. Only addresses go in `to` (one that isn't would have Resend refuse the
 * email for everyone); with none left there is no one to send it to. A copy that can't be read (a
 * database error, or one that doesn't parse) is a try again on the email's schedule; were the
 * database down, recording that fails too and the round's sends end there.
 */
async function tryEmail(
  admin: Admin,
  config: EmailConfig,
  appUrl: string,
  email: ClaimedEmail,
  now: () => number,
  started: () => void,
): Promise<Outcome> {
  if (now() - Date.parse(email.first_attempt_at) >= EMAIL_WINDOW_MS) {
    return { outcome: 'expired', why: 'expired' };
  }
  const to = email.recipients.filter(isAddress);
  if (to.length === 0) return { outcome: 'no_recipient', why: 'no_recipient' };
  let doc: TaxDocumentSnapshot | null;
  try {
    doc = await getTaxDocumentSnapshot(admin, email.document_id, email.kind);
  } catch {
    doc = null;
  }
  if (!doc || doc.number !== email.number) {
    return { outcome: 'retry', why: 'unreadable', error: UNREADABLE };
  }
  const pdf = Buffer.from(email.pdf, 'base64');
  if (sha256(pdf) !== email.sha256) {
    return { outcome: 'retry', why: 'unreadable', error: 'The PDF did not arrive whole' };
  }
  const content = taxDocumentEmail(doc, appUrl);

  started();
  try {
    const id = await sendEmail(config, {
      to,
      ...content,
      replyTo: replyTo(email.reply_to),
      attachments: [{ filename: taxDocumentFilename(email.number), content: pdf }],
      idempotencyKey: taxDocumentEmailKey(email.kind, email.document_id, email.generation),
    });
    return { outcome: 'sent', why: 'sent', providerId: id };
  } catch (error) {
    const failure = sendFailure(error);
    const message = error instanceof Error ? error.message : String(error);
    // 409 for the key: Resend holds an email for it already.
    if (failure === 'already_sent') return { outcome: 'sent', why: 'already_sent' };
    // 400 or 422: an email Resend won't take, such as a bad address.
    if (failure === 'refused') return { outcome: 'refused', why: 'refused', error: message };
    // No answer, 401, 403, 429, 5xx; or Resend still busy with the key.
    return { outcome: 'retry', why: failure, error: message };
  }
}

/** Step 3: the emails due, one at a time and paced, until none is due or the run stops. */
async function sendEmails(
  admin: Admin,
  config: EmailConfig,
  appUrl: string,
  run: JobRun,
  { limit, pauseMs, now }: { limit: number; pauseMs: number; now: () => number },
  counts: TaxDocumentsRun['emails'],
): Promise<TaxDocumentsRun['stopped']> {
  let refusedInARow = 0;
  let unavailableInARow = 0;
  let lastStart = -Infinity;
  for (let taken = 0; taken < limit;) {
    // Send starts at least pauseMs apart: Resend takes two a second.
    const wait = lastStart + pauseMs - now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (run.stopping()) break;

    const claimed = await admin.rpc('tax_document_email_claim', {});
    const parsed = claimSchema.safeParse(claimed.data);
    if (claimed.error || !parsed.success) return 'database';
    const claim = parsed.data;
    counts.failed += claim.failed;
    counts.noRecipient += claim.no_recipient;
    const email = claim.email;
    if (!email) break;
    taken += 1;

    let tried: Outcome;
    try {
      tried = await tryEmail(admin, config, appUrl, email, now, () => (lastStart = now()));
    } catch {
      // A bug writing this document's email, say. A send's own errors are its outcome, so this
      // threw before sending: a try again on the email's schedule, holding back no other email.
      tried = { outcome: 'retry', why: 'unreadable', error: 'The email could not be prepared' };
    }
    const recorded = await admin.rpc('tax_document_email_outcome', {
      p_email_id: email.id,
      p_generation: email.generation,
      p_attempt: email.attempt,
      p_outcome: tried.outcome,
      ...(tried.providerId ? { p_provider_id: tried.providerId } : {}),
      ...(tried.error ? { p_error: tried.error } : {}),
    });
    // Sent but not recorded: the next run sends it again under its key, and Resend sends no other.
    const status = statusSchema.safeParse(recorded.data);
    if (recorded.error || !status.success) return 'database';
    if (status.data === 'sent') counts[tried.why === 'already_sent' ? 'alreadySent' : 'sent'] += 1;
    else if (status.data === 'refused') counts.refused += 1;
    else if (status.data === 'pending') counts.retried += 1;
    else if (status.data === 'failed') counts.failed += 1;
    else if (status.data === 'no_recipient') counts.noRecipient += 1;

    if (tried.outcome === 'sent') {
      refusedInARow = 0;
      unavailableInARow = 0;
    } else if (tried.why === 'refused') {
      refusedInARow += 1;
      if (refusedInARow >= REFUSALS_TO_PAUSE) {
        state().emailsPausedUntil = now() + PAUSE_MS;
        return 'refused';
      }
    } else if (tried.why === 'unavailable') {
      unavailableInARow += 1;
      if (unavailableInARow >= UNAVAILABLE_TO_STOP) return 'unavailable';
    }
  }
  return undefined;
}

/** The run's one log line, when it did anything: counts and document numbers, never addresses. */
function report(result: TaxDocumentsRun) {
  const { issued, pdfs, emails } = result;
  const done =
    issued.tried +
    pdfs.drawn +
    pdfs.failed.length +
    Object.values(emails).reduce((sum, count) => sum + count, 0);
  if (done === 0 && !result.stopped) return;
  const line = JSON.stringify(result);
  // A document that couldn't be drawn is most likely a bug, a database step that failed needs a
  // look if it lasts, and three refusals in a row point at EMAIL_FROM.
  if (pdfs.failed.length > 0 || result.stopped === 'database' || result.stopped === 'refused') {
    console.error('[tax-documents]', line);
  } else {
    console.info('[tax-documents]', line);
  }
}

/**
 * One run of the job, starting no work once `run` says stop: issuing again, drawing, then the
 * emails (when Resend is set up, and not paused after three refusals in a row in this process),
 * each step whatever happened in the one before: a database call that fails ends its step, which
 * the next run resumes, and the claim of the emails fails on its own if the database is down.
 */
export async function runTaxDocumentJobs(
  admin: Admin,
  {
    email,
    appUrl,
    run,
    pauseMs = 600,
    limits = TAX_DOCUMENT_RUN_LIMITS,
    now = Date.now,
  }: {
    email: EmailConfig | null;
    appUrl: string;
    run: JobRun;
    pauseMs?: number;
    limits?: typeof TAX_DOCUMENT_RUN_LIMITS;
    now?: () => number;
  },
): Promise<TaxDocumentsRun> {
  const result: TaxDocumentsRun = {
    issued: { tried: 0, issued: 0, pending: 0, held: 0 },
    pdfs: { drawn: 0, failed: [] },
    emails: { sent: 0, alreadySent: 0, refused: 0, retried: 0, failed: 0, noRecipient: 0 },
  };
  const issuing = await retryIssuing(admin, run, limits.retries, result.issued);
  const drawing = await drawPdfs(admin, run, limits.draws, now(), result.pdfs);
  const sending =
    email && now() >= state().emailsPausedUntil
      ? await sendEmails(
          admin,
          email,
          appUrl,
          run,
          { limit: limits.sends, pauseMs, now },
          result.emails,
        )
      : undefined;
  const stopped = issuing && drawing ? sending : 'database';
  if (stopped) result.stopped = stopped;
  report(result);
  return result;
}

/**
 * Runs the job once the action has answered (a signed PDF uploaded; a payment or a refund recorded
 * by hand or from Razorpay; an invoice reissued or credited in error; an email queued again), so
 * that what it issued or queued is drawn and sent at once. One run at a time in this process; a
 * request while one runs makes it go once more. What a run leaves, the minute job takes.
 */
export function startTaxDocumentJobs(): void {
  after(() =>
    runExclusive('tax_documents', TAX_DOCUMENTS_RUN_MS, (run) =>
      runTaxDocumentJobs(createAdminClient(), {
        email: emailConfig(),
        appUrl: getPublicEnv().NEXT_PUBLIC_APP_URL,
        run,
      }),
    ).catch((error: unknown) => console.error('[tax-documents] run failed', error)),
  );
}
