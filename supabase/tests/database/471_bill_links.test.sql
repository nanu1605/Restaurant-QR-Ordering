-- A bill's own web link (spec §9.2, §9.3 customer_get_bill; docs/DECISIONS.md P11-20).
begin;

create extension if not exists pgtap with schema extensions;

select no_plan();

-- ─── The code ───────────────────────────────────────────────────────────────
select col_type_is('public', 'bills', 'share_code', 'text', 'the code is text');
select col_not_null('public', 'bills', 'share_code', 'every bill has a code');
select col_is_unique('public', 'bills', 'share_code', 'no two bills share a code');

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_restaurant('p11-link') as rest_a \gset
select tests.add_member(:'rest_a', 'manager', 'a_manager') as a_manager \gset
select tests.add_waiter(:'rest_a', 'Ravi') as w_ravi \gset
select tests.create_ordering_fixture(:'rest_a', 'P11L00000TABLE05') as fx \gset
select :'fx'::jsonb ->> 'simple' as simple \gset
update public.restaurants
set reopen_window_minutes = 30, show_upi_qr_on_bill = true, upi_vpa = 'p11l@okicici',
    logo_path = :'rest_a' || '/logo.webp', accent_color = '#0E8A8A'
where id = :'rest_a';

\set d1 '11111111-1111-4111-8111-111111111111'

-- What the link opens, asked for as the server does.
create function pg_temp.link_of(p_bill_id uuid)
returns jsonb
language sql
as $$
  select public.customer_get_bill((select share_code from public.bills where id = p_bill_id));
$$;

-- Phone 1 orders; the table is served and billed with a discount.
select tests.as_service_role();
select public.customer_place_order(
  'P11L00000TABLE05', :'d1', 'link-order-1', jsonb_build_array(tests.line(:'simple', 2))
);
select tests.clear_auth();
update public.orders set status = 'accepted' where restaurant_id = :'rest_a';
update public.order_items set status = 'served' where restaurant_id = :'rest_a';
select id as s1 from public.table_sessions where restaurant_id = :'rest_a' and status = 'open' \gset
select tests.authenticate_as(:'a_manager');
select public.admin_assign_waiter(:'s1', :'w_ravi');
select public.admin_generate_bill(:'s1', 'percent', 1000, 'Regular guest', false) ->> 'bill_id' as bill1 \gset
select public.admin_increment_print_count(:'bill1');
select public.admin_get_bill(:'bill1') as staff1 \gset
select tests.clear_auth();
select share_code as code1, invoice_number as inv1 from public.bills where id = :'bill1' \gset

select matches(:'code1'::text, '^[A-Za-z0-9]{16}$', 'a new bill gets a 16-character code');
select is(:'staff1'::jsonb -> 'bill' ->> 'share_code', :'code1', 'staff get the code with the bill');

-- ─── The right code opens the customer copy ─────────────────────────────────
select tests.as_service_role();
select public.customer_get_session('P11L00000TABLE05', :'d1') -> 'bill' as phone1 \gset
select pg_temp.link_of(:'bill1') as link1 \gset
select is(:'phone1'::jsonb -> 'bill' ->> 'share_code', :'code1', 'so does the phone that ordered');
select is(:'link1'::jsonb -> 'bill', :'phone1'::jsonb -> 'bill', 'the link shows the bill that phone sees');
select is(:'link1'::jsonb -> 'print', :'phone1'::jsonb -> 'print', 'printed the same way');
select is(:'link1'::jsonb -> 'bill' ->> 'invoice_number', :'inv1', 'and it is this bill');
select ok(
  (:'link1'::jsonb -> 'bill' -> 'id') = 'null'::jsonb
    and (:'link1'::jsonb -> 'bill' -> 'generated_by_name') = 'null'::jsonb
    and (:'link1'::jsonb -> 'bill' -> 'discount_reason') = 'null'::jsonb
    and (:'link1'::jsonb -> 'bill' ->> 'print_count')::int = 0
    and not (:'link1'::jsonb -> 'bill') ? 'session_id'
    and (:'link1'::jsonb -> 'print' -> 'upi') = 'null'::jsonb,
  'without the bill''s id, its session, who made it, the discount reason, the prints or the UPI ID'
);
select is((:'link1'::jsonb ->> 'cancelled')::boolean, false, 'it isn''t cancelled');
select is(
  (:'link1'::jsonb ->> 'valid_until')::timestamptz,
  (select generated_at + interval '30 days' from public.bills where id = :'bill1'),
  'it says it works for 30 days'
);
select is(:'link1'::jsonb ->> 'timezone', 'Asia/Kolkata', 'and in which timezone');

-- The restaurant is named as on the bill; only its colour is today's.
select tests.clear_auth();
update public.restaurants
set name = 'Renamed', logo_path = null, accent_color = '#1C1917'
where id = :'rest_a';
select tests.as_service_role();
select is(
  pg_temp.link_of(:'bill1') -> 'restaurant',
  jsonb_build_object(
    'name', 'P11-Link', 'logo_path', :'rest_a' || '/logo.webp', 'accent_color', '#1C1917'
  ),
  'the name and logo stay as on the bill, the accent colour is today''s'
);

-- ─── Paid ───────────────────────────────────────────────────────────────────
select tests.authenticate_as(:'a_manager');
select public.admin_record_payment(
  :'bill1', jsonb_build_array(jsonb_build_object(
    'mode', 'cash',
    'amount_paise', (select grand_total_paise from public.bills where id = :'bill1')
  ))
);
select tests.as_service_role();
select is(pg_temp.link_of(:'bill1') -> 'bill' ->> 'payment_status', 'paid', 'a paid bill says so');

-- ─── Codes that open nothing ────────────────────────────────────────────────
select is(public.customer_get_bill('ZZZZZZZZZZZZZZZZ'), null::jsonb, 'an unknown code gives nothing');
select is(public.customer_get_bill(left(:'code1', 15)), null::jsonb, 'nor does part of a code');
select is(public.customer_get_bill(:'code1' || ' '), null::jsonb, 'nor a code with more after it');
select is(public.customer_get_bill(''), null::jsonb, 'nor an empty one');
select is(public.customer_get_bill(null), null::jsonb, 'nor none at all');
select is(public.customer_get_bill('P11L00000TABLE05'), null::jsonb, 'nor a table''s QR code');

-- ─── 30 days ────────────────────────────────────────────────────────────────
select tests.clear_auth();
update public.bills set generated_at = now() - interval '30 days' + interval '1 minute' where id = :'bill1';
select tests.as_service_role();
select isnt(pg_temp.link_of(:'bill1'), null::jsonb, 'the link works to the end of its 30 days');
select tests.clear_auth();
update public.bills set generated_at = now() - interval '30 days' where id = :'bill1';
select tests.as_service_role();
select is(pg_temp.link_of(:'bill1'), null::jsonb, 'and not after them');
select tests.clear_auth();
update public.bills set generated_at = now() where id = :'bill1';

-- ─── Suspended and closed restaurants ───────────────────────────────────────
select tests.suspend(:'rest_a');
select tests.as_service_role();
select isnt(pg_temp.link_of(:'bill1'), null::jsonb, 'a suspended restaurant''s links work: it still bills');
select tests.clear_auth();
update public.restaurants set status = 'closed' where id = :'rest_a';
select tests.as_service_role();
select is(pg_temp.link_of(:'bill1'), null::jsonb, 'a closed restaurant''s links don''t');
select tests.clear_auth();
update public.restaurants set status = 'active', suspended_reason = null where id = :'rest_a';

-- ─── Voided ─────────────────────────────────────────────────────────────────
select tests.authenticate_as(:'a_manager');
select public.admin_void_bill(:'bill1', 'Wrong dishes', true);
select tests.as_service_role();
select pg_temp.link_of(:'bill1') as link2 \gset
select is((:'link2'::jsonb ->> 'cancelled')::boolean, true, 'a voided bill''s link says it is cancelled');
select ok(
  (:'link2'::jsonb -> 'bill') = 'null'::jsonb and (:'link2'::jsonb -> 'print') = 'null'::jsonb
    and position(:'inv1' in :'link2') = 0 and position('Wrong dishes' in :'link2') = 0,
  'and nothing of the bill comes with it'
);

-- The table reopened and billed again: a new bill, with a code of its own.
select tests.authenticate_as(:'a_manager');
select public.admin_generate_bill(:'s1', 'none', 0, null, false) ->> 'bill_id' as bill2 \gset
select tests.as_service_role();
select isnt(
  (select share_code from public.bills where id = :'bill2'), :'code1', 'the new bill has its own code'
);
select is((pg_temp.link_of(:'bill1') ->> 'cancelled')::boolean, true, 'the old link stays cancelled');
select is((pg_temp.link_of(:'bill2') ->> 'cancelled')::boolean, false, 'the new link shows the new bill');

-- ─── Who may ask ────────────────────────────────────────────────────────────
select tests.clear_auth();
select function_privs_are(
  'public', 'customer_get_bill', array['text'], 'anon', array[]::text[], 'not anyone'
);
select function_privs_are(
  'public', 'customer_get_bill', array['text'], 'authenticated', array[]::text[], 'nor a signed-in user'
);
select function_privs_are(
  'public', 'customer_get_bill', array['text'], 'service_role', array['EXECUTE'], 'only the server'
);

select * from finish();

rollback;
