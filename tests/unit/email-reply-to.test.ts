import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { notifyLead } from '@/features/site/leads';
import { leadSchema, type Lead } from '@/features/site/schemas';
import { notifySupportRequest } from '@/features/support/notify';
import { sendEmail, type EmailConfig } from '@/lib/email/resend';
import type { Database } from '@/types/database';

// A reply to the team's email about a demo or help request reaches whoever asked (Resend's
// reply_to), and only at an address their form takes, since it becomes a header.

const db = vi.hoisted(() => ({ request: null as unknown }));
const resend = vi.hoisted(() => ({ config: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin(db.request) }));
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: APP }),
}));
vi.mock('@/lib/email/resend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/resend')>()),
  emailConfig: () => resend.config,
}));

const APP = 'https://menumesh.test';
const SUPPORT_EMAIL = 'help@menumesh.test';

/** The admin client's reads: the support address, a plan's name and the help request. */
function fakeAdmin(request: unknown) {
  const rows: Record<string, unknown> = {
    platform_settings: { support_email: SUPPORT_EMAIL },
    plans: { name: 'Growth' },
    support_requests: request,
  };
  const read = async (table: string) => ({ data: rows[table], error: null });
  return {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({ single: () => read(table), maybeSingle: () => read(table) }),
      }),
    }),
  } as unknown as SupabaseClient<Database>;
}

/** A Resend that takes one email; body() is what was posted to it. */
function fakeResend() {
  const fetchImpl = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ id: 'email_1' })),
  );
  const config: EmailConfig = {
    apiKey: 're_test',
    from: 'MenuMesh <hello@menumesh.test>',
    baseUrl: 'https://resend.test',
    fetchImpl,
  };
  resend.config = config;
  const body = () => {
    expect(fetchImpl).toHaveBeenCalledOnce();
    return JSON.parse(fetchImpl.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
  };
  return { config, body };
}

describe('sendEmail', () => {
  const email = {
    to: [SUPPORT_EMAIL],
    subject: 'Hi',
    html: '<p>Hi</p>',
    text: 'Hi',
    idempotencyKey: 'lead/l1',
  };

  it('asks Resend to send replies to the address given', async () => {
    const { config, body } = fakeResend();
    await sendEmail(config, { ...email, replyTo: 'asha@spice.test' });
    expect(body()).toEqual({
      from: 'MenuMesh <hello@menumesh.test>',
      to: [SUPPORT_EMAIL],
      reply_to: 'asha@spice.test',
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
    });
  });

  it('sends no reply_to without an address, as every other email', async () => {
    for (const replyTo of [undefined, '']) {
      const { config, body } = fakeResend();
      await sendEmail(config, { ...email, replyTo });
      expect(body()).toEqual({
        from: 'MenuMesh <hello@menumesh.test>',
        to: [SUPPORT_EMAIL],
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      });
    }
  });
});

describe("a demo request's email", () => {
  const visitor = {
    name: 'Asha Rao',
    restaurantName: 'Spice Route',
    city: 'Pune',
    phone: '9876543210',
    email: '',
    planCode: 'growth',
    message: '',
  };

  it("sends replies to the visitor's address", async () => {
    const { config, body } = fakeResend();
    const lead = leadSchema.parse({ ...visitor, email: ' Asha@Spice.TEST ' });
    await notifyLead(fakeAdmin(null), config, 'l1', lead, APP);
    expect(body()).toMatchObject({
      to: [SUPPORT_EMAIL],
      reply_to: 'asha@spice.test',
      subject: 'Demo request: Spice Route, Pune',
    });
  });

  it('sends none when the visitor left the email empty', async () => {
    const { config, body } = fakeResend();
    await notifyLead(fakeAdmin(null), config, 'l1', leadSchema.parse(visitor), APP);
    expect(body()).toMatchObject({
      to: [SUPPORT_EMAIL],
      subject: 'Demo request: Spice Route, Pune',
    });
    expect(body()).not.toHaveProperty('reply_to');
  });

  it('sends none for an address the form would refuse', async () => {
    const { config, body } = fakeResend();
    const lead: Lead = {
      ...leadSchema.parse(visitor),
      email: 'asha@spice.test\r\nBcc: everyone@spice.test',
    };
    await notifyLead(fakeAdmin(null), config, 'l1', lead, APP);
    expect(body()).toMatchObject({ to: [SUPPORT_EMAIL] });
    expect(body()).not.toHaveProperty('reply_to');
  });
});

describe("a help request's email", () => {
  const request = (contact_method: string, contact: string) => ({
    id: 'q1',
    topic: 'billing',
    message: 'Invoice for March',
    contact_method,
    contact,
    created_by_name: 'Ravi',
    screenshot_path: null,
    restaurant: { name: 'Sharma Dhaba', slug: 'sharma-dhaba' },
  });

  it('sends replies to the address the restaurant asked to be emailed at', async () => {
    const { body } = fakeResend();
    db.request = request('email', 'ravi@sharma.test');
    await notifySupportRequest('q1');
    expect(body()).toMatchObject({
      to: [SUPPORT_EMAIL],
      reply_to: 'ravi@sharma.test',
      subject: 'Support request: Sharma Dhaba, Billing',
    });
  });

  it.each(['call', 'whatsapp'])('sends none when the restaurant asked for a %s', async (method) => {
    const { body } = fakeResend();
    db.request = request(method, '9876543210');
    await notifySupportRequest('q1');
    expect(body()).toMatchObject({ to: [SUPPORT_EMAIL] });
    expect(body()).not.toHaveProperty('reply_to');
  });

  it('sends none for a stored address the form would refuse', async () => {
    const { body } = fakeResend();
    db.request = request('email', 'ravi@sharma.test, everyone@sharma.test');
    await notifySupportRequest('q1');
    expect(body()).toMatchObject({ to: [SUPPORT_EMAIL] });
    expect(body()).not.toHaveProperty('reply_to');
  });
});
