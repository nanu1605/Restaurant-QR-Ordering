import { after, NextResponse } from 'next/server';

import {
  emailIntakeLead,
  loggedMetaLead,
  metaIntake,
  recordIntakeLead,
  secretMatches,
} from '@/features/growth/intake';
import {
  type LeadgenChange,
  leadgenChanges,
  type MetaLeadsConfig,
  metaLeadsConfig,
  readLead,
  signatureMatches,
} from '@/features/growth/meta';
import { createAdminClient } from '@/lib/supabase/admin';

const noStore = { 'Cache-Control': 'no-store' };
/** Meta may put up to 1,000 changes in one notification, so its cap is the other webhooks' 1 MB. */
const MAX_NOTICE_BYTES = 1_000_000;

function reply(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/**
 * Meta's verification of the callback URL (docs/RUNBOOK.md, Setting up Meta's webhook): when it is
 * saved, Meta asks with hub.mode=subscribe, the verify token typed beside it and a challenge, and
 * wants the challenge back as the answer. Anything else gets 403. Off (503) until the three values
 * are set.
 */
export async function GET(request: Request) {
  const config = metaLeadsConfig();
  if (!config) return reply({ error: 'Lead intake is not set up' }, 503);
  const query = new URL(request.url).searchParams;
  const challenge = query.get('hub.challenge') ?? '';
  if (
    query.get('hub.mode') !== 'subscribe' ||
    !secretMatches(query.get('hub.verify_token'), config.verifyToken) ||
    challenge.length === 0 ||
    challenge.length > 200
  ) {
    return reply({ error: 'Forbidden' }, 403);
  }
  return new Response(challenge, {
    headers: { ...noStore, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/** What became of one leadgen change, or why the notification should come again. */
type Taken =
  | { leadgen_id: string | null; result: string; lead_id?: string | null; reason?: string | null }
  | { again: true; status: number; error: string };

/**
 * Leads from Facebook's and Instagram's lead forms (docs/DECISIONS.md SA-116). Meta signs each
 * notification with the app's secret (X-Hub-Signature-256), checked over its exact bytes before
 * any is parsed. Each leadgen change names a lead by its id only: the route reads it from the
 * Graph API with the Page's token, and intake_record_lead logs it once (its leadgen id is the
 * external id) and adds it when it has a name and a mobile; the team is emailed about a lead
 * added, after the answer.
 *
 * Meta sends a notification again, for up to 36 hours, until it gets a 200. So the answer is 200
 * once every change is dealt with: added, a duplicate, not added or a test, and also one the Graph
 * API refuses for good (a token that no longer works, a missing permission, a lead deleted). Such
 * a refusal would come back the same on every try for those 36 hours, and failing that long might
 * get the subscription turned off (Meta's pages don't say); it is logged (the leadgen id and
 * Meta's codes, which Sentry gets) for the lead to be added by hand from Meta's download
 * (docs/RUNBOOK.md, Setting up Meta's webhook). Only what a later try may get past answers 5xx,
 * before the changes after it: Meta not reached or not answering in time, its 5xx, its throttling
 * and rate limits (503), the hourly cap (503), a lead not saved (500). The leads already saved
 * come back as duplicates. Off (503) until the three values are set.
 */
export async function POST(request: Request) {
  const config = metaLeadsConfig();
  if (!config) return reply({ error: 'Lead intake is not set up' }, 503);

  if (Number(request.headers.get('content-length') ?? 0) > MAX_NOTICE_BYTES) {
    return reply({ error: 'Too large' }, 413);
  }
  // A call without a signature is refused before its body is read.
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature) return reply({ error: 'Unauthorized' }, 401);
  const body = Buffer.from(await request.arrayBuffer());
  if (body.byteLength > MAX_NOTICE_BYTES) return reply({ error: 'Too large' }, 413);
  if (!signatureMatches(body, signature, config.appSecret)) {
    return reply({ error: 'Unauthorized' }, 401);
  }

  let notice: unknown;
  try {
    notice = JSON.parse(body.toString('utf8'));
  } catch {
    return reply({ error: 'Not JSON' }, 400);
  }

  const changes = leadgenChanges(notice);
  if (changes.length === 0) return reply({ leads: [] });
  const admin = createAdminClient();
  const leads: Taken[] = [];
  // One at a time, so a failure stops the rest, which come again with the notification.
  for (const change of changes) {
    const taken = await take(admin, config, change);
    if ('again' in taken) return reply({ error: taken.error }, taken.status);
    leads.push(taken);
  }
  return reply({ leads });
}

/**
 * Reads one lead, saves it, and has the team emailed about it once added. A lead logged before, a
 * resend, is a duplicate without a Graph read (loggedMetaLead).
 */
async function take(
  admin: ReturnType<typeof createAdminClient>,
  config: MetaLeadsConfig,
  { leadgenId, ...notice }: LeadgenChange,
): Promise<Taken> {
  if (!leadgenId) {
    console.error('[webhooks/meta-leads] a leadgen change without a lead id');
    return { leadgen_id: null, result: 'skipped' };
  }
  const logged = await loggedMetaLead(admin, leadgenId);
  if (logged) {
    return { leadgen_id: leadgenId, result: 'duplicate', lead_id: logged.lead_id, reason: null };
  }
  const read = await readLead(config, leadgenId);
  if (!read.ok) {
    if (read.retry) {
      console.error('[webhooks/meta-leads] could not read the lead, for now', leadgenId, read.why);
      return { again: true, status: 503, error: 'Could not read the lead' };
    }
    console.error(
      '[webhooks/meta-leads] Meta refused the lead: add it by hand',
      leadgenId,
      read.why,
    );
    return { leadgen_id: leadgenId, result: 'not_read' };
  }
  if (read.basic) {
    console.warn('[webhooks/meta-leads] read without its platform and ad', leadgenId, read.refused);
  }

  const intake = metaIntake(leadgenId, read.lead, notice);
  const saved = await recordIntakeLead(admin, intake);
  if (!saved.ok) {
    if (saved.code === 'RATE_LIMITED') return { again: true, status: 503, error: 'Too many leads' };
    console.error('[webhooks/meta-leads] could not save the lead', intake.platform, saved.code);
    // A refusal of what Meta sent would come back the same: logged, not asked for again.
    if (saved.code === 'INVALID_INPUT') return { leadgen_id: leadgenId, result: 'refused' };
    return { again: true, status: 500, error: 'Could not save the lead' };
  }

  const { result, lead_id, reason } = saved.result;
  if (result === 'created' && lead_id) after(() => emailIntakeLead(admin, lead_id));
  return { leadgen_id: leadgenId, result, lead_id, reason };
}
