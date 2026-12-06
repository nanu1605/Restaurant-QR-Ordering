-- The Razorpay check page (docs/DECISIONS.md SA-111): public.platform_list_razorpay_findings lists
-- what the checks found and nobody has recorded or dismissed (payments and refunds the nightly check
-- flagged, Razorpay refunds matching no payment, autopay charge counts ahead of the payments
-- recorded), oldest first, with each kind's count; who may call it; that it only reads. The local
-- database is shared, so counts are compared before and after this file's findings. Restaurants are
-- named sa704-*, Razorpay ids carry Sa704.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa704-admin@example.test') as admin \gset
select tests.create_platform_admin('sa704-finance@example.test') as finance \gset
select tests.create_platform_admin('sa704-sales@example.test') as sales \gset
select tests.create_platform_admin('sa704-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';
select tests.create_restaurant('sa704-r') as rest \gset
select tests.add_member(:'rest', 'owner', 'sa704owner') as owner \gset
select name as rest_name from public.restaurants where id = :'rest' \gset

-- A call's refusal as 'CODE detail', or 'done'.
create function pg_temp.refusal(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'done';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
grant execute on function pg_temp.refusal(text) to authenticated;
-- The rows this transaction has written, read just before and just after a call (693's way).
create function pg_temp.writes() returns numeric language sql as $$
  select coalesce(sum(t.n_tup_ins + t.n_tup_upd + t.n_tup_del), 0)
  from pg_stat_xact_user_tables t
  where t.schemaname !~ '^pg_temp';
$$;
grant execute on function pg_temp.writes() to authenticated;
-- This file's rows of a kind, in the page's order.
create function pg_temp.mine(p_kind text) returns jsonb language sql as $$
  select coalesce(jsonb_agg(e.r order by e.n), '[]'::jsonb)
  from jsonb_array_elements(
    public.platform_list_razorpay_findings(jsonb_build_object('kind', p_kind)) -> 'rows'
  ) with ordinality as e(r, n)
  where e.r ->> 'razorpay_id' like '%Sa704%';
$$;
grant execute on function pg_temp.mine(text) to authenticated;

select tests.authenticate_as_platform_admin(:'finance');
select public.platform_list_razorpay_findings('{}') -> 'counts' as counts_before \gset
select tests.clear_auth();

-- Two payments the nightly check flagged (a link's an hour after an autopay charge), one flag
-- resolved by its payment being recorded since, and one dismissed.
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_payment_link_id, amount_paise, paid_at, found_at)
values ('pay_Sa704link', :'rest', 'payment_link', 'plink_Sa704link', 58882,
  now() - interval '3 hours', now() - interval '1 hour');
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_subscription_id, razorpay_invoice_id, amount_paise, paid_at, found_at)
values ('pay_Sa704auto', :'rest', 'autopay', 'sub_Sa704auto', 'inv_Sa704auto', 106082,
  now() - interval '4 hours', now() - interval '1 hour');
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_payment_link_id, amount_paise, paid_at, resolved_at)
values ('pay_Sa704done', :'rest', 'payment_link', 'plink_Sa704done', 58882, now() - interval '5 hours',
  now());
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_payment_link_id, amount_paise, paid_at, resolved_at, dismissed_by, dismiss_reason)
values ('pay_Sa704gone', :'rest', 'payment_link', 'plink_Sa704gone', 58882, now() - interval '6 hours',
  now(), :'finance', 'Recorded by hand as a bank transfer');
-- A refund the nightly check flagged, and one flag dismissed.
insert into public.razorpay_unrecorded_refunds (razorpay_refund_id, razorpay_payment_id,
  restaurant_id, amount_paise, refunded_at, found_at)
values ('rfnd_Sa704flag', 'pay_Sa704paid', :'rest', 30000, now() - interval '2 hours',
  now() - interval '1 hour');
insert into public.razorpay_unrecorded_refunds (razorpay_refund_id, razorpay_payment_id,
  restaurant_id, amount_paise, refunded_at, resolved_at, dismissed_by, dismiss_reason)
values ('rfnd_Sa704gone', 'pay_Sa704paid', :'rest', 100, now() - interval '2 hours', now(),
  :'finance', 'Recorded by hand');
-- Razorpay refunds matching no payment: the autopay set-up charge's, and one dismissed.
insert into public.subscription_refunds (source, razorpay_refund_id, razorpay_payment_id,
  amount_paise, refunded_at, created_at)
values
  ('razorpay', 'rfnd_Sa704stray', 'pay_Sa704setup', 500, now() - interval '30 hours',
    now() - interval '29 hours'),
  ('razorpay', 'rfnd_Sa704other', 'pay_Sa704other', 9900, now() - interval '30 hours',
    now() - interval '29 hours');
insert into public.razorpay_dismissals (kind, razorpay_id, reason, dismissed_by)
values ('unmatched_refund', 'rfnd_Sa704other', 'Another product on the account', :'finance');
-- An autopay whose Razorpay count says 2 charges, none recorded, for two hours now.
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processed_at)
values ('razorpay', 'evt_Sa704gap', 'subscription.activated',
  jsonb_build_object('entity', 'event', 'event', 'subscription.activated',
    'payload', jsonb_build_object('subscription', jsonb_build_object('entity', jsonb_build_object(
      'id', 'sub_Sa704gap', 'status', 'active', 'paid_count', 2,
      'notes', jsonb_build_object('restaurant_id', :'rest'))))),
  now() - interval '2 hours', now() - interval '2 hours');

-- ─── Who may call it ────────────────────────────────────────────────────────
select is(
  array[
    has_function_privilege('authenticated', 'public.platform_list_razorpay_findings(jsonb)',
      'execute'),
    has_function_privilege('anon', 'public.platform_list_razorpay_findings(jsonb)', 'execute')
  ],
  array[true, false],
  'it is for signed-in users, checked inside; never anon'
);
select is(
  (select p.provolatile::text || ':' || p.prosecdef::text
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'platform_list_razorpay_findings'),
  's:true',
  'it is a stable definer function: it only reads'
);
select tests.authenticate_as_platform_admin(:'sales');
select is(pg_temp.refusal($$select public.platform_list_razorpay_findings('{}')$$), 'FORBIDDEN',
  'Sales doesn''t read it');
select tests.authenticate_as_platform_admin(:'support');
select is(pg_temp.refusal($$select public.platform_list_razorpay_findings('{}')$$), 'FORBIDDEN',
  'nor does Support');
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select is(pg_temp.refusal($$select public.platform_list_razorpay_findings('{}')$$), 'MFA_REQUIRED',
  'nor Finance without the second factor');
select tests.authenticate_as(:'owner');
select is(pg_temp.refusal($$select public.platform_list_razorpay_findings('{}')$$), 'FORBIDDEN',
  'nor the restaurant''s owner: the checks are the team''s');

-- ─── What it lists ──────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_razorpay_findings('{"kind": "payment"}')$$),
    pg_temp.refusal($$select public.platform_list_razorpay_findings('{"page": 0}')$$),
    pg_temp.refusal($$select public.platform_list_razorpay_findings('{"page": 10001}')$$),
    pg_temp.refusal($$select public.platform_list_razorpay_findings('{"restaurant": "x"}')$$),
    pg_temp.refusal($$select public.platform_list_razorpay_findings('{"kind": "paid_count_gap", "page": 2}')$$)
  ],
  array['INVALID_INPUT kind', 'INVALID_INPUT page', 'INVALID_INPUT page', 'INVALID_INPUT restaurant',
    'done'],
  'it refuses an unknown kind, a bad page or key'
);
select public.platform_list_razorpay_findings('{}') as payments \gset
select is(
  (select jsonb_object_agg(k.key, (k.value)::int - ((:'counts_before'::jsonb) ->> k.key)::int)
   from jsonb_each((:'payments'::jsonb) -> 'counts') as k),
  '{"unrecorded_payment": 2, "unrecorded_refund": 1, "unmatched_refund": 1, "paid_count_gap": 1}'::jsonb,
  'each kind counts what is open: not what was recorded since, nor what was dismissed'
);
select is(
  (:'payments'::jsonb) - 'rows' - 'counts' - 'total',
  '{"kind": "unrecorded_payment", "page": 1, "page_size": 50}'::jsonb,
  'the payments not recorded are the list by default, 50 a page'
);
select is(
  (select jsonb_agg(e.r - 'at' - 'found_at')
   from jsonb_array_elements(pg_temp.mine('unrecorded_payment')) as e(r)),
  jsonb_build_array(
    jsonb_build_object('kind', 'unrecorded_payment', 'razorpay_id', 'pay_Sa704auto',
      'restaurant_id', :'rest', 'restaurant_name', :'rest_name', 'restaurant_slug', 'sa704-r',
      'flag_kind', 'autopay', 'razorpay_subscription_id', 'sub_Sa704auto',
      'razorpay_invoice_id', 'inv_Sa704auto', 'razorpay_payment_link_id', null,
      'razorpay_payment_id', null, 'amount_paise', 106082, 'paid_count', null, 'recorded', null),
    jsonb_build_object('kind', 'unrecorded_payment', 'razorpay_id', 'pay_Sa704link',
      'restaurant_id', :'rest', 'restaurant_name', :'rest_name', 'restaurant_slug', 'sa704-r',
      'flag_kind', 'payment_link', 'razorpay_subscription_id', null, 'razorpay_invoice_id', null,
      'razorpay_payment_link_id', 'plink_Sa704link', 'razorpay_payment_id', null,
      'amount_paise', 58882, 'paid_count', null, 'recorded', null)
  ),
  'payments not recorded, oldest first, with whose they are and how they came'
);
select is(
  (select jsonb_agg(jsonb_build_array((e.r ->> 'at')::timestamptz, (e.r ->> 'found_at')::timestamptz))
   from jsonb_array_elements(pg_temp.mine('unrecorded_payment')) as e(r)),
  jsonb_build_array(
    jsonb_build_array(now() - interval '4 hours', now() - interval '1 hour'),
    jsonb_build_array(now() - interval '3 hours', now() - interval '1 hour')),
  'with when Razorpay took the money and when the check found it'
);
select is(
  (select jsonb_agg(e.r - 'kind' - 'flag_kind' - 'razorpay_subscription_id' - 'razorpay_invoice_id'
       - 'razorpay_payment_link_id' - 'paid_count' - 'recorded' - 'restaurant_name')
   from jsonb_array_elements(pg_temp.mine('unrecorded_refund')) as e(r)),
  jsonb_build_array(jsonb_build_object('razorpay_id', 'rfnd_Sa704flag', 'restaurant_id', :'rest',
    'restaurant_slug', 'sa704-r', 'razorpay_payment_id', 'pay_Sa704paid', 'amount_paise', 30000,
    'at', now() - interval '2 hours', 'found_at', now() - interval '1 hour')),
  'a refund not recorded, with its payment'
);
select is(
  (select jsonb_agg(jsonb_build_array(e.r ->> 'razorpay_id', e.r ->> 'restaurant_id',
       e.r ->> 'restaurant_name', e.r ->> 'razorpay_payment_id', e.r -> 'amount_paise',
       (e.r ->> 'at')::timestamptz, (e.r ->> 'found_at')::timestamptz))
   from jsonb_array_elements(pg_temp.mine('unmatched_refund')) as e(r)),
  jsonb_build_array(jsonb_build_array('rfnd_Sa704stray', null, null, 'pay_Sa704setup', 500,
    now() - interval '30 hours', now() - interval '29 hours')),
  'a refund matching no payment: whose it is unknown, the payment it names, when it was made and stored'
);
select is(
  (select jsonb_agg(jsonb_build_array(e.r ->> 'razorpay_id', e.r ->> 'restaurant_slug',
       e.r -> 'paid_count', e.r -> 'recorded', e.r ->> 'razorpay_subscription_id',
       e.r -> 'amount_paise', (e.r ->> 'at')::timestamptz))
   from jsonb_array_elements(pg_temp.mine('paid_count_gap')) as e(r)),
  jsonb_build_array(jsonb_build_array('sub_Sa704gap', 'sa704-r', 2, 0, 'sub_Sa704gap', null,
    now() - interval '2 hours')),
  'an autopay Razorpay counts 2 charges of, with none recorded, since its count came'
);

-- Dismissed, a gap and a flag leave the lists; the counts follow.
select public.platform_dismiss_razorpay_finding('paid_count_gap', 'sub_Sa704gap',
  'Both charges were recorded by hand as bank transfers') as dismissed \gset
select public.platform_dismiss_razorpay_finding('unrecorded_payment', 'pay_Sa704link',
  'Paid again by bank transfer') as dismissed \gset
select is(
  array[
    jsonb_array_length(pg_temp.mine('paid_count_gap')),
    jsonb_array_length(pg_temp.mine('unrecorded_payment')),
    (public.platform_list_razorpay_findings('{}') #>> '{counts,paid_count_gap}')::int
      - ((:'counts_before'::jsonb) ->> 'paid_count_gap')::int,
    (public.platform_list_razorpay_findings('{}') #>> '{counts,unrecorded_payment}')::int
      - ((:'counts_before'::jsonb) ->> 'unrecorded_payment')::int
  ],
  array[0, 1, 0, 1],
  'a dismissed gap and flag leave their lists and counts'
);
select is(
  (select array_agg(e.r ->> 'razorpay_id')
   from jsonb_array_elements(pg_temp.mine('unrecorded_payment')) as e(r)),
  array['pay_Sa704auto'],
  'the other flag stays'
);

select pg_temp.writes() as writes_before \gset
select public.platform_list_razorpay_findings('{"kind": "unmatched_refund"}') as read_again \gset
select pg_temp.writes() as writes_after \gset
select is(:writes_after::numeric - :writes_before::numeric, 0::numeric, 'reading the lists writes nothing');
select tests.clear_auth();

select * from finish();
rollback;
