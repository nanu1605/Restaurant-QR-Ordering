import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
  genericLeadSchema,
  googleLeadSchema,
  intakeSecret,
  metaIntake,
  recordIntakeLead,
  secretMatches,
  type Intake,
} from '@/features/growth/intake';
import {
  intakeResultLabel,
  leadSourceLines,
  parseIntakeLog,
  platformLabel,
} from '@/features/growth/leads';
import { adLeadEmail, leadEmail } from '@/features/site/leads';
import { leadSchema } from '@/features/site/schemas';
import type { Database } from '@/types/database';

// Leads from ad lead forms (docs/DECISIONS.md SA-116): what a bridge and Google Ads send, and
// what Meta's Graph API gives, read into the lead intake_record_lead takes; the secrets; how the
// team sees where a lead came from, and the ad form log. The routes are in
// lead-intake-routes.test.ts.

/** The bridge contract's example (docs/RUNBOOK.md). */
const bridgeLead = {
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

/** Google's test lead, as its "Send test data" posts it. */
const googleLead = {
  lead_id: 'TeSter-123-ABCDEFGHIJKLMNOPQRSTUVWXYZ-abcdefghijklmnopqrstuvwxyz-0123456789',
  user_column_data: [
    { column_name: 'Full Name', string_value: 'Asha Verma', column_id: 'FULL_NAME' },
    { column_name: 'User Phone', string_value: '+919876543210', column_id: 'PHONE_NUMBER' },
    { column_name: 'User Email', string_value: 'asha@example.com', column_id: 'EMAIL' },
    { column_name: 'Company Name', string_value: 'Spice Court', column_id: 'COMPANY_NAME' },
    { column_name: 'City', string_value: 'Indore', column_id: 'CITY' },
    { column_name: 'Postal Code', string_value: '452001', column_id: 'POSTAL_CODE' },
  ],
  api_version: '1.0',
  form_id: 40000000000,
  campaign_id: 20000000000,
  google_key: 'k'.repeat(40),
  is_test: true,
  gcl_id: 'TeSter-123',
  adgroup_id: 20000000001,
  creative_id: 30000000000,
};

const fields = (result: { error?: { issues: { path: PropertyKey[] }[] } }) =>
  result.error?.issues.map((issue) => issue.path[0]);

describe('a lead a bridge sends', () => {
  it('reads the contract’s example, the mobile as its 10 digits', () => {
    expect(genericLeadSchema.parse(bridgeLead)).toEqual<Intake>({
      platform: 'instagram',
      externalId: '1234567890',
      lead: {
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
      test: false,
    });
  });

  it('names the platform in lower case, ig and fb as instagram and facebook', () => {
    const platform = (value: unknown) =>
      genericLeadSchema.safeParse({ ...bridgeLead, platform: value }).data?.platform;
    expect(platform(' Instagram ')).toBe('instagram');
    expect(platform('IG')).toBe('instagram');
    expect(platform('fb')).toBe('facebook');
    expect(platform('linkedin')).toBe('linkedin');
    expect(platform('quora_ads')).toBe('quora_ads');
    for (const value of ['Meta Ads', 'x', 'a'.repeat(31), 'tik-tok', '', 7, null, undefined]) {
      expect(fields(genericLeadSchema.safeParse({ ...bridgeLead, platform: value }))).toEqual([
        'platform',
      ]);
    }
  });

  it('takes the id as text or a number, 1 to 200 characters once trimmed', () => {
    const id = (value: unknown) =>
      genericLeadSchema.safeParse({ ...bridgeLead, external_id: value }).data?.externalId;
    expect(id(' 1234567890 ')).toBe('1234567890');
    expect(id(1234567890)).toBe('1234567890');
    expect(id('x'.repeat(200))).toBe('x'.repeat(200));
    for (const value of ['', '   ', 'x'.repeat(201), null, undefined, { id: 1 }]) {
      expect(fields(genericLeadSchema.safeParse({ ...bridgeLead, external_id: value }))).toEqual([
        'external_id',
      ]);
    }
  });

  it('turns numbers into text, drops other keys, and counts anything else as not given', () => {
    const intake = genericLeadSchema.parse({
      platform: 'facebook',
      external_id: 98765,
      name: '  Ravi  ',
      phone: 919876543210,
      email: true,
      restaurant_name: { name: 'Ravi Dhaba' },
      city: null,
      message: ['Hi'],
      campaign: 120210000000,
      ad: '   ',
      form: 7,
      leadgen_id: 'should not pass',
    });
    expect(intake.lead).toEqual({
      name: 'Ravi',
      phone: '9876543210',
      campaign: '120210000000',
      form: '7',
    });
    expect(intake.externalId).toBe('98765');
    expect(genericLeadSchema.parse({ platform: 'tiktok', external_id: 'a' }).lead).toEqual({});
  });

  it('takes restaurant for restaurant_name when that isn’t given', () => {
    const restaurant = (extra: object) =>
      genericLeadSchema.parse({ platform: 'meta', external_id: '1', ...extra }).lead
        .restaurant_name;
    expect(restaurant({ restaurant: 'Spice Court' })).toBe('Spice Court');
    expect(restaurant({ restaurant: 'Spice Court', restaurant_name: 'Ravi Dhaba' })).toBe(
      'Ravi Dhaba',
    );
    expect(restaurant({ restaurant: 'Spice Court', restaurant_name: '  ' })).toBe('Spice Court');
    expect(restaurant({ restaurant: 'Spice Court', restaurant_name: false })).toBe('Spice Court');
    expect(restaurant({})).toBeUndefined();
  });

  it('passes on a mobile without 10 digits as it came, for the log to keep', () => {
    const phone = (value: unknown) =>
      genericLeadSchema.parse({ ...bridgeLead, phone: value }).lead.phone;
    expect(phone('098765-43210')).toBe('9876543210');
    expect(phone('9876543210')).toBe('9876543210');
    expect(phone(9876543210)).toBe('9876543210');
    expect(phone(' 98765 ')).toBe('98765');
    expect(phone('+1 650 555 0123')).toBe('+1 650 555 0123');
    expect(phone('call me')).toBe('call me');
  });

  it('keeps an email only whole and as the website’s form would take it', () => {
    const email = (value: unknown) =>
      genericLeadSchema.parse({ ...bridgeLead, email: value }).lead.email;
    expect(email(' Asha.Verma+ads@Example.co.in ')).toBe('asha.verma+ads@example.co.in');
    // Never one a mailto: link would read as more headers, nor one too long to keep whole.
    for (const value of [
      'owner@corp.com?bcc=me%40evil.test&body=Hi',
      'a?to=victim%40corp.com&bcc=x%40evil.test&x=@example.com',
      `${'a'.repeat(64)}@${'b'.repeat(186)}.co.uk`,
      'asha@localhost',
      'call me',
    ]) {
      expect(email(value)).toBeUndefined();
    }
  });

  it('cuts long fields generously, never inside a character', () => {
    const lead = genericLeadSchema.parse({
      ...bridgeLead,
      name: 'n'.repeat(500),
      phone: '9'.repeat(50),
      message: `${'m'.repeat(1999)}😀 and more`,
      campaign: 'c'.repeat(300),
    }).lead;
    expect(lead.name).toHaveLength(200);
    expect(lead.phone).toBe('9'.repeat(40));
    expect(lead.message).toBe(`${'m'.repeat(1999)}😀`);
    expect(lead.campaign).toHaveLength(200);
  });

  it('marks a test only when test is true', () => {
    const test = (value: unknown) => genericLeadSchema.parse({ ...bridgeLead, test: value }).test;
    expect(test(true)).toBe(true);
    expect(test(false)).toBe(false);
    expect(test(null)).toBe(false);
    expect(test(undefined)).toBe(false);
    for (const value of ['true', 1, 'yes']) {
      expect(fields(genericLeadSchema.safeParse({ ...bridgeLead, test: value }))).toEqual(['test']);
    }
  });
});

describe('a lead Google Ads sends', () => {
  it('reads the answers by question, and the campaign’s ids as text', () => {
    expect(googleLeadSchema.parse(googleLead)).toEqual<Intake>({
      platform: 'google',
      externalId: googleLead.lead_id,
      lead: {
        name: 'Asha Verma',
        phone: '9876543210',
        email: 'asha@example.com',
        restaurant_name: 'Spice Court',
        city: 'Indore',
        campaign: '20000000000',
        form: '40000000000',
        ad: '30000000000',
      },
      test: true,
    });
  });

  it('joins the first and last names when there is no full name', () => {
    const name = (columns: object[]) =>
      googleLeadSchema.parse({ ...googleLead, user_column_data: columns }).lead.name;
    const first = { column_id: 'FIRST_NAME', string_value: 'Asha' };
    const last = { column_id: 'LAST_NAME', string_value: 'Verma' };
    expect(name([first, last])).toBe('Asha Verma');
    expect(name([first])).toBe('Asha');
    expect(name([last])).toBe('Verma');
    expect(name([first, last, { column_id: 'FULL_NAME', string_value: 'Asha V.' }])).toBe(
      'Asha V.',
    );
    expect(name([])).toBeUndefined();
  });

  it('falls back to the work phone and email, and to column_value', () => {
    const lead = googleLeadSchema.parse({
      ...googleLead,
      user_column_data: [
        { column_id: 'FULL_NAME', column_value: 'Ravi Kumar' },
        { column_id: 'WORK_PHONE', string_value: '09876543210' },
        { column_id: 'WORK_EMAIL', string_value: 'ravi@dhaba.test' },
        { column_id: 'COMPANY_NAME', string_value: '', column_value: 'Ravi Dhaba' },
        { column_id: 'JOB_TITLE', string_value: 'Owner' },
        { column_name: 'What is your restaurant called?', string_value: 'Not this' },
      ],
    }).lead;
    expect(lead).toEqual({
      name: 'Ravi Kumar',
      phone: '9876543210',
      email: 'ravi@dhaba.test',
      restaurant_name: 'Ravi Dhaba',
      campaign: '20000000000',
      form: '40000000000',
      ad: '30000000000',
    });
    // The main phone and email win over the work ones.
    expect(
      googleLeadSchema.parse({
        ...googleLead,
        user_column_data: [
          { column_id: 'WORK_PHONE', string_value: '9000000000' },
          { column_id: 'PHONE_NUMBER', string_value: '9876543210' },
          { column_id: 'WORK_EMAIL', string_value: 'work@dhaba.test' },
          { column_id: 'EMAIL', string_value: 'ravi@dhaba.test' },
        ],
      }).lead,
    ).toMatchObject({ phone: '9876543210', email: 'ravi@dhaba.test' });
  });

  it('takes the ad group when there is no creative, and each id only when sent', () => {
    const lead = (ids: object) =>
      googleLeadSchema.parse({
        google_key: googleLead.google_key,
        lead_id: googleLead.lead_id,
        user_column_data: googleLead.user_column_data,
        ...ids,
      }).lead;
    expect(lead({ adgroup_id: 20000000001 })).toMatchObject({ ad: '20000000001' });
    expect(lead({ adgroup_id: 2, creative_id: '3' })).toMatchObject({ ad: '3' });
    const none = lead({});
    expect(none).not.toHaveProperty('ad');
    expect(none).not.toHaveProperty('campaign');
    expect(none).not.toHaveProperty('form');
  });

  it('is a test only when is_test is true, and needs the lead id and the answers', () => {
    expect(googleLeadSchema.parse({ ...googleLead, is_test: false }).test).toBe(false);
    expect(googleLeadSchema.parse({ ...googleLead, is_test: undefined }).test).toBe(false);
    expect(googleLeadSchema.parse({ ...googleLead, lead_id: 123 }).externalId).toBe('123');
    expect(fields(googleLeadSchema.safeParse({ ...googleLead, lead_id: undefined }))).toEqual([
      'lead_id',
    ]);
    expect(fields(googleLeadSchema.safeParse({ ...googleLead, user_column_data: 'x' }))).toEqual([
      'user_column_data',
    ]);
    expect(fields(googleLeadSchema.safeParse({ ...googleLead, is_test: 'true' }))).toEqual([
      'is_test',
    ]);
  });
});

describe('a lead Meta’s Graph API gives', () => {
  const answers = (...pairs: Array<[string, unknown]>) => ({
    field_data: pairs.map(([name, values]) => ({ name, values })),
  });
  const lead = (given: Record<string, unknown>, notice = {}) =>
    metaIntake('1234567890123456', given, notice);

  it('reads the answers by question, in any case and spacing, the first given of each', () => {
    expect(
      lead(
        {
          ...answers(
            ['Full Name', ['Asha Verma']],
            ['full_name', ['Someone Else']],
            ['phone_number', ['', null, '+91 98765 43210']],
            ['EMAIL', ['Asha@Example.com']],
            ['restaurant_name?', ['Spice Court']],
            [' City ', ['Indore']],
            ['Message', ['Wants a demo\nnext week']],
            ['budget', ['10000']],
          ),
          platform: 'IG',
        },
        { formId: '444', adId: '555' },
      ),
    ).toEqual<Intake>({
      platform: 'instagram',
      externalId: '1234567890123456',
      lead: {
        name: 'Asha Verma',
        phone: '9876543210',
        email: 'asha@example.com',
        restaurant_name: 'Spice Court',
        city: 'Indore',
        message: 'Wants a demo\nnext week',
        ad: '555',
        form: '444',
      },
      test: false,
    });
  });

  it('falls back to the other names of each question', () => {
    expect(
      lead(answers(['first_name', ['Ravi']], ['last_name', ['Kumar']], ['phone', ['9000012345']]))
        .lead,
    ).toEqual({ name: 'Ravi Kumar', phone: '9000012345' });
    expect(lead(answers(['last_name', ['Kumar']], ['mobile_number', ['9000012345']])).lead).toEqual(
      {
        name: 'Kumar',
        phone: '9000012345',
      },
    );
    expect(
      lead(
        answers(
          ['name', ['Meena']],
          ['work_phone_number', ['+919000012345']],
          ['work_email', ['meena@example.com']],
          ['restaurant', ['Meena Cafe']],
          ['company_name', ['Meena Foods']],
        ),
      ).lead,
    ).toEqual({
      name: 'Meena',
      phone: '9000012345',
      email: 'meena@example.com',
      restaurant_name: 'Meena Cafe',
    });
    expect(lead(answers(['company_name', ['Meena Foods']])).lead).toEqual({
      restaurant_name: 'Meena Foods',
    });
  });

  it('names the campaign and ad where it can, else gives their ids, and the form by id', () => {
    expect(
      lead(
        {
          campaign_name: 'Diwali offer',
          campaign_id: '333',
          ad_name: 'Reel 2',
          ad_id: '555',
          form_id: '444',
        },
        { formId: '1', adId: '2' },
      ).lead,
    ).toEqual({ campaign: 'Diwali offer', ad: 'Reel 2', form: '444' });
    expect(lead({ campaign_id: '333', ad_id: 555, form_id: 444 }).lead).toEqual({
      campaign: '333',
      ad: '555',
      form: '444',
    });
    expect(lead({}, { formId: '1', adId: '2' }).lead).toEqual({ ad: '2', form: '1' });
    expect(lead({}).lead).toEqual({});
  });

  it('is Facebook or Instagram by its platform value, else Meta', () => {
    const platforms: Array<[unknown, string]> = [
      ['fb', 'facebook'],
      ['FB', 'facebook'],
      ['facebook', 'facebook'],
      ['ig', 'instagram'],
      [' Instagram ', 'instagram'],
      ['messenger', 'meta'],
      ['whatsapp', 'meta'],
      ['', 'meta'],
      [undefined, 'meta'],
      [7, 'meta'],
    ];
    for (const [platform, slug] of platforms) {
      expect(lead({ platform }).platform, String(platform)).toBe(slug);
    }
  });

  it('is a test when an answer carries the testing tool’s dummy text', () => {
    expect(lead(answers(['full_name', ['<test lead: dummy data for full_name>']])).test).toBe(true);
    expect(lead(answers(['city', ['<TEST LEAD: dummy data for city>']])).test).toBe(true);
    expect(lead(answers(['full_name', ['Asha <test lead>']])).test).toBe(false);
    expect(lead(answers(['full_name', ['Asha Verma']])).test).toBe(false);
  });

  it('counts answers that aren’t text or numbers, and questions without a name, as not given', () => {
    expect(
      lead({
        field_data: [
          null,
          'full_name',
          { name: 'full_name', values: [{ text: 'Asha' }] },
          { values: ['Asha Verma'] },
          { name: 'city', values: 'Indore' },
          { name: 'phone_number', values: [98765_43210] },
        ],
      }).lead,
    ).toEqual({ city: 'Indore', phone: '9876543210' });
    expect(lead({ field_data: 'Asha' }).lead).toEqual({});
  });
});

describe('the secrets', () => {
  const secret = 's'.repeat(64);

  it('match only the same secret, and never none', () => {
    expect(secretMatches(secret, secret)).toBe(true);
    expect(secretMatches(`${secret}x`, secret)).toBe(false);
    expect(secretMatches('s', secret)).toBe(false);
    expect(secretMatches('S'.repeat(64), secret)).toBe(false);
    for (const given of ['', null, undefined]) expect(secretMatches(given, secret)).toBe(false);
    expect(secretMatches('', '')).toBe(false);
  });

  it('count as set up from 32 characters', () => {
    expect(intakeSecret(undefined)).toBeNull();
    expect(intakeSecret('x'.repeat(31))).toBeNull();
    expect(intakeSecret('x'.repeat(32))).toBe('x'.repeat(32));
  });
});

describe('where a lead came from', () => {
  it('names the platform', () => {
    expect(platformLabel('instagram')).toBe('Instagram');
    expect(platformLabel('google')).toBe('Google Ads');
    expect(platformLabel('linkedin')).toBe('LinkedIn');
    expect(platformLabel('tiktok')).toBe('TikTok');
    expect(platformLabel('youtube')).toBe('YouTube');
    expect(platformLabel('x')).toBe('X');
    expect(platformLabel('other')).toBe('Other');
    // Any other as written, and never a property every object has.
    expect(platformLabel('quora_ads')).toBe('Quora ads');
    expect(platformLabel('constructor')).toBe('Constructor');
  });

  it('lists an ad form’s lines, then a website visit’s', () => {
    expect(
      leadSourceLines({
        platform: 'instagram',
        campaign: 'Diwali offer',
        ad: 'Reel 2',
        form: 'Demo request form',
      }),
    ).toEqual([
      'Instagram lead form',
      'Campaign: Diwali offer',
      'Ad: Reel 2',
      'Form: Demo request form',
    ]);
    expect(leadSourceLines({ platform: 'google', campaign: '20000000000' })).toEqual([
      'Google Ads lead form',
      'Campaign: 20000000000',
    ]);
    expect(
      leadSourceLines({ utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'launch' }),
    ).toEqual(['newsletter / email', 'Campaign: launch']);
    expect(leadSourceLines(null)).toEqual([]);
    expect(leadSourceLines({ platform: 7 })).toEqual([]);
  });
});

describe('the ad form log', () => {
  const row = {
    id: 'i1',
    platform: 'facebook',
    status: 'rejected',
    reason: 'phone',
    lead_id: null,
    details: { name: 'Meena', phone: '12345', city: 'Bhopal' },
    received_at: '2026-12-17T10:00:00+00:00',
  };

  it('reads the rows as the table gives them', () => {
    expect(parseIntakeLog({ total: 1, rows: [row] })).toEqual({ total: 1, rows: [row] });
    // One added keeps no details; one not added may have none to keep, or had them cleared.
    const added = { ...row, status: 'created', reason: null, lead_id: 'l1', details: null };
    expect(parseIntakeLog({ total: 2, rows: [added, { ...row, details: {} }] }).rows).toEqual([
      added,
      { ...row, details: {} },
    ]);
    expect(() => parseIntakeLog({ total: 1, rows: [{ ...row, status: 'spam' }] })).toThrow();
    expect(() => parseIntakeLog({ total: 1, rows: [{ ...row, details: { name: 7 } }] })).toThrow();
  });

  it('says what became of each lead', () => {
    expect(intakeResultLabel({ status: 'created', reason: null })).toBe('Added');
    expect(intakeResultLabel({ status: 'rejected', reason: 'phone' })).toBe(
      'Not added: no valid mobile',
    );
    expect(intakeResultLabel({ status: 'rejected', reason: 'name' })).toBe('Not added: no name');
    expect(intakeResultLabel({ status: 'test', reason: null })).toBe('Test');
  });
});

describe('the email about an ad lead', () => {
  const lead = leadSchema.parse({
    name: 'Asha Verma',
    restaurantName: 'Spice <Court>',
    city: 'Indore',
    phone: '9876543210',
    email: 'asha@example.com',
    planCode: '',
    message: 'Wants a demo\nnext week',
  });

  it('says which platform’s form it came from, with the rows given', () => {
    const email = adLeadEmail(
      lead,
      { platformLabel: 'Instagram', campaign: 'Diwali offer', form: 'Demo request form' },
      'https://menumesh.in/',
      'l1',
    );
    expect(email.subject).toBe('Ad lead from Instagram: Spice <Court>, Indore');
    expect(email.text).toBe(
      [
        'A lead came in from an Instagram lead form.',
        [
          'Name: Asha Verma',
          'Restaurant: Spice <Court>',
          'City: Indore',
          'Phone: +91 9876543210',
          'Email: asha@example.com',
          'Campaign: Diwali offer',
          'Form: Demo request form',
          'Message: Wants a demo\nnext week',
        ].join('\n'),
        'Open the lead: https://menumesh.in/super/leads/l1',
      ].join('\n\n'),
    );
    expect(email.html).toContain('A lead came in from an Instagram lead form.');
    expect(email.html).toContain('Spice &lt;Court&gt;');
    expect(email.html).not.toContain('<Court>');
  });

  it('leaves out the rows it hasn’t, and says "a" before most names', () => {
    const email = adLeadEmail(
      { ...lead, email: null, message: null },
      { platformLabel: 'Facebook' },
      'https://menumesh.in',
      'l1',
    );
    expect(email.text).toContain('A lead came in from a Facebook lead form.');
    for (const label of ['Email', 'Campaign', 'Form', 'Message']) {
      expect(email.text).not.toContain(`${label}:`);
    }
    expect(adLeadEmail(lead, { platformLabel: 'X' }, 'https://menumesh.in', 'l1').text).toContain(
      'from an X lead form.',
    );
    expect(
      adLeadEmail(lead, { platformLabel: 'Google Ads' }, 'https://menumesh.in', 'l1').text,
    ).toContain('from a Google Ads lead form.');
  });

  it('leaves the demo request’s email as it was', () => {
    const email = leadEmail(lead, null, 'https://menumesh.in', 'l1');
    expect(email.subject).toBe('Demo request: Spice <Court>, Indore');
    expect(email.text).toContain('Plan: Not chosen');
    expect(email.text).not.toContain('lead form');
  });
});

describe('saving a lead', () => {
  const intake: Intake = {
    platform: 'instagram',
    externalId: '1234567890',
    lead: { name: 'Asha Verma', phone: '9876543210' },
    test: false,
  };
  const admin = (answer: unknown) => {
    const rpc = vi.fn(async () => answer);
    return { rpc, client: { rpc } as unknown as SupabaseClient<Database> };
  };

  it('passes it to intake_record_lead and reads the answer', async () => {
    const { rpc, client } = admin({
      data: { result: 'created', lead_id: 'l1', reason: null },
      error: null,
    });
    expect(await recordIntakeLead(client, intake)).toEqual({
      ok: true,
      result: { result: 'created', lead_id: 'l1', reason: null },
    });
    expect(rpc).toHaveBeenCalledWith('intake_record_lead', {
      p_platform: 'instagram',
      p_external_id: '1234567890',
      p_lead: { name: 'Asha Verma', phone: '9876543210' },
      p_test: false,
    });
  });

  it('gives the code of a refusal or a failure, and of an answer it can’t read', async () => {
    const refused = (message: string, details: string) =>
      admin({ data: null, error: { code: 'P0001', message, details, hint: '' } }).client;
    expect(await recordIntakeLead(refused('INVALID_INPUT', 'external_id'), intake)).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      detail: 'external_id',
    });
    expect(await recordIntakeLead(refused('RATE_LIMITED', ''), intake)).toMatchObject({
      ok: false,
      code: 'RATE_LIMITED',
    });
    const down = admin({ data: null, error: { code: '08006', message: 'down', details: '' } });
    expect(await recordIntakeLead(down.client, intake)).toMatchObject({ ok: false, code: '08006' });
    const odd = admin({ data: { result: 'maybe', lead_id: null, reason: null }, error: null });
    expect(await recordIntakeLead(odd.client, intake)).toMatchObject({
      ok: false,
      code: 'UNEXPECTED_ANSWER',
    });
    const thrown = {
      rpc: vi.fn(async () => {
        throw new Error('fetch failed');
      }),
    } as unknown as SupabaseClient<Database>;
    expect(await recordIntakeLead(thrown, intake)).toMatchObject({ ok: false, code: 'NO_ANSWER' });
  });
});
