-- Subscriptions that aren't MenuMesh's (docs/DECISIONS.md SA-120): a subscription.* event whose
-- subscription is unknown and names no restaurant is ignored, stored as processed with nothing
-- recorded. One that names a restaurant, or whose id MenuMesh knows, is handled as before, a charge
-- that comes before its checkout is saved among them; and a foreign event stored as failed before
-- the change is ignored when reprocessed, and leaves Home's Needs attention. 689 has the charge
-- looked up by hand, still refused as not MenuMesh's. Razorpay ids carry Sa709.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa709-admin@example.test') as admin \gset
select tests.create_restaurant('sa709-r') as rest \gset

-- A subscription event: the subscription has p_notes as its notes, or no notes key when null. A
-- charge carries its payment, pay_<id>.
create function pg_temp.sub_event(p_event text, p_id text, p_status text, p_notes jsonb)
returns jsonb
language sql
as $$
  select jsonb_build_object(
    'entity', 'event',
    'event', 'subscription.' || p_event,
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'subscription', jsonb_build_object('entity', jsonb_build_object(
        'id', 'sub_' || p_id, 'status', p_status,
        'current_start', extract(epoch from now())::bigint,
        'current_end', extract(epoch from now() + interval '1 month')::bigint
      ) || case when p_notes is null then '{}'::jsonb else jsonb_build_object('notes', p_notes) end)
    ) || case when p_event = 'charged' then jsonb_build_object(
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', 'pay_' || p_id, 'amount', 19900, 'currency', 'INR', 'status', 'captured',
        'method', 'upi', 'created_at', extract(epoch from now())::bigint
      ))
    ) else '{}'::jsonb end
  );
$$;
-- Whether Home's Needs attention lists the stored event (707's way).
create function pg_temp.listed(p_event uuid)
returns boolean language sql as $$
  select exists (
    select 1
    from jsonb_array_elements(private.attention(null, true, true, true, 10000) -> 'groups') as g
    cross join jsonb_array_elements(g -> 'items') as i
    where g ->> 'group' = 'webhooks' and i ->> 'key' = 'webhooks:' || p_event
  );
$$;

-- ─── Another product's are ignored ──────────────────────────────────────────
select tests.as_service_role();
select is(
  (select array_agg(public.razorpay_record_webhook(
            'evt_Sa709_' || e.event, pg_temp.sub_event(e.event, 'Sa709' || e.event, e.status, null)
          ) order by e.event)
   from (values ('authenticated', 'authenticated'), ('activated', 'active'), ('charged', 'active'),
     ('completed', 'completed'), ('updated', 'active'), ('pending', 'pending'), ('halted', 'halted'),
     ('cancelled', 'cancelled'), ('paused', 'paused'), ('resumed', 'active')) as e (event, status)),
  array_fill('ignored'::text, array[10]),
  'every kind of event for a subscription with no notes is ignored'
);
select is(
  (select array_agg(public.razorpay_record_webhook(
            'evt_Sa709_n' || n.i, pg_temp.sub_event('charged', 'Sa709n' || n.i, 'active', n.notes)
          ) order by n.i)
   from (values (1, '[]'::jsonb), (2, '{}'), (3, 'null'), (4, '["restaurant_id"]'),
     (5, '{"product": "other", "plan_code": "growth"}')) as n (i, notes)),
  array_fill('ignored'::text, array[5]),
  'so are empty notes, as Razorpay sends them or not, and notes that name no restaurant'
);
select tests.clear_auth();
select is(
  (select row(count(*), count(*) filter (where e.processed_at is not null and e.processing_error is null),
     count(*) filter (where pg_temp.listed(e.id)))::text
   from public.webhook_events e where e.event_id like 'evt\_Sa709\_%'),
  '(15,15,0)',
  'each is stored once, as processed, and none is on Home''s Needs attention'
);
select is(
  (select count(*)::int from public.subscription_payments p where p.razorpay_payment_id like 'pay_Sa709%')
    + (select count(*)::int from public.tax_invoices i where i.razorpay_payment_id like 'pay_Sa709%')
    + (select count(*)::int from public.restaurant_subscriptions s
       where s.razorpay_subscription_id like 'sub_Sa709%'),
  0,
  'no payment, invoice or subscription comes of them'
);

-- ─── MenuMesh's own are handled as before ───────────────────────────────────
select tests.as_service_role();
select is(
  (select array_agg(public.razorpay_record_webhook(
            'evt_Sa709_f' || n.i, pg_temp.sub_event('charged', 'Sa709f' || n.i, 'active', n.notes)
          ) order by n.i)
   from (values (1, jsonb_build_object('restaurant_id', gen_random_uuid())), (2, '{"restaurant_id": "sa709-r"}'),
     (3, '{"restaurant_id": null}')) as n (i, notes)),
  array_fill('failed'::text, array[3]),
  'one that names a restaurant fails when there is no such restaurant'
);
select is(
  public.razorpay_record_webhook('evt_Sa709_f4',
    pg_temp.sub_event('charged', 'Sa709f4', 'active', null) #- '{payload,subscription}'),
  'failed',
  'an event that carries no subscription fails too'
);
select tests.clear_auth();
select is(
  (select array_agg(e.processing_error order by e.event_id) || (count(*) filter (where pg_temp.listed(e.id)))::text
   from public.webhook_events e where e.event_id like 'evt\_Sa709\_f%' and e.processed_at is null),
  array['RESTAURANT_NOT_FOUND', 'RESTAURANT_NOT_FOUND', 'RESTAURANT_NOT_FOUND',
    'INVALID_INPUT (payload.subscription)', '4'],
  'each with its error, on Home''s Needs attention'
);

select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_Sa709_early',
    pg_temp.sub_event('charged', 'Sa709early', 'active', jsonb_build_object('restaurant_id', :'rest'))),
  'not_current',
  'a charge that comes before its checkout is saved is found by its note'
);
select public.razorpay_save_subscription(:'rest', jsonb_build_object(
  'id', 'sub_Sa709ours', 'status', 'created',
  'notes', jsonb_build_object('restaurant_id', :'rest', 'plan_code', 'growth', 'billing_cycle', 'monthly')
));
select is(
  public.razorpay_record_webhook('evt_Sa709_ours', pg_temp.sub_event('charged', 'Sa709ours', 'active', null)),
  'applied',
  'a subscription MenuMesh knows is applied, even without its notes'
);
select tests.clear_auth();
select is(
  (select array_agg(p.razorpay_payment_id order by p.razorpay_payment_id) from public.subscription_payments p
   where p.restaurant_id = :'rest'),
  array['pay_Sa709early', 'pay_Sa709ours'],
  'and both charges are recorded'
);

-- ─── A foreign event that failed before is ignored when reprocessed ─────────
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processing_error)
values ('razorpay', 'evt_Sa709_old', 'subscription.cancelled',
  pg_temp.sub_event('cancelled', 'Sa709old', 'cancelled', '[]'), now() - interval '2 hours', 'RESTAURANT_NOT_FOUND')
returning id as old_event \gset
select ok(pg_temp.listed(:'old_event'), 'the failed foreign event is on Home''s Needs attention');
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_reprocess_webhook(:'old_event'),
  '{"error": null, "result": "ignored"}'::jsonb,
  'reprocessed, it is ignored'
);
select tests.clear_auth();
select is(
  (select row(e.processed_at is not null, e.processing_error is null, pg_temp.listed(e.id))::text
   from public.webhook_events e where e.id = :'old_event'),
  '(t,t,f)',
  'it is processed, its error gone, and it is off Home''s Needs attention'
);

select * from finish();
rollback;
