-- GST tax invoices, review fix to Record from Razorpay (docs/DECISIONS.md SA-111): an autopay
-- charge is stamped with the plan it was made on. A payment's plan (private.stamp_payment_plan)
-- came from the restaurant's subscription row as it is now, which is right for the autopay
-- running now; but a charge of one it has since left (a restaurant moved from Growth to Pro, and
-- the old autopay's last charge comes late, or the team records it from Razorpay, which knows no
-- time limit) took the new plan, and its tax invoice named it, and a reissue named it again. The
-- router now hands the charge's own autopay and plan (from the notes MenuMesh wrote at checkout,
-- else its Razorpay plan) to the stamp through a transaction setting, set and cleared around the
-- one call, as tableorder.before_tax_invoices is; the stamp uses them only for an autopay that
-- isn't the restaurant's now, and then attaches none of the current autopay's deal. A charge of
-- the current autopay is stamped as before.

-- The plan and cycle an autopay charge was made on, from its subscription as the event carries
-- it: those MenuMesh wrote in its notes at checkout, else those of the Razorpay plan it runs on (a
-- plan's monthly or yearly one, or a deal's, which is always on its plan and cycle). Null where
-- neither names one.
create function private.razorpay_charged_plan(p_subscription jsonb)
returns table (plan_id uuid, billing_cycle public.billing_cycle)
language sql
stable
set search_path = ''
as $$
  with noted as (
    select
      (select p.id from public.plans p where p.code = p_subscription #>> '{notes,plan_code}')
        as plan_id,
      case when p_subscription #>> '{notes,billing_cycle}' in ('monthly', 'yearly')
        then (p_subscription #>> '{notes,billing_cycle}')::public.billing_cycle end as billing_cycle
  ),
  on_razorpay as (
    select m.plan_id, m.billing_cycle
    from (
      select p.id as plan_id, 'monthly'::public.billing_cycle as billing_cycle, 1 as rank
      from public.plans p where p.razorpay_plan_id_monthly = p_subscription ->> 'plan_id'
      union all
      select p.id, 'yearly'::public.billing_cycle, 1
      from public.plans p where p.razorpay_plan_id_yearly = p_subscription ->> 'plan_id'
      union all
      select d.plan_id, d.billing_cycle, 2
      from public.subscription_deals d where d.razorpay_plan_id = p_subscription ->> 'plan_id'
    ) as m
    order by m.rank
    limit 1
  )
  select coalesce(n.plan_id, r.plan_id), coalesce(n.billing_cycle, r.billing_cycle)
  from noted n
  left join on_razorpay r on true;
$$;

-- private.apply_razorpay_event (20261205100400_credit_notes_refunds.sql): a charge's autopay
-- and plan are set for the stamp around its apply call. The rest is unchanged.
CREATE OR REPLACE FUNCTION private.apply_razorpay_event(p_payload jsonb, p_event_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_type text := p_payload ->> 'event';
  v_entity jsonb;
  v_restaurant_id uuid;
  v_note text;
  v_result text;
  v_payment jsonb;
  v_subscription_id text;
  v_invoice_id text;
  v_order_id text;
  v_method text;
  v_paid_at timestamptz;
begin
  if v_type in (
    'subscription.authenticated', 'subscription.activated', 'subscription.charged',
    'subscription.completed', 'subscription.updated', 'subscription.pending',
    'subscription.halted', 'subscription.cancelled', 'subscription.paused',
    'subscription.resumed'
  ) then
    v_entity := p_payload #> '{payload,subscription,entity}';
    if jsonb_typeof(v_entity) is distinct from 'object' then
      perform private.fail('INVALID_INPUT', 'payload.subscription');
    end if;
    select s.restaurant_id into v_restaurant_id
    from public.restaurant_subscriptions s
    where s.razorpay_subscription_id = v_entity ->> 'id';
    if v_restaurant_id is null then
      v_note := v_entity #>> '{notes,restaurant_id}';
      if v_note ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        select r.id into v_restaurant_id from public.restaurants r where r.id = v_note::uuid;
      end if;
    end if;
    if v_restaurant_id is null then
      perform private.fail('RESTAURANT_NOT_FOUND');
    end if;
    -- Only a charge pays for a period; the authentication payment is refunded.
    v_payment := case when v_type = 'subscription.charged' then p_payload #> '{payload,payment,entity}' end;
    -- The autopay a charge was made on, and its plan, for the payment's stamp while it is
    -- recorded (private.stamp_payment_plan); cleared right after.
    if v_type = 'subscription.charged' then
      perform set_config('tableorder.razorpay_charge', jsonb_build_object(
          'subscription_id', v_entity ->> 'id', 'plan_id', c.plan_id, 'billing_cycle', c.billing_cycle
        )::text, true)
      from private.razorpay_charged_plan(v_entity) as c;
    end if;
    v_result := private.apply_razorpay_subscription(v_restaurant_id, v_entity, v_payment, p_event_at);
    if v_type = 'subscription.charged' then
      perform set_config('tableorder.razorpay_charge', '', true);
    end if;
  elsif v_type = 'payment_link.paid' then
    v_payment := p_payload #> '{payload,payment,entity}';
    v_result := private.apply_razorpay_payment_link(
      p_payload #> '{payload,payment_link,entity}',
      v_payment,
      p_event_at
    );
  elsif v_type = 'refund.processed' then
    return private.apply_razorpay_refund(
      p_payload #> '{payload,refund,entity}', p_payload #> '{payload,payment,entity}', p_event_at
    );
  elsif v_type = 'refund.failed' then
    perform private.note_razorpay_refund_failed(
      p_payload #> '{payload,refund,entity}', p_payload #> '{payload,payment,entity}'
    );
    return 'ignored';
  else
    return 'ignored';
  end if;
  if v_payment ->> 'id' is null then
    return v_result;
  end if;

  v_subscription_id := case
    when v_type = 'subscription.charged' and (v_entity ->> 'id') ~ '^sub_[A-Za-z0-9]{1,40}$'
      then v_entity ->> 'id'
  end;
  v_invoice_id := case
    when (v_payment ->> 'invoice_id') ~ '^inv_[A-Za-z0-9]{1,40}$' then v_payment ->> 'invoice_id'
  end;
  v_order_id := case
    when (v_payment ->> 'order_id') ~ '^order_[A-Za-z0-9]{1,40}$' then v_payment ->> 'order_id'
  end;
  v_method := case when (v_payment ->> 'method') ~ '^[a-z_]{1,30}$' then v_payment ->> 'method' end;
  v_paid_at := coalesce(
    case
      when jsonb_typeof(v_payment -> 'created_at') = 'number'
        and (v_payment ->> 'created_at') ~ '^[0-9]{1,12}$'
        then to_timestamp((v_payment ->> 'created_at')::bigint)
    end,
    p_event_at,
    now()
  );
  update public.subscription_payments p
    set razorpay_subscription_id = coalesce(p.razorpay_subscription_id, v_subscription_id),
        razorpay_invoice_id = coalesce(p.razorpay_invoice_id, v_invoice_id),
        razorpay_order_id = coalesce(p.razorpay_order_id, v_order_id),
        method = coalesce(p.method, v_method),
        paid_at = coalesce(p.paid_at, v_paid_at)
    where p.razorpay_payment_id = v_payment ->> 'id'
      and (p.paid_at is null
        or (p.razorpay_subscription_id is null and v_subscription_id is not null)
        or (p.razorpay_invoice_id is null and v_invoice_id is not null)
        or (p.razorpay_order_id is null and v_order_id is not null)
        or (p.method is null and v_method is not null));
  return v_result;
end;
$function$;


-- private.stamp_payment_plan (20261028100000_offers.sql): a charge of an autopay that isn't the
-- restaurant's now takes the plan (and, without a period, the cycle) the router handed over, and
-- no deal. The rest is unchanged.
CREATE OR REPLACE FUNCTION private.stamp_payment_plan()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_sub public.restaurant_subscriptions;
  v_deal public.subscription_deals;
  v_count int;
  v_charge jsonb := nullif(current_setting('tableorder.razorpay_charge', true), '')::jsonb;
  v_other boolean := false;
begin
  if new.purpose <> 'subscription' or new.plan_id is not null then
    return new;
  end if;
  select * into v_sub
  from public.restaurant_subscriptions s
  where s.restaurant_id = new.restaurant_id;
  if not found then
    return new;
  end if;
  if new.source = 'razorpay' then
    new.plan_id := coalesce(v_sub.next_plan_id, v_sub.plan_id);
    -- A charge of an autopay that isn't the restaurant's now (its event came late, or the team
    -- recorded it from Razorpay): the plan it was made on, where its event names one, and no
    -- deal, as the current autopay's isn't its.
    if v_charge is not null
       and (v_charge ->> 'subscription_id') is distinct from v_sub.razorpay_subscription_id then
      v_other := true;
      new.plan_id := coalesce((v_charge ->> 'plan_id')::uuid, new.plan_id);
    end if;
  else
    new.plan_id := v_sub.plan_id;
  end if;
  new.billing_cycle := coalesce(
    new.billing_cycle,
    case
      when new.period_end - new.period_start >= interval '360 days' then 'yearly'
      when new.period_end > new.period_start then 'monthly'
    end::public.billing_cycle,
    case when v_other then (v_charge ->> 'billing_cycle')::public.billing_cycle end,
    case when new.source = 'razorpay' then v_sub.next_billing_cycle end,
    v_sub.billing_cycle
  );
  if new.list_price_paise is null and not v_other then
    select * into v_deal from public.subscription_deals d
    where d.id = case when new.source = 'razorpay' and v_sub.next_plan_id is not null
      then v_sub.next_deal_id else v_sub.deal_id end
      and d.ended_at is null;
    if v_deal.plan_id = new.plan_id and v_deal.billing_cycle = new.billing_cycle then
      -- A payment for several months (or years) is that many charges.
      v_count := coalesce(greatest(1, round(
        extract(epoch from new.period_end - new.period_start) / 86400
          / case when v_deal.billing_cycle = 'yearly' then 365.25 else 30.44 end
      ))::int, 1);
      new.deal_id := v_deal.id;
      new.list_price_paise := v_deal.list_price_paise * v_count;
      new.discount_paise := (v_deal.list_price_paise - v_deal.price_paise)
        * least(v_count, greatest(0, coalesce(private.deal_charges_left(v_deal), v_count)));
    end if;
  end if;
  return new;
end;
$function$;


revoke execute on function private.razorpay_charged_plan(jsonb) from public, anon, authenticated;
