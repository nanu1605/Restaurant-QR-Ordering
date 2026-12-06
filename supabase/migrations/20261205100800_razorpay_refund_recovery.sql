-- GST tax invoices, review fixes to Record from Razorpay and the daily Razorpay check
-- (docs/DECISIONS.md SA-110, SA-111):
-- - Record refund from Razorpay: a refund whose refund.processed event never came (Razorpay
--   gives up on a webhook after a day) is recorded through the webhook's own path, as that event,
--   with its credit note. Before, a refund of a Razorpay payment could be recorded no other way.
-- - The daily check also reads Razorpay's recent refunds, and flags each one of a payment
--   MenuMesh recorded that nobody has recorded, in razorpay_unrecorded_refunds.
-- - Flagging never waits on a payment's lock: a payment recorded already is skipped without one,
--   and one being recorded right now (its lock held) is skipped, so the daily run can't close a
--   cycle of waits with a charge and a refund being recorded at the same time.
-- - The team can dismiss, with a reason, what the checks show and nothing will ever fix: a flag
--   whose money was recorded another way (a Razorpay charge recorded by hand), a refund that
--   matches no MenuMesh payment, or a subscription's paid_count gap. A dismissed autopay flag
--   counts as recorded for its subscription's gap.
-- - Record from Razorpay refuses a payment link that names no MenuMesh restaurant as not
--   MenuMesh's, and its audit row, which a restaurant's managers read, no longer carries the
--   invoice number or the before-tax-invoices mark.

-- ─── Payment flags: dismissed with a reason ─────────────────────────────────
-- A dismissed flag is resolved, with who dismissed it and why; one resolved by its payment being
-- recorded has neither.
alter table public.razorpay_unrecorded_payments
  add column dismissed_by uuid,
  add column dismiss_reason text check (char_length(dismiss_reason) between 1 and 500),
  add constraint razorpay_unrecorded_payments_dismissed check (
    (dismiss_reason is null) = (dismissed_by is null)
    and (dismiss_reason is null or resolved_at is not null));

-- ─── Refunds the daily check found ──────────────────────────────────────────
-- A refund Razorpay processed of a payment MenuMesh recorded, that nobody has recorded: its
-- refund.processed event never came. One row a refund, kept once found; resolved_at is set when
-- the refund is recorded (private.resolve_razorpay_unrecorded_refund below), or when the team
-- dismisses it. The team's to see, with money.view.
create table public.razorpay_unrecorded_refunds (
  razorpay_refund_id text primary key check (razorpay_refund_id ~ '^rfnd_[A-Za-z0-9]{1,40}$'),
  razorpay_payment_id text not null check (razorpay_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$'),
  -- The refunded payment's restaurant.
  restaurant_id uuid not null references public.restaurants (id) on delete restrict,
  amount_paise bigint not null check (amount_paise between 1 and 100000000),
  -- When Razorpay made the refund.
  refunded_at timestamptz,
  found_at timestamptz not null default now(),
  resolved_at timestamptz,
  dismissed_by uuid,
  dismiss_reason text check (char_length(dismiss_reason) between 1 and 500),
  constraint razorpay_unrecorded_refunds_dismissed check (
    (dismiss_reason is null) = (dismissed_by is null)
    and (dismiss_reason is null or resolved_at is not null))
);

create index razorpay_unrecorded_refunds_restaurant_idx
  on public.razorpay_unrecorded_refunds (restaurant_id, found_at desc);

alter table public.razorpay_unrecorded_refunds enable row level security;
create policy "platform money read unrecorded razorpay refunds"
  on public.razorpay_unrecorded_refunds
  for select to authenticated using ((select public.platform_can('money.view')));
revoke all on public.razorpay_unrecorded_refunds from anon, authenticated, service_role;
grant select on public.razorpay_unrecorded_refunds to authenticated, service_role;

-- A Razorpay refund recorded, whichever way: its flag, if the daily check made one, is resolved.
-- The refund is recorded under its payment's lock (private.apply_razorpay_refund), which the
-- check takes before flagging, so neither misses the other. A failure here never undoes the
-- refund: the next daily check resolves flags whose refund is recorded.
create function private.resolve_razorpay_unrecorded_refund()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    update public.razorpay_unrecorded_refunds u
      set resolved_at = now()
      where u.razorpay_refund_id = new.razorpay_refund_id and u.resolved_at is null;
  exception when others then
    raise warning 'Unrecorded Razorpay refund % not resolved: %', new.razorpay_refund_id, sqlstate;
  end;
  return null;
end;
$$;

create trigger resolve_razorpay_unrecorded_refund
  after insert on public.subscription_refunds
  for each row when (new.razorpay_refund_id is not null)
  execute function private.resolve_razorpay_unrecorded_refund();

-- ─── What the team dismissed that isn't a flag ──────────────────────────────
-- unmatched_refund: a Razorpay refund that matches no MenuMesh payment and never will (one of
-- another product on the same account), no longer counted by Health. paid_count_gap: a
-- subscription whose paid_count runs ahead of the payments recorded for it for a reason the team
-- knows (a charge recorded by hand, say); accepted_gap charges of it count as recorded, so a
-- charge missed later still shows. Written only by public.platform_dismiss_razorpay_finding.
create table public.razorpay_dismissals (
  kind text not null check (kind in ('unmatched_refund', 'paid_count_gap')),
  razorpay_id text not null,
  accepted_gap integer check (accepted_gap between 1 and 999999),
  reason text not null check (char_length(reason) between 1 and 500),
  dismissed_by uuid not null,
  dismissed_at timestamptz not null default now(),
  primary key (kind, razorpay_id),
  constraint razorpay_dismissals_kind check (
    case kind
      when 'unmatched_refund' then razorpay_id ~ '^rfnd_[A-Za-z0-9]{1,40}$' and accepted_gap is null
      else razorpay_id ~ '^sub_[A-Za-z0-9]{1,40}$' and accepted_gap is not null
    end)
);

alter table public.razorpay_dismissals enable row level security;
create policy "platform money read razorpay dismissals" on public.razorpay_dismissals
  for select to authenticated using ((select public.platform_can('money.view')));
revoke all on public.razorpay_dismissals from anon, authenticated, service_role;
grant select on public.razorpay_dismissals to authenticated, service_role;

-- ─── What is recorded for each Razorpay subscription ────────────────────────
-- private.razorpay_recorded (20261205100500_razorpay_recovery.sql): a subscription's payments
-- recorded now also count the autopay flags the team dismissed (money recorded another way) and
-- the gap it accepted, so neither the paid_count check nor the daily check shows them again. The
-- rest is unchanged.
create or replace function private.razorpay_recorded(p_ids text[], p_noted text[])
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
    ((select count(*) from (
        select p.razorpay_payment_id
        from charges c
        join public.subscription_payments p on p.id = c.payment_id
        where c.razorpay_subscription_id = g.id
        union
        select u.razorpay_payment_id
        from public.razorpay_unrecorded_payments u
        where u.razorpay_subscription_id = g.id and u.dismiss_reason is not null
      ) as accounted)
      + coalesce((
        select d.accepted_gap from public.razorpay_dismissals d
        where d.kind = 'paid_count_gap' and d.razorpay_id = g.id), 0))::integer
  from given g;
$$;


-- ─── The daily check (service role only) ────────────────────────────────────
-- public.razorpay_flag_unrecorded (20261205100500_razorpay_recovery.sql): a payment recorded
-- already is skipped before any lock, and a payment whose lock is held (being recorded right now)
-- is skipped too, never waited for. The rest is unchanged.
create or replace function public.razorpay_flag_unrecorded(p_found jsonb)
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

    -- Recorded already: nothing to flag, and no lock taken.
    if exists (select 1 from public.subscription_payments p where p.razorpay_payment_id = v_id) then
      continue;
    end if;
    -- One at a time with the payment's own recording (private.resolve_razorpay_unrecorded), but
    -- never waiting for it, so the run can't close a cycle of waits with a charge and a refund:
    -- a payment being recorded right now holds the lock and is skipped (the next run looks again).
    if not pg_try_advisory_xact_lock(hashtextextended('razorpay_payment:' || v_id, 0)) then
      continue;
    end if;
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


-- Keeps the refunds the daily check found ({razorpay_refund_id, razorpay_payment_id,
-- amount_paise, refunded_at (unix seconds)}, each processed by Razorpay): one flag a refund of a
-- payment MenuMesh recorded that nobody has recorded, kept once. A refund of a payment not
-- recorded isn't flagged (not MenuMesh's, or its payment is flagged or recorded first, and then
-- its refund next). Like the payments' flags, a refund recorded already is skipped before any
-- lock, and one whose payment's lock is held is skipped, never waited for. Then flags whose
-- refund has been recorded are resolved. Returns how many it flagged and how many are open.
create function public.razorpay_flag_unrecorded_refunds(p_found jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_found jsonb;
  v_id text;
  v_payment_ref text;
  v_amount bigint;
  v_refunded_at timestamptz;
  v_restaurant_id uuid;
  v_count integer;
  v_flagged integer := 0;
begin
  if jsonb_typeof(p_found) is distinct from 'array' or jsonb_array_length(p_found) > 5000 then
    perform private.fail('INVALID_INPUT', 'found');
  end if;
  for v_found in
    select f from jsonb_array_elements(p_found) as f order by f ->> 'razorpay_refund_id'
  loop
    if jsonb_typeof(v_found) is distinct from 'object' then
      perform private.fail('INVALID_INPUT', 'found');
    end if;
    perform private.assert_keys(v_found, array[
      'razorpay_refund_id', 'razorpay_payment_id', 'amount_paise', 'refunded_at'
    ]);
    v_id := private.json_text(v_found, 'razorpay_refund_id');
    if v_id is null or v_id !~ '^rfnd_[A-Za-z0-9]{1,40}$' then
      perform private.fail('INVALID_INPUT', 'razorpay_refund_id');
    end if;
    v_payment_ref := private.json_text(v_found, 'razorpay_payment_id');
    if v_payment_ref is null or v_payment_ref !~ '^pay_[A-Za-z0-9]{1,40}$' then
      perform private.fail('INVALID_INPUT', 'razorpay_payment_id');
    end if;
    v_amount := private.json_int(v_found, 'amount_paise');
    if v_amount not between 1 and 100000000 then
      perform private.fail('INVALID_INPUT', 'amount_paise');
    end if;
    v_refunded_at := private.json_unix(v_found, 'refunded_at');

    -- Recorded already, or of a payment not recorded: nothing to flag, and no lock taken.
    if exists (select 1 from public.subscription_refunds r where r.razorpay_refund_id = v_id) then
      continue;
    end if;
    v_restaurant_id := null;
    select p.restaurant_id into v_restaurant_id
    from public.subscription_payments p where p.razorpay_payment_id = v_payment_ref;
    if v_restaurant_id is null then
      continue;
    end if;
    -- The lock private.apply_razorpay_refund records a refund of this payment under, never
    -- waited for.
    if not pg_try_advisory_xact_lock(hashtextextended('razorpay_payment:' || v_payment_ref, 0)) then
      continue;
    end if;
    insert into public.razorpay_unrecorded_refunds (
      razorpay_refund_id, razorpay_payment_id, restaurant_id, amount_paise, refunded_at
    )
    select v_id, v_payment_ref, v_restaurant_id, v_amount, v_refunded_at
    where not exists (
      select 1 from public.subscription_refunds r where r.razorpay_refund_id = v_id)
    on conflict (razorpay_refund_id) do nothing;
    get diagnostics v_count = row_count;
    v_flagged := v_flagged + v_count;
  end loop;

  update public.razorpay_unrecorded_refunds u
    set resolved_at = now()
    where u.resolved_at is null
      and exists (
        select 1 from public.subscription_refunds r
        where r.razorpay_refund_id = u.razorpay_refund_id);

  return jsonb_build_object(
    'flagged', v_flagged,
    'open', (select count(*) from public.razorpay_unrecorded_refunds u where u.resolved_at is null)
  );
end;
$$;

-- ─── Record from Razorpay (money.record) ────────────────────────────────────
-- public.platform_record_razorpay_payment (20261205100500_razorpay_recovery.sql): a payment
-- link's event whose notes don't name a restaurant and what it is for isn't MenuMesh's
-- (RAZORPAY_PAYMENT_NOT_OURS, not a failure of the event); and the audit row, which the
-- restaurant's managers read, keeps the payment's facts only, not its invoice number or whether
-- it got one (the result still says both to the team). The rest is unchanged.
create or replace function public.platform_record_razorpay_payment(p_payment_id text, p_event jsonb)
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
  -- A link MenuMesh sent names its restaurant and what it is for; one made in the Dashboard, or
  -- by another product on the account, isn't MenuMesh's.
  if v_type = 'payment_link.paid' and (
       coalesce(p_event #>> '{payload,payment_link,entity,notes,restaurant_id}', '')
         !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or coalesce(p_event #>> '{payload,payment_link,entity,notes,purpose}', '')
         not in ('subscription', 'setup_fee')) then
    perform private.fail('RAZORPAY_PAYMENT_NOT_OURS');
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
      'amount_paise', v_row.amount_paise, 'paid_at', v_row.paid_at
    )
  );
  return v_out;
end;
$$;


-- Record refund from Razorpay: a refund the webhook missed, as the team found it in Razorpay. The
-- action reads the refund and its payment and builds the refund.processed event Razorpay would
-- have sent, dated at the refund's own time; it is recorded through public.razorpay_record_webhook
-- under the event id 'recovered:<refund id>', so the refund is matched to its payment and its
-- credit note issued (or held: no MM invoice, fully credited, past the time limit) as the
-- webhook's would have been. Refused, with nothing kept so that it can be tried again: a refund
-- Razorpay hasn't processed (RAZORPAY_REFUND_NOT_PROCESSED, DETAIL its status), one recorded
-- already (REFUND_ALREADY_RECORDED; also when Razorpay's own event recorded it while this
-- waited), one of a payment MenuMesh hasn't recorded (REFUND_PAYMENT_NOT_RECORDED, DETAIL the
-- payment's id: record the payment first), and any other failure of the event
-- (RAZORPAY_RECOVERY_FAILED, DETAIL its code).
create function public.platform_record_razorpay_refund(p_refund_id text, p_event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_refund jsonb;
  v_payment_ref text;
  v_event_id text;
  v_result text;
  v_error text;
  v_row public.subscription_refunds;
  v_out jsonb;
begin
  if p_refund_id is null or p_refund_id !~ '^rfnd_[A-Za-z0-9]{1,40}$' then
    perform private.fail('INVALID_INPUT', 'refund_id');
  end if;
  if jsonb_typeof(p_event) is distinct from 'object'
     or (p_event ->> 'event') is distinct from 'refund.processed' then
    perform private.fail('INVALID_INPUT', 'event');
  end if;
  v_refund := p_event #> '{payload,refund,entity}';
  if jsonb_typeof(v_refund) is distinct from 'object'
     or (v_refund ->> 'id') is distinct from p_refund_id then
    perform private.fail('INVALID_INPUT', 'refund');
  end if;
  if (v_refund ->> 'status') is distinct from 'processed' then
    perform private.fail('RAZORPAY_REFUND_NOT_PROCESSED',
      coalesce(substring(v_refund ->> 'status' from '^[a-z_]{1,30}$'), ''));
  end if;
  if coalesce(private.json_text(v_refund, 'currency'), 'INR') <> 'INR' then
    perform private.fail('INVALID_INPUT', 'refund.currency');
  end if;
  -- The event is dated at the refund's own time.
  if private.json_unix(v_refund, 'created_at') is null
     or (p_event -> 'created_at') is distinct from (v_refund -> 'created_at') then
    perform private.fail('INVALID_INPUT', 'refund.created_at');
  end if;
  v_payment_ref := private.json_text(v_refund, 'payment_id');
  if v_payment_ref is null or v_payment_ref !~ '^pay_[A-Za-z0-9]{1,40}$' then
    perform private.fail('INVALID_INPUT', 'refund.payment_id');
  end if;

  if exists (select 1 from public.subscription_refunds r where r.razorpay_refund_id = p_refund_id) then
    perform private.fail('REFUND_ALREADY_RECORDED');
  end if;
  if not exists (
    select 1 from public.subscription_payments p where p.razorpay_payment_id = v_payment_ref
  ) then
    perform private.fail('REFUND_PAYMENT_NOT_RECORDED', v_payment_ref);
  end if;

  v_event_id := 'recovered:' || p_refund_id;
  v_result := public.razorpay_record_webhook(v_event_id, p_event);
  if v_result = 'failed' then
    select e.processing_error into v_error
    from public.webhook_events e
    where e.provider = 'razorpay' and e.event_id = v_event_id;
    -- Only the error's code (and a field name or an amount), never a row it may quote.
    perform private.fail('RAZORPAY_RECOVERY_FAILED',
      coalesce(substring(v_error from '^[A-Z][A-Z0-9_]*(?: \([a-z0-9_.]{1,60}\))?'), 'error'));
  end if;
  -- Recorded while this waited: Razorpay's own event, or another recovery of it.
  if v_result in ('duplicate', 'duplicate_refund') then
    perform private.fail('REFUND_ALREADY_RECORDED');
  end if;
  select * into v_row from public.subscription_refunds r where r.razorpay_refund_id = p_refund_id;
  if v_result is distinct from 'applied' or v_row.payment_id is null then
    perform private.fail('RAZORPAY_RECOVERY_FAILED', left(coalesce(v_result, 'error'), 60));
  end if;

  -- Its credit note: issued, waiting, or held on purpose (private.refund_result).
  v_out := private.refund_result(v_row.id) || jsonb_build_object(
    'result', v_result,
    'payment_id', v_row.payment_id,
    'restaurant_id', v_row.restaurant_id,
    'amount_paise', v_row.amount_paise,
    'refunded_at', v_row.refunded_at
  );
  perform private.audit_platform(
    v_admin, v_row.restaurant_id, 'subscription.refund_recovered', 'subscription_refund', v_row.id,
    null,
    jsonb_build_object(
      'razorpay_refund_id', p_refund_id, 'razorpay_payment_id', v_payment_ref,
      'amount_paise', v_row.amount_paise, 'refunded_at', v_row.refunded_at,
      'credit_note', v_out ->> 'credit_note', 'credit_note_number', v_out ->> 'credit_note_number'
    )
  );
  return v_out;
end;
$$;

-- ─── Dismissing what nothing will fix (money.record) ────────────────────────
-- One of what the checks show, dismissed with a reason ('reason', required), audited:
-- 'unrecorded_payment' (a payment flag, by its pay_ id) and 'unrecorded_refund' (a refund flag,
-- by its rfnd_ id) are resolved as dismissed; 'unmatched_refund' (a Razorpay refund matching no
-- payment, by its rfnd_ id) is no longer counted; 'paid_count_gap' (a subscription Health shows,
-- by its sub_ id) has the charges it runs ahead by accepted, so only a charge missed after this
-- shows. NOT_FOUND (DETAIL 'finding') when there is nothing open of that kind to dismiss. A
-- dismissed autopay flag counts as recorded for its subscription's gap. The audit row is the
-- team's only (entity 'razorpay_check', which a restaurant's members don't read).
create function public.platform_dismiss_razorpay_finding(p_kind text, p_id text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_reason text := private.tidy_text(p_reason);
  v_restaurant_id uuid;
  v_after jsonb;
  v_refund public.subscription_refunds;
  v_gap record;
  v_count integer;
begin
  if p_kind is null or p_kind not in (
    'unrecorded_payment', 'unrecorded_refund', 'unmatched_refund', 'paid_count_gap'
  ) then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  if p_id is null or p_id !~ (case p_kind
    when 'unrecorded_payment' then '^pay_[A-Za-z0-9]{1,40}$'
    when 'paid_count_gap' then '^sub_[A-Za-z0-9]{1,40}$'
    else '^rfnd_[A-Za-z0-9]{1,40}$'
  end) then
    perform private.fail('INVALID_INPUT', 'id');
  end if;
  if v_reason is null then
    perform private.fail('REASON_REQUIRED');
  end if;
  if length(v_reason) > 500 then
    perform private.fail('INVALID_INPUT', 'reason');
  end if;
  -- One dismissal of a finding at a time: a second waits, then finds nothing open.
  perform pg_advisory_xact_lock(hashtextextended('razorpay_dismissal:' || p_kind || ':' || p_id, 0));

  case p_kind
    when 'unrecorded_payment' then
      update public.razorpay_unrecorded_payments u
        set resolved_at = now(), dismissed_by = v_admin.user_id, dismiss_reason = v_reason
        where u.razorpay_payment_id = p_id and u.resolved_at is null
        returning u.restaurant_id, jsonb_build_object(
          'flag', u.kind, 'amount_paise', u.amount_paise,
          'razorpay_subscription_id', u.razorpay_subscription_id,
          'razorpay_payment_link_id', u.razorpay_payment_link_id)
        into v_restaurant_id, v_after;
      if not found then
        perform private.fail('NOT_FOUND', 'finding');
      end if;
    when 'unrecorded_refund' then
      update public.razorpay_unrecorded_refunds u
        set resolved_at = now(), dismissed_by = v_admin.user_id, dismiss_reason = v_reason
        where u.razorpay_refund_id = p_id and u.resolved_at is null
        returning u.restaurant_id, jsonb_build_object(
          'amount_paise', u.amount_paise, 'razorpay_payment_id', u.razorpay_payment_id)
        into v_restaurant_id, v_after;
      if not found then
        perform private.fail('NOT_FOUND', 'finding');
      end if;
    when 'unmatched_refund' then
      select * into v_refund
      from public.subscription_refunds r
      where r.razorpay_refund_id = p_id and r.payment_id is null;
      if not found then
        perform private.fail('NOT_FOUND', 'finding');
      end if;
      insert into public.razorpay_dismissals (kind, razorpay_id, reason, dismissed_by)
      values ('unmatched_refund', p_id, v_reason, v_admin.user_id)
      on conflict (kind, razorpay_id) do nothing;
      get diagnostics v_count = row_count;
      if v_count = 0 then
        perform private.fail('NOT_FOUND', 'finding');
      end if;
      v_after := jsonb_build_object(
        'amount_paise', v_refund.amount_paise, 'razorpay_payment_id', v_refund.razorpay_payment_id);
    else
      select g.* into v_gap
      from private.razorpay_paid_count_gaps() as g
      where g.razorpay_subscription_id = p_id;
      if not found then
        perform private.fail('NOT_FOUND', 'finding');
      end if;
      insert into public.razorpay_dismissals as d (kind, razorpay_id, accepted_gap, reason, dismissed_by)
      values ('paid_count_gap', p_id, v_gap.paid_count - v_gap.recorded, v_reason, v_admin.user_id)
      on conflict (kind, razorpay_id) do update
        set accepted_gap = d.accepted_gap + excluded.accepted_gap, reason = excluded.reason,
          dismissed_by = excluded.dismissed_by, dismissed_at = now();
      v_restaurant_id := v_gap.restaurant_id;
      v_after := jsonb_build_object(
        'paid_count', v_gap.paid_count, 'recorded', v_gap.recorded,
        'accepted_gap', (select d.accepted_gap from public.razorpay_dismissals d
          where d.kind = 'paid_count_gap' and d.razorpay_id = p_id));
  end case;

  perform private.audit_platform(
    v_admin, v_restaurant_id, 'razorpay_check.dismissed', 'razorpay_check', null, null,
    jsonb_build_object('kind', p_kind, 'razorpay_id', p_id) || v_after, v_reason
  );
  return jsonb_build_object('kind', p_kind, 'id', p_id, 'dismissed', true);
end;
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205100500_razorpay_recovery.sql): 'razorpay_unrecorded_refunds'
-- counts the refund flags open; an unmatched refund the team dismissed is no longer counted. The
-- rest is unchanged.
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
        and r.created_at < now() - interval '1 day'
        and not exists (
          select 1 from public.razorpay_dismissals d
          where d.kind = 'unmatched_refund' and d.razorpay_id = r.razorpay_refund_id)),
    'razorpay_unrecorded', (
      select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null),
    'razorpay_paid_count_gaps', (select count(*) from private.razorpay_paid_count_gaps()),
    'razorpay_unrecorded_refunds', (
      select count(*) from public.razorpay_unrecorded_refunds u where u.resolved_at is null),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;


-- ─── Audit: the checks' dismissals are the team's ───────────────────────────
-- The audit-log read policy (20261205100400_credit_notes_refunds.sql): rows about the Razorpay
-- checks (entity 'razorpay_check') stay out of the restaurant's log, as notes and deals do. The
-- rest is unchanged.
alter policy "managers and platform admins read audit logs" on public.audit_logs
  using (
    (restaurant_id in (select private.my_restaurant_ids('{owner,manager}'::public.member_role[]))
      and coalesce(entity_type, '') <> all (
        array['restaurant_note', 'restaurant_tags', 'account_manager', 'subscription_deal',
          'restaurant_override', 'standee', 'razorpay_check'])
      and (coalesce(entity_type, '') <> all (
          array['restaurant_billing_details', 'subscription_refund', 'tax_invoice'])
        or restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))))
    or (select public.platform_can('audit.view'))
  );

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function private.resolve_razorpay_unrecorded_refund()
  from public, anon, authenticated;
revoke execute on function public.razorpay_flag_unrecorded_refunds(jsonb)
  from public, anon, authenticated;
grant execute on function public.razorpay_flag_unrecorded_refunds(jsonb) to service_role;
revoke execute on function public.platform_record_razorpay_refund(text, jsonb) from public, anon;
grant execute on function public.platform_record_razorpay_refund(text, jsonb) to authenticated;
revoke execute on function public.platform_dismiss_razorpay_finding(text, text, text)
  from public, anon;
grant execute on function public.platform_dismiss_razorpay_finding(text, text, text)
  to authenticated;
