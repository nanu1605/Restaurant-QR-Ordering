-- Leads from ad lead forms (docs/DECISIONS.md SA-116). A lead someone sends from the lead form of
-- one of MenuMesh's ads reaches the leads pipeline by itself: Meta (Facebook and Instagram) forms
-- through Meta's own webhook to /api/webhooks/meta-leads, which reads each lead from Meta's Graph
-- API, Google Ads forms straight to /api/webhooks/google-leads, and a bridge's, though none is in
-- use, to /api/webhooks/leads. Each route calls intake_record_lead as the server. Every lead
-- received is logged in lead_intake once per platform and the platform's id for it, so one sent
-- again is a duplicate. One with a name and an Indian mobile becomes a lead on the new ad_form
-- channel; the others stay in the log (the Ad form log on /super → Leads) with their details for
-- 30 days.

-- ─── The ad_form channel ────────────────────────────────────────────────────
-- "Ad lead form": only intake_record_lead sets it. Adding a lead by hand never offers it
-- (platform_create_lead keeps refusing it), but a restaurant may show it under "Found us": a
-- signup takes the channel of the first lead with its mobile (site_signup_create_restaurant).
alter table public.site_leads
  drop constraint site_leads_channel_check,
  add constraint site_leads_channel_check check (channel in (
    'website_lead', 'ad_form', 'field_visit', 'referral', 'phone', 'whatsapp', 'social', 'other'
  ));
alter table public.restaurants
  drop constraint restaurants_acquisition_channel_check,
  add constraint restaurants_acquisition_channel_check check (acquisition_channel in (
    'website', 'website_lead', 'ad_form', 'field_visit', 'referral', 'phone', 'whatsapp', 'social',
    'other'
  ));

-- ─── The intake log ─────────────────────────────────────────────────────────
-- One row per lead an ad form sent: added, not added (no valid name, or no valid mobile) or a
-- test. One not added, and a test, keep their cleaned fields in details, so the team can add them
-- by hand; intake_tidy clears them 30 days after they came. An added lead's fields are in
-- site_leads, so its row keeps none. Only the team reads it (growth.manage); only the functions
-- below write it.
create table public.lead_intake (
  id uuid primary key default gen_random_uuid(),
  -- The ad platform as a slug: instagram, facebook, google, linkedin, tiktok, ...
  platform text not null check (platform ~ '^[a-z0-9_]{2,30}$'),
  -- The platform's own id for the lead.
  external_id text not null check (char_length(external_id) between 1 and 200),
  status text not null check (status in ('created', 'rejected', 'test')),
  reason text check (reason in ('name', 'phone')),
  lead_id uuid references public.site_leads (id) on delete set null,
  details jsonb check (details is null or jsonb_typeof(details) = 'object'),
  received_at timestamptz not null default now(),
  unique (platform, external_id),
  constraint lead_intake_rejected_needs_reason check ((status = 'rejected') = (reason is not null))
);
create index lead_intake_received_idx on public.lead_intake (received_at desc);
create index lead_intake_lead_idx on public.lead_intake (lead_id) where lead_id is not null;

alter table public.lead_intake enable row level security;
revoke all on public.lead_intake from anon, authenticated;
grant select on public.lead_intake to authenticated;
create policy "platform admins read lead intake" on public.lead_intake
  for select to authenticated using ((select public.platform_can('growth.manage')));

-- ─── Recording a lead ───────────────────────────────────────────────────────
-- A lead from an ad form, as the intake routes pass it on (src/features/growth/intake.ts): the
-- platform's slug, its id for the lead, the lead's fields and whether it is a test. A field that
-- isn't a string counts as not given. Logged once per platform and id, and added to the leads on
-- the ad_form channel when it has a name and a 10-digit mobile (+91 or a leading 0 allowed); a
-- test never is. Returns {result, lead_id, reason}: result created, rejected (reason name or
-- phone), test, or duplicate (with the first one's lead, if it has one). Up to 500 an hour for
-- each platform.
create function public.intake_record_lead(
  p_platform text, p_external_id text, p_lead jsonb, p_test boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_external_id text := private.tidy_text(p_external_id);
  v_lead jsonb;
  v_name text;
  v_digits text;
  v_email text;
  v_restaurant text;
  v_city text;
  v_message text;
  v_campaign text;
  v_ad text;
  v_form text;
  v_reason text;
  v_status text;
  v_intake_id uuid;
  v_lead_id uuid;
begin
  if p_platform is null or p_platform !~ '^[a-z0-9_]{2,30}$' then
    perform private.fail('INVALID_INPUT', 'platform');
  end if;
  if v_external_id is null or char_length(v_external_id) > 200 then
    perform private.fail('INVALID_INPUT', 'external_id');
  end if;
  perform private.assert_keys(p_lead, array['name', 'phone', 'email', 'restaurant_name', 'city',
    'message', 'campaign', 'ad', 'form']);
  -- A number, or anything else that isn't a string, counts as not given.
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) into v_lead
  from jsonb_each(p_lead) as e
  where jsonb_typeof(e.value) = 'string';

  -- One lead at a time per platform, so concurrent ones can't all pass the count below.
  perform pg_advisory_xact_lock(hashtextextended('lead_intake:' || p_platform, 0));
  if (select count(*) from public.lead_intake i
      where i.platform = p_platform and i.received_at > now() - interval '1 hour') >= 500 then
    perform private.fail('RATE_LIMITED');
  end if;

  v_name := private.tidy_text(private.json_text(v_lead, 'name'));
  -- The mobile's 10 digits, without +91 or a leading 0.
  v_digits := regexp_replace(coalesce(private.json_text(v_lead, 'phone'), ''), '[^0-9]', '', 'g');
  v_digits := case
    when length(v_digits) = 12 and v_digits like '91%' then right(v_digits, 10)
    when length(v_digits) = 11 and v_digits like '0%' then right(v_digits, 10)
    else v_digits
  end;
  -- An email site_leads would refuse is left out: it never stops the lead.
  v_email := lower(private.tidy_text(private.json_text(v_lead, 'email')));
  if length(v_email) not between 3 and 254 or v_email !~ '^[^@\s]+@[^@\s]+$' then
    v_email := null;
  end if;
  v_restaurant := left(private.tidy_text(private.json_text(v_lead, 'restaurant_name')), 120);
  v_city := left(private.tidy_text(private.json_text(v_lead, 'city')), 60);
  -- Its lines kept, as a demo request's are.
  v_message := nullif(left(regexp_replace(
    regexp_replace(private.json_text(v_lead, 'message'), '\r\n?', E'\n', 'g'),
    '^\s+|\s+$', '', 'g'
  ), 1000), '');
  v_campaign := left(private.tidy_text(private.json_text(v_lead, 'campaign')), 100);
  v_ad := left(private.tidy_text(private.json_text(v_lead, 'ad')), 100);
  v_form := left(private.tidy_text(private.json_text(v_lead, 'form')), 100);

  v_reason := case
    when v_name is null or char_length(v_name) > 80 or not private.has_no_hidden_characters(v_name)
      then 'name'
    when v_digits !~ '^[0-9]{10}$' then 'phone'
  end;
  v_status := case
    when coalesce(p_test, false) then 'test'
    when v_reason is not null then 'rejected'
    else 'created'
  end;
  if v_status <> 'rejected' then
    v_reason := null;
  end if;

  -- Claimed first: the same lead sent twice is added once.
  insert into public.lead_intake (platform, external_id, status, reason, details)
  values (p_platform, v_external_id, v_status, v_reason,
    case when v_status <> 'created' then jsonb_strip_nulls(jsonb_build_object(
      'name', left(v_name, 80),
      -- As given, keeping only digits, +, spaces and dashes.
      'phone', left(private.tidy_text(regexp_replace(
        coalesce(private.json_text(v_lead, 'phone'), ''), '[^0-9+ -]', '', 'g')), 20),
      'email', v_email,
      'restaurant_name', v_restaurant,
      'city', v_city,
      'message', v_message,
      'campaign', v_campaign,
      'ad', v_ad,
      'form', v_form
    )) end)
  on conflict (platform, external_id) do nothing
  returning id into v_intake_id;
  if v_intake_id is null then
    select i.lead_id into v_lead_id
    from public.lead_intake i
    where i.platform = p_platform and i.external_id = v_external_id;
    return jsonb_build_object('result', 'duplicate', 'lead_id', v_lead_id, 'reason', null);
  end if;

  if v_status = 'created' then
    insert into public.site_leads (name, restaurant_name, city, phone, email, message, source,
      channel)
    values (
      v_name,
      coalesce(v_restaurant, 'Not given'),
      coalesce(v_city, 'Not given'),
      v_digits,
      v_email,
      v_message,
      jsonb_build_object('platform', p_platform) || jsonb_strip_nulls(jsonb_build_object(
        'campaign', v_campaign, 'ad', v_ad, 'form', v_form)),
      'ad_form'
    )
    returning id into v_lead_id;
    update public.lead_intake i set lead_id = v_lead_id where i.id = v_intake_id;
  end if;

  return jsonb_build_object('result', v_status, 'lead_id', v_lead_id, 'reason', v_reason);
exception
  -- As site_create_lead; the name rules above already keep site_leads from refusing a name.
  when check_violation or not_null_violation then
    perform private.fail('INVALID_INPUT');
end;
$$;

-- ─── Tidying ────────────────────────────────────────────────────────────────
-- The details of a lead not added, or a test, 30 days after it came, by the daily cron. Returns
-- how many rows were cleared.
create function public.intake_tidy()
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  with cleared as (
    update public.lead_intake i set details = null
    where i.details is not null and i.received_at < now() - interval '30 days'
    returning 1
  )
  select count(*)::integer from cleared;
$$;

-- ─── Changed definitions ────────────────────────────────────────────────────
-- Each copied from its latest definition, with ad_form added to its channels after website_lead
-- and nothing else changed.

-- public.platform_create_restaurant (20261015100200_growth_tracking.sql): the onboarding wizard and
-- a signup may give ad_form.
CREATE OR REPLACE FUNCTION public.platform_create_restaurant(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_slug text := lower(btrim(p_payload ->> 'slug'));
  v_owner_user_id uuid := nullif(p_payload #>> '{owner,user_id}', '')::uuid;
  v_owner_username text := lower(btrim(p_payload #>> '{owner,username}'));
  v_owner_name text := btrim(p_payload #>> '{owner,display_name}');
  v_plan_code text := coalesce(nullif(p_payload ->> 'plan_code', ''), 'growth');
  v_actor uuid := nullif(p_payload ->> 'actor_user_id', '')::uuid;
  v_categories jsonb := coalesce(p_payload -> 'categories', '[]'::jsonb);
  v_channel text := nullif(btrim(p_payload ->> 'acquisition_channel'), '');
  v_trial_days int;
  v_plan_id uuid;
  v_restaurant public.restaurants%rowtype;
  v_member_id uuid;
  v_category_count int;
begin
  if coalesce(btrim(p_payload ->> 'name'), '') = '' or coalesce(v_slug, '') = '' then
    raise exception using errcode = 'P0001', message = 'NAME_AND_SLUG_REQUIRED';
  end if;
  if v_slug !~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$' then
    raise exception using errcode = 'P0001', message = 'INVALID_SLUG';
  end if;
  if exists (select 1 from public.restaurants where slug = v_slug) then
    raise exception using errcode = 'P0001', message = 'SLUG_TAKEN';
  end if;
  if v_owner_user_id is null or not exists (select 1 from auth.users where id = v_owner_user_id) then
    raise exception using errcode = 'P0001', message = 'OWNER_USER_NOT_FOUND';
  end if;
  if coalesce(v_owner_name, '') = '' or coalesce(v_owner_username, '') !~ '^[a-z0-9_]{3,30}$' then
    raise exception using errcode = 'P0001', message = 'INVALID_OWNER';
  end if;
  -- MVP: an account belongs to at most one restaurant (spec §3).
  if exists (select 1 from public.restaurant_members where user_id = v_owner_user_id) then
    raise exception using errcode = 'P0001', message = 'USER_ALREADY_MEMBER';
  end if;
  if jsonb_typeof(v_categories) <> 'array' or jsonb_array_length(v_categories) > 50 then
    raise exception using errcode = 'P0001', message = 'INVALID_CATEGORIES';
  end if;

  select id into v_plan_id from public.plans where code = v_plan_code and is_active;
  if v_plan_id is null then
    raise exception using errcode = 'P0001', message = 'PLAN_NOT_FOUND';
  end if;

  -- Trial length and GST rate come from the onboarding wizard as numbers.
  if coalesce(jsonb_typeof(p_payload -> 'trial_days'), 'null') = 'null' then
    select ps.trial_days into v_trial_days from public.platform_settings ps where ps.id = 1;
  else
    v_trial_days := private.json_int(p_payload, 'trial_days');
    if v_trial_days not between 1 and 365 then
      perform private.fail('INVALID_INPUT', 'trial_days');
    end if;
  end if;
  if coalesce(jsonb_typeof(p_payload -> 'gst_rate_bps'), 'null') <> 'null' then
    perform private.json_int(p_payload, 'gst_rate_bps');
  end if;
  if coalesce(jsonb_typeof(p_payload -> 'prices_include_tax'), 'null') <> 'null' then
    perform private.json_bool(p_payload, 'prices_include_tax');
  end if;
  if coalesce(nullif(p_payload ->> 'gst_mode', ''), 'none') not in ('none', 'regular', 'composition') then
    perform private.fail('INVALID_INPUT', 'gst_mode');
  end if;

  if v_channel is not null and v_channel not in ('website', 'website_lead', 'ad_form', 'field_visit', 'referral', 'phone', 'whatsapp', 'social', 'other') then
    perform private.fail('INVALID_INPUT', 'acquisition_channel');
  end if;

  if not private.is_valid_timezone(coalesce(p_payload ->> 'timezone', 'Asia/Kolkata')) then
    raise exception using errcode = 'P0001', message = 'INVALID_TIMEZONE';
  end if;

  insert into public.restaurants (
    name, slug, legal_name, address_line, city, state, pincode, phone, email,
    timezone, gst_mode, gst_rate_bps, prices_include_tax, acquisition_channel
  )
  values (
    btrim(p_payload ->> 'name'),
    v_slug,
    nullif(btrim(p_payload ->> 'legal_name'), ''),
    nullif(btrim(p_payload ->> 'address_line'), ''),
    nullif(btrim(p_payload ->> 'city'), ''),
    nullif(btrim(p_payload ->> 'state'), ''),
    nullif(btrim(p_payload ->> 'pincode'), ''),
    nullif(btrim(p_payload ->> 'phone'), ''),
    nullif(btrim(p_payload ->> 'email'), ''),
    coalesce(nullif(p_payload ->> 'timezone', ''), 'Asia/Kolkata'),
    coalesce(nullif(p_payload ->> 'gst_mode', ''), 'none')::public.gst_mode,
    coalesce((p_payload ->> 'gst_rate_bps')::int, 500),
    coalesce((p_payload ->> 'prices_include_tax')::boolean, false),
    v_channel
  )
  returning * into v_restaurant;

  insert into public.restaurant_members (restaurant_id, user_id, role, display_name, username)
  values (v_restaurant.id, v_owner_user_id, 'owner', v_owner_name, v_owner_username)
  returning id into v_member_id;

  insert into public.restaurant_subscriptions (restaurant_id, plan_id, status, trial_ends_at)
  values (v_restaurant.id, v_plan_id, 'trialing', now() + make_interval(days => v_trial_days));

  -- Default categories in the given order; blank and repeated names are skipped.
  insert into public.menu_categories (restaurant_id, name, sort_order, source)
  select v_restaurant.id, c.name, row_number() over (order by c.ord), 'default'
  from (
    select distinct on (private.normalize_name(t.name)) private.tidy_text(t.name) as name, t.ord
    from jsonb_array_elements_text(v_categories) with ordinality as t(name, ord)
    where private.tidy_text(t.name) is not null
    order by private.normalize_name(t.name), t.ord
  ) as c;
  get diagnostics v_category_count = row_count;

  perform private.write_audit(
    v_restaurant.id,
    case when v_actor is null then 'system' else 'platform_admin' end::public.actor_type,
    v_actor,
    null,
    case when v_actor is null then 'System' else 'Platform admin' end,
    'restaurant.created',
    'restaurant',
    v_restaurant.id,
    null,
    jsonb_build_object(
      'name', v_restaurant.name,
      'slug', v_restaurant.slug,
      'plan_code', v_plan_code,
      'trial_days', v_trial_days,
      'owner_member_id', v_member_id,
      'default_categories', v_category_count,
      'acquisition_channel', v_channel
    )
  );

  return jsonb_build_object('restaurant_id', v_restaurant.id, 'owner_member_id', v_member_id);
end;
$function$;

-- public.platform_list_leads (20261022100000_growth.sql): leads filter by ad_form.
CREATE OR REPLACE FUNCTION public.platform_list_leads(p_filters jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('growth.manage');
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_open text[] := array['new', 'contacted', 'demo_scheduled', 'demo_done', 'trial'];
  v_stage text;
  v_assignee text;
  v_assignee_id uuid;
  v_channel text;
  v_due text;
  v_q text;
  v_like text;
  v_digits text;
  v_page int;
  v_board boolean;
  v_page_size int := 50;
  v_tomorrow timestamptz :=
    ((now() at time zone 'Asia/Kolkata')::date + 1)::timestamp at time zone 'Asia/Kolkata';
begin
  perform private.assert_keys(v_filters,
    array['stage', 'assignee', 'channel', 'due', 'q', 'page', 'board']);
  v_stage := coalesce(private.json_text(v_filters, 'stage'), 'open');
  v_assignee := private.json_text(v_filters, 'assignee');
  if v_assignee = 'me' then
    v_assignee_id := v_admin.user_id;
  elsif v_assignee is not null and v_assignee <> 'none' then
    v_assignee_id := private.json_uuid(v_filters, 'assignee');
  end if;
  v_channel := private.json_text(v_filters, 'channel');
  v_due := private.json_text(v_filters, 'due');
  v_q := private.tidy_text(private.json_text(v_filters, 'q'));
  v_board := coalesce(jsonb_typeof(v_filters -> 'board'), 'null') <> 'null'
    and private.json_bool(v_filters, 'board');
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;

  if v_stage not in ('open', 'all', 'new', 'contacted', 'demo_scheduled', 'demo_done', 'trial',
    'won', 'lost') then
    perform private.fail('INVALID_INPUT', 'stage');
  end if;
  if v_channel is not null and v_channel not in ('website_lead', 'ad_form', 'field_visit', 'referral',
    'phone', 'whatsapp', 'social', 'other') then
    perform private.fail('INVALID_INPUT', 'channel');
  end if;
  if v_due is not null and v_due not in ('overdue', 'today') then
    perform private.fail('INVALID_INPUT', 'due');
  end if;
  if length(v_q) > 80 then
    perform private.fail('INVALID_INPUT', 'q');
  end if;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;
  if v_q is not null then
    v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    if v_q ~ '^[0-9 +().-]+$' then
      v_digits := regexp_replace(v_q, '\D', '', 'g');
      v_digits := case when length(v_digits) < 3 then null else right(v_digits, 10) end;
    end if;
  end if;

  return (
    with found as (
      select l as lead
      from public.site_leads l
      where (v_assignee is null
          or (v_assignee = 'none' and l.assignee_id is null)
          or l.assignee_id = v_assignee_id)
        and (v_channel is null or l.channel = v_channel)
        and (v_due is null or (l.stage = any(v_open) and l.follow_up_at < case v_due
          when 'overdue' then now() else v_tomorrow end))
        and (v_q is null
          or l.name ilike v_like or l.restaurant_name ilike v_like or l.city ilike v_like
          or (v_digits is not null and l.phone like '%' || v_digits || '%'))
    ),
    ordered as (
      select f.lead, row_number() over (
        partition by case when v_board then (f.lead).stage end
        order by ((f.lead).follow_up_at is null), (f.lead).follow_up_at,
          (f.lead).created_at desc, (f.lead).id
      ) as n
      from found f
      where case
        when v_board or v_stage = 'open' then (f.lead).stage = any(v_open)
        when v_stage = 'all' then true
        else (f.lead).stage = v_stage
      end
    )
    select jsonb_build_object(
      'page', v_page,
      'page_size', v_page_size,
      'total', (select count(*) from ordered),
      'counts', (
        select jsonb_build_object(
          'open', count(*) filter (where (f.lead).stage = any(v_open)),
          'all', count(*),
          'new', count(*) filter (where (f.lead).stage = 'new'),
          'contacted', count(*) filter (where (f.lead).stage = 'contacted'),
          'demo_scheduled', count(*) filter (where (f.lead).stage = 'demo_scheduled'),
          'demo_done', count(*) filter (where (f.lead).stage = 'demo_done'),
          'trial', count(*) filter (where (f.lead).stage = 'trial'),
          'won', count(*) filter (where (f.lead).stage = 'won'),
          'lost', count(*) filter (where (f.lead).stage = 'lost')
        )
        from found f
      ),
      -- The board: up to 30 in each open stage. The table: one page.
      'rows', coalesce((
        select jsonb_agg(private.lead_json(o.lead, false)
          order by case when v_board then (o.lead).stage end, o.n)
        from ordered o
        where case when v_board then o.n <= 30
          else o.n > (v_page - 1) * v_page_size and o.n <= v_page * v_page_size end
      ), '[]'::jsonb)
    )
  );
end;
$function$;

-- public.platform_set_acquisition_channel (20261022100000_growth.sql): the team may set ad_form.
CREATE OR REPLACE FUNCTION public.platform_set_acquisition_channel(p_restaurant_id uuid, p_channel text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('restaurants.manage');
  v_channel text := nullif(btrim(coalesce(p_channel, '')), '');
  v_before text;
begin
  if v_channel is not null and v_channel not in ('website', 'website_lead', 'ad_form', 'field_visit',
    'referral', 'phone', 'whatsapp', 'social', 'other') then
    perform private.fail('INVALID_INPUT', 'channel');
  end if;
  select r.acquisition_channel into v_before
  from public.restaurants r where r.id = p_restaurant_id for update;
  if not found then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;
  if v_before is not distinct from v_channel then
    return;
  end if;
  update public.restaurants r set acquisition_channel = v_channel where r.id = p_restaurant_id;
  perform private.audit_platform(v_admin, p_restaurant_id, 'restaurant.channel_changed',
    'restaurant', p_restaurant_id,
    jsonb_build_object('acquisition_channel', v_before),
    jsonb_build_object('acquisition_channel', v_channel));
end;
$function$;

-- public.platform_funnel (20261028100000_offers.sql): ad_form leads and restaurants get their own
-- row, after website_lead; demo requests and sources stay the website's.
CREATE OR REPLACE FUNCTION public.platform_funnel(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('growth.manage');
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_start timestamptz;
  v_end timestamptz;
  v_money boolean := private.has_platform_permission('money.view');
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    perform private.fail('INVALID_INPUT', 'range');
  end if;
  v_start := p_from::timestamp at time zone 'Asia/Kolkata';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kolkata';

  return (
    with days as (
      select d::date as day
      from generate_series(p_from, least(p_to, v_today), interval '1 day') d
    ),
    started as (
      select d.day, coalesce(m.signups_started, case when d.day >= v_today - 6 then (
        select count(distinct s.email)::int from public.site_signups s
        where s.created_at >= d.day::timestamp at time zone 'Asia/Kolkata'
          and s.created_at < (d.day + 1)::timestamp at time zone 'Asia/Kolkata'
      ) end) as n
      from days d
      left join public.metrics_platform_daily m on m.day = d.day
    ),
    cohort as (
      select
        r.id,
        coalesce(r.acquisition_channel, 'unknown') as channel,
        r.signup_source,
        exists (select 1 from public.trial_claims c where c.restaurant_id = r.id) as signup,
        exists (
          select 1 from public.orders o where o.restaurant_id = r.id and o.status = 'accepted'
        ) as ordered,
        exists (
          select 1 from public.subscription_payments p
          where p.restaurant_id = r.id and p.purpose = 'subscription'
        ) as paid_once,
        st.state,
        private.restaurant_mrr_paise(st.state, pl, s.billing_cycle,
          case when v_money then s.effective_monthly_paise end) as mrr
      from public.restaurants r
      left join public.restaurant_subscriptions s on s.restaurant_id = r.id
      left join public.plans pl on pl.id = s.plan_id
      cross join lateral private.restaurant_access(r.id) a
      cross join lateral (
        select private.subscription_state(r.status::text, a.state, s.status::text, s.source::text) as state
      ) st
      where r.created_at >= v_start and r.created_at < v_end
    ),
    leads as (
      select l.channel, l.source
      from public.site_leads l
      where l.created_at >= v_start and l.created_at < v_end
    ),
    channels as (
      select c.channel, c.n
      from unnest(array['website', 'website_lead', 'ad_form', 'field_visit', 'referral', 'phone', 'whatsapp',
        'social', 'other', 'unknown']) with ordinality as c(channel, n)
    ),
    arrivals as (
      select l.source, 1 as demo_requests, 0 as signups, 0 as paying
      from leads l
      where l.channel = 'website_lead'
      union all
      select c.signup_source, 0, 1, (c.state = 'paid')::int
      from cohort c
      where c.signup
    ),
    sources as (
      select
        coalesce(a.source ->> 'utm_source', '') as utm_source,
        case when a.source ->> 'utm_source' is null then coalesce(a.source ->> 'referrer', '')
          else '' end as referrer,
        sum(a.demo_requests)::int as demo_requests,
        sum(a.signups)::int as signups,
        sum(a.paying)::int as paying
      from arrivals a
      group by 1, 2
    ),
    ranked as (
      select s.*, row_number() over (
        order by s.demo_requests + s.signups desc, s.utm_source, s.referrer
      ) as n
      from sources s
    )
    select jsonb_build_object(
      'from', p_from,
      'to', p_to,
      'demo_requests', (select count(*) from leads l where l.channel = 'website_lead'),
      'signups_started', (select sum(s.n) from started s),
      'signups_counted_from', (
        select min(s.day) from started s where s.n is not null
          and exists (select 1 from started u where u.n is null)
      ),
      'cohort', (
        select jsonb_agg(jsonb_build_object(
          'kind', k.kind,
          'created', (select count(*) from cohort c where c.signup = k.signup),
          'first_order', (select count(*) from cohort c where c.signup = k.signup and c.ordered),
          'first_payment', (select count(*) from cohort c where c.signup = k.signup and c.paid_once)
        ) order by k.n)
        from (values ('signup', true, 1), ('team', false, 2)) as k(kind, signup, n)
      ),
      'channels', (
        select jsonb_agg(jsonb_build_object(
          'channel', ch.channel,
          'leads', (select count(*) from leads l where l.channel = ch.channel),
          'restaurants', (select count(*) from cohort c where c.channel = ch.channel),
          'paying', (select count(*) from cohort c where c.channel = ch.channel and c.state = 'paid'),
          'mrr_paise', (select coalesce(sum(c.mrr), 0) from cohort c where c.channel = ch.channel)
        ) order by ch.n)
        from channels ch
      ),
      'sources', coalesce((
        select jsonb_agg(jsonb_build_object(
          'utm_source', nullif(r.utm_source, ''),
          'referrer', nullif(r.referrer, ''),
          'demo_requests', r.demo_requests,
          'signups', r.signups,
          'paying', r.paying
        ) order by r.n)
        from ranked r
        where r.n <= 20
      ), '[]'::jsonb),
      'other_sources', (
        select jsonb_build_object(
          'count', count(*),
          'demo_requests', sum(r.demo_requests),
          'signups', sum(r.signups),
          'paying', sum(r.paying)
        )
        from ranked r
        where r.n > 20
        having count(*) > 0
      )
    )
  );
end;
$function$;

-- public.platform_list_restaurants (20261101100100_close_account.sql): restaurants filter by
-- ad_form.
CREATE OR REPLACE FUNCTION public.platform_list_restaurants(p_filters jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_q text;
  v_state text;
  v_plan text;
  v_health text;
  v_city text;
  v_region text;
  v_channel text;
  v_tag uuid;
  v_manager text;
  v_manager_id uuid;
  v_onboarding text;
  v_from date;
  v_to date;
  v_paid_from date;
  v_paid_to date;
  v_sort text;
  v_dir text;
  v_page int;
  v_page_size int := 50;
  v_total bigint;
  v_rows jsonb;
  v_cities jsonb;
  v_regions jsonb;
  v_money boolean;
begin
  perform private.require_platform_permission('restaurants.view');
  v_money := private.has_platform_permission('money.view');
  perform private.assert_keys(v_filters, array[
    'q', 'state', 'plan', 'health', 'city', 'region', 'channel', 'from', 'to', 'paid_from',
    'paid_to', 'sort', 'dir', 'page', 'export', 'tag', 'manager', 'onboarding'
  ]);
  v_q := nullif(btrim(coalesce(private.json_text(v_filters, 'q'), '')), '');
  v_state := private.json_text(v_filters, 'state');
  v_plan := private.json_text(v_filters, 'plan');
  v_health := private.json_text(v_filters, 'health');
  v_city := nullif(btrim(coalesce(private.json_text(v_filters, 'city'), '')), '');
  v_region := nullif(btrim(coalesce(private.json_text(v_filters, 'region'), '')), '');
  v_channel := private.json_text(v_filters, 'channel');
  if coalesce(jsonb_typeof(v_filters -> 'tag'), 'null') <> 'null' then
    v_tag := private.json_uuid(v_filters, 'tag');
  end if;
  -- An account manager: 'me', 'none' (no one) or a team member's user id.
  v_manager := private.json_text(v_filters, 'manager');
  if v_manager = 'me' then
    v_manager_id := auth.uid();
  elsif v_manager is not null and v_manager <> 'none' then
    v_manager_id := private.json_uuid(v_filters, 'manager');
  end if;
  v_onboarding := private.json_text(v_filters, 'onboarding');
  v_from := private.json_date(v_filters, 'from');
  v_to := private.json_date(v_filters, 'to');
  v_paid_from := private.json_date(v_filters, 'paid_from');
  v_paid_to := private.json_date(v_filters, 'paid_to');
  v_sort := coalesce(private.json_text(v_filters, 'sort'), 'created');
  v_dir := coalesce(private.json_text(v_filters, 'dir'),
    case when v_sort = 'name' then 'asc' else 'desc' end);
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;

  if length(v_q) > 80 then
    perform private.fail('INVALID_INPUT', 'q');
  end if;
  if v_state is not null and v_state not in (
    'closed', 'suspended', 'read_only', 'trial', 'payment_failed', 'paid', 'cancelled'
  ) then
    perform private.fail('INVALID_INPUT', 'state');
  end if;
  if v_health is not null and v_health not in (
    'setting_up', 'never_started', 'inactive', 'slowing', 'active'
  ) then
    perform private.fail('INVALID_INPUT', 'health');
  end if;
  if v_channel is not null and v_channel not in (
    'website', 'website_lead', 'ad_form', 'field_visit', 'referral', 'phone', 'whatsapp', 'social', 'other',
    'unknown'
  ) then
    perform private.fail('INVALID_INPUT', 'channel');
  end if;
  if v_onboarding is not null and v_onboarding not in ('open', 'stuck', 'done') then
    perform private.fail('INVALID_INPUT', 'onboarding');
  end if;
  if v_sort not in ('created', 'name', 'last_active', 'paid_till', 'gmv') then
    perform private.fail('INVALID_INPUT', 'sort');
  end if;
  if v_dir not in ('asc', 'desc') then
    perform private.fail('INVALID_INPUT', 'dir');
  end if;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;
  if v_from is not null and v_to is not null and v_to < v_from then
    perform private.fail('INVALID_INPUT', 'to');
  end if;
  if v_paid_from is not null and v_paid_to is not null and v_paid_to < v_paid_from then
    perform private.fail('INVALID_INPUT', 'paid_to');
  end if;
  if v_filters ? 'export' and private.json_bool(v_filters, 'export') then
    v_page := 1;
    v_page_size := 10000;
  end if;

  with base as (
    select
      r.id, r.name, r.slug, r.city, r.state as region, r.phone, r.status, r.created_at,
      r.acquisition_channel, r.timezone, r.business_day_start_hour,
      am.user_id as account_manager_user_id,
      p.code as plan_code, p.name as plan_name,
      s.status as subscription_status, s.billing_cycle, s.source, s.trial_ends_at,
      s.current_period_end,
      case when s.status = 'trialing' then s.trial_ends_at else s.current_period_end end
        as paid_till,
      -- Sorted by the day shown: a paid period's last day is the day before it ends.
      case when s.status = 'trialing' then s.trial_ends_at
        else s.current_period_end - interval '1 day' end as paid_last,
      s.cancel_at_period_end,
      case when v_state is not null then (
        select private.subscription_state(r.status::text, a.state, s.status::text, s.source::text)
        from private.restaurant_access(r.id) as a
      ) end as state
    from public.restaurants r
    left join public.restaurant_subscriptions s on s.restaurant_id = r.id
    left join public.plans p on p.id = s.plan_id
    left join public.restaurant_account_managers am on am.restaurant_id = r.id
    where (v_q is null
        or r.name ilike '%' || v_q || '%'
        or r.slug ilike '%' || v_q || '%'
        or r.city ilike '%' || v_q || '%')
      and (v_plan is null or p.code = v_plan)
      and (v_city is null or lower(r.city) = lower(v_city))
      and (v_region is null or lower(r.state) = lower(v_region))
      and (v_channel is null or coalesce(r.acquisition_channel, 'unknown') = v_channel)
      and (v_tag is null or exists (
        select 1 from public.restaurant_tags rt where rt.restaurant_id = r.id and rt.tag_id = v_tag
      ))
      and (v_manager is null
        or (v_manager = 'none' and am.user_id is null)
        or am.user_id = v_manager_id)
      and (v_from is null or r.created_at >= v_from::timestamp at time zone 'Asia/Kolkata')
      and (v_to is null or r.created_at < (v_to + 1)::timestamp at time zone 'Asia/Kolkata')
      -- A paid period ends at the start of the day after its last day, so its
      -- last day is a day earlier (the list shows that day too).
      and (v_paid_from is null
        or (case when s.status = 'trialing' then s.trial_ends_at
            else s.current_period_end - interval '1 day' end)
          >= v_paid_from::timestamp at time zone 'Asia/Kolkata')
      and (v_paid_to is null
        or (case when s.status = 'trialing' then s.trial_ends_at
            else s.current_period_end - interval '1 day' end)
          < (v_paid_to + 1)::timestamp at time zone 'Asia/Kolkata')
  ),
  -- Materialized: the onboarding is read three times below, worked out once.
  scored as materialized (
    select
      b.*,
      case when v_health is not null then private.restaurant_health(b.id, b.created_at) end
        as health,
      case when v_sort = 'last_active' then private.restaurant_last_active(b.id) end
        as last_active,
      case when v_sort = 'gmv' then (
        select u.gmv_30d_paise
        from private.restaurant_recent_usage(b.id, b.timezone, b.business_day_start_hour) as u
      ) end as gmv_30d,
      ob.onboarding
    from base b
    -- Only when filtering by it: the page's rows get theirs below.
    left join private.restaurants_onboarding(
      case when v_onboarding is not null then array(select x.id from base x) end
    ) as ob on ob.restaurant_id = b.id
    where v_state is null or b.state = v_state
  ),
  matching as (
    select sc.* from scored sc
    where (v_health is null or sc.health = v_health)
      and (v_onboarding is null
        or (v_onboarding = 'open' and sc.onboarding ->> 'next' is not null)
        or (v_onboarding = 'stuck' and (sc.onboarding ->> 'stuck')::boolean)
        or (v_onboarding = 'done' and sc.onboarding ->> 'next' is null))
  ),
  page as (
    select m.*
    from matching m
    order by
      case when v_sort = 'name' and v_dir = 'asc' then lower(m.name) end asc,
      case when v_sort = 'name' and v_dir = 'desc' then lower(m.name) end desc,
      case when v_sort = 'last_active' and v_dir = 'asc' then m.last_active end asc nulls first,
      case when v_sort = 'last_active' and v_dir = 'desc' then m.last_active end desc nulls last,
      case when v_sort = 'paid_till' and v_dir = 'asc' then m.paid_last end asc nulls last,
      case when v_sort = 'paid_till' and v_dir = 'desc' then m.paid_last end desc nulls last,
      case when v_sort = 'gmv' and v_dir = 'asc' then m.gmv_30d end asc,
      case when v_sort = 'gmv' and v_dir = 'desc' then m.gmv_30d end desc,
      case when v_sort = 'created' and v_dir = 'asc' then m.created_at end asc,
      m.created_at desc,
      m.id
    limit v_page_size offset (v_page - 1) * v_page_size
  ),
  rows as (
    select
      pg.*,
      private.subscription_state(pg.status::text, a.state, pg.subscription_status::text,
        pg.source::text) as row_state,
      a.state as access_state,
      u.orders_7d,
      u.gmv_30d_paise as recent_gmv,
      coalesce(pg.onboarding, pob.onboarding) as row_onboarding
    from page pg
    cross join lateral private.restaurant_access(pg.id) as a
    cross join lateral private.restaurant_recent_usage(
      pg.id, pg.timezone, pg.business_day_start_hour
    ) as u
    -- The page's rows at once (a CSV is up to 10,000 of them).
    left join private.restaurants_onboarding(array(select p.id from page p)) as pob
      on pob.restaurant_id = pg.id
  )
  select
    (select count(*) from matching),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'restaurant_id', x.id,
        'name', x.name,
        'slug', x.slug,
        'city', x.city,
        'region', x.region,
        'phone', x.phone,
        'status', x.status,
        'created_at', x.created_at,
        'acquisition_channel', x.acquisition_channel,
        'plan_code', x.plan_code,
        'plan_name', x.plan_name,
        'billing_cycle', x.billing_cycle,
        'subscription_status', x.subscription_status,
        'state', x.row_state,
        'access_state', x.access_state,
        'paid_till', x.paid_till,
        'ending', coalesce(x.cancel_at_period_end, false),
        'health', coalesce(x.health, private.restaurant_health(x.id, x.created_at)),
        'last_active', coalesce(x.last_active, private.restaurant_last_active(x.id)),
        'gmv_30d_paise', coalesce(x.gmv_30d, x.recent_gmv),
        'orders_7d', to_jsonb(x.orders_7d),
        'onboarding', x.row_onboarding - 'steps',
        'tags', coalesce((
          select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'colour', t.colour)
            order by lower(t.name))
          from public.restaurant_tags rt
          join public.platform_tags t on t.id = rt.tag_id
          where rt.restaurant_id = x.id
        ), '[]'::jsonb),
        'account_manager', (
          select u.email from auth.users u where u.id = x.account_manager_user_id
        ),
        'paid', case when v_money then (
          select jsonb_build_object(
            'subscription_paise', coalesce(sum(sp.base_paise) filter (where sp.purpose = 'subscription'), 0),
            'setup_fee_paise', coalesce(sum(sp.base_paise) filter (where sp.purpose = 'setup_fee'), 0),
            'gst_paise', coalesce(sum(sp.gst_paise), 0)
          )
          from public.subscription_payments sp
          where sp.restaurant_id = x.id
        ) end
      ) order by
        case when v_sort = 'name' and v_dir = 'asc' then lower(x.name) end asc,
        case when v_sort = 'name' and v_dir = 'desc' then lower(x.name) end desc,
        case when v_sort = 'last_active' and v_dir = 'asc' then x.last_active end asc nulls first,
        case when v_sort = 'last_active' and v_dir = 'desc' then x.last_active end desc nulls last,
        case when v_sort = 'paid_till' and v_dir = 'asc' then x.paid_last end asc nulls last,
        case when v_sort = 'paid_till' and v_dir = 'desc' then x.paid_last end desc nulls last,
        case when v_sort = 'gmv' and v_dir = 'asc' then x.gmv_30d end asc,
        case when v_sort = 'gmv' and v_dir = 'desc' then x.gmv_30d end desc,
        case when v_sort = 'created' and v_dir = 'asc' then x.created_at end asc,
        x.created_at desc,
        x.id)
      from rows x
    ), '[]'::jsonb)
  into v_total, v_rows;

  select
    coalesce((select jsonb_agg(c.city order by c.city) from (
      select distinct r.city from public.restaurants r where nullif(btrim(r.city), '') is not null
    ) as c), '[]'::jsonb),
    coalesce((select jsonb_agg(c.state order by c.state) from (
      select distinct r.state from public.restaurants r where nullif(btrim(r.state), '') is not null
    ) as c), '[]'::jsonb)
  into v_cities, v_regions;

  return jsonb_build_object(
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'rows', v_rows,
    'cities', v_cities,
    'regions', v_regions
  );
end;
$function$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function public.intake_record_lead(text, text, jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.intake_tidy() from public, anon, authenticated;
grant execute on function public.intake_record_lead(text, text, jsonb, boolean) to service_role;
grant execute on function public.intake_tidy() to service_role;
