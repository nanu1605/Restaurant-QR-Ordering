import { createHmac } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as googlePost } from '@/app/api/webhooks/google-leads/route';
import { POST as bridgePost } from '@/app/api/webhooks/leads/route';
import { GET as metaGet, POST as metaPost } from '@/app/api/webhooks/meta-leads/route';
import { BASIC_LEAD_FIELDS, GRAPH_VERSION, LEAD_FIELDS } from '@/features/growth/meta';
import type { EmailConfig } from '@/lib/email/resend';

// The intake routes for ad lead forms (docs/DECISIONS.md SA-116): off without their secrets, the
// size caps, the bearer secret, Google's key, and Meta's handshake and signature; the answers a
// bridge, Google and Meta read; how Meta's route reads each lead from the Graph API and when it
// asks Meta to send a notification again; and the team's email after the answer, only about a
// lead added.

const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  lead: null as object | null,
  /** lead_intake's rows for a Meta lead id, as loggedMetaLead looks them up. */
  logged: [] as Array<{ lead_id: string | null }>,
  loggedFails: false,
  /** The platforms loggedMetaLead asked about. */
  loggedPlatforms: [] as string[][],
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }));
const next = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[] }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => next.tasks.push(task),
}));
const env = vi.hoisted(() => ({
  leads: undefined as string | undefined,
  google: undefined as string | undefined,
  verify: undefined as string | undefined,
  appSecret: undefined as string | undefined,
  pageToken: undefined as string | undefined,
  email: null as EmailConfig | null,
}));
vi.mock('@/lib/env.server', () => ({
  getServerEnv: () => ({
    LEADS_WEBHOOK_SECRET: env.leads,
    GOOGLE_LEADS_KEY: env.google,
    META_LEADS_VERIFY_TOKEN: env.verify,
    META_LEADS_APP_SECRET: env.appSecret,
    META_LEADS_PAGE_TOKEN: env.pageToken,
    // As the env file may give it, with a slash at the end.
    META_GRAPH_API_URL: `${GRAPH}/`,
  }),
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
const VERIFY = 'test-only-meta-verify-token-0123456789abcdef';
const APP_SECRET = 'test-only-meta-app-secret-0123456789abcdef';
const PAGE_TOKEN = 'EAAtestonlymetapagetoken0123456789abcdefABCDEF';
const GRAPH = 'https://graph.test';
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
  const logged = {
    eq: () => ({
      in: (_column: string, platforms: string[]) => {
        db.loggedPlatforms.push(platforms);
        return {
          limit: async () =>
            db.loggedFails
              ? { data: null, error: { code: '57014', message: 'Timed out' } }
              : { data: db.logged, error: null },
        };
      },
    }),
  };
  return {
    rpc: db.rpc,
    from: (table: string) => ({
      select: () =>
        table === 'lead_intake' ? logged : { eq: () => ({ single: () => read(table) }) },
    }),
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
  env.verify = VERIFY;
  env.appSecret = APP_SECRET;
  env.pageToken = PAGE_TOKEN;
  env.email = null;
  db.lead = savedLead('instagram');
  db.logged = [];
  db.loggedFails = false;
  db.loggedPlatforms = [];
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

// ─── Meta's Lead Ads webhook ────────────────────────────────────────────────
const LEADGEN_ID = '1234567890123456';

/** A Facebook lead as the Graph API gives it, with every answer the route reads. */
const FB_LEAD = {
  id: LEADGEN_ID,
  platform: 'fb',
  form_id: '444000000000',
  ad_id: '555000000000',
  ad_name: 'Reel 2',
  campaign_id: '333000000000',
  campaign_name: 'Diwali offer',
  field_data: [
    { name: 'full_name', values: ['Asha Verma'] },
    { name: 'phone_number', values: ['+919876543210'] },
    { name: 'email', values: ['asha@example.com'] },
    { name: 'city', values: ['Indore'] },
    { name: 'restaurant_name', values: ['Spice Court'] },
    { name: 'message', values: ['Wants a demo next week'] },
  ],
};

/** Meta's notification of new leads by their ids, as the Page's leadgen field sends it. */
const leadgenNotice = (...ids: unknown[]) => ({
  object: 'page',
  entry: [
    {
      id: '111000000000',
      time: 1765958400,
      changes: ids.map((id) => ({
        field: 'leadgen',
        value: {
          leadgen_id: id,
          page_id: '111000000000',
          form_id: '444000000001',
          adgroup_id: '555000000001',
          ad_id: '555000000001',
          created_time: 1765958400,
        },
      })),
    },
  ],
});

/** X-Hub-Signature-256 as Meta makes it: the SHA-256 HMAC of the bytes, keyed with the secret. */
const sign = (body: string | Buffer, secret = APP_SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** Meta's call: signed with the app's secret unless the case gives other headers. */
function meta(body: unknown, headers?: Record<string, string>) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('http://web:3000/api/webhooks/meta-leads', {
    method: 'POST',
    headers: headers ?? { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(text) },
    body: text,
  });
}

/** Meta's verification of the callback URL. */
const handshake = (query: Record<string, string>) =>
  new Request(`http://web:3000/api/webhooks/meta-leads?${new URLSearchParams(query).toString()}`);
const HANDSHAKE = {
  'hub.mode': 'subscribe',
  'hub.verify_token': VERIFY,
  'hub.challenge': '1158201444',
};

/** A Graph API answer. */
const graphAnswer = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
/** A Graph API error, as its error handling page shows one. */
const graphError = (status: number, error: Record<string, unknown>) =>
  graphAnswer(status, {
    error: { message: `Not for the logs ${PAGE_TOKEN}`, fbtrace_id: 'AbC123xyz', ...error },
  });

/** The route's reads of the Graph API: the address, and its fields, token and proof. */
const graph = vi.fn<typeof fetch>();
const reads = () =>
  graph.mock.calls.map(([input]) => {
    const url = new URL(String(input));
    return {
      at: `${url.origin}${url.pathname}`,
      fields: url.searchParams.get('fields'),
      token: url.searchParams.get('access_token'),
      proof: url.searchParams.get('appsecret_proof'),
    };
  });

/** Every argument of every console line, as text. */
const logged = (...spies: Array<ReturnType<typeof vi.spyOn>>) =>
  spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');

describe('/api/webhooks/meta-leads', () => {
  beforeEach(() => {
    graph.mockReset();
    vi.stubGlobal('fetch', graph);
    db.lead = savedLead('facebook');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stays off until all three values are set, each 32 characters or more', async () => {
    for (const name of ['verify', 'appSecret', 'pageToken'] as const) {
      for (const value of [undefined, 'x'.repeat(31)]) {
        env.verify = VERIFY;
        env.appSecret = APP_SECRET;
        env.pageToken = PAGE_TOKEN;
        env[name] = value;
        for (const response of [
          await metaGet(handshake(HANDSHAKE)),
          await metaPost(meta(leadgenNotice(LEADGEN_ID))),
        ]) {
          expect(response.status).toBe(503);
          expect(response.headers.get('cache-control')).toBe('no-store');
          expect(await response.json()).toEqual({ error: 'Lead intake is not set up' });
        }
      }
    }
    expect(graph).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('answers Meta’s handshake with its challenge, as text', async () => {
    const response = await metaGet(handshake(HANDSHAKE));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('1158201444');
  });

  it('refuses a handshake without the verify token, a subscribe and a challenge', async () => {
    const { 'hub.verify_token': _token, ...tokenless } = HANDSHAKE;
    expect(_token).toBe(VERIFY);
    const queries: Array<Record<string, string>> = [
      tokenless,
      { ...HANDSHAKE, 'hub.verify_token': 'wrong' },
      { ...HANDSHAKE, 'hub.verify_token': `${VERIFY}x` },
      { ...HANDSHAKE, 'hub.verify_token': APP_SECRET },
      { ...HANDSHAKE, 'hub.mode': 'unsubscribe' },
      { 'hub.verify_token': VERIFY, 'hub.challenge': '1158201444' },
      { ...HANDSHAKE, 'hub.challenge': '' },
      { ...HANDSHAKE, 'hub.challenge': '1'.repeat(201) },
      {},
    ];
    for (const query of queries) {
      const response = await metaGet(handshake(query));
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Forbidden' });
    }
  });

  it('refuses a notification without Meta’s signature, reading none without one', async () => {
    const body = JSON.stringify(leadgenNotice(LEADGEN_ID));
    const unsigned = meta(body, { 'Content-Type': 'application/json' });
    const response = await metaPost(unsigned);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(unsigned.bodyUsed).toBe(false);

    for (const signature of [
      sign(body, 'another-app-secret-0123456789abcdef'),
      sign(`${body} `),
      sign(body).replace('sha256=', 'sha1='),
      sign(body).slice(0, -1),
      sign(body).replace('sha256=', ''),
      'sha256=',
    ]) {
      const refused = await metaPost(meta(body, { 'X-Hub-Signature-256': signature }));
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    }
    expect(graph).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('checks the signature over the exact bytes, and takes its hex in any case', async () => {
    answer('duplicate', LEAD_ID);
    graph.mockImplementation(async () => graphAnswer(200, FB_LEAD));
    // Bytes Meta might send as they are (é unescaped), which a parse and print would change.
    const body = `{"object": "page", "entry": [{"id": "111", "changes": [{"field": "leadgen", "value": {"leadgen_id": "${LEADGEN_ID}", "note": "é"}}]}]}`;
    expect((await metaPost(meta(body, { 'X-Hub-Signature-256': sign(body) }))).status).toBe(200);
    expect(
      (
        await metaPost(
          meta(body, { 'X-Hub-Signature-256': `sha256=${sign(body).slice(7).toUpperCase()}` }),
        )
      ).status,
    ).toBe(200);
    const printed = JSON.stringify(JSON.parse(body));
    expect((await metaPost(meta(printed, { 'X-Hub-Signature-256': sign(body) }))).status).toBe(401);
  });

  it('refuses a body over 1 MB, by its header or once read, and a signed one that isn’t JSON', async () => {
    const big = JSON.stringify({ ...leadgenNotice(LEADGEN_ID), padding: 'x'.repeat(1_000_000) });
    for (const request of [
      meta('{}', { 'X-Hub-Signature-256': sign('{}'), 'Content-Length': '1000001' }),
      meta(big),
    ]) {
      const response = await metaPost(request);
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: 'Too large' });
    }
    const response = await metaPost(meta('{"object":'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Not JSON' });
    expect(graph).not.toHaveBeenCalled();
  });

  it('reads a Facebook lead from the Graph API, adds it, then emails the team', async () => {
    const sent = fakeResend();
    answer('created', LEAD_ID);
    graph.mockResolvedValueOnce(graphAnswer(200, FB_LEAD));

    const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      leads: [{ leadgen_id: LEADGEN_ID, result: 'created', lead_id: LEAD_ID, reason: null }],
    });
    // The pinned version, the fields, the Page's token and the proof of the app's secret.
    expect(reads()).toEqual([
      {
        at: `${GRAPH}/${GRAPH_VERSION}/${LEADGEN_ID}`,
        fields: LEAD_FIELDS,
        token: PAGE_TOKEN,
        proof: createHmac('sha256', APP_SECRET).update(PAGE_TOKEN).digest('hex'),
      },
    ]);
    expect(GRAPH_VERSION).toBe('v26.0');
    expect(graph.mock.calls[0]![1]).toMatchObject({ cache: 'no-store' });
    expect(graph.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
    expect(db.rpc).toHaveBeenCalledWith('intake_record_lead', {
      p_platform: 'facebook',
      p_external_id: LEADGEN_ID,
      p_lead: {
        name: 'Asha Verma',
        phone: '9876543210',
        email: 'asha@example.com',
        restaurant_name: 'Spice Court',
        city: 'Indore',
        message: 'Wants a demo next week',
        campaign: 'Diwali offer',
        ad: 'Reel 2',
        form: '444000000000',
      },
      p_test: false,
    });

    expect(sent()).toEqual([]);
    await runAfter();
    const emails = sent();
    expect(emails).toHaveLength(1);
    expect(emails[0]!.headers['Idempotency-Key']).toBe(`lead/${LEAD_ID}`);
    expect(emails[0]!.body).toMatchObject({
      to: [SUPPORT_EMAIL],
      subject: 'Ad lead from Facebook: Spice Court, Indore',
    });
    expect(emails[0]!.body.text).toContain('A lead came in from a Facebook lead form.');
  });

  it('reads an Instagram lead: its names joined, its questions in any case, ids for names', async () => {
    answer('created', LEAD_ID);
    graph.mockResolvedValueOnce(
      graphAnswer(200, {
        id: LEADGEN_ID,
        platform: 'ig',
        form_id: '444000000000',
        ad_id: '555000000000',
        campaign_id: '333000000000',
        field_data: [
          { name: 'first_name', values: ['Ravi'] },
          { name: 'last_name', values: ['Kumar'] },
          { name: 'Phone Number', values: ['', '090000 12345'] },
          { name: 'work_email', values: ['ravi@example.com'] },
          { name: 'Restaurant Name?', values: ['Ravi Dhaba'] },
          { name: 'company_name', values: ['Ravi Foods Pvt Ltd'] },
          { name: 'CITY', values: ['Bhopal'] },
          { name: 'how_many_tables?', values: ['12'] },
          { name: 'message', values: [] },
        ],
      }),
    );

    expect((await metaPost(meta(leadgenNotice(LEADGEN_ID)))).status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith('intake_record_lead', {
      p_platform: 'instagram',
      p_external_id: LEADGEN_ID,
      p_lead: {
        name: 'Ravi Kumar',
        phone: '9000012345',
        email: 'ravi@example.com',
        restaurant_name: 'Ravi Dhaba',
        city: 'Bhopal',
        campaign: '333000000000',
        ad: '555000000000',
        form: '444000000000',
      },
      p_test: false,
    });
  });

  it('names a platform it doesn’t know Meta, and takes the notification’s ids where the lead has none', async () => {
    for (const platform of [undefined, 'messenger', 42]) {
      answer('created', LEAD_ID);
      graph.mockResolvedValueOnce(
        graphAnswer(200, { id: LEADGEN_ID, platform, field_data: FB_LEAD.field_data }),
      );
      expect((await metaPost(meta(leadgenNotice(LEADGEN_ID)))).status).toBe(200);
      expect(db.rpc).toHaveBeenLastCalledWith(
        'intake_record_lead',
        expect.objectContaining({
          p_platform: 'meta',
          p_lead: expect.objectContaining({ ad: '555000000001', form: '444000000001' }),
        }),
      );
    }
  });

  it('passes a lead from Meta’s testing tool on as a test', async () => {
    answer('test');
    graph.mockResolvedValueOnce(
      graphAnswer(200, {
        id: LEADGEN_ID,
        form_id: '444000000000',
        field_data: [
          { name: 'full_name', values: ['<test lead: dummy data for full_name>'] },
          { name: 'phone_number', values: ['<test lead: dummy data for phone_number>'] },
          { name: 'email', values: ['test@fb.com'] },
        ],
      }),
    );
    const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(await response.json()).toEqual({
      leads: [{ leadgen_id: LEADGEN_ID, result: 'test', lead_id: null, reason: null }],
    });
    expect(db.rpc).toHaveBeenCalledWith(
      'intake_record_lead',
      expect.objectContaining({ p_platform: 'meta', p_test: true }),
    );
  });

  it('skips a change whose lead id isn’t a Graph id, and builds no address from it', async () => {
    const ids = ['12/../me', 'abc', ' ', 1.5, 2 ** 60, null, '1'.repeat(31)];
    const response = await metaPost(meta(leadgenNotice(...ids)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      leads: ids.map(() => ({ leadgen_id: null, result: 'skipped' })),
    });
    expect(graph).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[webhooks/meta-leads] a leadgen change without a lead id');
  });

  it('takes a lead id given as a whole number', async () => {
    answer('duplicate', LEAD_ID);
    graph.mockResolvedValueOnce(graphAnswer(200, FB_LEAD));
    expect((await metaPost(meta(leadgenNotice(1234567890123)))).status).toBe(200);
    expect(reads()[0]!.at).toBe(`${GRAPH}/${GRAPH_VERSION}/1234567890123`);
  });

  it('answers 200 to what isn’t a Page’s leadgen change, and reads nothing', async () => {
    const feed = leadgenNotice(LEADGEN_ID);
    feed.entry[0]!.changes[0]!.field = 'feed';
    for (const body of [
      feed,
      { ...leadgenNotice(LEADGEN_ID), object: 'instagram' },
      { object: 'page' },
      { object: 'page', entry: [{ id: '111' }, null, { changes: 'x' }] },
      [],
      null,
    ]) {
      const response = await metaPost(meta(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ leads: [] });
    }
    expect(graph).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('asks Meta to send it again when the Graph API may answer later', async () => {
    const cases: Array<[Response | Error, string]> = [
      [new TypeError('fetch failed'), 'Meta not reached'],
      [new DOMException('The operation timed out.', 'TimeoutError'), 'no answer in time'],
      [graphAnswer(500, 'Internal Server Error'), 'HTTP 500, code none'],
      [
        graphError(503, { code: 2, type: 'OAuthException' }),
        'HTTP 503, code 2, OAuthException, fbtrace_id AbC123xyz',
      ],
      [graphAnswer(429, {}), 'HTTP 429, code none'],
      ...[1, 4, 17, 32, 341, 368, 613, 80001, 80005].map((code): [Response, string] => [
        graphError(400, { code, type: 'OAuthException' }),
        `HTTP 400, code ${code}, OAuthException, fbtrace_id AbC123xyz`,
      ]),
      [
        graphError(400, { code: 100, error_subcode: 2018001, is_transient: true }),
        'HTTP 400, code 100/2018001, fbtrace_id AbC123xyz',
      ],
      [graphAnswer(200, 'not json'), 'HTTP 200, an answer not read'],
    ];
    for (const [answered, why] of cases) {
      graph.mockReset();
      error.mockClear();
      if (answered instanceof Error) graph.mockRejectedValueOnce(answered);
      else graph.mockResolvedValueOnce(answered);
      const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
      expect(response.status, why).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Could not read the lead' });
      // One read, and no second with fewer fields.
      expect(graph).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        '[webhooks/meta-leads] could not read the lead, for now',
        LEADGEN_ID,
        why,
      );
    }
    expect(db.rpc).not.toHaveBeenCalled();
    expect(logged(error, warn)).not.toMatch(new RegExp(`${PAGE_TOKEN}|${APP_SECRET}|access_token`));
  });

  it('answers 200 to a lead the Graph API refuses for good, logging why but never the token', async () => {
    // A token that no longer works: read once, as the basic fields would fail the same.
    graph.mockResolvedValueOnce(
      graphError(400, { code: 190, error_subcode: 463, type: 'OAuthException' }),
    );
    let response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      leads: [{ leadgen_id: LEADGEN_ID, result: 'not_read' }],
    });
    expect(graph).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[webhooks/meta-leads] Meta refused the lead: add it by hand',
      LEADGEN_ID,
      'HTTP 400, code 190/463, OAuthException, fbtrace_id AbC123xyz',
    );

    // A lead gone, or no access to it: tried again with the basic fields, then given up.
    for (const refusal of [
      { code: 100, error_subcode: 33, type: 'GraphMethodException' },
      { code: 10, type: 'OAuthException' },
      { code: 3 },
    ]) {
      graph.mockReset();
      graph.mockImplementation(async () => graphError(400, refusal));
      response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        leads: [{ leadgen_id: LEADGEN_ID, result: 'not_read' }],
      });
      expect(reads().map((read) => read.fields)).toEqual([LEAD_FIELDS, BASIC_LEAD_FIELDS]);
    }
    expect(db.rpc).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
    expect(logged(error, warn)).not.toMatch(new RegExp(`${PAGE_TOKEN}|${APP_SECRET}|access_token`));
  });

  it('reads the answers and form alone when Meta refuses a field, and says so', async () => {
    answer('created', LEAD_ID);
    graph
      .mockResolvedValueOnce(graphError(403, { code: 200, type: 'OAuthException' }))
      .mockResolvedValueOnce(
        graphAnswer(200, {
          id: LEADGEN_ID,
          form_id: '444000000000',
          field_data: FB_LEAD.field_data,
        }),
      );
    const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(200);
    expect(reads().map((read) => read.fields)).toEqual([LEAD_FIELDS, BASIC_LEAD_FIELDS]);
    expect(db.rpc).toHaveBeenCalledWith(
      'intake_record_lead',
      expect.objectContaining({
        p_platform: 'meta',
        p_lead: expect.objectContaining({
          name: 'Asha Verma',
          ad: '555000000001',
          form: '444000000000',
        }),
      }),
    );
    expect(warn).toHaveBeenCalledWith(
      '[webhooks/meta-leads] read without its platform and ad',
      LEADGEN_ID,
      'HTTP 403, code 200, OAuthException, fbtrace_id AbC123xyz',
    );
  });

  it('answers a duplicate, a lead not added and a test with 200, and emails no one', async () => {
    const sent = fakeResend();
    graph.mockImplementation(async () => graphAnswer(200, FB_LEAD));
    const answers: Array<[string, string | null, string | null]> = [
      ['duplicate', LEAD_ID, null],
      ['duplicate', null, null],
      ['rejected', null, 'phone'],
      ['rejected', null, 'name'],
      ['test', null, null],
    ];
    for (const [result, leadId, reason] of answers) {
      answer(result, leadId, reason);
      const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        leads: [{ leadgen_id: LEADGEN_ID, result, lead_id: leadId, reason }],
      });
    }
    expect(next.tasks).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it('answers a resend of a lead logged under any platform as a duplicate, without reading it', async () => {
    const sent = fakeResend();
    for (const leadId of [LEAD_ID, null]) {
      db.logged = [{ lead_id: leadId }];
      const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        leads: [{ leadgen_id: LEADGEN_ID, result: 'duplicate', lead_id: leadId, reason: null }],
      });
    }
    expect(db.loggedPlatforms).toEqual([
      ['facebook', 'instagram', 'meta'],
      ['facebook', 'instagram', 'meta'],
    ]);
    expect(graph).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
    expect(next.tasks).toHaveLength(0);
    expect(sent()).toEqual([]);
  });

  it('reads and saves a lead as usual when the lookup for a resend fails', async () => {
    db.loggedFails = true;
    graph.mockImplementation(async () => graphAnswer(200, FB_LEAD));
    answer('created', LEAD_ID, null);
    const response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      leads: [{ leadgen_id: LEADGEN_ID, result: 'created', lead_id: LEAD_ID, reason: null }],
    });
    expect(graph).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[leads] could not look up a lead from Meta', '57014');
  });

  it('answers 503 over the cap and 500 when not saved, so Meta sends it again; 200 to a refusal', async () => {
    graph.mockImplementation(async () => graphAnswer(200, FB_LEAD));
    refuse('RATE_LIMITED');
    let response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Too many leads' });
    expect(error).not.toHaveBeenCalled();

    fail();
    response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not save the lead' });
    // The platform and the code, never the lead.
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[webhooks/meta-leads] could not save the lead',
      'facebook',
      '08006',
    );

    refuse('INVALID_INPUT', 'external_id');
    response = await metaPost(meta(leadgenNotice(LEADGEN_ID)));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      leads: [{ leadgen_id: LEADGEN_ID, result: 'refused' }],
    });
    expect(error).toHaveBeenLastCalledWith(
      '[webhooks/meta-leads] could not save the lead',
      'facebook',
      'INVALID_INPUT',
    );
    expect(next.tasks).toHaveLength(0);
    expect(logged(error, warn)).not.toContain('Asha');
  });

  it('takes a notification’s leads in turn, and stops at the first to come again', async () => {
    answer('created', LEAD_ID);
    graph
      .mockResolvedValueOnce(graphAnswer(200, FB_LEAD))
      .mockResolvedValueOnce(graphError(500, { code: 1 }))
      .mockResolvedValueOnce(graphAnswer(200, FB_LEAD));
    const response = await metaPost(meta(leadgenNotice('1001', '1002', '1003')));
    expect(response.status).toBe(503);
    expect(reads().map((read) => read.at.split('/').pop())).toEqual(['1001', '1002']);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledWith(
      'intake_record_lead',
      expect.objectContaining({ p_external_id: '1001' }),
    );
    // The email of the lead added still goes; when Meta sends it all again, that one is a
    // duplicate.
    expect(next.tasks).toHaveLength(1);
  });
});
