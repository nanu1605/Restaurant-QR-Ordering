-- GST invoices on Home, System health and the daily digest (docs/DECISIONS.md SA-101, SA-105,
-- SA-108 to SA-111): what the team has to do about MenuMesh's tax invoices and credit notes, and
-- about money Razorpay moved that nobody recorded, as private.tax_document_health() counts it.
-- Needs attention gains four groups, for the members who see money (money.view):
--   razorpay               money Razorpay moved that nobody recorded, a summary a kind;
--   tax_documents          documents to sign, emails not delivered, PDFs not drawn, documents
--                          waiting for a signing service, a number series running out, a summary
--                          a kind;
--   tax_documents_pending  invoices and credit notes not issued, a summary a list of the Pending
--                          and held page;
--   invoice_review         tax invoices made out without billing details that a reissue can
--                          still correct, one a row.
-- Each item is snoozed as any other; the digest gives each summary its own line (counts, never a
-- name). System health reads the same counts through public.platform_tax_document_health().
-- No table changes.

-- ─── Invoices to review ─────────────────────────────────────────────────────
-- Tax invoices made out without billing details (needs_review: the restaurant's profile stood in
-- for them, its text perhaps folded) that can still be corrected and issued again: the payment's
-- current invoice (no reissue replaces it), with no credit note against it (a reissue credits all
-- of it, and is refused once any note exists), of this India financial year (a reissue stays in
-- its year). Each leaves once it is reissued or credited, or when its year ends.
create function private.tax_invoices_to_review()
returns table (
  invoice_id uuid, restaurant_id uuid, number text, issued_at timestamptz, review_reasons text[]
)
language sql
stable
set search_path = ''
as $$
  select i.id, i.restaurant_id, i.number, i.issued_at, i.review_reasons
  from public.tax_invoices i
  where i.needs_review
    and i.financial_year = private.financial_year(now(), 'Asia/Kolkata')
    and not exists (select 1 from public.tax_invoices r where r.replaces_invoice_id = i.id)
    and not exists (select 1 from public.tax_credit_notes c where c.invoice_id = i.id);
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205101400), keys added only: needs_review and
-- oldest_needs_review_at (the invoices above), and refunds_held_recent (credit notes held, for any
-- reason, whose hold came in the last 7 days: a held row is never tried again after the try that
-- held it, so that try's time is when it was held).
create or replace function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
  with signing as (
    select i.signing_mode, i.issued_at
    from public.tax_invoices i
    where i.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'signed')
    union all
    select c.signing_mode, c.issued_at
    from public.tax_credit_notes c
    where c.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f
        where f.credit_note_id = c.id and f.variant = 'signed')
  ),
  review as (
    select r.issued_at from private.tax_invoices_to_review() r
  )
  select jsonb_build_object(
    'pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'oldest_pending_at', (
      select min(d.created_at) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'unissued', (
      select count(*) from public.subscription_payments p
      where not p.before_tax_invoices
        and not exists (select 1 from public.tax_invoices i where i.payment_id = p.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.payment_id = p.id and d.kind = 'invoice')),
    'credit_notes_pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold is null),
    'refunds_held', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null
        and d.hold in ('no_tax_invoice', 'fully_credited')),
    'refunds_withheld', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold = 'time_limit'),
    'refunds_held_recent', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold is not null
        and d.last_attempt_at > now() - interval '7 days'),
    'refunds_unissued', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is not null
        and not exists (select 1 from public.tax_credit_notes c where c.refund_id = r.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.refund_id = r.id and d.kind = 'credit_note')),
    'unmatched_refunds', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is null and r.amount_paise > 1000
        and r.created_at < now() - interval '1 day'
        and not exists (
          select 1 from public.razorpay_dismissals d
          where d.kind = 'unmatched_refund' and d.razorpay_id = r.razorpay_refund_id)),
    'razorpay_unrecorded', (
      select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null),
    'razorpay_paid_count_gaps', (select count(*) from private.razorpay_paid_count_gaps()),
    'razorpay_unrecorded_refunds', (
      select count(*) from public.razorpay_unrecorded_refunds u where u.resolved_at is null),
    'pdfs_waiting', (
      select count(*) from (
        select i.id from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.id from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'oldest_pdf_waiting_at', (
      select min(w.issued_at) from (
        select i.issued_at from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.issued_at from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'to_sign', (select count(*) from signing s where s.signing_mode = 'pc_batch'),
    'oldest_to_sign_at', (select min(s.issued_at) from signing s where s.signing_mode = 'pc_batch'),
    'signing_overdue', coalesce((
      select min(s.issued_at) < now() - interval '2 days'
      from signing s where s.signing_mode = 'pc_batch'), false),
    'remote_to_sign', (select count(*) from signing s where s.signing_mode = 'remote'),
    'emails_failing', (
      select count(*) from public.tax_document_emails e
      where e.status in ('refused', 'failed', 'no_recipient')),
    'oldest_email_failing_at', (
      select min(e.updated_at) from public.tax_document_emails e
      where e.status in ('refused', 'failed', 'no_recipient')),
    'needs_review', (select count(*) from review),
    'oldest_needs_review_at', (select min(r.issued_at) from review r),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Needs attention ────────────────────────────────────────────────────────
-- private.attention (20261030100000): the four groups above, read from
-- private.tax_document_health() once a call and only with money.view, placed after the money
-- groups. The rest is unchanged.
CREATE OR REPLACE FUNCTION private.attention(p_admin uuid, p_money boolean, p_growth boolean, p_system boolean, p_limit integer DEFAULT 5)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with dues as (
    select d.* from private.dues_rows() d where p_money
  ),
  health as (
    -- GST invoices and Razorpay money (SA-101, SA-108 to SA-111): money.view only.
    select private.tax_document_health() as h where p_money
  ),
  items as (
    select 'payment_failed' as grp, d.restaurant_id::text as id,
      extract(epoch from coalesce(d.grace_until, d.current_period_end)) as ord,
      to_jsonb(d) - 'bucket' - 'access_state' || jsonb_build_object(
        'state', private.subscription_state('active', d.access_state, d.status::text, d.source::text),
        'last_reminder_kind', null, 'last_reminder_at', null
      ) as data
    from dues d where d.bucket = 'payment_failed'
    union all
    select 'trial_ending', d.restaurant_id::text, extract(epoch from d.trial_ends_at),
      to_jsonb(d) - 'bucket' - 'access_state' || jsonb_build_object(
        'state', private.subscription_state('active', d.access_state, d.status::text, d.source::text),
        'last_reminder_kind', null, 'last_reminder_at', null
      )
    from dues d where d.bucket = 'trial_ending'
    union all
    -- Manual and payment-link restaurants never renew on their own.
    select 'needs_payment', d.restaurant_id::text, extract(epoch from d.current_period_end),
      to_jsonb(d) - 'bucket' - 'access_state' || jsonb_build_object(
        'state', private.subscription_state('active', d.access_state, d.status::text, d.source::text),
        'last_reminder_kind', null, 'last_reminder_at', null
      )
    from dues d
    where d.bucket = 'renewal_due' and d.renewal_kind = 'needs_payment'
      and d.current_period_end <= now() + interval '7 days'
    union all
    -- A summary a kind, in its group's order: money Razorpay moved that nobody recorded, and GST
    -- invoices and credit notes. PDFs not drawn 15 minutes on are a drawing the tax documents job
    -- can't do (it draws within a minute); a credit note held for the CA is news for a week
    -- (nothing ever issues it; Pending and held keeps the list). A key the health doesn't give
    -- counts nothing.
    select s.grp, s.what, s.ord,
      jsonb_build_object('what', s.what, 'count', s.n, 'oldest_at', s.oldest_at)
        || coalesce(s.extra, '{}'::jsonb)
    from health
    cross join lateral (values
      ('razorpay', 'unrecorded_payment', 1, (health.h ->> 'razorpay_unrecorded')::bigint,
        null::timestamptz, null::jsonb, true),
      ('razorpay', 'unrecorded_refund', 2, (health.h ->> 'razorpay_unrecorded_refunds')::bigint,
        null, null, true),
      ('razorpay', 'unmatched_refund', 3, (health.h ->> 'unmatched_refunds')::bigint,
        null, null, true),
      ('razorpay', 'paid_count_gap', 4, (health.h ->> 'razorpay_paid_count_gaps')::bigint,
        null, null, true),
      ('tax_documents', 'to_sign', 1, (health.h ->> 'to_sign')::bigint,
        (health.h ->> 'oldest_to_sign_at')::timestamptz, null, true),
      ('tax_documents', 'emails_failing', 2, (health.h ->> 'emails_failing')::bigint,
        (health.h ->> 'oldest_email_failing_at')::timestamptz, null, true),
      ('tax_documents', 'pdfs_waiting', 3, (health.h ->> 'pdfs_waiting')::bigint,
        (health.h ->> 'oldest_pdf_waiting_at')::timestamptz, null,
        (health.h ->> 'oldest_pdf_waiting_at')::timestamptz < now() - interval '15 minutes'),
      ('tax_documents', 'remote_to_sign', 4, (health.h ->> 'remote_to_sign')::bigint,
        null, null, true),
      ('tax_documents_pending', 'invoices', 1,
        coalesce((health.h ->> 'pending')::bigint, 0) + coalesce((health.h ->> 'unissued')::bigint, 0),
        (health.h ->> 'oldest_pending_at')::timestamptz,
        jsonb_build_object('unissued', coalesce((health.h ->> 'unissued')::bigint, 0)), true),
      ('tax_documents_pending', 'credit_notes', 2, (health.h ->> 'credit_notes_pending')::bigint,
        null, null, true),
      ('tax_documents_pending', 'held', 3, (health.h ->> 'refunds_held_recent')::bigint,
        null, null, true),
      ('tax_documents_pending', 'refunds', 4, (health.h ->> 'refunds_unissued')::bigint,
        null, null, true)
    ) as s(grp, what, ord, n, oldest_at, extra, due)
    where s.n > 0 and s.due
    union all
    -- A number series of this financial year at 90,000 of its 99,999 (SA-102).
    select 'tax_documents', 'series_' || (x ->> 'kind'), 5,
      jsonb_build_object('what', 'series', 'kind', x ->> 'kind',
        'financial_year', x ->> 'financial_year', 'count', (x ->> 'last_seq')::bigint)
    from health
    cross join lateral jsonb_array_elements(coalesce(health.h -> 'series', '[]'::jsonb)) as x
    where (x ->> 'near_full')::boolean
    union all
    -- Invoices made out without billing details that a reissue can still correct (SA-105),
    -- oldest first.
    select 'invoice_review', v.invoice_id::text, extract(epoch from v.issued_at),
      jsonb_build_object(
        'invoice_id', v.invoice_id, 'number', v.number, 'restaurant_id', v.restaurant_id,
        'name', r.name, 'issued_at', v.issued_at, 'review_reasons', to_jsonb(v.review_reasons)
      )
    from private.tax_invoices_to_review() v
    join public.restaurants r on r.id = v.restaurant_id
    where p_money
    union all
    -- Leads no one has contacted 24 hours after they came in, oldest first (SA-56).
    select 'new_leads', l.id::text, extract(epoch from l.created_at),
      jsonb_build_object(
        'lead_id', l.id, 'name', l.name, 'restaurant_name', l.restaurant_name,
        'city', l.city, 'phone', l.phone, 'created_at', l.created_at
      )
    from public.site_leads l
    where p_growth and l.stage = 'new' and l.created_at <= now() - interval '24 hours'
    union all
    -- Quiet restaurants that still have full access: a lapsed or suspended one
    -- is quiet for a reason Dues or the team already knows.
    select h.health, h.id::text, 0,
      jsonb_build_object(
        'restaurant_id', h.id, 'name', h.name, 'slug', h.slug, 'city', h.city,
        'phone', h.phone, 'health', h.health
      )
    from (
      select r.id, r.name, r.slug, r.city, r.phone,
        private.restaurant_health(r.id, r.created_at) as health
      from public.restaurants r
      where r.status = 'active'
    ) as h
    cross join lateral private.restaurant_access(h.id) as a
    where h.health in ('inactive', 'slowing') and a.state = 'full'
    union all
    select 'stuck_onboarding', o.id::text, extract(epoch from (o.ob ->> 'since')::timestamptz),
      jsonb_build_object(
        'restaurant_id', o.id, 'name', o.name, 'slug', o.slug, 'city', o.city,
        'phone', o.phone, 'next', o.ob ->> 'next', 'since', o.ob -> 'since'
      )
    from (
      select r.id, r.name, r.slug, r.city, r.phone, x.onboarding as ob
      from private.restaurants_onboarding(array(
        select r.id from public.restaurants r
        where r.status = 'active' and r.created_at >= now() - interval '60 days'
      )) as x
      join public.restaurants r on r.id = x.restaurant_id
      where (x.onboarding ->> 'stuck')::boolean and x.onboarding ->> 'next' <> 'paid'
      offset 0 -- access only for the stuck ones
    ) as o
    cross join lateral private.restaurant_access(o.id) as a
    where a.state = 'full'
    union all
    select 'support_open', q.id::text, extract(epoch from q.created_at),
      jsonb_build_object(
        'request_id', q.id, 'restaurant_id', q.restaurant_id, 'name', r.name,
        'topic', q.topic, 'status', q.status, 'created_at', q.created_at
      )
    from public.support_requests q
    join public.restaurants r on r.id = q.restaurant_id
    where q.status in ('open', 'in_progress') and q.created_at < now() - interval '24 hours'
      -- The digest (no admin) lists them all.
      and (p_admin is null or private.has_platform_permission('restaurants.support'))
    union all
    -- Signups of the last week that look like another restaurant (P11-13).
    select 'duplicates', r.id::text, -extract(epoch from r.created_at),
      jsonb_build_object(
        'restaurant_id', r.id, 'name', r.name, 'slug', r.slug, 'city', r.city,
        'created_at', r.created_at, 'matches', lk.matches
      )
    from public.restaurants r
    cross join lateral (
      select private.restaurant_lookalikes(r.id) as matches
      offset 0 -- once a signup, not again for the item
    ) as lk
    where r.created_at >= now() - interval '7 days' and r.status = 'active'
      and exists (select 1 from public.trial_claims c where c.restaurant_id = r.id)
      and jsonb_array_length(lk.matches) > 0
    union all
    -- Menu imports that failed in the last two days: the restaurant may need a hand (SA-91).
    select 'menu_imports', m.id::text, -extract(epoch from m.completed_at),
      jsonb_build_object(
        'import_id', m.id, 'restaurant_id', m.restaurant_id, 'name', r.name,
        'source', m.source, 'error', m.error, 'completed_at', m.completed_at
      )
    from public.menu_imports m
    join public.restaurants r on r.id = m.restaurant_id
    where p_system and m.status = 'failed' and m.completed_at >= now() - interval '2 days'
    union all
    select 'webhooks', w.id::text, -extract(epoch from w.received_at),
      jsonb_build_object(
        'id', w.id, 'event_type', w.event_type, 'received_at', w.received_at,
        'error', w.processing_error
      )
    from public.webhook_events w
    where p_system and w.processing_error is not null
    union all
    -- Each scheduled step whose latest run failed or didn't finish, and each
    -- job that missed a run (SA-86).
    select 'cron', c.job || coalesce(':' || c.step, ''), -extract(epoch from c.started_at),
      jsonb_build_object(
        'job', c.job, 'step', c.step, 'started_at', c.started_at, 'detail', c.detail,
        'missing', c.missing
      )
    from private.cron_status() c
    where p_system and (c.missing or not c.ok)
    union all
    -- Emails of the last day that failed, bounced or were marked as spam, by kind (SA-87).
    select 'email', l.kind, -extract(epoch from max(coalesce(l.updated_at, l.created_at))),
      jsonb_build_object(
        'kind', l.kind,
        'failed', count(*) filter (where l.status = 'failed'),
        'bounced', count(*) filter (where l.status = 'bounced'),
        'complained', count(*) filter (where l.status = 'complained'),
        'last_at', max(coalesce(l.updated_at, l.created_at))
      )
    from public.email_log l
    where p_system and l.created_at >= now() - interval '2 days'
      and coalesce(l.updated_at, l.created_at) >= now() - interval '24 hours'
      and l.status in ('failed', 'bounced', 'complained')
    group by l.kind
    union all
    -- The database or storage at 80% of the plan's limit, once entered (SA-90).
    select 'capacity', c.what, -c.used / c.limit_bytes,
      jsonb_build_object('what', c.what, 'used_bytes', c.used, 'limit_bytes', c.limit_bytes)
    from public.platform_settings s
    cross join lateral (values
      ('database',
        case when s.db_limit_mb is not null then pg_database_size(current_database()) end,
        s.db_limit_mb * 1048576.0),
      ('storage',
        case when s.storage_limit_mb is not null then (
          select coalesce(sum((o.metadata ->> 'size')::bigint), 0) from storage.objects o
        ) end,
        s.storage_limit_mb * 1048576.0)
    ) as c(what, used, limit_bytes)
    where p_system and s.id = 1 and c.used >= c.limit_bytes * 0.8
  ),
  open_items as (
    select i.*, i.grp || ':' || i.id as key,
      row_number() over (partition by i.grp order by i.ord, i.data ->> 'name', i.id) as n,
      count(*) over (partition by i.grp) as total
    from items i
    where p_admin is null or not exists (
      select 1 from public.platform_snoozes z
      where z.admin_id = p_admin and z.item_key = i.grp || ':' || i.id and z.until > now()
    )
  ),
  groups as (
    select o.grp, max(o.total) as total,
      jsonb_agg(jsonb_build_object('key', o.key, 'data', o.data) order by o.n)
        filter (where o.n <= p_limit) as items
    from open_items o
    group by o.grp
  )
  select jsonb_build_object(
    'total', coalesce((select sum(g.total) from groups g), 0),
    'inactive_days', (select s.health_inactive_days from public.platform_settings s where s.id = 1),
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object('group', g.grp, 'count', g.total, 'items', g.items)
        order by array_position(array['payment_failed', 'trial_ending', 'needs_payment',
          'razorpay', 'tax_documents', 'tax_documents_pending', 'invoice_review',
          'new_leads', 'support_open', 'stuck_onboarding', 'inactive', 'slowing', 'duplicates',
          'menu_imports', 'webhooks', 'cron', 'email', 'capacity'], g.grp))
      from groups g
    ), '[]'::jsonb)
  );
$function$;

-- public.platform_snooze (20261030100000): the four groups' items.
CREATE OR REPLACE FUNCTION public.platform_snooze(p_key text, p_days integer)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('restaurants.view');
  v_until timestamptz;
begin
  if p_days is null or p_days not in (1, 3, 7) then
    perform private.fail('INVALID_INPUT', 'days');
  end if;
  if p_key is null or p_key !~ ('^(payment_failed|trial_ending|needs_payment|new_leads|inactive'
      || '|slowing|duplicates|webhooks|cron|stuck_onboarding|support_open|menu_imports|email'
      || '|capacity|razorpay|tax_documents|tax_documents_pending|invoice_review)'
      || ':[A-Za-z0-9 _.:-]{1,100}$') then
    perform private.fail('INVALID_INPUT', 'key');
  end if;
  delete from public.platform_snoozes z where z.admin_id = v_admin.user_id and z.until <= now();
  insert into public.platform_snoozes (admin_id, item_key, until)
  values (v_admin.user_id, p_key, now() + make_interval(days => p_days))
  on conflict (admin_id, item_key) do update set until = excluded.until, created_at = now()
  returning until into v_until;
  return v_until;
end;
$function$;

-- ─── The digest ─────────────────────────────────────────────────────────────
-- public.platform_digest (20261028100000): each summary of the razorpay, tax_documents and
-- tax_documents_pending groups comes with the group (what, counts and times, never a name), every
-- one of them (a summary group holds at most six), for a line each. The rest is unchanged.
CREATE OR REPLACE FUNCTION public.platform_digest(p_day date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_day date := coalesce(p_day, (now() at time zone 'Asia/Kolkata')::date - 1);
  v_from timestamptz := v_day::timestamp at time zone 'Asia/Kolkata';
  v_to timestamptz := (v_day + 1)::timestamp at time zone 'Asia/Kolkata';
  v_states jsonb;
  v_attention jsonb;
begin
  -- The state at the end of the day, from that night's snapshot, or now.
  select jsonb_build_object(
    'mrr_paise', coalesce(sum(m.mrr_paise), 0),
    'paid', count(*) filter (where m.state = 'paid'),
    'trial', count(*) filter (where m.state = 'trial'),
    'payment_failed', count(*) filter (where m.state = 'payment_failed')
  )
  into v_states
  from public.metrics_subscription_daily m
  where m.day = v_day
  having count(*) > 0;

  if v_states is null then
    select jsonb_build_object(
      'mrr_paise', coalesce(sum(private.restaurant_mrr_paise(st.state, p, s.billing_cycle, s.effective_monthly_paise)), 0),
      'paid', count(*) filter (where st.state = 'paid'),
      'trial', count(*) filter (where st.state = 'trial'),
      'payment_failed', count(*) filter (where st.state = 'payment_failed')
    )
    into v_states
    from public.restaurants r
    left join public.restaurant_subscriptions s on s.restaurant_id = r.id
    left join public.plans p on p.id = s.plan_id
    cross join lateral private.restaurant_access(r.id) as a
    cross join lateral (
      select private.subscription_state(r.status::text, a.state, s.status::text, s.source::text) as state
    ) as st;
  end if;

  v_attention := private.attention(null, true, true, true, 10);

  return jsonb_build_object(
    'day', v_day,
    'states', v_states,
    'collected', (
      select jsonb_build_object(
        'base_paise', coalesce(sum(p.base_paise), 0),
        'gst_paise', coalesce(sum(p.gst_paise), 0),
        'count', count(*)
      )
      from public.subscription_payments p
      where p.created_at >= v_from and p.created_at < v_to
    ),
    'signups', (
      select count(*) from public.restaurants r
      where r.created_at >= v_from and r.created_at < v_to
        and exists (select 1 from public.trial_claims c where c.restaurant_id = r.id)
    ),
    'onboarded', (
      select count(*) from public.restaurants r
      where r.created_at >= v_from and r.created_at < v_to
        and not exists (select 1 from public.trial_claims c where c.restaurant_id = r.id)
    ),
    'leads', (
      select count(*) from public.site_leads l where l.created_at >= v_from and l.created_at < v_to
    ),
    'usage', (
      select jsonb_build_object(
        'gmv_paise', coalesce(sum(u.gmv_paise), 0),
        'orders', coalesce(sum(u.orders), 0)
      )
      from private.platform_usage(v_day, v_day) u
    ),
    'attention', jsonb_build_object(
      'total', v_attention -> 'total',
      'inactive_days', v_attention -> 'inactive_days',
      'groups', coalesce((
        select jsonb_agg(jsonb_build_object('group', g ->> 'group', 'count', g -> 'count')
          || case when g ->> 'group' in ('razorpay', 'tax_documents', 'tax_documents_pending')
            then jsonb_build_object('items', coalesce((
              select jsonb_agg(i -> 'data' order by n)
              from jsonb_array_elements(g -> 'items') with ordinality as x(i, n)
            ), '[]'::jsonb))
            else '{}'::jsonb
          end)
        from jsonb_array_elements(v_attention -> 'groups') as g
      ), '[]'::jsonb)
    ),
    'recipients', coalesce((
      select jsonb_agg(u.email order by u.email)
      from public.platform_admins a
      join auth.users u on u.id = a.user_id
      where u.email is not null and a.digest
        and a.joined_at is not null and a.disabled_at is null
        and 'money.view' = any (private.role_permissions(a.role))
    ), '[]'::jsonb)
  );
end;
$function$;

-- ─── System health ──────────────────────────────────────────────────────────
-- The same counts and oldest times for System health's GST invoices section, as they are now:
-- private.tax_document_health(), for the members who see money (money.view; with System health's
-- system.view only an Admin has both).
create function public.platform_tax_document_health()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_platform_permission('money.view');
  return private.tax_document_health();
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- The redefined functions keep their grants (create or replace); the new helper is the database's.
revoke execute on function private.tax_invoices_to_review() from public, anon, authenticated;
revoke execute on function public.platform_tax_document_health() from public, anon;
grant execute on function public.platform_tax_document_health() to authenticated;
