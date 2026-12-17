import { after, NextResponse } from 'next/server';
import type { z } from 'zod';

import {
  emailIntakeLead,
  genericLeadSchema,
  intakeSecret,
  MAX_LEAD_BYTES,
  recordIntakeLead,
  secretMatches,
} from '@/features/growth/intake';
import { getServerEnv } from '@/lib/env.server';
import { createAdminClient } from '@/lib/supabase/admin';

const noStore = { 'Cache-Control': 'no-store' };

function reply(body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...noStore, ...headers } });
}

/** The token in `Authorization: Bearer <token>` (Bearer in any case), else null. */
function bearerToken(header: string | null): string | null {
  const match = /^bearer\s+(.+)$/i.exec(header ?? '');
  return match ? match[1]!.trim() : null;
}

/** The names of the fields that failed, once each. */
const fieldNames = (error: z.ZodError) => [
  ...new Set(error.issues.map((issue) => String(issue.path[0] ?? '')).filter(Boolean)),
];

/**
 * Leads from ad lead forms that a bridge passes on (docs/DECISIONS.md SA-116; the contract is in
 * docs/RUNBOOK.md). No bridge is in use: Facebook's and Instagram's leads come from Meta's own
 * webhook (../meta-leads), and Google Ads sends its own (../google-leads).
 * `Authorization: Bearer <LEADS_WEBHOOK_SECRET>`, then intake_record_lead logs the lead once per
 * platform and id, and adds it when it has a name and a mobile. Every lead logged gets a 200 with
 * the result (created, duplicate, rejected or test), so only a failure to save it asks for a
 * retry; the team is emailed about a lead added, after the answer. Off (503) until the secret is
 * set.
 */
export async function POST(request: Request) {
  const secret = intakeSecret(getServerEnv().LEADS_WEBHOOK_SECRET);
  if (!secret) return reply({ error: 'Lead intake is not set up' }, 503);

  if (Number(request.headers.get('content-length') ?? 0) > MAX_LEAD_BYTES) {
    return reply({ error: 'Too large' }, 413);
  }
  // Checked before the body is read, so nothing is read from a caller without the secret.
  if (!secretMatches(bearerToken(request.headers.get('authorization')), secret)) {
    return reply({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > MAX_LEAD_BYTES) return reply({ error: 'Too large' }, 413);

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return reply({ error: 'Not JSON' }, 400);
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return reply({ error: 'Not a lead' }, 400);
  }
  const parsed = genericLeadSchema.safeParse(payload);
  if (!parsed.success) {
    return reply({ error: 'Check the fields', fields: fieldNames(parsed.error) }, 400);
  }

  const admin = createAdminClient();
  const saved = await recordIntakeLead(admin, parsed.data);
  if (!saved.ok) {
    if (saved.code === 'INVALID_INPUT') {
      return reply({ error: 'Check the fields', fields: saved.detail ? [saved.detail] : [] }, 400);
    }
    if (saved.code === 'RATE_LIMITED') return reply({ error: 'Too many leads' }, 429);
    console.error('[webhooks/leads] could not save the lead', parsed.data.platform, saved.code);
    return reply({ error: 'Could not save the lead' }, 500);
  }

  const { result, lead_id, reason } = saved.result;
  if (result === 'created' && lead_id) after(() => emailIntakeLead(admin, lead_id));
  return reply({ result, lead_id, reason });
}
