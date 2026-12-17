import 'server-only';

import { createHash, timingSafeEqual } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { notifyLead } from '@/features/site/leads';
import { leadSchema, normalizePhone } from '@/features/site/schemas';
import { dbErrorCode } from '@/lib/db-errors';
import { emailConfig } from '@/lib/email/resend';
import { getPublicEnv } from '@/lib/env';
import type { Database } from '@/types/database';

import { platformLabel } from './leads';

/**
 * Leads from ad lead forms (docs/DECISIONS.md SA-116), as the three intake routes take them: Meta's
 * webhook tells /api/webhooks/meta-leads of each lead from a Facebook or Instagram form, which the
 * route then reads from the Graph API (./meta.ts); Google Ads sends its own to
 * /api/webhooks/google-leads; and a bridge may pass on others at /api/webhooks/leads, though none
 * is in use. All end in intake_record_lead, which logs each lead once and adds the ones it can to
 * the leads.
 */

type Admin = SupabaseClient<Database>;

/** A body over this is refused (413). */
export const MAX_LEAD_BYTES = 65_536;
/** A secret shorter than this counts as not set: its route stays off (503). */
export const MIN_SECRET_LENGTH = 32;

/** A route's secret when it is set up, else null. */
export const intakeSecret = (value: string | undefined): string | null =>
  value !== undefined && value.length >= MIN_SECRET_LENGTH ? value : null;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Whether a secret someone sent is ours, in the same time whatever they sent; none never is. */
export function secretMatches(given: string | null | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

// ─── The lead ────────────────────────────────────────────────────────────────
/** How long each field may be here: generous, since intake_record_lead makes the final cuts. */
const FIELD_LIMITS = {
  name: 200,
  phone: 40,
  email: 254,
  restaurant_name: 200,
  city: 120,
  message: 2000,
  campaign: 200,
  ad: 200,
  form: 200,
} as const;
type LeadField = keyof typeof FIELD_LIMITS;

/** The fields intake_record_lead takes; each one given is text. */
export type IntakeLead = Partial<Record<LeadField, string>>;

/** A lead as each route passes it on. */
export type Intake = { platform: string; externalId: string; lead: IntakeLead; test: boolean };

/** A field's text: a string trimmed, or a number written out. Anything else, or blank, is none. */
function given(value: unknown): string | undefined {
  const text =
    typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  return text || undefined;
}

/** The first `max` characters, never splitting one (an emoji is two UTF-16 units). */
const cut = (text: string, max: number) =>
  text.length <= max ? text : Array.from(text).slice(0, max).join('').trimEnd();

/**
 * The fields given, cut, and the mobile as its 10 digits when it has them. One that hasn't stays
 * as it came, so intake_record_lead refuses it (reason phone) and the log keeps what was sent. The
 * email is kept only whole and as the website's form would take it: the lead's page links to it.
 */
function intakeLead(fields: Partial<Record<LeadField, unknown>>): IntakeLead {
  const lead: IntakeLead = {};
  for (const [field, max] of Object.entries(FIELD_LIMITS) as Array<[LeadField, number]>) {
    const text = given(fields[field]);
    if (text !== undefined) lead[field] = cut(text, max);
  }
  if (lead.phone !== undefined) {
    const digits = normalizePhone(lead.phone);
    if (/^[0-9]{10}$/.test(digits)) lead.phone = digits;
  }
  const email = leadSchema.shape.email.safeParse(given(fields.email) ?? '').data;
  if (email) lead.email = email;
  else delete lead.email;
  return lead;
}

/** A field of any type, or none: intakeLead keeps text and numbers, and drops the rest. */
const anyValue = z.unknown().optional();

/** The platform's id for the lead: a string, or a number written out; 1-200 characters. */
const externalId = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .pipe(z.string().min(1).max(200));

const PLATFORM_ALIASES = new Map([
  ['ig', 'instagram'],
  ['fb', 'facebook'],
]);

/**
 * What a bridge sends (the contract in docs/RUNBOOK.md): the platform and its id for the lead,
 * the lead's fields, and whether it is a test. Other keys are dropped; a field that isn't text or
 * a number counts as not given.
 */
export const genericLeadSchema = z
  .object({
    platform: z
      .string()
      .transform((value) => {
        const slug = value.trim().toLowerCase();
        return PLATFORM_ALIASES.get(slug) ?? slug;
      })
      .pipe(z.string().regex(/^[a-z0-9_]{2,30}$/)),
    external_id: externalId,
    name: anyValue,
    phone: anyValue,
    email: anyValue,
    restaurant_name: anyValue,
    // Another name for restaurant_name, used when that isn't given.
    restaurant: anyValue,
    city: anyValue,
    message: anyValue,
    campaign: anyValue,
    ad: anyValue,
    form: anyValue,
    test: z.boolean().nullish(),
  })
  .transform(({ platform, external_id, restaurant_name, restaurant, test, ...fields }): Intake => ({
    platform,
    externalId: external_id,
    lead: intakeLead({
      ...fields,
      restaurant_name: given(restaurant_name) === undefined ? restaurant : restaurant_name,
    }),
    test: test === true,
  }));

/**
 * What a Google Ads lead form sends: its key, its id for the lead, the answers by question
 * (column_id) and the campaign's ids. Other keys are ignored, and so are other questions.
 */
export const googleLeadSchema = z
  .object({
    google_key: z.string(),
    lead_id: externalId,
    user_column_data: z.array(
      z.object({
        column_id: anyValue,
        column_name: anyValue,
        string_value: anyValue,
        column_value: anyValue,
      }),
    ),
    form_id: anyValue,
    campaign_id: anyValue,
    adgroup_id: anyValue,
    creative_id: anyValue,
    is_test: z.boolean().nullish(),
  })
  .transform((data): Intake => {
    const answers = new Map<string, string>();
    for (const column of data.user_column_data) {
      const value = given(column.string_value) ?? given(column.column_value);
      if (typeof column.column_id === 'string' && value !== undefined) {
        if (!answers.has(column.column_id)) answers.set(column.column_id, value);
      }
    }
    const answer = (id: string) => answers.get(id);
    const name =
      answer('FULL_NAME') ??
      ([answer('FIRST_NAME'), answer('LAST_NAME')].filter(Boolean).join(' ') || undefined);
    return {
      platform: 'google',
      externalId: data.lead_id,
      lead: intakeLead({
        name,
        phone: answer('PHONE_NUMBER') ?? answer('WORK_PHONE'),
        email: answer('EMAIL') ?? answer('WORK_EMAIL'),
        restaurant_name: answer('COMPANY_NAME'),
        city: answer('CITY'),
        campaign: data.campaign_id,
        form: data.form_id,
        ad: given(data.creative_id) === undefined ? data.adgroup_id : data.creative_id,
      }),
      test: data.is_test === true,
    };
  });

/** A question's name as the answers are matched: lower case, each run of other characters a _. */
const questionKey = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/**
 * Meta's Lead Ads Testing Tool fills a test lead's answers with dummy text, seen as "<test lead:
 * dummy data for email>"; Meta's pages read for SA-116 don't name the marker. A test lead given
 * real-looking answers there passes as a real one.
 */
const TEST_ANSWER = /^<test lead\b/i;

/** The ids Meta's notification gives of a lead's form and ad (meta.ts, leadgenChanges). */
export type MetaNotice = { formId?: string; adId?: string };

/**
 * A lead as Meta's Graph API gives it (GET /{leadgen-id}, the meta-leads route), with its id from
 * the notification. The answers come by question (field_data, each a name and its values), read by
 * the question's name in any case and spacing: full_name (or first_name and last_name),
 * phone_number (or phone, mobile_number, work_phone_number), email (or work_email), city, the
 * custom "Restaurant name" (or company_name) and a custom "Message"; other questions are ignored.
 * The platform is Facebook or Instagram by its value (fb or ig), else Meta. The campaign and ad
 * are named where the token may read their names, else given by id, and the form by id.
 */
export function metaIntake(
  leadgenId: string,
  lead: Record<string, unknown>,
  notice: MetaNotice,
): Intake {
  const answers = new Map<string, string>();
  let test = false;
  for (const question of Array.isArray(lead.field_data) ? lead.field_data : []) {
    if (typeof question !== 'object' || question === null) continue;
    const { name, values } = question as { name?: unknown; values?: unknown };
    const value = (Array.isArray(values) ? values : [values]).map(given).find(Boolean);
    if (typeof name !== 'string' || value === undefined) continue;
    if (TEST_ANSWER.test(value)) test = true;
    const key = questionKey(name);
    if (!answers.has(key)) answers.set(key, value);
  }
  const answer = (...keys: string[]) =>
    keys.map((key) => answers.get(key)).find((value) => value !== undefined);
  const name =
    answer('full_name', 'name') ??
    ([answer('first_name'), answer('last_name')].filter(Boolean).join(' ') || undefined);
  const platform = given(lead.platform)?.toLowerCase() ?? '';
  const slug = PLATFORM_ALIASES.get(platform) ?? platform;
  return {
    platform: slug === 'facebook' || slug === 'instagram' ? slug : 'meta',
    externalId: leadgenId,
    lead: intakeLead({
      name,
      phone: answer('phone_number', 'phone', 'mobile_number', 'work_phone_number'),
      email: answer('email', 'work_email'),
      restaurant_name: answer('restaurant_name', 'restaurant', 'company_name'),
      city: answer('city'),
      message: answer('message'),
      campaign: given(lead.campaign_name) ?? given(lead.campaign_id),
      ad: given(lead.ad_name) ?? given(lead.ad_id) ?? notice.adId,
      form: given(lead.form_id) ?? notice.formId,
    }),
    test,
  };
}

/** The platforms metaIntake logs Meta's leads under. */
const META_PLATFORMS = ['facebook', 'instagram', 'meta'];

/**
 * A lead from Meta's webhook already logged, under any platform metaIntake gives, with the lead it
 * added (null if none). Its platform comes from the Graph read and may differ on a resend (the
 * read without the platform gives meta), so a resend is caught here, before the Graph API is asked
 * again, rather than by intake_record_lead's (platform, external_id) check alone. A failed lookup
 * counts as not logged, and the lead is read and saved as usual.
 */
export async function loggedMetaLead(
  admin: Admin,
  leadgenId: string,
): Promise<{ lead_id: string | null } | null> {
  try {
    const { data, error } = await admin
      .from('lead_intake')
      .select('lead_id')
      .eq('external_id', leadgenId)
      .in('platform', META_PLATFORMS)
      .limit(1);
    if (error) {
      console.warn('[leads] could not look up a lead from Meta', error.code);
      return null;
    }
    return data?.[0] ?? null;
  } catch {
    console.warn('[leads] could not look up a lead from Meta');
    return null;
  }
}

// ─── Saving it ───────────────────────────────────────────────────────────────
const resultSchema = z.object({
  result: z.enum(['created', 'rejected', 'test', 'duplicate']),
  /** The lead added, or for a duplicate the first one's (null if it wasn't added). */
  lead_id: z.string().nullable(),
  reason: z.enum(['name', 'phone']).nullable(),
});
export type IntakeResult = z.infer<typeof resultSchema>;

/**
 * intake_record_lead's answer, or why there is none: its error code (INVALID_INPUT, RATE_LIMITED,
 * or a database or network failure's) and detail (for INVALID_INPUT, the field).
 */
export type IntakeOutcome =
  { ok: true; result: IntakeResult } | { ok: false; code: string; detail: string };

/** Logs a lead from an ad form, and adds it to the leads when it has a name and a mobile. */
export async function recordIntakeLead(
  admin: Admin,
  { platform, externalId, lead, test }: Intake,
): Promise<IntakeOutcome> {
  try {
    const { data, error } = await admin.rpc('intake_record_lead', {
      p_platform: platform,
      p_external_id: externalId,
      p_lead: lead,
      p_test: test,
    });
    if (error) {
      return {
        ok: false,
        code: dbErrorCode(error) ?? (error.code || 'UNKNOWN'),
        detail: error.details ?? '',
      };
    }
    const parsed = resultSchema.safeParse(data);
    if (!parsed.success) return { ok: false, code: 'UNEXPECTED_ANSWER', detail: '' };
    return { ok: true, result: parsed.data };
  } catch {
    return { ok: false, code: 'NO_ANSWER', detail: '' };
  }
}

// ─── Its email ───────────────────────────────────────────────────────────────
/**
 * Emails the team a lead an ad form added, as it was saved (notifyLead). Called after the answer;
 * best effort, since the lead is already in /super/leads. Skipped while email is off.
 */
export async function emailIntakeLead(admin: Admin, leadId: string): Promise<void> {
  const config = emailConfig();
  if (!config) {
    console.warn('[leads] not emailed: RESEND_API_KEY or EMAIL_FROM not set');
    return;
  }
  const { data, error } = await admin
    .from('site_leads')
    .select('name, restaurant_name, city, phone, email, message, source')
    .eq('id', leadId)
    .single();
  if (error) {
    console.error('[leads] ad lead not emailed: could not read it', leadId, error.code);
    return;
  }
  const source: Record<string, unknown> =
    typeof data.source === 'object' && data.source !== null && !Array.isArray(data.source)
      ? data.source
      : {};
  const tag = (key: string) => {
    const value = source[key];
    return typeof value === 'string' ? value : undefined;
  };
  await notifyLead(
    admin,
    config,
    leadId,
    {
      name: data.name,
      restaurantName: data.restaurant_name,
      city: data.city,
      phone: data.phone,
      email: data.email,
      planCode: null,
      message: data.message,
    },
    getPublicEnv().NEXT_PUBLIC_APP_URL,
    {
      platformLabel: platformLabel(tag('platform') ?? 'other'),
      campaign: tag('campaign'),
      form: tag('form'),
    },
  );
}
