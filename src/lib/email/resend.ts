import { createHmac } from 'node:crypto';

import { getServerEnv } from '@/lib/env.server';
import { retryingConnect } from '@/lib/http/connect-retry';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Sends email through Resend's REST API over fetch (spec §14.6,
 * docs/DECISIONS.md P8-12): every email the app sends, each logged in
 * email_log (SA-87). Server-side only: it carries the API key.
 */

export type EmailConfig = {
  apiKey: string;
  from: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Records each send in email_log (docs/DECISIONS.md SA-87). */
  log?: (send: EmailSend) => PromiseLike<unknown>;
};

/** What the log keeps of one send: never the subject or body. */
export type EmailSend = {
  kind: string;
  to: string[];
  status: 'sent' | 'failed' | 'duplicate';
  provider_id: string | null;
  http_status: number | null;
  error: string | null;
};

/** The Resend account from the environment, or null when email is off. */
export function emailConfig(): EmailConfig | null {
  const env = getServerEnv();
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return null;
  return {
    apiKey: env.RESEND_API_KEY,
    from: env.EMAIL_FROM,
    baseUrl: env.RESEND_API_URL,
    log: logEmail,
  };
}

/** A keyed hash of an address: the log's, and its lookup's (SA-87). */
export const hashEmail = (address: string, secret = getServerEnv().CUSTOMER_COOKIE_SECRET) =>
  createHmac('sha256', secret).update(`email:${address.trim().toLowerCase()}`).digest('hex');

async function logEmail({ to, ...send }: EmailSend) {
  const { error } = await createAdminClient()
    .from('email_log')
    .insert({ ...send, recipient_hashes: to.map((address) => hashEmail(address)) });
  if (error) throw new Error(error.message);
}

// Resend may echo an address in its refusal: never in a message, so not in
// the log or Sentry either.
const scrub = (message: string) => message.replace(/[^\s@<>"',:]+@[^\s@<>"',]+/g, '[email]');

/** Text made safe inside HTML email bodies. */
export const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );

export class EmailError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'EmailError';
  }
}

export type SendFailure = 'in_flight' | 'already_sent' | 'refused' | 'unavailable';

/**
 * What a failed send means for sending it again (docs/DECISIONS.md VPS-28), from Resend's answer:
 * - in_flight: a 409 naming concurrent_idempotent_requests, Resend still busy with a request
 *   under the same key; asking again later is safe;
 * - already_sent: any other 409, such as invalid_idempotent_request (the key went within 24 hours
 *   with other content, as after an edit): Resend holds an email for the key and sends no other;
 * - refused: 400 or 422, an email Resend won't take, such as a bad address;
 * - unavailable: anything else (no answer, 401, 403, 408, 429, 5xx), nothing to do with the email.
 */
export function sendFailure(error: unknown): SendFailure {
  if (!(error instanceof EmailError)) return 'unavailable';
  if (error.status === 409) {
    return error.message.includes('concurrent_idempotent_requests') ? 'in_flight' : 'already_sent';
  }
  if (error.status === 400 || error.status === 422) return 'refused';
  return 'unavailable';
}

/** A file sent with an email: its name as the reader sees it, and its bytes. */
export type EmailAttachment = { filename: string; content: Buffer };

export type Email = {
  to: string[];
  subject: string;
  html: string;
  text: string;
  /**
   * Where a reply goes in place of `from`: one address its form has already checked, since it
   * becomes the Reply-To header. None by default.
   */
  replyTo?: string;
  /** Files sent with it (a tax invoice's PDF), base64 in the request. None by default. */
  attachments?: EmailAttachment[];
  /** Resend sends one email per key (for 24 hours), however often it is asked. */
  idempotencyKey: string;
};

const DEFAULT_TIMEOUT_MS = 15_000;

/** Sends one email and logs it; returns Resend's id. */
export async function sendEmail(config: EmailConfig, email: Email): Promise<string> {
  let id: string | null = null;
  let failure: EmailError | null = null;
  try {
    id = await post(config, email);
    return id;
  } catch (error) {
    failure = error as EmailError;
    throw error;
  } finally {
    // A send that can't be logged still counts: only the log misses it.
    await Promise.resolve(
      config.log?.({
        kind: email.idempotencyKey.split('/')[0]!,
        to: email.to,
        // 409: Resend already sent one with this key (the digest's rerun, SA-31).
        status: id ? 'sent' : failure?.status === 409 ? 'duplicate' : 'failed',
        provider_id: id,
        http_status: failure?.status ?? null,
        error: failure && failure.status !== 409 ? failure.message.slice(0, 500) : null,
      }),
    ).catch((error: unknown) => console.error('[email] could not log a send', error));
  }
}

async function post(config: EmailConfig, email: Email): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    // A send whose connection never opened goes again (docs/DECISIONS.md VPS-169): 15 s leaves
    // a second try room after fetch's 10 s connect timeout. So does one whose connection dropped
    // before the answer (VPS-170): the email's Idempotency-Key, the same on every try, has Resend
    // send it once even if the first try got there.
    const response = await retryingConnect(config.fetchImpl ?? fetch)(
      `${config.baseUrl.replace(/\/+$/, '')}/emails`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': email.idempotencyKey,
        },
        body: JSON.stringify({
          from: config.from,
          to: email.to,
          ...(email.replyTo ? { reply_to: email.replyTo } : {}),
          subject: email.subject,
          html: email.html,
          text: email.text,
          ...(email.attachments?.length
            ? {
                attachments: email.attachments.map((file) => ({
                  filename: file.filename,
                  content: file.content.toString('base64'),
                })),
              }
            : {}),
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const detail = scrub(await response.text().catch(() => '')).slice(0, 300);
      throw new EmailError(`Resend answered ${response.status}: ${detail}`, response.status);
    }
    const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
    if (typeof body?.id !== 'string') throw new EmailError('Resend sent a reply without an id');
    return body.id;
  } catch (error) {
    if (error instanceof EmailError) throw error;
    throw new EmailError(
      controller.signal.aborted
        ? 'Resend did not answer in time'
        : `Resend could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}
