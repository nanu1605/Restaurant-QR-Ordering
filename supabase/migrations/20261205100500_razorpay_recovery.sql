-- GST tax invoices, part 5 (docs/DECISIONS.md SA-111; the plan's commit 10 and issue 15): Razorpay
-- payments the webhook missed. Razorpay retries a webhook for a day and then gives up, so money it
-- took can go unrecorded, and with it the payment's tax invoice. Three things find and fix that:
-- - a check from the events already stored: Razorpay's latest paid_count for each subscription
--   against the payments recorded for it, an hour after the event that gave it;
-- - a daily check that asks Razorpay itself (the nightly job, through the three service-role
--   functions below) and keeps what it finds in razorpay_unrecorded_payments;
-- - Record from Razorpay: the team records such a payment through the webhook's own path, as the
--   event it missed, under the event id 'recovered:<payment id>'.
-- The checks only flag; recording stays a person's choice.

-- ─── Payments the daily check found ─────────────────────────────────────────
-- A captured Razorpay payment MenuMesh hasn't recorded: a paid invoice of one of its autopay
-- subscriptions, or the payment of a payment link it sent. One row a payment, kept once found;
-- resolved_at is set when the payment is recorded, however that happens
-- (private.resolve_razorpay_unrecorded below). The team's to see, with money.view; nothing in it
-- is the restaurant's to read. Written only by the functions and the trigger below.
create table public.razorpay_unrecorded_payments (
  razorpay_payment_id text primary key check (razorpay_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$'),
  -- Whose it is, when MenuMesh knows the subscription or the link.
  restaurant_id uuid references public.restaurants (id) on delete restrict,
  kind text not null check (kind in ('autopay', 'payment_link')),
  razorpay_subscription_id text check (razorpay_subscription_id ~ '^sub_[A-Za-z0-9]{1,40}$'),
  razorpay_invoice_id text check (razorpay_invoice_id ~ '^inv_[A-Za-z0-9]{1,40}$'),
  razorpay_payment_link_id text check (razorpay_payment_link_id ~ '^plink_[A-Za-z0-9]{1,40}$'),
  amount_paise bigint not null check (amount_paise between 1 and 100000000),
  -- When Razorpay took the money, as its invoice or link says.
  paid_at timestamptz,
  found_at timestamptz not null default now(),
  resolved_at timestamptz,
  constraint razorpay_unrecorded_payments_kind check (
    case kind
      when 'autopay' then razorpay_subscription_id is not null and razorpay_payment_link_id is null
      else razorpay_payment_link_id is not null and razorpay_subscription_id is null
        and razorpay_invoice_id is null
    end)
);

create index razorpay_unrecorded_payments_restaurant_idx
  on public.razorpay_unrecorded_payments (restaurant_id, found_at desc);

-- The team members who see money (the plan's issue 1); no one else, owners neither.
alter table public.razorpay_unrecorded_payments enable row level security;
create policy "platform money read unrecorded razorpay payments"
  on public.razorpay_unrecorded_payments
  for select to authenticated using ((select public.platform_can('money.view')));
revoke all on public.razorpay_unrecorded_payments from anon, authenticated, service_role;
grant select on public.razorpay_unrecorded_payments to authenticated, service_role;

-- A payment recorded with a Razorpay payment id, whichever way: its flag, if the daily check made
-- one, is resolved. It waits for a flag being made for the same payment, or that waits for this
-- (the same lock as public.razorpay_flag_unrecorded and the refunds'), so neither misses the
-- other. A failure here never undoes the payment: the flag stays open until the next daily check,
-- which resolves flags whose payment is recorded.
create function private.resolve_razorpay_unrecorded()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || new.razorpay_payment_id, 0));
  begin
    update public.razorpay_unrecorded_payments u
      set resolved_at = now()
      where u.razorpay_payment_id = new.razorpay_payment_id and u.resolved_at is null;
  exception when others then
    raise warning 'Unrecorded Razorpay payment % not resolved: %', new.razorpay_payment_id, sqlerrm;
  end;
  return null;
end;
$$;

create trigger resolve_razorpay_unrecorded
  after insert on public.subscription_payments
  for each row when (new.razorpay_payment_id is not null)
  execute function private.resolve_razorpay_unrecorded();

-- ─── What is recorded for each Razorpay subscription ────────────────────────
-- Every payment recorded for a Razorpay subscription: each Razorpay charge MenuMesh has recorded,
-- before this release too, came with a subscription.charged event naming both (the webhook's, one
-- run again, or one recovered), and since this release the router also stamps the payment with
-- its subscription. Payments recorded before it lack that column, so the events are what match
-- them; matching only on the column would count them as missing.
create function private.razorpay_subscription_charges()
returns table (razorpay_subscription_id text, payment_id uuid, restaurant_id uuid)
language sql
stable
set search_path = ''
as $$
  select c.subscription_id, p.id, p.restaurant_id
  from (
    select distinct
      e.payload #>> '{payload,subscription,entity,id}' as subscription_id,
      e.payload #>> '{payload,payment,entity,id}' as payment_ref
    from public.webhook_events e
    where e.provider = 'razorpay' and e.event_type = 'subscription.charged'
  ) as c
  join public.subscription_payments p on p.razorpay_payment_id = c.payment_ref
  where p.source = 'razorpay' and c.subscription_id is not null
  union
  select p.razorpay_subscription_id, p.id, p.restaurant_id
  from public.subscription_payments p
  where p.source = 'razorpay' and p.razorpay_subscription_id is not null;
$$;

-- For each subscription id (with the restaurant id its notes give, if any): whose it is and how many
-- payments are recorded for it. Its restaurant is the one whose subscription it is now, else the
-- one its notes name (MenuMesh writes them at checkout), else the one its recorded payments are
-- for; null for a subscription that isn't MenuMesh's (another product on the same Razorpay
-- account).
create function private.razorpay_recorded(p_ids text[], p_noted text[])
returns table (razorpay_subscription_id text, restaurant_id uuid, recorded integer)
language sql
stable
set search_path = ''
as $$
  with given as (
    select g.id, max(g.noted) as noted
    from unnest(p_ids, p_noted) as g(id, noted)
    where g.id ~ '^sub_[A-Za-z0-9]{1,40}$'
    group by g.id
  ),
  charges as (
    select c.razorpay_subscription_id, c.payment_id, c.restaurant_id
    from private.razorpay_subscription_charges() c
    where c.razorpay_subscription_id in (select g.id from given g)
  )
  select
    g.id,
    coalesce(
      (select s.restaurant_id from public.restaurant_subscriptions s
       where s.razorpay_subscription_id = g.id limit 1),
      (select r.id from public.restaurants r
       where r.id = case
         when g.noted ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then g.noted::uuid
       end),
      (select c.restaurant_id from charges c where c.razorpay_subscription_id = g.id limit 1)
    ),
    (select count(distinct c.payment_id) from charges c where c.razorpay_subscription_id = g.id)::integer
  from given g;
$$;

-- ─── The check from stored events (the plan's issue 15) ─────────────────────
-- MenuMesh subscriptions whose latest paid_count, from any event Razorpay sent about them in the
-- last 400 days (a yearly charge comes within that), is more than the payments recorded for them,
-- an hour after the first event that gave that count (events come in any order: an 'activated'
-- can come before its 'charged'). paid_count counts billing cycles charged; the small charge
-- that sets up autopay isn't one. Events without a paid_count (tests, the local simulator) never
-- count. p_at is the time to check at (tests only); the default is now.
create function private.razorpay_paid_count_gaps(p_at timestamptz default null)
returns table (
  razorpay_subscription_id text, restaurant_id uuid, paid_count integer, recorded integer,
  since timestamptz
)
language sql
stable
set search_path = ''
as $$
  with seen as (
    select
      e.payload #>> '{payload,subscription,entity,id}' as subscription_id,
      case
        when jsonb_typeof(e.payload #> '{payload,subscription,entity,paid_count}') = 'number'
          and (e.payload #>> '{payload,subscription,entity,paid_count}') ~ '^[0-9]{1,6}$'
          then (e.payload #>> '{payload,subscription,entity,paid_count}')::integer
      end as paid_count,
      e.payload #>> '{payload,subscription,entity,notes,restaurant_id}' as noted,
      e.received_at
    from public.webhook_events e
    where e.provider = 'razorpay' and e.event_type like 'subscription.%'
      and e.received_at > coalesce(p_at, now()) - interval '400 days'
  ),
  latest as (
    select s.subscription_id, max(s.paid_count) as paid_count, max(s.noted) as noted
    from seen s
    where s.paid_count is not null and s.subscription_id ~ '^sub_[A-Za-z0-9]{1,40}$'
    group by s.subscription_id
  ),
  counted as (
    select l.subscription_id, l.paid_count, l.noted,
      (select min(s.received_at) from seen s
       where s.subscription_id = l.subscription_id and s.paid_count = l.paid_count) as since
    from latest l
  ),
  ids as (
    select array_agg(c.subscription_id order by c.subscription_id) as ids,
      array_agg(c.noted order by c.subscription_id) as noted
    from counted c
  )
  select c.subscription_id, r.restaurant_id, c.paid_count, r.recorded, c.since
  from ids
  cross join lateral private.razorpay_recorded(ids.ids, ids.noted) as r
  join counted c on c.subscription_id = r.razorpay_subscription_id
  where r.restaurant_id is not null
    and c.paid_count > r.recorded
    and c.since <= coalesce(p_at, now()) - interval '1 hour';
$$;

-- ─── The daily check (the nightly job; service role only) ───────────────────
-- Which of the subscriptions Razorpay listed ({id, paid_count, restaurant_id from its notes}) are
-- MenuMesh's and have more charges than payments recorded: only their invoices are read.
create function public.razorpay_check_subscriptions(p_subscriptions jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ids text[];
  v_noted text[];
  v_paid integer[];
begin
  if jsonb_typeof(p_subscriptions) is distinct from 'array'
     or jsonb_array_length(p_subscriptions) > 5000
     or exists (
       select 1 from jsonb_array_elements(p_subscriptions) as s
       where jsonb_typeof(s) is distinct from 'object'
         or coalesce(s ->> 'id', '') !~ '^sub_[A-Za-z0-9]{1,40}$'
         or jsonb_typeof(s -> 'paid_count') is distinct from 'number'
         or (s ->> 'paid_count') !~ '^[0-9]{1,6}$'
         or coalesce(jsonb_typeof(s -> 'restaurant_id'), 'null') not in ('string', 'null'))
  then
    perform private.fail('INVALID_INPUT', 'subscriptions');
  end if;

  select array_agg(g.id order by g.id), array_agg(g.noted order by g.id),
    array_agg(g.paid_count order by g.id)
  into v_ids, v_noted, v_paid
  from (
    select s ->> 'id' as id, max(s ->> 'restaurant_id') as noted,
      max((s ->> 'paid_count')::integer) as paid_count
    from jsonb_array_elements(p_subscriptions) as s
    group by s ->> 'id'
  ) as g;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.razorpay_subscription_id, 'restaurant_id', r.restaurant_id,
      'paid_count', g.paid_count, 'recorded', r.recorded
    ) order by r.razorpay_subscription_id)
    from private.razorpay_recorded(v_ids, v_noted) as r
    join unnest(v_ids, v_paid) as g(id, paid_count) on g.id = r.razorpay_subscription_id
    where r.restaurant_id is not null and g.paid_count > r.recorded
  ), '[]'::jsonb);
end;
$$;

-- The payment links the team sent since p_since (the audit trail keeps each one's id; links don't
-- expire), newest first, at most p_limit: those with no payment recorded and none flagged yet.
create function public.razorpay_payment_links_to_check(p_since timestamptz, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_since is null then
    perform private.fail('INVALID_INPUT', 'since');
  end if;
  if p_limit is null or p_limit not between 1 and 1000 then
    perform private.fail('INVALID_INPUT', 'limit');
  end if;
  return coalesce((
    with sent as (
      select distinct on (a.after ->> 'payment_link_id')
        a.after ->> 'payment_link_id' as link_id, a.restaurant_id, a.created_at as sent_at
      from public.audit_logs a
      where a.action = 'subscription.payment_link_sent' and a.created_at >= p_since
        and (a.after ->> 'payment_link_id') ~ '^plink_[A-Za-z0-9]{1,40}$'
      order by a.after ->> 'payment_link_id', a.created_at desc
    ),
    -- A link's payment is recorded after the link was sent.
    paid as (
      select distinct a.after ->> 'payment_link_id' as link_id
      from public.audit_logs a
      where a.action = 'subscription.payment_received' and a.created_at >= p_since
        and a.after ? 'payment_link_id'
    ),
    due as (
      select s.link_id, s.restaurant_id, s.sent_at
      from sent s
      where not exists (select 1 from paid p where p.link_id = s.link_id)
        and not exists (
          select 1 from public.razorpay_unrecorded_payments u
          where u.razorpay_payment_link_id = s.link_id)
      order by s.sent_at desc, s.link_id
      limit p_limit
    )
    select jsonb_agg(jsonb_build_object('id', d.link_id, 'restaurant_id', d.restaurant_id)
      order by d.sent_at desc, d.link_id)
    from due d
  ), '[]'::jsonb);
end;
$$;

-- Keeps what the daily check found ({razorpay_payment_id, kind, restaurant_id, amount_paise, paid_at
-- (unix seconds), and razorpay_subscription_id and razorpay_invoice_id, or
-- razorpay_payment_link_id}): one flag a payment not recorded, kept once; a payment recorded
-- meanwhile is never flagged (each takes the payment's lock first, in payment-id order). Then
-- flags whose payment has been recorded are resolved. Returns how many it flagged and how many are
-- open now.
create function public.razorpay_flag_unrecorded(p_found jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_found jsonb;
  v_id text;
  v_kind text;
  v_restaurant_id uuid;
  v_subscription_id text;
  v_invoice_id text;
  v_link_id text;
  v_amount bigint;
  v_paid_at timestamptz;
  v_count integer;
  v_flagged integer := 0;
begin
  if jsonb_typeof(p_found) is distinct from 'array' or jsonb_array_length(p_found) > 5000 then
    perform private.fail('INVALID_INPUT', 'found');
  end if;
  for v_found in
    select f from jsonb_array_elements(p_found) as f order by f ->> 'razorpay_payment_id'
  loop
    if jsonb_typeof(v_found) is distinct from 'object' then
      perform private.fail('INVALID_INPUT', 'found');
    end if;
    perform private.assert_keys(v_found, array[
      'razorpay_payment_id', 'kind', 'restaurant_id', 'razorpay_subscription_id',
      'razorpay_invoice_id', 'razorpay_payment_link_id', 'amount_paise', 'paid_at'
    ]);
    v_id := private.json_text(v_found, 'razorpay_payment_id');
    if v_id is null or v_id !~ '^pay_[A-Za-z0-9]{1,40}$' then
      perform private.fail('INVALID_INPUT', 'razorpay_payment_id');
    end if;
    v_kind := private.json_text(v_found, 'kind');
    if v_kind is null or v_kind not in ('autopay', 'payment_link') then
      perform private.fail('INVALID_INPUT', 'kind');
    end if;
    v_amount := private.json_int(v_found, 'amount_paise');
    if v_amount not between 1 and 100000000 then
      perform private.fail('INVALID_INPUT', 'amount_paise');
    end if;
    v_paid_at := private.json_unix(v_found, 'paid_at');
    v_restaurant_id := null;
    if coalesce(jsonb_typeof(v_found -> 'restaurant_id'), 'null') <> 'null' then
      v_restaurant_id := private.json_uuid(v_found, 'restaurant_id');
      select r.id into v_restaurant_id from public.restaurants r where r.id = v_restaurant_id;
    end if;
    v_subscription_id := private.json_text(v_found, 'razorpay_subscription_id');
    v_invoice_id := private.json_text(v_found, 'razorpay_invoice_id');
    v_link_id := private.json_text(v_found, 'razorpay_payment_link_id');

    -- One at a time with the payment's own recording (private.resolve_razorpay_unrecorded); the
    -- insert's check then sees a payment recorded while this waited.
    perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || v_id, 0));
    insert into public.razorpay_unrecorded_payments (
      razorpay_payment_id, restaurant_id, kind, razorpay_subscription_id, razorpay_invoice_id,
      razorpay_payment_link_id, amount_paise, paid_at
    )
    select v_id, v_restaurant_id, v_kind, v_subscription_id, v_invoice_id, v_link_id, v_amount,
      v_paid_at
    where not exists (
      select 1 from public.subscription_payments p where p.razorpay_payment_id = v_id)
    on conflict (razorpay_payment_id) do nothing;
    get diagnostics v_count = row_count;
    v_flagged := v_flagged + v_count;
  end loop;

  update public.razorpay_unrecorded_payments u
    set resolved_at = now()
    where u.resolved_at is null
      and exists (
        select 1 from public.subscription_payments p
        where p.razorpay_payment_id = u.razorpay_payment_id);

  return jsonb_build_object(
    'flagged', v_flagged,
    'open', (select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null)
  );
end;
$$;

-- ─── Record from Razorpay (money.record) ────────────────────────────────────
-- A Razorpay payment the webhook missed, as the team found it in Razorpay: the action reads the
-- payment, and its invoice and subscription or its payment link, and builds the event the webhook
-- would have brought ('subscription.charged' or 'payment_link.paid'), dated at the payment's own
-- time. It is recorded through public.razorpay_record_webhook under the event id
-- 'recovered:<payment id>', so the router, its staleness rules, the tax invoice and the refunds
-- waiting for the payment all apply as they would have, and a real event later finds the payment
-- recorded. Money Razorpay took before tax invoices began gets no MM invoice: the transaction
-- setting the issuing guard reads is set here around the call, and cleared after it. Refused, with
-- nothing kept so that it can be tried again: a payment recorded already (PAYMENT_ALREADY_RECORDED),
-- one Razorpay never captured (RAZORPAY_PAYMENT_NOT_CAPTURED, DETAIL its status; a payment refunded
-- since was captured), one that names no MenuMesh restaurant (RAZORPAY_PAYMENT_NOT_OURS), and any
-- other failure of the event (RAZORPAY_RECOVERY_FAILED, DETAIL its code). Billing details aren't
-- asked for: the money has come, and the invoice falls back as a webhook's does.
create function public.platform_record_razorpay_payment(p_payment_id text, p_event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_type text;
  v_payment jsonb;
  v_paid_at timestamptz;
  v_before boolean;
  v_event_id text;
  v_result text;
  v_error text;
  v_row public.subscription_payments;
  v_invoice public.tax_invoices;
  v_refunded bigint;
  v_out jsonb;
begin
  if p_payment_id is null or p_payment_id !~ '^pay_[A-Za-z0-9]{1,40}$' then
    perform private.fail('INVALID_INPUT', 'payment_id');
  end if;
  if jsonb_typeof(p_event) is distinct from 'object' then
    perform private.fail('INVALID_INPUT', 'event');
  end if;
  v_type := p_event ->> 'event';
  if v_type is null or v_type not in ('subscription.charged', 'payment_link.paid') then
    perform private.fail('INVALID_INPUT', 'event');
  end if;
  v_payment := p_event #> '{payload,payment,entity}';
  if jsonb_typeof(v_payment) is distinct from 'object'
     or (v_payment ->> 'id') is distinct from p_payment_id then
    perform private.fail('INVALID_INPUT', 'payment');
  end if;
  if (v_payment ->> 'status') is null or (v_payment ->> 'status') not in ('captured', 'refunded') then
    perform private.fail('RAZORPAY_PAYMENT_NOT_CAPTURED',
      coalesce(substring(v_payment ->> 'status' from '^[a-z_]{1,30}$'), ''));
  end if;
  if coalesce(private.json_text(v_payment, 'currency'), 'INR') <> 'INR' then
    perform private.fail('INVALID_INPUT', 'payment.currency');
  end if;
  -- The event is dated at the payment's own time.
  v_paid_at := private.json_unix(v_payment, 'created_at');
  if v_paid_at is null or (p_event -> 'created_at') is distinct from (v_payment -> 'created_at') then
    perform private.fail('INVALID_INPUT', 'payment.created_at');
  end if;

  if exists (select 1 from public.subscription_payments p where p.razorpay_payment_id = p_payment_id) then
    perform private.fail('PAYMENT_ALREADY_RECORDED');
  end if;

  v_before := v_paid_at < (select s.tax_invoices_from from public.platform_settings s where s.id = 1);
  v_event_id := 'recovered:' || p_payment_id;
  if v_before then
    perform set_config('tableorder.before_tax_invoices', 'on', true);
  end if;
  v_result := public.razorpay_record_webhook(v_event_id, p_event);
  if v_before then
    perform set_config('tableorder.before_tax_invoices', '', true);
  end if;

  if v_result = 'failed' then
    select e.processing_error into v_error
    from public.webhook_events e
    where e.provider = 'razorpay' and e.event_id = v_event_id;
    if split_part(v_error, ' ', 1) = 'RESTAURANT_NOT_FOUND' then
      perform private.fail('RAZORPAY_PAYMENT_NOT_OURS');
    end if;
    -- Only the error's code (and a field name), never a row it may quote.
    perform private.fail('RAZORPAY_RECOVERY_FAILED',
      coalesce(substring(v_error from '^[A-Z][A-Z0-9_]*(?: \([a-z0-9_.]{1,60}\))?'), 'error'));
  end if;
  select * into v_row from public.subscription_payments p where p.razorpay_payment_id = p_payment_id;
  if not found then
    perform private.fail('RAZORPAY_RECOVERY_FAILED', left(v_result, 60));
  end if;
  -- A payment this call didn't insert (created_at is the inserting transaction's start): the
  -- webhook recorded it while this waited on it.
  if v_row.created_at <> now() then
    perform private.fail('PAYMENT_ALREADY_RECORDED');
  end if;

  select * into v_invoice
  from public.tax_invoices i
  where i.payment_id = v_row.id and i.replaces_invoice_id is null;
  select coalesce(sum(r.amount_paise), 0)::bigint into v_refunded
  from public.subscription_refunds r
  where r.payment_id = v_row.id;
  v_out := jsonb_build_object(
    'result', v_result,
    'payment_id', v_row.id,
    'restaurant_id', v_row.restaurant_id,
    'amount_paise', v_row.amount_paise,
    'paid_at', v_row.paid_at,
    'before_tax_invoices', v_row.before_tax_invoices,
    -- Issued; none, for money taken before tax invoices began; or waiting for the retry.
    'invoice', case
      when v_invoice.id is not null then 'issued'
      when v_row.before_tax_invoices then 'none'
      else 'pending'
    end,
    'invoice_number', v_invoice.number,
    'refunded_paise', v_refunded
  );
  perform private.audit_platform(
    v_admin, v_row.restaurant_id, 'subscription.payment_recovered', 'subscription_payment', v_row.id,
    null,
    jsonb_build_object(
      'razorpay_payment_id', p_payment_id, 'event', v_type, 'result', v_result,
      'amount_paise', v_row.amount_paise, 'paid_at', v_row.paid_at,
      'before_tax_invoices', v_row.before_tax_invoices, 'invoice_number', v_invoice.number
    )
  );
  return v_out;
end;
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205100400_credit_notes_refunds.sql): two more counts, nothing
-- else changed. 'razorpay_unrecorded': payments the daily check found in Razorpay and nobody has
-- recorded yet; 'razorpay_paid_count_gaps': subscriptions whose events say Razorpay charged more
-- than is recorded, for an hour or more (the plan's issue 15).
create or replace function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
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
        and r.created_at < now() - interval '1 day'),
    'razorpay_unrecorded', (
      select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null),
    'razorpay_paid_count_gaps', (select count(*) from private.razorpay_paid_count_gaps()),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- The team records from Razorpay as itself; the nightly job's three run as the service role.
revoke execute on function private.resolve_razorpay_unrecorded() from public, anon, authenticated;
revoke execute on function private.razorpay_subscription_charges() from public, anon, authenticated;
revoke execute on function private.razorpay_recorded(text[], text[]) from public, anon, authenticated;
revoke execute on function private.razorpay_paid_count_gaps(timestamptz)
  from public, anon, authenticated;
revoke execute on function public.razorpay_check_subscriptions(jsonb)
  from public, anon, authenticated;
grant execute on function public.razorpay_check_subscriptions(jsonb) to service_role;
revoke execute on function public.razorpay_payment_links_to_check(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.razorpay_payment_links_to_check(timestamptz, integer) to service_role;
revoke execute on function public.razorpay_flag_unrecorded(jsonb) from public, anon, authenticated;
grant execute on function public.razorpay_flag_unrecorded(jsonb) to service_role;
revoke execute on function public.platform_record_razorpay_payment(text, jsonb) from public, anon;
grant execute on function public.platform_record_razorpay_payment(text, jsonb) to authenticated;
