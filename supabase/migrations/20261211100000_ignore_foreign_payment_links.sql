-- Payment links that aren't MenuMesh's (docs/DECISIONS.md SA-114). The company's Razorpay account
-- takes payments for another of its products too, and a link can also be made by hand in the
-- Dashboard. Such a link's payment_link.paid reaches MenuMesh's webhook without MenuMesh's notes,
-- and was stored as failed (INVALID_INPUT, on notes or restaurant_id), on Home's Needs attention
-- for as long as nobody acted. Every link MenuMesh sends names its restaurant in
-- notes.restaurant_id (src/features/platform/actions.ts). A payment_link.paid whose link has no
-- restaurant_id note (no notes, empty ones, a list, or other keys only) is now ignored, as the
-- events MenuMesh doesn't use are: the event is marked processed, and no payment or invoice is
-- recorded. A link with a restaurant_id note is handled as strictly as before, so a broken MenuMesh
-- link still fails where it can be seen, as does an event that carries no link at all. A foreign
-- event stored as failed before this release is run again with Reprocess on /super → Webhooks: it
-- is then processed, and off Home's list. No data changes here.

-- private.apply_razorpay_event (20261205100900_tax_document_files_emails.sql): a payment_link.paid
-- whose link has no restaurant_id note returns 'ignored' before anything is read or set. The rest
-- is unchanged.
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
