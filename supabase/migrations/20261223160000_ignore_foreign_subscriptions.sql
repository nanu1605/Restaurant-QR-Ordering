-- Subscriptions that aren't MenuMesh's (docs/DECISIONS.md SA-120). The company's Razorpay account
-- takes payments for another of its products too, and that product sells subscriptions now. Their
-- subscription.* events reach MenuMesh's webhook and were stored as failed (RESTAURANT_NOT_FOUND),
-- on Home's Needs attention with only a snooze to hide them, where a real failure could go unseen.
-- Every subscription MenuMesh makes names its restaurant in notes.restaurant_id
-- (src/features/subscriptions/actions.ts). An event whose subscription MenuMesh doesn't know by its
-- id and that has no such note is now ignored, as a payment link without it is (SA-114): the event
-- is marked processed and nothing is recorded. With the note, or with an id MenuMesh knows, nothing
-- changes: a charge that comes before its checkout is saved is still recorded, and one that names no
-- restaurant of ours still fails where it can be seen. A foreign event stored as failed before this
-- release is run again with Reprocess on /super → Webhooks. No data changes here.

-- private.apply_razorpay_event (20261211100000_ignore_foreign_payment_links.sql): a subscription that
-- is neither known nor names a restaurant returns 'ignored'. The rest is unchanged.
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
  v_details jsonb;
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
    -- Every subscription MenuMesh makes names its restaurant (notes.restaurant_id). One it doesn't
    -- know and that has no such note is another product's on the account: ignored, as a link
    -- without the note is below.
    if v_restaurant_id is null and v_entity #> '{notes,restaurant_id}' is null then
      return 'ignored';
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
    -- The payment's particulars, for its row as it is inserted (private.fill_razorpay_payment).
    v_details := private.razorpay_payment_details(v_type, v_entity, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', coalesce(v_details::text, ''), true);
    v_result := private.apply_razorpay_subscription(v_restaurant_id, v_entity, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', '', true);
    if v_type = 'subscription.charged' then
      perform set_config('tableorder.razorpay_charge', '', true);
    end if;
  elsif v_type = 'payment_link.paid' then
    -- A link MenuMesh sends names its restaurant (notes.restaurant_id). One without that note, made
    -- in the Dashboard or by another product on the account, isn't MenuMesh's: ignored, as the
    -- events MenuMesh doesn't use are. A link with the note is checked as strictly as before.
    if jsonb_typeof(p_payload #> '{payload,payment_link,entity}') = 'object'
       and p_payload #> '{payload,payment_link,entity,notes,restaurant_id}' is null then
      return 'ignored';
    end if;
    v_payment := p_payload #> '{payload,payment,entity}';
    v_details := private.razorpay_payment_details(v_type, null, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', coalesce(v_details::text, ''), true);
    v_result := private.apply_razorpay_payment_link(
      p_payload #> '{payload,payment_link,entity}',
      v_payment,
      p_event_at
    );
    perform set_config('tableorder.razorpay_payment', '', true);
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
  if v_details is null then
    return v_result;
  end if;

  -- A payment recorded already (the same payment in another event) takes what it lacked.
  update public.subscription_payments p
    set razorpay_subscription_id = coalesce(p.razorpay_subscription_id, v_details ->> 'subscription_id'),
        razorpay_invoice_id = coalesce(p.razorpay_invoice_id, v_details ->> 'invoice_id'),
        razorpay_order_id = coalesce(p.razorpay_order_id, v_details ->> 'order_id'),
        method = coalesce(p.method, v_details ->> 'method'),
        paid_at = coalesce(p.paid_at, (v_details ->> 'paid_at')::timestamptz)
    where p.razorpay_payment_id = v_details ->> 'id'
      and (p.paid_at is null
        or (p.razorpay_subscription_id is null and v_details ->> 'subscription_id' is not null)
        or (p.razorpay_invoice_id is null and v_details ->> 'invoice_id' is not null)
        or (p.razorpay_order_id is null and v_details ->> 'order_id' is not null)
        or (p.method is null and v_details ->> 'method' is not null));
  return v_result;
end;
$function$;

-- platform_record_razorpay_payment (20261205100800_razorpay_refund_recovery.sql): such a charge,
-- looked up by its id, is still refused as not MenuMesh's, now that its event is ignored instead of failing. The
-- rest is unchanged.
CREATE OR REPLACE FUNCTION public.platform_record_razorpay_payment(p_payment_id text, p_event jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

  -- A charge on a subscription that names no restaurant.
  if v_result = 'ignored' then
    perform private.fail('RAZORPAY_PAYMENT_NOT_OURS');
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
$function$;
