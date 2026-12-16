import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as googlePost } from '@/app/api/webhooks/google-leads/route';
import { POST as bridgePost } from '@/app/api/webhooks/leads/route';
import type { EmailConfig } from '@/lib/email/resend';

// The intake routes for ad lead forms (docs/DECISIONS.md SA-116): off without their secret, the
// size caps, the bearer secret and Google's key, the answers a bridge and Google read, and the
// team's email after the answer, only about a lead added.

const db = vi.hoisted(() => ({ rpc: vi.fn(), lead: null as object | null }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }));
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
const env = vi.hoisted(() => ({
  leads: undefined as string | undefined,
  google: undefined as string | undefined,
  email: null as EmailConfig | null,
}));
vi.mock('@/lib/env.server', () => ({
  getServerEnv: () => ({ LEADS_WEBHOOK_SECRET: env.leads, GOOGLE_LEADS_KEY: env.google }),
}));
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: APP }),
}));
vi.mock('@/lib/email/resend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/resend')>()),
  emailConfig: () => env.email,
}));

const APP = 'https://menumesh.test';
const SUPPORT_EMAIL = 'help@menumesh.test';
const SECRET = 'test-only-bridge-secret-0123456789abcdef';
const KEY = 'test-only-google-key-0123456789abcdef';
const LEAD_ID = '5d1f3a2b-8c4e-4f6a-9b7c-0d1e2f3a4b5c';

/** The bridge contract's example (docs/RUNBOOK.md). */
const BRIDGE_LEAD = {
  platform: 'instagram',
  external_id: '1234567890',
  name: 'Asha Verma',
  phone: '+91 98765 43210',
  email: 'asha@example.com',
  restaurant_name: 'Spice Court',
  city: 'Indore',
  message: 'Wants a demo next week',
  campaign: 'Diwali offer',
  ad: 'Reel 2',
  form: 'Demo request form',
  test: false,
};

/** A lead from a Google Ads form, with the right key. */
const GOOGLE_LEAD = {
  lead_id: 'TeSter-123-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  user_column_data: [
    { column_name: 'Full Name', string_value: 'Ravi Kumar', column_id: 'FULL_NAME' },
    { column_name: 'User Phone', string_value: '+91 90000 12345', column_id: 'PHONE_NUMBER' },
    { column_name: 'Company Name', string_value: 'Ravi Dhaba', column_id: 'COMPANY_NAME' },
    { column_name: 'City', string_value: 'Bhopal', column_id: 'CITY' },
  ],
  api_version: '1.0',
  form_id: 40000000000,
  campaign_id: 20000000000,
  google_key: KEY,
  is_test: false,
  adgroup_id: 20000000001,
  creative_id: 30000000000,
};

/** The lead as intake_record_lead saved it, which the email reads back. */
const savedLead = (platform: string) => ({
  name: 'Asha Verma',
  restaurant_name: 'Spice Court',
  city: 'Indore',
  phone: '9876543210',
  email: 'asha@example.com',
  message: 'Wants a demo next week',
  source: { platform, campaign: 'Diwali offer', ad: 'Reel 2', form: 'Demo request form' },
});

/** The admin client: the intake function, and the email's reads (the lead, the support address). */
function fakeAdmin() {
  const read = async (table: string) =>
    table !== 'site_leads'
      ? { data: { support_email: SUPPORT_EMAIL }, error: null }
      : db.lead
        ? { data: db.lead, error: null }
        : { data: null, error: { code: 'PGRST116', message: 'No rows' } };
  return {
    rpc: db.rpc,
    from: (table: string) => ({ select: () => ({ eq: () => ({ single: () => read(table) }) }) }),
  };
}

/** A Resend that takes every email; sent() lists what was posted to it. */
function fakeResend() {
  const fetchImpl = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ id: 'email_1' })),
  );
  env.email = {
    apiKey: 're_test',
    from: 'MenuMesh <hello@menumesh.test>',
    baseUrl: 'https://resend.test',
    fetchImpl,
  };
  return () =>
    fetchImpl.mock.calls.map(([, init]) => ({
      headers: init!.headers as Record<string, string>,
      body: JSON.parse(init!.body as string) as Record<string, string>,
    }));
}

/** intake_record_lead's answer. */
const answer = (result: string, lead_id: string | null = null, reason: string | null = null) =>
  db.rpc.mockResolvedValue({ data: { result, lead_id, reason }, error: null });
/** A refusal from intake_record_lead (private.fail). */
const refuse = (code: string, details = '') =>
  db.rpc.mockResolvedValue({
    data: null,
    error: { code: 'P0001', message: code, details, hint: '' },
  });
/** A failure that isn't a refusal; its details could hold the lead, so they're never logged. */
const fail = () =>
  db.rpc.mockResolvedValue({
    data: null,
    error: { code: '08006', message: 'connection refused', details: 'Asha Verma', hint: '' },
  });

const post = (path: string, body: unknown, headers: Record<string, string>) =>
  new Request(`http://web:3000${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
/** A bridge's call: with the secret, unless the case gives other headers. */
const bridge = (
  body: unknown,
  headers: Record<string, string> = { Authorization: `Bearer ${SECRET}` },
) => post('/api/webhooks/leads', body, headers);
/** Google's call: its key is in the body. */
const google = (body: unknown, headers: Record<string, string> = {}) =>
  post('/api/webhooks/google-leads', body, headers);

/** What the route left for after its answer, run to the end. */
const runAfter = () => Promise.all(next.tasks.map((task) => task()));

let error: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  next.tasks = [];
  env.leads = SECRET;
  env.google = KEY;
  env.email = null;
  db.lead = savedLead('instagram');
  db.rpc.mockReset();
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('POST /api/webhooks/leads', () => {
  it('stays off without a secret of 32 characters or more', async () => {
    for (const secret of [undefined, 'x'.repeat(31)]) {
      env.leads = secret;
      const response = await bridgePost(bridge(BRIDGE_LEAD));
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Lead intake is not set up' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a body over 64 KB, by its header or once read', async () => {
    const requests = [
      bridge(BRIDGE_LEAD, { Authorization: `Bearer ${SECRET}`, 'Content-Length': '65537' }),
      bridge({ ...BRIDGE_LEAD, message: 'x'.repeat(65_536) }),
      // Bytes, not characters: 33,000 of these are 66,000 bytes.
      bridge({ ...BRIDGE_LEAD, message: 'é'.repeat(33_000) }),
    ];
    for (const request of requests) {
      const response = await bridgePost(request);
      expect(response.status).toBe(413);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Too large' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a call without the secret', async () => {
    const headers: Array<Record<string, string>> = [
      {},
      { Authorization: 'Bearer wrong' },
      { Authorization: `Bearer ${SECRET}x` },
      { Authorization: `Basic ${SECRET}` },
      { Authorization: SECRET },
      { Authorization: 'Bearer ' },
    ];
    for (const header of headers) {
      const response = await bridgePost(bridge(BRIDGE_LEAD, header));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('takes Bearer in any case, and the secret with spaces around it', async () => {
    answer('duplicate');
    for (const authorization of [`bearer ${SECRET}`, `BEARER   ${SECRET}  `]) {
      const response = await bridgePost(bridge(BRIDGE_LEAD, { Authorization: authorization }));
      expect(response.status).toBe(200);
    }
  });

  it('refuses a body that isn’t a lead', async () => {
    const cases: Array<[string, object]> = [
      ['not json', { error: 'Not JSON' }],
      ['', { error: 'Not JSON' }],
      ['[]', { error: 'Not a lead' }],
      ['null', { error: 'Not a lead' }],
      ['"a lead"', { error: 'Not a lead' }],
      ['42', { error: 'Not a lead' }],
    ];
    for (const [body, expected] of cases) {
      const response = await bridgePost(bridge(body));
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(expected);
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('names the fields to check, and only their names', async () => {
    const response = await bridgePost(
      bridge({ ...BRIDGE_LEAD, platform: 'Meta Ads', external_id: ' ', test: 'yes' }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Check the fields',
      fields: ['platform', 'external_id', 'test'],
    });
    expect(await (await bridgePost(bridge({ name: 'Asha Verma' }))).json()).toEqual({
      error: 'Check the fields',
      fields: ['platform', 'external_id'],
    });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('adds a lead and answers with it, then emails the team about it', async () => {
    const sent = fakeResend();
    answer('created', LEAD_ID);

    const response = await bridgePost(bridge(BRIDGE_LEAD));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ result: 'created', lead_id: LEAD_ID, reason: null });
    expect(db.rpc).toHaveBeenCalledWith('intake_record_lead', {
      p_platform: 'instagram',
      p_external_id: '1234567890',
      p_lead: {
        name: 'Asha Verma',
        phone: '9876543210',
        email: 'asha@example.com',
        restaurant_name: 'Spice Court',
        city: 'Indore',
        message: 'Wants a demo next week',
        campaign: 'Diwali offer',
        ad: 'Reel 2',
        form: 'Demo request form',
      },
      p_test: false,
    });

    // Nothing before the answer; then one email, its replies to the lead.
    expect(sent()).toEqual([]);
    await runAfter();
    const emails = sent();
    expect(emails).toHaveLength(1);
    expect(emails[0]!.headers['Idempotency-Key']).toBe(`lead/${LEAD_ID}`);
    expect(emails[0]!.body).toMatchObject({
      to: [SUPPORT_EMAIL],
      reply_to: 'asha@example.com',
      subject: 'Ad lead from Instagram: Spice Court, Indore',
    });
    expect(emails[0]!.body.text).toContain('A lead came in from an Instagram lead form.');
    expect(emails[0]!.body.text).toContain('Campaign: Diwali offer\nForm: Demo request form');
    expect(emails[0]!.body.text).toContain(`Open the lead: ${APP}/super/leads/${LEAD_ID}`);
  });

  it('answers a duplicate, a lead not added and a test, and emails no one', async () => {
    const sent = fakeResend();
    const answers: Array<[string, string | null, string | null]> = [
      ['duplicate', LEAD_ID, null],
      ['duplicate', null, null],
      ['rejected', null, 'phone'],
      ['rejected', null, 'name'],
      ['test', null, null],
    ];
    for (const [result, leadId, reason] of answers) {
      answer(result, leadId, reason);
      const response = await bridgePost(bridge(BRIDGE_LEAD));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result, lead_id: leadId, reason });
    }
    expect(next.tasks).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it('passes a test on as one, its platform by its full name', async () => {
    answer('test');
    await bridgePost(bridge({ ...BRIDGE_LEAD, platform: 'IG', test: true }));
    expect(db.rpc).toHaveBeenCalledWith(
      'intake_record_lead',
      expect.objectContaining({ p_platform: 'instagram', p_test: true }),
    );
  });

  it('answers 400 and 429 for the database’s refusals, and 500 when it fails', async () => {
    refuse('INVALID_INPUT', 'external_id');
    let response = await bridgePost(bridge(BRIDGE_LEAD));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Check the fields', fields: ['external_id'] });

    refuse('RATE_LIMITED');
    response = await bridgePost(bridge(BRIDGE_LEAD));
    expect(response.status).toBe(429);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Too many leads' });
    expect(error).not.toHaveBeenCalled();

    fail();
    response = await bridgePost(bridge(BRIDGE_LEAD));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not save the lead' });
    // The platform and the code, never the lead.
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[webhooks/leads] could not save the lead',
      'instagram',
      '08006',
    );
    expect(next.tasks).toHaveLength(0);
  });

  it('answers as usual while email is off, and sends none', async () => {
    answer('created', LEAD_ID);
    expect((await bridgePost(bridge(BRIDGE_LEAD))).status).toBe(200);
    await runAfter();
    expect(warn).toHaveBeenCalledWith('[leads] not emailed: RESEND_API_KEY or EMAIL_FROM not set');
  });

  it('sends no email when the lead added can’t be read back, and logs only its id', async () => {
    const sent = fakeResend();
    db.lead = null;
    answer('created', LEAD_ID);
    expect((await bridgePost(bridge(BRIDGE_LEAD))).status).toBe(200);
    await runAfter();
    expect(sent()).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      '[leads] ad lead not emailed: could not read it',
      LEAD_ID,
      'PGRST116',
    );
  });
});

describe('POST /api/webhooks/google-leads', () => {
  it('stays off without a key of 32 characters or more', async () => {
    for (const key of [undefined, 'x'.repeat(31)]) {
      env.google = key;
      const response = await googlePost(google(GOOGLE_LEAD));
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ message: 'Lead intake is not set up' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a body over 64 KB, and one that isn’t JSON', async () => {
    for (const request of [
      google(GOOGLE_LEAD, { 'Content-Length': '65537' }),
      google({ ...GOOGLE_LEAD, padding: 'x'.repeat(65_536) }),
    ]) {
      const response = await googlePost(request);
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ message: 'Too large' });
    }
    const response = await googlePost(google('{"lead_id":'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: 'Not JSON' });
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a lead without the form’s key', async () => {
    const { google_key: _key, ...keyless } = GOOGLE_LEAD;
    expect(_key).toBe(KEY);
    for (const body of [
      keyless,
      { ...GOOGLE_LEAD, google_key: 'wrong' },
      { ...GOOGLE_LEAD, google_key: `${KEY} ` },
      { ...GOOGLE_LEAD, google_key: 42 },
      [GOOGLE_LEAD],
      null,
    ]) {
      const response = await googlePost(google(body));
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ message: 'Wrong key' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('refuses a lead it can’t read', async () => {
    for (const body of [
      { ...GOOGLE_LEAD, lead_id: undefined },
      { ...GOOGLE_LEAD, user_column_data: 'Ravi' },
    ]) {
      const response = await googlePost(google(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ message: 'Check the fields' });
    }
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('answers exactly {} for each lead it logs, and emails only about one added', async () => {
    const sent = fakeResend();
    db.lead = savedLead('google');
    for (const [result, leadId] of [
      ['created', LEAD_ID],
      ['duplicate', LEAD_ID],
      ['rejected', null],
      ['test', null],
    ] as const) {
      answer(result, leadId, result === 'rejected' ? 'phone' : null);
      const response = await googlePost(google(GOOGLE_LEAD));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe('{}');
    }
    expect(db.rpc).toHaveBeenCalledWith('intake_record_lead', {
      p_platform: 'google',
      p_external_id: 'TeSter-123-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      p_lead: {
        name: 'Ravi Kumar',
        phone: '9000012345',
        restaurant_name: 'Ravi Dhaba',
        city: 'Bhopal',
        campaign: '20000000000',
        form: '40000000000',
        ad: '30000000000',
      },
      p_test: false,
    });

    expect(next.tasks).toHaveLength(1);
    await runAfter();
    const emails = sent();
    expect(emails).toHaveLength(1);
    expect(emails[0]!.body).toMatchObject({
      to: [SUPPORT_EMAIL],
      subject: 'Ad lead from Google Ads: Spice Court, Indore',
    });
    expect(emails[0]!.body.text).toContain('A lead came in from a Google Ads lead form.');
  });

  it('passes Google’s test data on as a test', async () => {
    answer('test');
    expect((await googlePost(google({ ...GOOGLE_LEAD, is_test: true }))).status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith(
      'intake_record_lead',
      expect.objectContaining({ p_platform: 'google', p_test: true }),
    );
  });

  it('answers 400 to a refusal, 503 over the cap and 500 when it fails, so Google sends again', async () => {
    refuse('INVALID_INPUT', 'external_id');
    let response = await googlePost(google(GOOGLE_LEAD));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: 'Check the fields' });

    refuse('RATE_LIMITED');
    response = await googlePost(google(GOOGLE_LEAD));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ message: 'Too many leads' });
    expect(error).not.toHaveBeenCalled();

    fail();
    response = await googlePost(google(GOOGLE_LEAD));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: 'Could not save the lead' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('[webhooks/google-leads] could not save the lead', '08006');
    expect(next.tasks).toHaveLength(0);
  });
});
