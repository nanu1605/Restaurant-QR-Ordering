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

import {
  drawAndStoreUnsignedPdf,
  getTaxDocumentSnapshot,
  TAX_DOCUMENT_KINDS,
  TaxDocumentPdfMismatchError,
} from './documents';
import { taxDocumentEmail, taxDocumentEmailKey } from './email';
import { PdfLayoutError } from './pdf/layout';
import { PdfTextError } from './pdf/render';
import { taxDocumentFilename, type TaxDocumentSnapshot } from './pdf/snapshot';

/**
 * The tax documents job (docs/DECISIONS.md SA-109, VPS-25; job kind 'tax_documents'): each run
 * tries again the invoices and credit notes whose issuing failed, draws the unsigned PDF of every
 * document that has none (for one that isn't signed, that queues its email), and sends the emails
 * due, one at a time, at least 600 ms apart (Resend takes two a second), each with the PDF the
 * restaurant receives attached. The database decides what is due and when an email is tried again
 * (public.tax_document_email_claim, public.tax_document_email_outcome); a run takes one row at a
 * time with `for update skip locked` and a lease, so two runs never send the same email. A run
 * logs one line, of counts and document numbers, when it did anything.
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
/** How long this server leaves alone a document it couldn't draw (a bug: Health shows it). */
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

const statusSchema = z.enum(['sent', 'refused', 'pending', 'failed', 'stale']);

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
  /** Why the run stopped early: a database call failed, Resend kept failing, or refused three. */
  stopped?: 'database' | 'unavailable' | 'refused';
};

/** Errors that mean one document can't be drawn: the renderer's refusals, a changed drawing. */
function undrawable(error: unknown): boolean {
  return (
    error instanceof PdfTextError ||
    error instanceof PdfLayoutError ||
    error instanceof TaxDocumentPdfMismatchError ||
    error instanceof z.ZodError
  );
}

/** Step 1: documents whose issuing failed and are due again, one at a time. False: the database. */
async function retryIssuing(
  admin: Admin,
  run: JobRun,
  limit: number,
  counts: TaxDocumentsRun['issued'],
): Promise<boolean> {
  while (counts.tried < limit && !run.stopping()) {
    const { data, error } = await admin.rpc('tax_document_pending_retry', {});
    if (error) return false;
    const tried = retriedSchema.parse(data);
    if (!tried) break;
    counts.tried += 1;
    counts[tried.outcome === 'unmatched' ? 'pending' : tried.outcome] += 1;
  }
  return true;
}

/** Step 2: documents with no unsigned PDF, drawn from their copies and stored. */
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
  if (error) return false;
  for (const doc of toDrawSchema.parse(data)) {
    if (run.stopping()) break;
    try {
      const snapshot = await getTaxDocumentSnapshot(admin, doc.id, doc.kind);
      // Documents are never deleted: none is missing unless it was a moment ago.
      if (!snapshot) continue;
      await drawAndStoreUnsignedPdf(snapshot, admin);
      counts.drawn += 1;
    } catch (error) {
      if (!undrawable(error)) return false;
      skipped.set(doc.id, at + UNDRAWABLE_WAIT_MS);
      counts.failed.push(doc.number);
    }
  }
  return true;
}

type Outcome = {
  outcome: 'sent' | 'refused' | 'retry' | 'expired';
  /** How the try went, for the run's own counts. */
  why: 'sent' | 'already_sent' | 'refused' | 'unavailable' | 'in_flight' | 'unreadable' | 'expired';
  providerId?: string;
  error?: string;
};

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The reply address when it is one: it becomes a header (Resend's reply_to). */
const replyTo = (address: string | null) => z.email().safeParse(address ?? '').data;

/**
 * One try of a claimed email: sent under its key with its PDF, or why not. `started` marks a send
 * starting, for the pacing. Throws when the database can't be read (the email waits out its lease).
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
  let doc: TaxDocumentSnapshot | null;
  try {
    doc = await getTaxDocumentSnapshot(admin, email.document_id, email.kind);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    doc = null;
  }
  if (!doc || doc.number !== email.number) {
    return { outcome: 'retry', why: 'unreadable', error: 'The document’s copy could not be read' };
  }
  const pdf = Buffer.from(email.pdf, 'base64');
  if (sha256(pdf) !== email.sha256) {
    return { outcome: 'retry', why: 'unreadable', error: 'The PDF did not arrive whole' };
  }

  started();
  try {
    const id = await sendEmail(config, {
      to: email.recipients,
      ...taxDocumentEmail(doc, appUrl),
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
    if (claimed.error) return 'database';
    const claim = claimSchema.parse(claimed.data);
    counts.failed += claim.failed;
    counts.noRecipient += claim.no_recipient;
    const email = claim.email;
    if (!email) break;
    taken += 1;

    let tried: Outcome;
    try {
      tried = await tryEmail(admin, config, appUrl, email, now, () => (lastStart = now()));
    } catch {
      return 'database';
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
    if (recorded.error) return 'database';
    const status = statusSchema.parse(recorded.data);
    if (status === 'sent') counts[tried.why === 'already_sent' ? 'alreadySent' : 'sent'] += 1;
    else if (status === 'refused') counts.refused += 1;
    else if (status === 'pending') counts.retried += 1;
    else if (status === 'failed') counts.failed += 1;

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
  // A document that can't be drawn is a bug, and three refusals in a row point at EMAIL_FROM.
  if (pdfs.failed.length > 0 || result.stopped === 'database' || result.stopped === 'refused') {
    console.error('[tax-documents]', line);
  } else {
    console.info('[tax-documents]', line);
  }
}

/**
 * One run of the job, starting no work once `run` says stop: issuing again, drawing, then the
 * emails (when Resend is set up, and not paused after three refusals in a row in this process).
 * A database call that fails ends the run, which the next one resumes.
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
  let stopped: TaxDocumentsRun['stopped'];
  if (!(await retryIssuing(admin, run, limits.retries, result.issued))) stopped = 'database';
  if (!stopped && !(await drawPdfs(admin, run, limits.draws, now(), result.pdfs))) {
    stopped = 'database';
  }
  if (!stopped && email && now() >= state().emailsPausedUntil) {
    stopped = await sendEmails(
      admin,
      email,
      appUrl,
      run,
      { limit: limits.sends, pauseMs, now },
      result.emails,
    );
  }
  if (stopped) result.stopped = stopped;
  report(result);
  return result;
}

/**
 * Runs the job once the action has answered (a signed PDF uploaded, a payment recorded by hand,
 * an email queued again), so that what it queued goes at once. One run at a time in this
 * process; a request while one runs makes it go once more. What a run leaves, the minute job
 * takes.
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
