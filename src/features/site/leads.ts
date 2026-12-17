import 'server-only';

import { createHmac } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { emailButton, emailLayout, emailParagraphs, emailRows } from '@/lib/email/layout';
import { sendEmail, type EmailConfig } from '@/lib/email/resend';
import { getServerEnv } from '@/lib/env.server';
import type { Database } from '@/types/database';

import { leadSchema, type Lead } from './schemas';

/** A keyed hash of the visitor's IP: enough for the rate limit, not the address itself. */
export function hashIp(ip: string): string {
  return createHmac('sha256', getServerEnv().CUSTOMER_COOKIE_SECRET).update(ip).digest('hex');
}

/** Subject, plain text and HTML for the platform's "new lead" email. */
export function leadEmail(lead: Lead, planName: string | null, appUrl: string, leadId: string) {
  const rows: Array<[string, string]> = [
    ['Name', lead.name],
    ['Restaurant', lead.restaurantName],
    ['City', lead.city],
    ['Phone', `+91 ${lead.phone}`],
    ['Email', lead.email ?? '—'],
    ['Plan', planName ?? 'Not chosen'],
    ['Message', lead.message ?? '—'],
  ];
  const link = `${appUrl.replace(/\/+$/, '')}/super/leads/${leadId}`;
  const subject = `Demo request: ${lead.restaurantName}, ${lead.city}`;
  return {
    subject,
    text: [
      rows.map(([label, value]) => `${label}: ${value}`).join('\n'),
      `Open the lead: ${link}`,
    ].join('\n\n'),
    html: emailLayout({
      title: subject,
      preview: `${lead.name}, ${lead.restaurantName}, ${lead.city}`,
      heading: subject,
      body: [emailRows(rows), emailButton('Open the lead', link)].join('\n'),
    }),
  };
}

/** Where a lead from an ad's lead form came from, for its email (docs/DECISIONS.md SA-116). */
export type AdLeadOrigin = { platformLabel: string; campaign?: string; form?: string };

/** "an" before a name said with a vowel first ("an Instagram", "an X"), else "a". */
const article = (name: string) => (name === 'X' || /^[AEIOU]/.test(name) ? 'an' : 'a');

/** Subject, plain text and HTML for the platform's email about a lead from an ad's lead form. */
export function adLeadEmail(lead: Lead, origin: AdLeadOrigin, appUrl: string, leadId: string) {
  const rows = (
    [
      ['Name', lead.name],
      ['Restaurant', lead.restaurantName],
      ['City', lead.city],
      ['Phone', `+91 ${lead.phone}`],
      ['Email', lead.email ?? ''],
      ['Campaign', origin.campaign ?? ''],
      ['Form', origin.form ?? ''],
      ['Message', lead.message ?? ''],
    ] satisfies Array<[string, string]>
  ).filter(([, value]) => value !== '');
  const link = `${appUrl.replace(/\/+$/, '')}/super/leads/${leadId}`;
  const subject = `Ad lead from ${origin.platformLabel}: ${lead.restaurantName}, ${lead.city}`;
  const opening = `A lead came in from ${article(origin.platformLabel)} ${origin.platformLabel} lead form.`;
  return {
    subject,
    text: [
      opening,
      rows.map(([label, value]) => `${label}: ${value}`).join('\n'),
      `Open the lead: ${link}`,
    ].join('\n\n'),
    html: emailLayout({
      title: subject,
      preview: `${lead.name}, ${lead.restaurantName}, ${lead.city}`,
      heading: subject,
      body: [emailParagraphs([opening]), emailRows(rows), emailButton('Open the lead', link)].join(
        '\n',
      ),
    }),
  };
}

/**
 * Emails a new lead to the platform's support address (platform_settings): a demo request, or
 * with `ad` one from an ad's lead form. Best effort: the lead is already saved and listed in
 * /super/leads.
 */
export async function notifyLead(
  admin: SupabaseClient<Database>,
  config: EmailConfig,
  leadId: string,
  lead: Lead,
  appUrl: string,
  ad?: AdLeadOrigin,
): Promise<void> {
  const [settings, plan] = await Promise.all([
    admin.from('platform_settings').select('support_email').eq('id', 1).single(),
    lead.planCode
      ? admin.from('plans').select('name').eq('code', lead.planCode).maybeSingle()
      : Promise.resolve(null),
  ]);
  const to = settings.data?.support_email;
  if (!to) {
    console.warn('[leads] not emailed: platform_settings.support_email is not set');
    return;
  }
  try {
    await sendEmail(config, {
      to: [to],
      ...(ad
        ? adLeadEmail(lead, ad, appUrl, leadId)
        : leadEmail(lead, plan?.data?.name ?? null, appUrl, leadId)),
      // Replies reach the visitor: their address, checked again as the form checks it since it
      // becomes a header, or none when they left it empty.
      replyTo: leadSchema.shape.email.safeParse(lead.email ?? '').data ?? undefined,
      idempotencyKey: `lead/${leadId}`,
    });
  } catch (error) {
    console.error('[leads] email not sent:', error);
  }
}
