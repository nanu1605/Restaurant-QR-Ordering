import { after, NextResponse } from 'next/server';

import {
  emailIntakeLead,
  googleLeadSchema,
  intakeSecret,
  MAX_LEAD_BYTES,
  recordIntakeLead,
  secretMatches,
} from '@/features/growth/intake';
import { getServerEnv } from '@/lib/env.server';
import { createAdminClient } from '@/lib/supabase/admin';

const noStore = { 'Cache-Control': 'no-store' };

function reply(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: noStore });
}

/**
 * Leads from Google Ads lead forms, sent straight from the form's webhook (docs/DECISIONS.md
 * SA-116). Google puts the form's key in the body (google_key, GOOGLE_LEADS_KEY here), and wants
 * an empty 200 for each lead it may stop sending: added, a duplicate, not added, or a test (its
 * "Send test data"). It sends again after a 500 or 503, so a lead not saved, or one over the
 * hourly cap, comes back later. The team is emailed about a lead added, after the answer. Off
 * (503) until the key is set.
 */
export async function POST(request: Request) {
  const key = intakeSecret(getServerEnv().GOOGLE_LEADS_KEY);
  if (!key) return reply({ message: 'Lead intake is not set up' }, 503);

  if (Number(request.headers.get('content-length') ?? 0) > MAX_LEAD_BYTES) {
    return reply({ message: 'Too large' }, 413);
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > MAX_LEAD_BYTES) return reply({ message: 'Too large' }, 413);

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return reply({ message: 'Not JSON' }, 400);
  }
  const givenKey =
    typeof payload === 'object' && payload !== null && 'google_key' in payload
      ? payload.google_key
      : null;
  if (!secretMatches(typeof givenKey === 'string' ? givenKey : null, key)) {
    return reply({ message: 'Wrong key' }, 401);
  }
  const parsed = googleLeadSchema.safeParse(payload);
  if (!parsed.success) return reply({ message: 'Check the fields' }, 400);

  const admin = createAdminClient();
  const saved = await recordIntakeLead(admin, parsed.data);
  if (!saved.ok) {
    if (saved.code === 'INVALID_INPUT') return reply({ message: 'Check the fields' }, 400);
    if (saved.code === 'RATE_LIMITED') return reply({ message: 'Too many leads' }, 503);
    console.error('[webhooks/google-leads] could not save the lead', saved.code);
    return reply({ message: 'Could not save the lead' }, 500);
  }

  const { result, lead_id } = saved.result;
  if (result === 'created' && lead_id) after(() => emailIntakeLead(admin, lead_id));
  return reply({});
}
