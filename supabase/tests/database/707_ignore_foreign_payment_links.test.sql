-- Payment links that aren't MenuMesh's (docs/DECISIONS.md SA-114): a payment_link.paid whose link
-- has no restaurant_id note (no notes, empty ones, a list, other keys only) is ignored, stored as
-- processed with no payment, invoice or audit row; a link with the note is checked as strictly as
-- before, as is an event with no link; and a foreign event stored as failed before the change is
-- ignored when reprocessed, and leaves Home's Needs attention. The local database is shared, so
-- Home's counts are compared before and after. Razorpay ids carry Sa707.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa707-admin@example.test') as admin \gset
select tests.create_restaurant('sa707-r') as rest \gset

-- A payment_link.paid event: the link has p_notes as its notes, or no notes key when null.
create function pg_temp.link_paid(p_id text, p_notes jsonb, p_amount bigint default 100)
returns jsonb
language sql
as $$
  select jsonb_build_object(
    'entity', 'event',
    'event', 'payment_link.paid',
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'payment_link', jsonb_build_object('entity', jsonb_build_object(
        'id', 'plink_' || p_id, 'amount', p_amount, 'amount_paid', p_amount, 'status', 'paid'
      ) || case when p_notes is null then '{}'::jsonb else jsonb_build_object('notes', p_notes) end),
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', 'pay_' || p_id, 'amount', p_amount, 'currency', 'INR', 'status', 'captured',
        'method', 'upi', 'created_at', extract(epoch from now())::bigint
      ))
    )
  );
$$;

-- Home's Needs attention: every item, nobody's snoozes (570's way).
create function pg_temp.attention()
returns jsonb language sql as $$
  select private.attention(null, true, true, true, 10000);
$$;
-- The count of a group, 0 when it has no items.
create function pg_temp.group_count(p jsonb, p_group text)
returns int language sql as $$
  select coalesce((
    select (g ->> 'count')::int from jsonb_array_elements(p -> 'groups') as g
    where g ->> 'group' = p_group
  ), 0);
$$;
-- Whether the webhooks group lists the stored event.
create function pg_temp.listed(p jsonb, p_event uuid)
returns boolean language sql as $$
  select exists (
    select 1
    from jsonb_array_elements(p -> 'groups') as g
    cross join jsonb_array_elements(g -> 'items') as i
    where g ->> 'group' = 'webhooks' and i ->> 'key' = 'webhooks:' || p_event
  );
$$;

-- ─── Links without a restaurant_id note are ignored ─────────────────────────
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_Sa707_none', pg_temp.link_paid('Sa707none', null)),
  'ignored',
  'a link with no notes is not MenuMesh''s: ignored'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_list', pg_temp.link_paid('Sa707list', '[]')),
  'ignored',
  'empty notes as Razorpay sends them, a list: ignored'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_empty', pg_temp.link_paid('Sa707empty', '{}')),
  'ignored',
  'empty notes as an object: ignored'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_null', pg_temp.link_paid('Sa707null', 'null')),
  'ignored',
  'notes that are null: ignored'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_other',
    pg_temp.link_paid('Sa707other', '{"purpose": "subscription", "months": "1", "order": "A-17"}')),
  'ignored',
  'notes with other keys only, MenuMesh''s purpose among them: ignored'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_word', pg_temp.link_paid('Sa707word', '["restaurant_id"]')),
  'ignored',
  'a list that holds the word restaurant_id has no such key: ignored'
);
select tests.clear_auth();

select is(
  (select row(count(*), count(*) filter (where e.processed_at is not null and e.processing_error is null))::text
   from public.webhook_events e
   where e.provider = 'razorpay' and e.event_id = any (array['evt_Sa707_none', 'evt_Sa707_list',
     'evt_Sa707_empty', 'evt_Sa707_null', 'evt_Sa707_other', 'evt_Sa707_word'])),
  '(6,6)',
  'each is stored once, as processed, with no error'
);
select is(
  (select count(*)::int from public.subscription_payments p where p.razorpay_payment_id like 'pay_Sa707%'),
  0,
  'no payment is recorded'
);
select is(
  (select count(*)::int from public.tax_invoices i where i.razorpay_payment_id like 'pay_Sa707%'),
  0,
  'and no tax invoice issued'
);
select is(
  (select count(*)::int from public.audit_logs a
   where a.action = 'subscription.payment_received' and a.after ->> 'razorpay_payment_id' like 'pay_Sa707%'),
  0,
  'nor any payment audited'
);
select pg_temp.attention() as att \gset
select is(
  (select count(*)::int from public.webhook_events e
   where e.event_id like 'evt_Sa707_%' and pg_temp.listed(:'att', e.id)),
  0,
  'none is on Home''s Needs attention'
);

-- ─── A link with the note is checked as strictly as before ──────────────────
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_Sa707_nopurpose',
    pg_temp.link_paid('Sa707nopurpose', jsonb_build_object('restaurant_id', :'rest'))),
  'failed',
  'a MenuMesh link with no purpose fails'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_baduuid',
    pg_temp.link_paid('Sa707baduuid', '{"restaurant_id": "sa707-r", "purpose": "setup_fee"}')),
  'failed',
  'as does one whose restaurant_id is no id'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_nullid',
    pg_temp.link_paid('Sa707nullid', '{"restaurant_id": null, "purpose": "setup_fee"}')),
  'failed',
  'or is null'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_nobody',
    pg_temp.link_paid('Sa707nobody', jsonb_build_object('restaurant_id', gen_random_uuid(), 'purpose', 'setup_fee'))),
  'failed',
  'or names no restaurant'
);
select is(
  public.razorpay_record_webhook('evt_Sa707_nolink',
    pg_temp.link_paid('Sa707nolink', null) #- '{payload,payment_link}'),
  'failed',
  'an event that carries no link fails too'
);
select tests.clear_auth();

select is(
  (select array_agg(e.processing_error order by e.event_id)
   from public.webhook_events e
   where e.event_id in ('evt_Sa707_nopurpose', 'evt_Sa707_baduuid', 'evt_Sa707_nullid',
     'evt_Sa707_nobody', 'evt_Sa707_nolink') and e.processed_at is null),
  array['INVALID_INPUT (restaurant_id)', 'RESTAURANT_NOT_FOUND', 'INVALID_INPUT (payment_link)',
    'INVALID_INPUT (notes.purpose)', 'INVALID_INPUT (restaurant_id)'],
  'each keeps the error it had before'
);
select is(
  (select count(*)::int from public.subscription_payments p where p.razorpay_payment_id like 'pay_Sa707%'),
  0,
  'they record nothing'
);
select pg_temp.attention() as att \gset
select is(
  (select count(*)::int from public.webhook_events e
   where e.event_id in ('evt_Sa707_nopurpose', 'evt_Sa707_baduuid', 'evt_Sa707_nullid',
     'evt_Sa707_nobody', 'evt_Sa707_nolink') and pg_temp.listed(:'att', e.id)),
  5,
  'and all are on Home''s Needs attention'
);

select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_Sa707_ours',
    pg_temp.link_paid('Sa707ours', jsonb_build_object('restaurant_id', :'rest', 'purpose', 'setup_fee'), 58882)),
  'applied',
  'a MenuMesh link with its notes is still applied'
);
select tests.clear_auth();
select is(
  (select row(p.restaurant_id, p.source, p.purpose, p.amount_paise)::text
   from public.subscription_payments p where p.razorpay_payment_id = 'pay_Sa707ours'),
  format('(%s,payment_link,setup_fee,58882)', :'rest'),
  'with its payment'
);

-- ─── A foreign event that failed before is ignored when reprocessed ─────────
-- As the handler before SA-114 stored a link made in the Dashboard, with no notes.
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processing_error)
values ('razorpay', 'evt_Sa707_old', 'payment_link.paid', pg_temp.link_paid('Sa707old', '[]'),
  now() - interval '3 days', 'INVALID_INPUT (notes)')
returning id as old_event \gset

select pg_temp.attention() as before \gset
select ok(pg_temp.listed(:'before', :'old_event'), 'the failed foreign event is on Home''s Needs attention');

select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_reprocess_webhook(:'old_event'),
  '{"error": null, "result": "ignored"}'::jsonb,
  'reprocessed, it is ignored'
);
select throws_ok(
  format('select public.platform_reprocess_webhook(%L)', :'old_event'),
  'P0001', 'WEBHOOK_NOT_FAILED',
  'and is done: it cannot be reprocessed again'
);
select tests.clear_auth();

select is(
  (select (e.processed_at is not null, e.processing_error is null)::text
   from public.webhook_events e where e.id = :'old_event'),
  '(t,t)',
  'it is processed, its error gone'
);
select pg_temp.attention() as after \gset
select ok(not pg_temp.listed(:'after', :'old_event'), 'it is off Home''s Needs attention');
select is(
  pg_temp.group_count(:'after', 'webhooks'),
  pg_temp.group_count(:'before', 'webhooks') - 1,
  'the webhooks count drops by one'
);
select is(
  ((:'after'::jsonb) ->> 'total')::int,
  ((:'before'::jsonb) ->> 'total')::int - 1,
  'and so does Home''s total'
);
select is(
  (select count(*)::int from public.subscription_payments p where p.razorpay_payment_id = 'pay_Sa707old'),
  0,
  'no payment is recorded for it'
);
select is(
  (select row(a.restaurant_id is null, a.before ->> 'processing_error', a.after ->> 'result')::text
   from public.audit_logs a
   where a.action = 'webhook.reprocessed' and a.entity_id = :'old_event'),
  '(t,"INVALID_INPUT (notes)",ignored)',
  'the reprocess is audited, against no restaurant'
);

-- A MenuMesh link that failed still fails when reprocessed.
select id as broken_event from public.webhook_events where event_id = 'evt_Sa707_nopurpose' \gset
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_reprocess_webhook(:'broken_event'),
  '{"error": "INVALID_INPUT (notes.purpose)", "result": "failed"}'::jsonb,
  'a broken MenuMesh link fails again when reprocessed'
);
select tests.clear_auth();
select ok(pg_temp.listed(pg_temp.attention(), :'broken_event'), 'and stays on Home''s Needs attention');

select * from finish();
rollback;
