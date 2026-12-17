import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';

import { getServerEnv } from '@/lib/env.server';

import { intakeSecret } from './intake';

/**
 * Meta's Lead Ads webhook (docs/DECISIONS.md SA-116). A lead form on Facebook or Instagram tells
 * /api/webhooks/meta-leads of each new lead by its id only (the Page's leadgen field), in a
 * notification signed with the Meta app's secret; the route then reads the lead from the Graph API
 * with the Page's access token. The setup is in docs/RUNBOOK.md, Setting up Meta's webhook.
 */

/**
 * The Graph API version leads are read with: the newest on Meta's versions page on 2026-12-17,
 * released 29 July 2026, its end not yet announced. Move it on before Meta retires it.
 */
export const GRAPH_VERSION = 'v26.0';

export type MetaLeadsConfig = {
  verifyToken: string;
  appSecret: string;
  pageToken: string;
  graphUrl: string;
};

/** The webhook's three values when each is set, 32 characters or more, else null (off: 503). */
export function metaLeadsConfig(): MetaLeadsConfig | null {
  const env = getServerEnv();
  const verifyToken = intakeSecret(env.META_LEADS_VERIFY_TOKEN);
  const appSecret = intakeSecret(env.META_LEADS_APP_SECRET);
  const pageToken = intakeSecret(env.META_LEADS_PAGE_TOKEN);
  if (!verifyToken || !appSecret || !pageToken) return null;
  return {
    verifyToken,
    appSecret,
    pageToken,
    graphUrl: env.META_GRAPH_API_URL.replace(/\/+$/, ''),
  };
}

const hmac = (secret: string, data: string | Uint8Array) =>
  createHmac('sha256', secret).update(data).digest();

/**
 * Whether X-Hub-Signature-256 ("sha256=" and 64 hex digits) is the SHA-256 HMAC of the body's
 * exact bytes, keyed with the app secret. Compared in constant time; a header in any other form
 * never matches.
 */
export function signatureMatches(
  body: Uint8Array,
  header: string | null,
  appSecret: string,
): boolean {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(header?.trim() ?? '');
  if (!given) return false;
  return timingSafeEqual(Buffer.from(given[1]!, 'hex'), hmac(appSecret, body));
}

// ─── The notification ───────────────────────────────────────────────────────
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A Graph id: 1 to 30 digits, as text or a whole number JSON keeps exactly. Anything else is none,
 * so no address is ever built from it.
 */
function graphId(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : '';
  return /^[0-9]{1,30}$/.test(text) ? text : null;
}

/**
 * A leadgen change: the lead's id (null when it isn't a Graph id), and the ids its notification
 * gives of the lead's form and ad (ad_id, else the older adgroup_id).
 */
export type LeadgenChange = { leadgenId: string | null; formId?: string; adId?: string };

/**
 * The leadgen changes of a Page notification: object "page", each entry's changes whose field is
 * leadgen. Meta may put many in one notification. Anything else in it is not ours to read.
 */
export function leadgenChanges(notice: unknown): LeadgenChange[] {
  if (!isObject(notice) || notice.object !== 'page' || !Array.isArray(notice.entry)) return [];
  const changes = notice.entry.flatMap((entry: unknown) =>
    isObject(entry) && Array.isArray(entry.changes) ? (entry.changes as unknown[]) : [],
  );
  return changes.flatMap((change) => {
    if (!isObject(change) || change.field !== 'leadgen') return [];
    const value = isObject(change.value) ? change.value : {};
    const formId = graphId(value.form_id);
    const adId = graphId(value.ad_id) ?? graphId(value.adgroup_id);
    return [
      {
        leadgenId: graphId(value.leadgen_id),
        ...(formId ? { formId } : {}),
        ...(adId ? { adId } : {}),
      },
    ];
  });
}

// ─── Reading the lead ───────────────────────────────────────────────────────
/** The fields read: the answers, the platform (fb or ig), and the lead's form, ad and campaign. */
export const LEAD_FIELDS = 'field_data,platform,form_id,ad_id,ad_name,campaign_id,campaign_name';
/**
 * The fields read again when Meta refuses those for a field: the answers and the form. Meta's
 * guide wants ads_management on the token for a lead's ad fields, and its pages read for SA-116
 * don't list platform.
 */
export const BASIC_LEAD_FIELDS = 'field_data,form_id';

const READ_TIMEOUT_MS = 8_000;

/**
 * Graph error codes a later try may get past: Meta's "wait and retry" (1, 2, 368), its throttling
 * (4, 17, 341) and its rate limits (32, 613, and the business use cases' 80000s: 80001 for Pages,
 * 80005 for lead ads), from its error handling and rate limiting pages. An HTTP 5xx or 429, or an
 * error marked is_transient, counts too.
 */
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 368, 613]);
/** A token that no longer works (expired, revoked, a changed password): every lead fails alike. */
const TOKEN_CODES = new Set([102, 190]);

/** What the Graph API said: the lead, or why not and whether another try may get it. */
export type LeadRead =
  | { ok: true; lead: Record<string, unknown>; basic: boolean; refused?: string }
  | { ok: false; retry: boolean; why: string };

type Refusal = { ok: false; retry: boolean; why: string; code: number | null };

/**
 * One read of the lead. Its address holds the token, so neither it nor an error's text (which
 * could quote it) is ever logged: `why` names only the HTTP status and Meta's codes.
 */
async function read(
  config: MetaLeadsConfig,
  leadgenId: string,
  fields: string,
): Promise<{ ok: true; lead: Record<string, unknown> } | Refusal> {
  const url = new URL(`${config.graphUrl}/${GRAPH_VERSION}/${leadgenId}`);
  url.searchParams.set('fields', fields);
  url.searchParams.set('access_token', config.pageToken);
  // What "Require App Secret" (the app's Advanced settings) asks of every call.
  url.searchParams.set('appsecret_proof', hmac(config.appSecret, config.pageToken).toString('hex'));
  let response: Response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (error) {
    // AbortSignal.timeout's reason, a DOMException named TimeoutError.
    const late = (error as { name?: unknown } | null)?.name === 'TimeoutError';
    return {
      ok: false,
      retry: true,
      why: late ? 'no answer in time' : 'Meta not reached',
      code: null,
    };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON, or cut off: decided below by the status.
  }
  if (response.ok) {
    return isObject(body)
      ? { ok: true, lead: body }
      : { ok: false, retry: true, why: `HTTP ${response.status}, an answer not read`, code: null };
  }
  const error = isObject(body) && isObject(body.error) ? body.error : {};
  const code = typeof error.code === 'number' ? error.code : null;
  const subcode = typeof error.error_subcode === 'number' ? error.error_subcode : null;
  const type =
    typeof error.type === 'string' && /^[A-Za-z]{1,40}$/.test(error.type) ? `, ${error.type}` : '';
  const trace =
    typeof error.fbtrace_id === 'string' && /^[\w-]{1,40}$/.test(error.fbtrace_id)
      ? `, fbtrace_id ${error.fbtrace_id}`
      : '';
  const retry =
    response.status >= 500 ||
    response.status === 429 ||
    error.is_transient === true ||
    (code !== null && (TRANSIENT_CODES.has(code) || (code >= 80_000 && code < 81_000)));
  return {
    ok: false,
    retry,
    why: `HTTP ${response.status}, code ${code ?? 'none'}${subcode === null ? '' : `/${subcode}`}${type}${trace}`,
    code,
  };
}

/**
 * The lead, read with the Page's token. When Meta refuses the fields for a reason other than the
 * token (a field the token may not read, or one Meta doesn't have), it is read once more with the
 * basic fields, and `refused` says why the first read failed.
 */
export async function readLead(config: MetaLeadsConfig, leadgenId: string): Promise<LeadRead> {
  const first = await read(config, leadgenId, LEAD_FIELDS);
  if (first.ok) return { ...first, basic: false };
  if (first.retry || (first.code !== null && TOKEN_CODES.has(first.code))) {
    return { ok: false, retry: first.retry, why: first.why };
  }
  const second = await read(config, leadgenId, BASIC_LEAD_FIELDS);
  if (second.ok) return { ...second, basic: true, refused: first.why };
  return { ok: false, retry: second.retry, why: second.why };
}
