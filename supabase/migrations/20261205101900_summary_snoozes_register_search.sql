-- GST tax invoices, review of the screens (docs/DECISIONS.md SA-28, SA-108 to SA-112): two fixes to
-- what the team's pages read. No table changes.
--
-- 1. Needs attention's GST summaries are snoozed by what they show. Each summary was keyed by its
--    kind alone ('tax_documents:to_sign'), so a week's snooze of documents to sign also hid every
--    document issued after it and signing turning late, with their count in the bell. A summary's
--    key is now its kind, its count and the India day of its oldest (where it has one), and, for
--    documents to sign, whether the oldest is overdue (more than 2 days, Health's and the To sign
--    page's rule): a snooze holds while the summary says the same, and anything new shows it again.
--    Only the keys change; the items, their order and the digest (which never reads keys) don't.
--
-- 2. The GST register's search takes its words literally: a % or _ in it (or a backslash) no
--    longer works as a pattern in ILIKE, where a search for "_" matched every document.

-- ─── Needs attention ────────────────────────────────────────────────────────
-- private.attention (20261205101700): only the summaries' ids change. The rest is unchanged.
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
    -- counts nothing. Its id is what it shows, so a snooze holds only while it shows the same: the
    -- kind, the count, the India day of the oldest, and whether signing is late (SA-28).
    select s.grp,
      s.what || ':' || s.n
        || coalesce(':' || to_char(s.oldest_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD'), '')
        || case when s.what = 'to_sign' and s.oldest_at < now() - interval '2 days'
          then ':overdue' else '' end,
      s.ord,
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

-- ─── The GST register ───────────────────────────────────────────────────────
-- public.platform_list_tax_documents (20261205101500): the search's %, _ and \ are escaped before
-- ILIKE (whose escape character is \). The rest is unchanged.
create or replace function public.platform_list_tax_documents(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_month text;
  v_from date;
  v_to date;
  v_kind text;
  v_q text;
  v_like text;
  v_email text;
  v_page int;
  v_page_size constant int := 50;
  v_totals jsonb;
  v_rows jsonb;
  v_total bigint;
begin
  perform private.require_platform_permission('money.view');
  perform private.assert_keys(v_filters, array['month', 'kind', 'q', 'email', 'page']);
  v_month := private.json_text(v_filters, 'month');
  if v_month is not null then
    -- GST began in July 2017.
    if v_month !~ '^20[0-9]{2}-(0[1-9]|1[0-2])$' or v_month < '2017-07' then
      perform private.fail('INVALID_INPUT', 'month');
    end if;
    v_from := (v_month || '-01')::date;
    v_to := (v_from + interval '1 month' - interval '1 day')::date;
  end if;
  v_kind := private.json_text(v_filters, 'kind');
  if v_kind is not null and v_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  v_q := nullif(btrim(coalesce(private.json_text(v_filters, 'q'), '')), '');
  if length(v_q) > 80 then
    perform private.fail('INVALID_INPUT', 'q');
  end if;
  -- The words as written: \, % and _ escaped, then anywhere in the field.
  v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_email := private.json_text(v_filters, 'email');
  if v_email is not null and v_email <> 'failing' then
    perform private.fail('INVALID_INPUT', 'email');
  end if;
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;

  with documents as (
    select t.document, t.n, (t.document ->> 'id')::uuid as id
    from private.tax_register_documents(v_from, v_to, null, null, null)
      with ordinality as t(document, n)
    where v_kind is null or t.document ->> 'kind' = v_kind
  ),
  matching as (
    select d.document, d.n, r.name, r.slug, e.status, e.next_attempt_at, e.last_error, e.sent_at,
      (d.document ->> 'issued_at')::timestamptz as issued_at
    from documents d
    join public.restaurants r on r.id = (d.document ->> 'restaurant_id')::uuid
    left join lateral (
      select x.status, x.next_attempt_at, x.last_error, x.sent_at
      from public.tax_document_emails x
      where x.invoice_id = d.id or x.credit_note_id = d.id
    ) as e on true
    where (v_q is null
        or (d.document ->> 'number') ilike v_like
        or replace(d.document ->> 'number', '/', '-') ilike v_like
        or (d.document ->> 'recipient_legal_name') ilike v_like
        or coalesce(d.document ->> 'recipient_trade_name', '') ilike v_like
        or coalesce(d.document ->> 'recipient_gstin', '') ilike v_like
        or r.name ilike v_like
        or r.slug ilike v_like)
      and (v_email is null or e.status in ('refused', 'failed', 'no_recipient'))
  ),
  page as (
    select m.*
    from matching m
    order by m.issued_at desc, m.n desc
    limit v_page_size offset (v_page - 1) * v_page_size
  )
  select
    (select count(*) from matching),
    (
      select jsonb_object_agg(t.kind, t.totals)
      from (
        select k.kind, jsonb_build_object(
          'count', count(m.document),
          'taxable_paise', coalesce(sum((m.document ->> 'taxable_paise')::bigint), 0),
          'cgst_paise', coalesce(sum((m.document ->> 'cgst_paise')::bigint), 0),
          'sgst_paise', coalesce(sum((m.document ->> 'sgst_paise')::bigint), 0),
          'igst_paise', coalesce(sum((m.document ->> 'igst_paise')::bigint), 0),
          'total_paise', coalesce(sum((m.document ->> 'total_paise')::bigint), 0)
        ) as totals
        from (values ('invoice'), ('credit_note')) as k(kind)
        left join matching m on m.document ->> 'kind' = k.kind
        group by k.kind
      ) as t
    ),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'document', p.document,
        'restaurant_name', p.name,
        'restaurant_slug', p.slug,
        'email', case when p.status is not null then jsonb_build_object(
          'status', p.status, 'next_attempt_at', p.next_attempt_at, 'last_error', p.last_error,
          'sent_at', p.sent_at) end
      ) order by p.issued_at desc, p.n desc)
      from page p
    ), '[]'::jsonb)
  into v_total, v_totals, v_rows;

  return jsonb_build_object(
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'totals', v_totals,
    'rows', v_rows
  );
end;
$$;
