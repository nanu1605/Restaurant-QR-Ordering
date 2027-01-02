-- Fair split (docs/DECISIONS.md P11-23): how amounts are shared out, when a bill is split and by
-- whom, what guests and staff may change and until when, receiving and undoing shares, and the
-- numbers that read payments. Two people acting at once are raced at the end.
begin;

create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
-- Alpha (Growth) adds 5% GST and prints its UPI QR; Bravo is another tenant; Charlie is on Starter.
select tests.create_restaurant('p11-473-alpha') as rest_a \gset
select tests.create_restaurant('p11-473-bravo') as rest_b \gset
select tests.create_restaurant('p11-473-charlie') as rest_c \gset
select tests.set_plan(:'rest_c', 'starter');
-- In their timezone it is now between 12:00 and 13:00, whenever this runs, so bills made up to 99
-- minutes ago are of the same business day.
select 'Etc/GMT' || to_char(extract(hour from now() at time zone 'UTC')::int - 12, 'FMSG90') as noon_tz \gset
update public.restaurants
set timezone = :'noon_tz', business_day_start_hour = 4, gst_mode = 'regular', gst_rate_bps = 500,
    prices_include_tax = false, reopen_window_minutes = 30,
    require_first_order_approval = false, show_upi_qr_on_bill = true, upi_vpa = 'p473@okicici'
where id in (:'rest_a', :'rest_b', :'rest_c');
select tests.create_ordering_fixture(:'rest_a', 'P11473A000TABLE5') as fx \gset
select tests.create_ordering_fixture(:'rest_b', 'P11473B000TABLE5') as fx_b \gset
select tests.create_ordering_fixture(:'rest_c', 'P11473C000TABLE5') as fx_c \gset
insert into public.dining_tables (restaurant_id, label, qr_token, sort_order)
select :'rest_a', n::text, 'P11473A000TABL' || n, n from generate_series(10, 40) as n;

select tests.add_member(:'rest_a', 'owner', 'owner') as owner \gset
select tests.add_member(:'rest_a', 'manager', 'mgr') as mgr \gset
select tests.add_member(:'rest_a', 'waiter', 'waiter') as waiter \gset
select tests.add_member(:'rest_a', 'kitchen', 'kitchen') as kitchen \gset
select tests.add_member(:'rest_b', 'manager', 'b_mgr') as b_mgr \gset
select tests.add_member(:'rest_c', 'manager', 'c_mgr') as c_mgr \gset

\set d1 '11111111-4473-4111-8111-111111111111'
\set d2 '22222222-4473-4222-8222-222222222222'
\set d3 '33333333-4473-4333-8333-333333333333'
\set d4 '44444444-4473-4444-8444-444444444444'

select
  :'fx'::jsonb ->> 'simple' as paneer, :'fx'::jsonb ->> 'variant_item' as chicken,
  :'fx'::jsonb ->> 'half' as half, :'fx'::jsonb ->> 'full' as full
\gset

-- ─── Helpers ────────────────────────────────────────────────────────────────
-- What p_sql returns as this member, or for a guest (null: the server, as the service role), or
-- {"error": "CODE detail"}. Back to postgres afterwards either way.
create function pg_temp.call_as(p_user uuid, p_sql text)
returns jsonb
language plpgsql
as $$
declare
  v_result jsonb;
  v_detail text;
begin
  if p_user is null then
    perform tests.as_service_role();
  else
    perform tests.authenticate_as(p_user);
  end if;
  execute p_sql into v_result;
  perform tests.clear_auth();
  return v_result;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return jsonb_build_object('error', sqlerrm || coalesce(' ' || nullif(v_detail, ''), ''));
end;
$$;

create function pg_temp.token(p_table int)
returns text
language sql
as $$ select case p_table when 5 then 'P11473A000TABLE5' else 'P11473A000TABL' || p_table end $$;

-- An order from a phone (or from staff, without one) at one of Alpha's tables: [dish, variant, qty].
create function pg_temp.order_at(p_table int, p_device text, p_dish uuid, p_qty int default 1, p_variant uuid default null)
returns uuid
language plpgsql
as $$
declare
  v_lines jsonb := jsonb_build_array(tests.line(p_dish, p_qty, p_variant));
  v_result jsonb;
begin
  if p_device is not null then
    v_result := pg_temp.call_as(null, format(
      'select public.customer_place_order(%L, %L, %L, %L)', pg_temp.token(p_table), p_device,
      'p473-' || gen_random_uuid(), v_lines
    ));
    -- An hour ago, for the limits on how often a phone may order.
    update public.orders set created_at = created_at - interval '61 minutes'
    where id = (v_result ->> 'order_id')::uuid;
  else
    v_result := pg_temp.call_as(
      (select m.user_id from public.restaurant_members m
       join public.dining_tables t on t.restaurant_id = m.restaurant_id
       where t.qr_token = pg_temp.token(p_table) and m.role = 'manager'),
      format(
        'select public.staff_place_order((select id from public.dining_tables where qr_token = %L), %L, %L)',
        pg_temp.token(p_table), v_lines, 'p473-' || gen_random_uuid()
      )
    );
  end if;
  return (v_result ->> 'order_id')::uuid;
end;
$$;

create function pg_temp.dish_of(p_order uuid)
returns uuid
language sql
as $$ select id from public.order_items where order_id = p_order $$;

-- Bills the open table as Alpha's manager; the bill's id, or the error.
create function pg_temp.bill_table(p_table int, p_discount_type text default 'none', p_discount bigint default 0)
returns text
language sql
as $$
  select coalesce(r ->> 'bill_id', r ->> 'error')
  from pg_temp.call_as(
    (select m.user_id from public.restaurant_members m
     join public.dining_tables t on t.restaurant_id = m.restaurant_id
     where t.qr_token = pg_temp.token(p_table) and m.role = 'manager'),
    format(
      'select public.admin_generate_bill(s.id, %L, %L, ''Regular guest'', false)
       from public.table_sessions s join public.dining_tables t on t.id = s.dining_table_id
       where t.qr_token = %L and s.status = ''open''',
      p_discount_type, p_discount, pg_temp.token(p_table)
    )
  ) as r;
$$;

-- The split a phone is shown.
create function pg_temp.seen(p_table int, p_device text)
returns jsonb
language sql
as $$
  select pg_temp.call_as(null, format(
    'select public.customer_get_session(%L, %L) -> ''split''', pg_temp.token(p_table), p_device
  ));
$$;
-- The three things a guest can do. Each: "changed", "same", or the error.
create function pg_temp.said(p_result jsonb)
returns text
language sql
as $$ select coalesce(p_result ->> 'error', case when (p_result ->> 'changed')::boolean then 'changed' else 'same' end) $$;
create function pg_temp.guest_split(p_table int, p_device text, p_mode text, p_people int default null)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(null, format(
    'select public.customer_split_bill(%L, %L, %L, %L)', pg_temp.token(p_table), p_device, p_mode, p_people
  )));
$$;
create function pg_temp.guest_shares_dish(p_table int, p_device text, p_dish uuid, p_shared boolean)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(null, format(
    'select public.customer_share_dish(%L, %L, %L, %L)', pg_temp.token(p_table), p_device, p_dish, p_shared
  )));
$$;
create function pg_temp.guest_paid(p_table int, p_device text, p_paise bigint)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(null, format(
    'select public.customer_claim_share(%L, %L, %L)', pg_temp.token(p_table), p_device, p_paise
  )));
$$;

-- What staff can do, as p_user.
create function pg_temp.staff_split(p_user uuid, p_bill uuid, p_mode text, p_people int default null)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(p_user, format('select public.admin_split_bill(%L, %L, %L)', p_bill, p_mode, p_people)));
$$;
create function pg_temp.move_dish(p_user uuid, p_bill uuid, p_dish uuid, p_share int)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(p_user, format(
    'select public.admin_move_split_dishes(%L, %L)', p_bill,
    jsonb_build_array(jsonb_build_object('order_item_id', p_dish, 'share_number', p_share))
  )));
$$;
create function pg_temp.move_share(p_user uuid, p_bill uuid, p_share int)
returns text
language sql
as $$
  select pg_temp.said(pg_temp.call_as(p_user, format('select public.admin_move_split_share(%L, %L)', p_bill, p_share)));
$$;
-- "unpaid, ₹735 due", or the error.
create function pg_temp.receive(p_user uuid, p_bill uuid, p_share int, p_paise bigint, p_mode text default 'upi', p_reference text default null)
returns text
language sql
as $$
  select coalesce(r ->> 'error', format('%s, %s due', r ->> 'payment_status', r ->> 'due_paise'))
  from pg_temp.call_as(p_user, format(
    'select public.admin_receive_share(%L, %L, %L, %L, %L)', p_bill, p_share, p_paise, p_mode, p_reference
  )) as r;
$$;
create function pg_temp.undo(p_user uuid, p_bill uuid, p_share int)
returns text
language sql
as $$
  select coalesce(r ->> 'error', format('%s due', r ->> 'due_paise'))
  from pg_temp.call_as(p_user, format(
    'select public.admin_undo_share_payment(%L, %L)', p_bill, (
      select p.id from public.bill_payments p join public.bill_shares s on s.id = p.share_id
      where s.bill_id = p_bill and s.share_number = p_share order by p.is_void limit 1
    )
  )) as r;
$$;
create function pg_temp.pay_rest(p_user uuid, p_bill uuid, p_payments jsonb)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r ->> 'payment_status')
  from pg_temp.call_as(p_user, format('select public.admin_record_payment(%L, %L)', p_bill, p_payments)) as r;
$$;

-- The shares in rupees: "1:945 2:735", with "!" after one that was received and "?" after one whose
-- guest says it is paid.
create function pg_temp.shares(p_bill uuid)
returns text
language sql
as $$
  select string_agg(
    s.share_number || ':' || trim_scale(s.amount_paise / 100.0) || case
      when exists (select 1 from public.bill_payments p where p.share_id = s.id and not p.is_void) then '!'
      when s.claimed_at is not null then '?'
      else ''
    end, ' ' order by s.share_number
  )
  from public.bill_shares s where s.bill_id = p_bill;
$$;
-- Whose each dish is: "Paneer Tikka 1, Butter Chicken all".
create function pg_temp.marks(p_bill uuid)
returns text
language sql
as $$
  select string_agg(oi.item_name_snapshot || ' ' || coalesce(i.share_number::text, 'all'), ', ' order by o.round_number)
  from public.bill_share_items i
  join public.order_items oi on oi.id = i.order_item_id
  join public.orders o on o.id = oi.order_id
  where i.bill_id = p_bill;
$$;
create function pg_temp.split_of(p_bill uuid)
returns text
language sql
as $$
  select concat_ws(', ', coalesce(split_mode, 'not split'), case when split_closed_at is not null then 'closed' end,
                   case when split_by_guest then 'by a guest' end)
  from public.bills where id = p_bill;
$$;

-- ─── Amounts ────────────────────────────────────────────────────────────────
select is(
  (select array_agg(x::text) from (values
    (private.allocate_paise(100000, '{1,1,1}')), (private.allocate_paise(200, '{1,1,1}')),
    (private.allocate_paise(0, '{1,1}')), (private.allocate_paise(50000, '{0,1}')),
    (private.allocate_paise(100000, '{1,2,2}')), (private.allocate_paise(1700, '{5,1,4}'))
  ) as t(x)),
  array['{33400,33300,33300}', '{100,100,0}', '{0,0}', '{0,50000}', '{20000,40000,40000}', '{800,200,700}'],
  'whole rupees, the ones left over to the largest remainders and then to the first'
);
select is(
  (select array_agg(x::text) from (values
    (private.allocate_paise(10050, '{1,1,1}')), (private.allocate_paise(101, '{1,1}'))
  ) as t(x)),
  array['{3350,3350,3350}', '{51,50}'], 'a total with paise is shared out in paise'
);
select throws_ok($$ select private.allocate_paise(100, '{0,0}') $$, 'P0001', null, 'there has to be something to go by');
select throws_ok($$ select private.allocate_paise(100, '{2,-1}') $$, 'P0001', null, 'no weight is negative');

-- 2,000 random totals and weights, up to ₹10 crore in 50 parts.
select setseed(0.473);
select is(
  (select jsonb_build_object(
      'cases', count(*),
      'sum off', count(*) filter (where c.sum_off),
      'negative', count(*) filter (where c.negative),
      'a unit or more off', count(*) filter (where c.far),
      'something for nothing', count(*) filter (where c.unearned)
    )
   from (
     select a.total, a.weights, private.allocate_paise(a.total, a.weights) as parts,
            (select sum(w) from unnest(a.weights) as w) as weight
     from (
       select
         case when n % 3 = 0 then floor(random() * 1e9) else floor(random() * 1e8) * 100 end::bigint as total,
         array(
           select case when random() < 0.1 then 0 else floor(random() * 1e7) end::numeric
           from generate_series(1, 1 + floor(random() * 49)::int + 0 * n)
         ) || 1::numeric as weights
       from generate_series(1, 2000) as n
     ) as a
     offset 0
   ) as b
   cross join lateral (
     select sum(u.p) <> b.total as sum_off, min(u.p) < 0 as negative,
            bool_or(u.w = 0 and u.p <> 0) as unearned,
            max(abs(u.p - b.total * u.w / b.weight)) >= case when b.total % 100 = 0 then 100 else 1 end as far
     from unnest(b.parts, b.weights) as u(p, w)
   ) as c),
  '{"cases": 2000, "sum off": 0, "negative": 0, "a unit or more off": 0, "something for nothing": 0}'::jsonb,
  'shared out exactly, never below zero and always within a unit of the exact part'
);

-- ─── A bill splits itself by dishes ─────────────────────────────────────────
-- Table 5: phone 1 orders Paneer Tikka (₹280) and a full Butter Chicken (₹480), phone 2 two Paneer
-- Tikka (₹560), and staff add a half Butter Chicken (₹280). ₹1,600 and 5% GST: ₹1,680.
select pg_temp.order_at(5, :'d1', :'paneer') as o1 \gset
select pg_temp.order_at(5, :'d2', :'paneer', 2) as o2 \gset
select pg_temp.order_at(5, null, :'chicken', 1, :'half') as o3 \gset
select pg_temp.order_at(5, :'d1', :'chicken', 1, :'full') as o4 \gset
select is(pg_temp.seen(5, :'d1'), 'null'::jsonb, 'nothing to split before there is a bill');
select pg_temp.bill_table(5) as bill5 \gset
select pg_temp.dish_of(:'o1') as paneer1, pg_temp.dish_of(:'o2') as paneer2, pg_temp.dish_of(:'o3') as added,
       pg_temp.dish_of(:'o4') as chicken1 \gset
select is(
  array[pg_temp.split_of(:'bill5'), pg_temp.marks(:'bill5'), pg_temp.shares(:'bill5')],
  array['dishes', 'Paneer Tikka 1, Paneer Tikka 2, Butter Chicken all, Butter Chicken 1', '1:945 2:735'],
  'two phones: each pays for its dishes and half of what staff added, with the tax in proportion'
);
select is(
  (select jsonb_build_object('status', payment_status, 'payments', (select count(*) from public.bill_payments where bill_id = b.id))
   from public.bills b where id = :'bill5'),
  '{"status": "unpaid", "payments": 0}'::jsonb, 'splitting pays for nothing'
);

-- What each phone sees adds up, and nothing tells it who else is there.
select pg_temp.seen(5, :'d1') as seen1 \gset
select is(
  :'seen1'::jsonb,
  jsonb_build_object(
    'mode', 'dishes', 'can_change', true, 'can_stop', false, 'by_dishes', true, 'people', 2,
    'shares', null, 'upi_id', 'p473@okicici',
    'mine', jsonb_build_object(
      'number', 1, 'amount_paise', 94500, 'state', 'unpaid', 'claimed_paise', null,
      'shared_paise', 14000, 'moved_paise', 0,
      'dishes', jsonb_build_array(
        jsonb_build_object('id', :'paneer1'::uuid, 'name', 'Paneer Tikka', 'name_hi', null, 'variant', null,
          'addons', '[]'::jsonb, 'quantity', 1, 'total_paise', 28000, 'shared', false, 'ordered_here', true),
        jsonb_build_object('id', :'added'::uuid, 'name', 'Butter Chicken', 'name_hi', null, 'variant', 'Half',
          'addons', '[]'::jsonb, 'quantity', 1, 'total_paise', 28000, 'shared', true, 'ordered_here', false),
        jsonb_build_object('id', :'chicken1'::uuid, 'name', 'Butter Chicken', 'name_hi', null, 'variant', 'Full',
          'addons', '[]'::jsonb, 'quantity', 1, 'total_paise', 48000, 'shared', false, 'ordered_here', true)
      )
    )
  ),
  'a phone sees its own share, its dishes and the shared ones, and where to pay'
);
select is(
  (select array_agg(pg_temp.seen(5, d)::text like '%' || o || '%')
   from (values (:'d1', :'d2'), (:'d2', :'d1')) as x(d, o)),
  array[false, false], 'no device id reaches a guest'
);
select is(
  array[pg_temp.seen(5, :'d3'), pg_temp.seen(10, :'d1'), pg_temp.seen(5, null)],
  array['null', 'null', 'null']::jsonb[], 'a phone without a dish on the bill, or at another table, sees no split'
);

-- ─── When there is none ─────────────────────────────────────────────────────
-- Table 10: one phone. Table 11: two, but one's order was rejected. Table 12: two, and one's only
-- dish was removed. Table 13: two, and a 100% discount.
select pg_temp.order_at(10, :'d1', :'paneer', 2);
select pg_temp.bill_table(10) as bill10 \gset
select pg_temp.order_at(11, :'d1', :'paneer');
select pg_temp.order_at(11, :'d2', :'paneer') as o112 \gset
update public.orders set status = 'rejected', reject_reason = 'Not seated' where id = :'o112';
select pg_temp.bill_table(11) as bill11 \gset
select pg_temp.order_at(12, :'d1', :'paneer');
select pg_temp.order_at(12, :'d2', :'paneer') as o122 \gset
update public.order_items set status = 'removed', removed_at = now(), removed_reason = 'Out of stock'
where order_id = :'o122';
select pg_temp.bill_table(12) as bill12 \gset
select pg_temp.order_at(13, :'d1', :'paneer');
select pg_temp.order_at(13, :'d2', :'paneer');
select pg_temp.bill_table(13, 'percent', 10000) as bill13 \gset
select is(
  (select array_agg(pg_temp.split_of(b) order by n)
   from unnest(array[:'bill10', :'bill11', :'bill12', :'bill13']::uuid[]) with ordinality as x(b, n)),
  array['not split', 'not split', 'not split', 'not split'],
  'a bill with one phone''s dishes, or nothing to pay, isn''t split by itself'
);
select is(
  array[pg_temp.seen(10, :'d1'), pg_temp.seen(11, :'d2'), pg_temp.seen(13, :'d1')],
  array[
    '{"mode": null, "can_change": true, "can_stop": false, "by_dishes": false, "people": 0, "mine": null,
      "shares": null, "upi_id": "p473@okicici"}',
    'null', 'null'
  ]::jsonb[],
  'its guest may start one; a phone with no dish on the bill, or nothing to pay, gets nothing'
);

-- Starter and takeaway.
select tests.as_service_role();
select public.customer_place_order('P11473C000TABLE5', :'d1', 'p473-c-1', jsonb_build_array(tests.line((:'fx_c'::jsonb ->> 'simple')::uuid)));
select public.customer_place_order('P11473C000TABLE5', :'d2', 'p473-c-2', jsonb_build_array(tests.line((:'fx_c'::jsonb ->> 'simple')::uuid)));
select tests.clear_auth();
update public.restaurants set require_first_order_approval = false where id = :'rest_c';
select id as s_c from public.table_sessions where restaurant_id = :'rest_c' \gset
select pg_temp.call_as(:'c_mgr', format('select public.admin_generate_bill(%L, ''none'', 0, null, false)', :'s_c')) ->> 'bill_id' as bill_c \gset
select pg_temp.call_as(:'mgr', format(
  'select public.staff_place_takeaway(%L, ''p473-takeaway'')', jsonb_build_array(tests.line(:'paneer'))
)) ->> 'session_id' as s_t \gset
select pg_temp.call_as(:'mgr', format('select public.admin_generate_bill(%L, ''none'', 0, null, false)', :'s_t')) ->> 'bill_id' as bill_t \gset
select is(
  array[
    pg_temp.split_of(:'bill_c'), pg_temp.staff_split(:'c_mgr', :'bill_c', 'equal', 2),
    pg_temp.split_of(:'bill_t'), pg_temp.staff_split(:'mgr', :'bill_t', 'equal', 2),
    pg_temp.staff_split(:'mgr', :'bill13', 'equal', 2)
  ],
  array[
    'not split', 'FEATURE_NOT_IN_PLAN split_payments', 'not split', 'INVALID_INPUT bill', 'INVALID_INPUT bill'
  ],
  'Starter, takeaway and a bill of ₹0 are never split, by themselves or by staff'
);
select tests.as_service_role();
select is(
  array[
    public.customer_get_session('P11473C000TABLE5', :'d1') -> 'split',
    public.customer_get_session('P11473C000TABLE5', :'d1') -> 'bill' -> 'bill' -> 'payment_status'
  ],
  array['null', '"unpaid"']::jsonb[], 'a guest of a Starter restaurant sees the bill and nothing new'
);
select tests.clear_auth();
select throws_ok(
  format($$ update public.bills set split_mode = 'equal' where id = %L $$, :'bill_t'),
  '23514', null, 'the table itself refuses a split takeaway bill'
);

-- A failing split never stops a bill. The function is broken inside a savepoint, and put back.
select pg_temp.order_at(14, :'d1', :'paneer');
select pg_temp.order_at(14, :'d2', :'paneer');
savepoint broken;
set local client_min_messages = error;
create or replace function private.split_new_bill(p_bill_id uuid) returns void language plpgsql as $$
begin
  update public.bills set split_mode = 'equal' where id = p_bill_id;
  perform 1 / 0;
end;
$$;
select pg_temp.bill_table(14) as bill14 \gset
select coalesce((select split_of from pg_temp.split_of(:'bill14')), 'no bill') as broken_split,
       (select status::text from public.bills where id = :'bill14') as broken_status \gset
rollback to savepoint broken;
select is(
  array[:'broken_status', :'broken_split'], array['active', 'not split'],
  'when the split fails the bill is made all the same, without one'
);

-- ─── Guests change it ───────────────────────────────────────────────────────
select is(pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true), 'changed', 'a guest shares a dish they ordered');
-- Shared: ₹480 + ₹280 = ₹760. Phone 1: 2 × 280 + 760 = 1,320 of 3,200, phone 2: 1,880.
select is(
  array[pg_temp.marks(:'bill5'), pg_temp.shares(:'bill5')],
  array['Paneer Tikka 1, Paneer Tikka 2, Butter Chicken all, Butter Chicken all', '1:693 2:987'],
  'everyone pays a part of it'
);
select is(
  array[
    pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true),
    pg_temp.guest_shares_dish(5, :'d1', :'paneer2', true),
    pg_temp.guest_shares_dish(5, :'d1', :'added', false),
    pg_temp.guest_shares_dish(5, :'d3', :'chicken1', false),
    pg_temp.guest_shares_dish(10, :'d1', :'chicken1', false),
    pg_temp.guest_shares_dish(5, :'d1', gen_random_uuid(), true),
    pg_temp.guest_shares_dish(5, :'d1', :'chicken1', null)
  ],
  array['same', 'NOT_YOUR_ITEM', 'NOT_YOUR_ITEM', 'NOT_FOUND', 'SPLIT_CHANGED', 'NOT_YOUR_ITEM', 'INVALID_INPUT shared'],
  'but only their own dishes: not another phone''s, nor what staff added, nor from another table'
);
select is(pg_temp.guest_shares_dish(5, :'d1', :'chicken1', false), 'changed', 'and takes it back');
select is(pg_temp.shares(:'bill5'), '1:945 2:735', 'as it was');

select is(
  array[
    pg_temp.guest_split(5, :'d2', 'equal', 1), pg_temp.guest_split(5, :'d2', 'equal', 21),
    pg_temp.guest_split(5, :'d2', 'equal'), pg_temp.guest_split(5, :'d2', 'percent'),
    pg_temp.guest_split(5, :'d2', null), pg_temp.guest_split(5, :'d3', 'equal', 2)
  ],
  array['INVALID_INPUT people', 'INVALID_INPUT people', 'INVALID_INPUT people', 'INVALID_INPUT mode', 'INVALID_INPUT mode', 'NOT_FOUND'],
  'equally between 2 and 20 people, and only for who is on the bill'
);
select is(pg_temp.guest_split(5, :'d2', 'equal', 3), 'changed', 'a guest divides the bill equally');
select is(
  array[pg_temp.split_of(:'bill5'), pg_temp.shares(:'bill5')], array['equal', '1:560 2:560 3:560'],
  'between three people, though two ordered'
);
select is(
  array[pg_temp.seen(5, :'d2') -> 'mine' -> 'number', pg_temp.seen(5, :'d2') -> 'mine' -> 'dishes', pg_temp.seen(5, :'d2') -> 'people'],
  array['2', '[]', '3']::jsonb[], 'each phone keeps its number, and no dishes are listed'
);
select is(pg_temp.guest_split(5, :'d1', 'equal', 3), 'same', 'the same again changes nothing');
select is(
  array[pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true), pg_temp.guest_split(5, :'d1', 'none')],
  array['SPLIT_CHANGED', 'INVALID_INPUT mode'],
  'no dish changes hands then, and guests can''t stop a split they didn''t start'
);
select pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true);
select is(pg_temp.guest_split(5, :'d1', 'dishes'), 'changed', 'back to by dishes');
select is(pg_temp.shares(:'bill5'), '1:945 2:735', 'with every dish where it was');

-- One phone: a split of their own, equally only, which they can also stop.
select is(
  array[
    pg_temp.guest_split(10, :'d1', 'none'), pg_temp.guest_split(10, :'d1', 'dishes'),
    pg_temp.guest_split(10, :'d1', 'equal', 2)
  ],
  array['same', 'INVALID_INPUT mode', 'changed'], 'a table with one phone splits equally'
);
select is(
  array[pg_temp.split_of(:'bill10'), pg_temp.shares(:'bill10')], array['equal, by a guest', '1:294 2:294'],
  'between two'
);
select is(
  array[pg_temp.seen(10, :'d1') -> 'can_stop', pg_temp.seen(5, :'d1') -> 'can_stop'], array['true', 'false']::jsonb[],
  'and the phone knows it may stop it'
);
select is(pg_temp.guest_split(10, :'d1', 'none'), 'changed', 'it stops');
select is(
  array[pg_temp.split_of(:'bill10'), pg_temp.shares(:'bill10')], array['not split', null], 'and nothing is left of it'
);

-- Fewer people than phones: the last one has no share, and sees the list instead.
select is(pg_temp.order_at(15, :'d1', :'paneer') is not null, true, 'three phones at table 15');
select pg_temp.order_at(15, :'d2', :'paneer');
select pg_temp.order_at(15, :'d3', :'paneer');
select pg_temp.bill_table(15) as bill15 \gset
select is(pg_temp.shares(:'bill15'), '1:294 2:294 3:294', 'three phones, three shares');
select pg_temp.guest_split(15, :'d1', 'equal', 2);
select is(
  (select jsonb_build_object('mine', s -> 'mine', 'shares', s -> 'shares', 'can_change', s -> 'can_change')
   from pg_temp.seen(15, :'d3') as s),
  '{"mine": null, "can_change": true, "shares": [{"number": 1, "amount_paise": 44100, "state": "unpaid"},
    {"number": 2, "amount_paise": 44100, "state": "unpaid"}]}'::jsonb,
  'a phone left out sees every share''s number, amount and state, and may still change the number'
);
select is(pg_temp.guest_paid(15, :'d3', 44100), 'SPLIT_CHANGED', 'it has no share to say it paid');

-- Another restaurant's QR code, a wrong one, and an hour later.
select is(
  array[
    pg_temp.said(pg_temp.call_as(null, format('select public.customer_split_bill(%L, %L, ''equal'', 2)', 'P11473B000TABLE5', :'d1'))),
    pg_temp.said(pg_temp.call_as(null, format('select public.customer_split_bill(%L, %L, ''equal'', 2)', 'P11473A000NOSUCH', :'d1'))),
    pg_temp.said(pg_temp.call_as(null, format('select public.customer_split_bill(%L, %L, ''equal'', 2)', 'P11473A000TABLE5', 'not-a-device')))
  ],
  array['NOT_FOUND', 'TABLE_NOT_FOUND', 'INVALID_INPUT device_id'], 'guests reach only their own bill, through their table''s code'
);
update public.table_sessions set billed_at = now() - interval '61 minutes'
where id = (select session_id from public.bills where id = :'bill15');
select is(
  array[pg_temp.guest_split(15, :'d1', 'equal', 4), pg_temp.guest_paid(15, :'d1', 44100), pg_temp.seen(15, :'d1')::text],
  array['NOT_FOUND', 'NOT_FOUND', 'null'], 'an hour after the bill it is gone from the phone, and so are its buttons'
);

-- ─── Who may use the functions ──────────────────────────────────────────────
select is(
  (select array_agg(distinct array[
     has_function_privilege('anon', f, 'execute'), has_function_privilege('authenticated', f, 'execute'),
     has_function_privilege('service_role', f, 'execute')
   ]::text)
   from unnest(array['public.customer_split_bill(text,text,text,int)', 'public.customer_share_dish(text,text,uuid,boolean)',
     'public.customer_claim_share(text,text,bigint)']) as f),
  array['{f,f,t}'], 'guests'' functions are for the server alone'
);
select is(
  (select array_agg(distinct r) from (
    select unnest(array[
      pg_temp.staff_split(u, :'bill5', 'equal', 2), pg_temp.move_dish(u, :'bill5', :'chicken1', 2),
      pg_temp.move_share(u, :'bill5', 1), pg_temp.receive(u, :'bill5', 1, 94500), pg_temp.undo(u, :'bill5', 1),
      pg_temp.said(pg_temp.call_as(u, format('select public.admin_close_split(%L)', :'bill5')))
    ]) as r
    from unnest(array[:'waiter', :'kitchen']::uuid[]) as u
  ) as x),
  array['FORBIDDEN'], 'waiters and the kitchen can''t touch a split'
);
select is(
  (select array_agg(distinct r) from unnest(array[
    pg_temp.staff_split(:'b_mgr', :'bill5', 'equal', 2), pg_temp.move_dish(:'b_mgr', :'bill5', :'chicken1', 2),
    pg_temp.move_share(:'b_mgr', :'bill5', 1), pg_temp.receive(:'b_mgr', :'bill5', 1, 94500), pg_temp.undo(:'b_mgr', :'bill5', 1),
    pg_temp.said(pg_temp.call_as(:'b_mgr', format('select public.admin_close_split(%L)', :'bill5')))
  ]) as r),
  array['NOT_FOUND'], 'another restaurant''s manager doesn''t find the bill'
);
select is(pg_temp.shares(:'bill5'), '1:945 2:735', 'and nothing moved');

-- ─── Staff move dishes ──────────────────────────────────────────────────────
select is(pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 2), 'changed', 'the Butter Chicken to share 2');
-- Phone 1: 2 × 280 + 280 = 840 of 3,200; share 2: 2 × 1,040 + 280 = 2,360.
select is(pg_temp.shares(:'bill5'), '1:441 2:1239', 'takes its price along');
select is(
  array[pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true), pg_temp.guest_shares_dish(5, :'d1', :'chicken1', false)],
  array['SPLIT_CHANGED', 'SPLIT_CHANGED'], 'the guest who ordered it can''t take it from there'
);
select is(
  (select jsonb_agg(d -> 'name') from jsonb_array_elements(pg_temp.seen(5, :'d2') -> 'mine' -> 'dishes') as d
   where not (d ->> 'shared')::boolean and not (d ->> 'ordered_here')::boolean),
  '["Butter Chicken"]'::jsonb, 'whoever has it now sees it, without a button'
);
select is(pg_temp.move_dish(:'owner', :'bill5', :'chicken1', 3), 'changed', 'to a new share');
-- K = 3: 3 × 280 + 280 = 1,120, 3 × 560 + 280 = 1,960, 3 × 480 + 280 = 1,720 of 4,800 on ₹1,680.
select is(pg_temp.shares(:'bill5'), '1:392 2:686 3:602', 'which pays a third of what is shared too');
select is(pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', null), 'changed', 'shared by all');
select is(pg_temp.shares(:'bill5'), '1:693 2:987', 'the new share goes with its last dish');
select is(
  array[
    pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', null),
    pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 0), pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 51),
    pg_temp.move_dish(:'mgr', :'bill5', (select id from public.order_items where session_id = (select session_id from public.bills where id = :'bill15') limit 1), 1),
    pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_move_split_dishes(%L, ''[]'')', :'bill5'))),
    pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_move_split_dishes(%L, %L)', :'bill5',
      jsonb_build_array(jsonb_build_object('order_item_id', :'chicken1', 'share_number', 1), jsonb_build_object('order_item_id', :'chicken1', 'share_number', 2))))),
    pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_move_split_dishes(%L, %L)', :'bill5',
      jsonb_build_array(jsonb_build_object('order_item_id', :'chicken1', 'share', 1)))))
  ],
  array['same', 'INVALID_INPUT share_number', 'INVALID_INPUT share_number', 'INVALID_INPUT order_item_id',
        'INVALID_INPUT dishes', 'INVALID_INPUT order_item_id', 'INVALID_INPUT share'],
  'only this bill''s dishes, once each, to shares 1 to 50'
);
-- Several at once, as the box saves them.
select is(
  pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_move_split_dishes(%L, %L)', :'bill5', jsonb_build_array(
    jsonb_build_object('order_item_id', :'chicken1', 'share_number', 1),
    jsonb_build_object('order_item_id', :'added', 'share_number', 2)
  )))),
  'changed', 'one save for the whole box'
);
select is(pg_temp.shares(:'bill5'), '1:798 2:882', 'nothing shared: each pays for its own, and the tax on it');
select is(
  (select jsonb_build_object('who', a.actor_label, 'dishes', a.after -> 'dishes') from public.audit_logs a
   where a.entity_id = :'bill5' and a.action = 'bill.dishes_moved' and jsonb_array_length(a.after -> 'dishes') = 2),
  '{"who": "Mgr", "dishes": [
    {"name": "Butter Chicken", "variant": "Full", "quantity": 1, "from": null, "to": 1},
    {"name": "Butter Chicken", "variant": "Half", "quantity": 1, "from": null, "to": 2}]}'::jsonb,
  'who moved what is in the history'
);
select pg_temp.move_dish(:'mgr', :'bill5', :'added', null);
select is(pg_temp.shares(:'bill5'), '1:945 2:735', 'back where it started');

-- Staff start one where a phone is alone: two shares, the second empty until a dish goes there.
select is(pg_temp.staff_split(:'mgr', :'bill10', 'dishes'), 'changed', 'by dishes at a table with one phone');
select is(pg_temp.shares(:'bill10'), '1:588 2:0', 'makes at least two shares');
select is(
  array[pg_temp.receive(:'mgr', :'bill10', 2, 0), pg_temp.seen(10, :'d1') ->> 'can_stop', pg_temp.guest_split(10, :'d1', 'none')],
  array['INVALID_INPUT amount_paise', 'false', 'INVALID_INPUT mode'],
  'there is nothing to receive for an empty one, and guests can''t stop what staff started'
);
select is(
  array[pg_temp.staff_split(:'mgr', :'bill10', 'none'), pg_temp.split_of(:'bill10')], array['changed', 'not split'],
  'staff can'
);

-- ─── "Move to the others" before anything is received ───────────────────────
-- Table 16: three phones, ₹280, ₹560 and ₹480; ₹1,320 and 5% is ₹1,386.
select pg_temp.order_at(16, :'d1', :'paneer') as o161 \gset
select pg_temp.order_at(16, :'d2', :'paneer', 2) as o162 \gset
select pg_temp.order_at(16, :'d3', :'chicken', 1, :'full') as o163 \gset
select pg_temp.bill_table(16) as bill16 \gset
select is(pg_temp.shares(:'bill16'), '1:294 2:588 3:504', 'three phones, each its own');
select is(pg_temp.move_share(:'mgr', :'bill16', 3), 'changed', 'the third guest left');
select is(
  array[pg_temp.shares(:'bill16'), pg_temp.marks(:'bill16')],
  array['1:546 2:840', 'Paneer Tikka 1, Paneer Tikka 2, Butter Chicken all'], 'the others share their dish'
);
select is(
  (select jsonb_build_array(s -> 'mine', jsonb_array_length(s -> 'shares')) from pg_temp.seen(16, :'d3') as s),
  '[null, 2]'::jsonb, 'the phone that left has no share any more'
);
select is(
  array[
    pg_temp.guest_shares_dish(16, :'d3', pg_temp.dish_of(:'o163'), false), pg_temp.guest_shares_dish(16, :'d1', pg_temp.dish_of(:'o161'), true),
    pg_temp.shares(:'bill16')
  ],
  array['SPLIT_CHANGED', 'changed', '1:399 2:987'], 'and a change by the others doesn''t bring it back'
);
select pg_temp.guest_shares_dish(16, :'d1', pg_temp.dish_of(:'o161'), false);
select is(
  array[
    pg_temp.move_share(:'mgr', :'bill16', 3), pg_temp.move_share(:'mgr', :'bill16', null), pg_temp.move_share(:'mgr', :'bill16', 2),
    pg_temp.shares(:'bill16'), pg_temp.move_share(:'mgr', :'bill16', 1)
  ],
  array['SPLIT_CHANGED', 'SPLIT_CHANGED', 'changed', '1:1386', 'NO_OTHER_SHARE'], 'the last one pays it all, and has nobody to pass it to'
);
select pg_temp.staff_split(:'mgr', :'bill16', 'equal', 4);
select is(
  array[pg_temp.shares(:'bill16'), pg_temp.move_share(:'mgr', :'bill16', 2), pg_temp.shares(:'bill16')],
  array['1:347 2:347 3:346 4:346', 'changed', '1:462 3:462 4:462'], 'in an equal split, those who stay divide it again'
);

-- ─── "I've paid" ────────────────────────────────────────────────────────────
select is(pg_temp.guest_paid(5, :'d2', 73400), 'SPLIT_CHANGED', 'the amount has to be the share''s still');
select is(pg_temp.guest_paid(5, :'d2', 73500), 'changed', 'phone 2 says it paid');
select is(
  array[pg_temp.split_of(:'bill5'), pg_temp.shares(:'bill5')], array['dishes, closed', '1:945 2:735?'], 'a note, which closes the split for guests'
);
select is(
  (select jsonb_build_object('status', b.payment_status, 'payments', (select count(*) from public.bill_payments p where p.bill_id = b.id),
     'claimed', (select claimed_paise from public.bill_shares s where s.bill_id = b.id and s.share_number = 2),
     'history', (select jsonb_build_array(a.actor_type, a.after) from public.audit_logs a where a.entity_id = b.id and a.action = 'bill.share_claimed'))
   from public.bills b where b.id = :'bill5'),
  '{"status": "unpaid", "payments": 0, "claimed": 73500, "history": ["customer", {"share_number": 2, "amount_paise": 73500}]}'::jsonb,
  'it is no payment, and the history has it'
);
select is(
  array[
    pg_temp.guest_paid(5, :'d2', 73500), pg_temp.guest_split(5, :'d1', 'equal', 2), pg_temp.guest_split(5, :'d2', 'dishes'),
    pg_temp.guest_shares_dish(5, :'d1', :'chicken1', true), pg_temp.seen(5, :'d1') ->> 'can_change', pg_temp.seen(5, :'d2') -> 'mine' ->> 'state'
  ],
  array['same', 'SPLIT_CLOSED', 'SPLIT_CLOSED', 'SPLIT_CLOSED', 'false', 'claimed'], 'no guest changes the split any more'
);
select is(pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 2), 'changed', 'staff still do');
select is(
  array[pg_temp.shares(:'bill5'), pg_temp.seen(5, :'d2') -> 'mine' ->> 'claimed_paise', pg_temp.split_of(:'bill5')],
  array['1:441 2:1239?', '73500', 'dishes, closed'], 'and the note keeps the amount the phone had shown'
);
select pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 1);
select is(pg_temp.guest_paid(5, :'d1', 94500), 'changed', 'the other guest may still say so');

-- Printed shares close it too.
select pg_temp.staff_split(:'mgr', :'bill10', 'equal', 2);
select is(pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_close_split(%L)', :'bill10'))), 'same', 'printing the shares');
select is(
  array[pg_temp.split_of(:'bill10'), pg_temp.guest_split(10, :'d1', 'equal', 3), pg_temp.staff_split(:'mgr', :'bill10', 'equal', 3)],
  array['equal, closed', 'SPLIT_CLOSED', 'changed'], 'closes the split for guests, and not for staff'
);
select is(
  array[pg_temp.staff_split(:'mgr', :'bill10', 'none'), pg_temp.split_of(:'bill10'),
        pg_temp.said(pg_temp.call_as(:'mgr', format('select public.admin_close_split(%L)', :'bill10')))],
  array['changed', 'not split', 'SPLIT_CHANGED'], 'without a split there is none to print'
);

-- ─── Receiving ──────────────────────────────────────────────────────────────
select is(
  array[
    pg_temp.receive(:'mgr', :'bill5', 2, 73400), pg_temp.receive(:'mgr', :'bill5', 7, 73500), pg_temp.receive(:'mgr', :'bill5', 2, null),
    pg_temp.receive(:'mgr', :'bill5', 2, 73500, 'cheque'), pg_temp.receive(:'mgr', :'bill5', 2, 73500, null),
    pg_temp.receive(:'mgr', :'bill5', 2, 73500, 'upi', repeat('x', 101))
  ],
  array['SPLIT_CHANGED', 'SPLIT_CHANGED', 'SPLIT_CHANGED', 'INVALID_INPUT mode', 'INVALID_INPUT mode', 'INVALID_INPUT reference'],
  'a share is received for the amount the screen showed, and nothing else'
);
select is(pg_temp.receive(:'mgr', :'bill5', 2, 73500, 'upi', '  UTR  42 '), 'unpaid, 94500 due', 'share 2 is in');
select results_eq(
  format($f$ select b.payment_status::text, b.paid_at, p.mode::text, p.amount_paise, p.reference, p.recorded_by, p.is_void, s.share_number
             from public.bills b join public.bill_payments p on p.bill_id = b.id join public.bill_shares s on s.id = p.share_id
             where b.id = %L $f$, :'bill5'),
  format($f$ values ('unpaid', null::timestamptz, 'upi', 73500::bigint, 'UTR 42', %L::uuid, false, 2) $f$, :'mgr'),
  'as one payment of that share; the bill waits for the rest'
);
select is(pg_temp.shares(:'bill5'), '1:945? 2:735!', 'nobody else''s amount changed');
select is(pg_temp.receive(:'owner', :'bill5', 2, 73500), 'SHARE_RECEIVED', 'a second press is refused');
select is(pg_temp.guest_paid(5, :'d2', 73500), 'SHARE_RECEIVED', 'and the guest has nothing left to say');
select is(
  array[
    pg_temp.staff_split(:'mgr', :'bill5', 'dishes'), pg_temp.staff_split(:'mgr', :'bill5', 'none'),
    pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 2), pg_temp.move_share(:'mgr', :'bill5', 2)
  ],
  array['SPLIT_LOCKED', 'SPLIT_LOCKED', 'SPLIT_LOCKED', 'SHARE_RECEIVED'], 'no dish moves from here, and a received share stays'
);
select is(pg_temp.move_share(:'mgr', :'bill5', 1), 'NO_OTHER_SHARE', 'the only share left has nobody to go to');
select is(
  (select jsonb_build_array(a.after -> 'share_number', a.after -> 'payment_status', a.after -> 'due_paise', a.after -> 'payments' -> 0 -> 'mode')
   from public.audit_logs a where a.entity_id = :'bill5' and a.action = 'payment.recorded'),
  '[2, "unpaid", 94500, "upi"]'::jsonb, 'the history names the share'
);

-- Undoing it: the payment stays, void, and the share can be received again.
select is(pg_temp.undo(:'mgr', :'bill5', 2), '168000 due', 'the UPI payment had failed');
select is(
  (select jsonb_agg(jsonb_build_array(p.is_void, p.amount_paise)) from public.bill_payments p where p.bill_id = :'bill5'),
  '[[true, 73500]]'::jsonb, 'it stays as a void payment'
);
select is(
  array[pg_temp.shares(:'bill5'), pg_temp.undo(:'mgr', :'bill5', 2), pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 2)],
  array['1:945? 2:735?', 'PAYMENT_UNDONE', 'changed'], 'a second undo is refused, and with nothing received dishes move again'
);
select pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 1);
select is(
  (select a.before ->> 'payment_id' from public.audit_logs a where a.entity_id = :'bill5' and a.action = 'payment.undone'),
  (select p.id::text from public.bill_payments p where p.bill_id = :'bill5' and p.is_void),
  'the history says which payment, so a void bill still tells it from money that came in'
);
select is(
  (select jsonb_build_array(a.before - 'payment_id', a.after) from public.audit_logs a where a.entity_id = :'bill5' and a.action = 'payment.undone'),
  '[{"share_number": 2, "mode": "upi", "amount_paise": 73500, "reference": "UTR 42"}, {"share_number": 2, "due_paise": 168000}]'::jsonb,
  'undoing is in the history'
);
select is(
  array[pg_temp.receive(:'mgr', :'bill5', 2, 73500, 'cash'), pg_temp.receive(:'mgr', :'bill5', 1, 94500, 'card')],
  array['unpaid, 94500 due', 'paid, 0 due'], 'received again, and the other one: the bill is Paid'
);
select is(
  (select jsonb_build_object('status', b.payment_status, 'when', b.paid_at is not null,
     'live', (select sum(amount_paise) from public.bill_payments p where p.bill_id = b.id and not p.is_void))
   from public.bills b where b.id = :'bill5'),
  '{"status": "paid", "when": true, "live": 168000}'::jsonb, 'with exactly its total received'
);
select is(
  array[
    pg_temp.undo(:'mgr', :'bill5', 1), pg_temp.receive(:'mgr', :'bill5', 1, 94500), pg_temp.staff_split(:'mgr', :'bill5', 'equal', 2),
    pg_temp.move_dish(:'mgr', :'bill5', :'chicken1', 2), pg_temp.guest_split(5, :'d1', 'equal', 2), pg_temp.guest_paid(5, :'d1', 94500)
  ],
  array['SPLIT_PAID', 'BILL_ALREADY_PAID', 'BILL_ALREADY_PAID', 'BILL_ALREADY_PAID', 'BILL_ALREADY_PAID', 'BILL_ALREADY_PAID'],
  'a paid bill is corrected only by voiding it'
);
select is(
  (select jsonb_build_array(s -> 'mine' -> 'state', s -> 'can_change', s -> 'upi_id') from pg_temp.seen(5, :'d1') as s),
  '["received", false, null]'::jsonb, 'the phone sees its share received, and nowhere left to pay'
);

-- ─── After the first receipt ────────────────────────────────────────────────
-- Table 17: as table 16, ₹294, ₹588 and ₹504, with share 1 received and share 2's guest saying so.
select pg_temp.order_at(17, :'d1', :'paneer') as o171 \gset
select pg_temp.order_at(17, :'d2', :'paneer', 2);
select pg_temp.order_at(17, :'d3', :'chicken', 1, :'full');
select pg_temp.bill_table(17) as bill17 \gset
select pg_temp.guest_paid(17, :'d2', 58800);
select pg_temp.receive(:'mgr', :'bill17', 1, 29400, 'cash');
select is(pg_temp.seen(17, :'d3') ->> 'can_change', 'false', 'the first receipt locks it for guests');
select is(pg_temp.move_share(:'mgr', :'bill17', 3), 'changed', 'the third guest left');
select is(
  array[pg_temp.shares(:'bill17'), pg_temp.marks(:'bill17')],
  array['1:294! 2:1092?', 'Paneer Tikka 1, Paneer Tikka 2, Butter Chicken 3'],
  'its amount goes to who still has to pay, the received share stays, and no dish moves'
);
select is(
  (select jsonb_build_array(m -> 'amount_paise', m -> 'moved_paise', m -> 'claimed_paise')
   from (select pg_temp.seen(17, :'d2') -> 'mine' as m) as x),
  '[109200, 50400, 58800]'::jsonb, 'the guest sees what came from another share'
);
select is(pg_temp.staff_split(:'mgr', :'bill17', 'equal', 3), 'changed', 'the rest equally between three');
select is(
  array[pg_temp.shares(:'bill17'), pg_temp.split_of(:'bill17')],
  array['1:294! 2:364? 3:364 4:364', 'equal, closed'], 'the lowest numbers no received share has, and share 2 keeps its note'
);
select is(pg_temp.move_share(:'mgr', :'bill17', 4), 'changed', 'one of them leaves');
select is(pg_temp.shares(:'bill17'), '1:294! 2:546? 3:546', 'the other two pay its part');
select is(pg_temp.receive(:'mgr', :'bill17', 3, 36400), 'SPLIT_CHANGED', 'the old amount isn''t taken');
select is(
  array[pg_temp.receive(:'mgr', :'bill17', 3, 54600), pg_temp.staff_split(:'mgr', :'bill17', 'equal', 2), pg_temp.shares(:'bill17')],
  array['unpaid, 54600 due', 'changed', '1:294! 2:273? 3:546! 4:273'], 'and the rest can be divided once more'
);
-- Undone back to nothing received, a dish may move again: the share that was moved stays gone.
select pg_temp.undo(:'mgr', :'bill17', 1), pg_temp.undo(:'mgr', :'bill17', 3);
select is(
  array[pg_temp.staff_split(:'mgr', :'bill17', 'dishes'), pg_temp.shares(:'bill17')],
  array['changed', '1:294 2:588? 3:504'], 'by dishes again once nothing is received'
);
select pg_temp.receive(:'mgr', :'bill17', 1, 29400), pg_temp.move_share(:'mgr', :'bill17', 3), pg_temp.undo(:'mgr', :'bill17', 1);
select is(pg_temp.move_dish(:'mgr', :'bill17', pg_temp.dish_of(:'o171'), null), 'changed', 'a dish moves after an undo');
-- ₹280 + ₹480 are shared now: 760 and 2 × 560 + 760 = 1,880 of 2,640 on ₹1,386.
select is(
  array[pg_temp.shares(:'bill17'), pg_temp.marks(:'bill17')],
  array['1:399 2:987?', 'Paneer Tikka all, Paneer Tikka 2, Butter Chicken all'], 'a share moved to the others doesn''t come back'
);

-- Table 21: as table 16. Divided equally once the second guest left, the other two keep their shares.
select pg_temp.order_at(21, :'d1', :'paneer') as o211 \gset
select pg_temp.order_at(21, :'d2', :'paneer', 2) as o212 \gset
select pg_temp.order_at(21, :'d3', :'chicken', 1, :'full') as o213 \gset
select pg_temp.bill_table(21) as bill21 \gset
select pg_temp.move_share(:'mgr', :'bill21', 2);
select is(
  array[
    pg_temp.guest_split(21, :'d1', 'equal', 2), pg_temp.shares(:'bill21'),
    pg_temp.seen(21, :'d3') -> 'mine' ->> 'number', jsonb_typeof(pg_temp.seen(21, :'d2') -> 'mine')
  ],
  array['changed', '1:693 3:693', '3', 'null'], 'equal parts go to the shares still to pay, not to who left'
);
select is(
  array[pg_temp.guest_split(21, :'d3', 'equal', 3), pg_temp.shares(:'bill21')],
  array['changed', '1:462 2:462 3:462'], 'one more person gets the lowest number nobody has'
);
-- A share moved to the others after a receipt that was undone since: its dish can have a new one, of
-- the same number too.
select pg_temp.staff_split(:'mgr', :'bill21', 'dishes'), pg_temp.move_dish(:'mgr', :'bill21', pg_temp.dish_of(:'o212'), 2);
select pg_temp.receive(:'mgr', :'bill21', 1, 29400), pg_temp.move_share(:'mgr', :'bill21', 3), pg_temp.undo(:'mgr', :'bill21', 1);
select is(
  array[pg_temp.shares(:'bill21'), pg_temp.marks(:'bill21')],
  array['1:294 2:1092', 'Paneer Tikka 1, Paneer Tikka 2, Butter Chicken 3'], 'the third share is gone, its dish still says so'
);
select is(
  array[pg_temp.move_dish(:'mgr', :'bill21', pg_temp.dish_of(:'o213'), 3), pg_temp.shares(:'bill21'), pg_temp.marks(:'bill21')],
  array['changed', '1:294 2:588 3:504', 'Paneer Tikka 1, Paneer Tikka 2, Butter Chicken 3'], 'and back for its dish'
);
-- Only an extra share is left, and then its one dish is shared by all.
select pg_temp.move_dish(:'mgr', :'bill21', pg_temp.dish_of(:'o211'), 4);
select pg_temp.move_share(:'mgr', :'bill21', 1), pg_temp.move_share(:'mgr', :'bill21', 2), pg_temp.move_share(:'mgr', :'bill21', 3);
select is(
  array[pg_temp.shares(:'bill21'), pg_temp.move_dish(:'mgr', :'bill21', pg_temp.dish_of(:'o211'), null), pg_temp.shares(:'bill21')],
  array['4:1386', 'changed', '4:1386'], 'whoever is left still pays it all'
);
select pg_temp.call_as(:'mgr', format('select public.admin_void_bill(%L, %L, false)', :'bill21', 'Test bill'));

-- The whole rest in one payment.
select pg_temp.receive(:'mgr', :'bill17', 1, 39900);
select is(
  array[
    pg_temp.pay_rest(:'mgr', :'bill17', '[{"mode": "cash", "amount_paise": 138600}]'),
    pg_temp.pay_rest(:'mgr', :'bill17', '[{"mode": "cash", "amount_paise": 0}]'),
    pg_temp.pay_rest(:'mgr', :'bill17', '[{"mode": "cash", "amount_paise": 50000}, {"mode": "upi", "amount_paise": 48700}]')
  ],
  array['PAYMENT_MISMATCH 98700', 'INVALID_INPUT amount_paise', 'paid'], 'Record payment takes what is still due'
);
select is(
  (select jsonb_build_object('rest', a.after -> 'rest_paise', 'payments', jsonb_array_length(a.after -> 'payments'))
   from public.audit_logs a where a.entity_id = :'bill17' and a.action = 'payment.recorded' and a.after ? 'rest_paise'),
  '{"rest": 98700, "payments": 2}'::jsonb, 'and says it was the rest'
);
-- With nothing received it takes the whole bill, split or not, as it always did.
select is(
  array[
    pg_temp.pay_rest(:'mgr', :'bill16', '[{"mode": "upi", "amount_paise": 100000}]'),
    pg_temp.pay_rest(:'mgr', :'bill16', '[{"mode": "upi", "amount_paise": 138600}]'),
    pg_temp.pay_rest(:'mgr', :'bill13', '[{"mode": "cash", "amount_paise": 0}]')
  ],
  array['PAYMENT_MISMATCH 138600', 'paid', 'paid'], 'a bill paid in one go, and one of ₹0'
);
select is(
  (select jsonb_build_array(a.before, a.after) from public.audit_logs a where a.entity_id = :'bill16' and a.action = 'payment.recorded'),
  jsonb_build_array(
    '{"payment_status": "unpaid"}'::jsonb,
    jsonb_build_object('payment_status', 'paid', 'invoice_number', (select invoice_number from public.bills where id = :'bill16'),
      'grand_total_paise', 138600, 'payments', '[{"mode": "upi", "amount_paise": 138600, "reference": null}]'::jsonb)
  ), 'with the same words in its history as before'
);

-- ─── Support sessions ───────────────────────────────────────────────────────
select tests.create_platform_admin('p473-team@admin.test') as team \gset
select pg_temp.call_as(:'owner', 'select to_jsonb(public.admin_allow_support_access(1))') is not null as allowed \gset
select tests.authenticate_as_platform_admin(:'team');
select public.platform_start_support_session(:'rest_a', 'Priya') is not null as started \gset
select throws_ok(sql, 'P0001', 'SUPPORT_REFUSED', 'a support session can''t ' || label)
from (values
  ('split a bill', format('select public.admin_split_bill(%L, ''equal'', 2)', :'bill11')),
  ('move a dish', format('select public.admin_move_split_dishes(%L, ''[]'')', :'bill11')),
  ('move a share', format('select public.admin_move_split_share(%L, 1)', :'bill11')),
  ('print the shares', format('select public.admin_close_split(%L)', :'bill11')),
  ('receive a share', format('select public.admin_receive_share(%L, 1, 100, ''upi'')', :'bill11')),
  ('undo a payment', format('select public.admin_undo_share_payment(%L, gen_random_uuid())', :'bill11'))
) as t(label, sql);
select is(
  public.admin_get_bill(:'bill5') -> 'split' ->> 'mode', 'dishes', 'but reads how a bill was split'
);
select tests.clear_auth();
update public.support_sessions set ended_at = now() where restaurant_id = :'rest_a';

-- ─── The bill page ──────────────────────────────────────────────────────────
-- Table 18: two phones and a dish staff added, ₹280 each: ₹882. Share 1 received twice, as its first
-- payment was undone; share 2's guest says they paid.
select pg_temp.order_at(18, :'d1', :'paneer') as o181 \gset
select pg_temp.order_at(18, :'d2', :'paneer') as o182 \gset
select pg_temp.order_at(18, null, :'paneer') as o183 \gset
select pg_temp.bill_table(18) as bill18 \gset
select is(pg_temp.shares(:'bill18'), '1:441 2:441', 'table 18');
select pg_temp.receive(:'mgr', :'bill18', 1, 44100, 'card'), pg_temp.undo(:'mgr', :'bill18', 1), pg_temp.guest_paid(18, :'d2', 44100);
select pg_temp.receive(:'mgr', :'bill18', 1, 44100, 'cash', 'note 7');
select pg_temp.call_as(:'mgr', format('select public.admin_get_bill(%L)', :'bill18')) as detail \gset
select is(
  (:'detail'::jsonb -> 'split') #- '{shares,0,payment,id}' #- '{shares,0,payment,created_at}' #- '{shares,1,claimed_at}' #- '{closed_at}',
  jsonb_build_object(
    'mode', 'dishes',
    'shares', jsonb_build_array(
      jsonb_build_object('number', 1, 'amount_paise', 44100, 'moved_paise', 0, 'claimed_at', null, 'claimed_paise', null, 'payment', '{"mode": "cash"}'::jsonb),
      jsonb_build_object('number', 2, 'amount_paise', 44100, 'moved_paise', 0, 'claimed_paise', 44100, 'payment', null)
    ),
    'dishes', (select jsonb_agg(jsonb_build_object('id', pg_temp.dish_of(o), 'name', 'Paneer Tikka', 'variant', null, 'addons', '[]'::jsonb,
      'quantity', 1, 'total_paise', 28000, 'share_number', s) order by n)
      from (values (1, :'o181'::uuid, 1), (2, :'o182'::uuid, 2), (3, :'o183'::uuid, null)) as x(n, o, s))
  ),
  'staff see each share, what its guest said, its payment, and whose each dish is'
);
select is(
  (select jsonb_build_object('received', d -> 'received_paise', 'moved', d ? 'updated_at',
     'payments', (select jsonb_agg(jsonb_build_array(p -> 'mode', p -> 'is_void', p -> 'share_number') order by p ->> 'is_void' desc)
                  from jsonb_array_elements(d -> 'payments') as p))
   from (select :'detail'::jsonb as d) as x),
  '{"received": 44100, "moved": true, "payments": [["card", true, 1], ["cash", false, 1]]}'::jsonb,
  'what was received, and the share each payment was for'
);

-- Every change to a split or its payments writes the bill again, which tells the screens to look.
create function pg_temp.touches(p_bill uuid, p_what text)
returns text
language plpgsql
as $$
declare
  v_before tid := (select ctid from public.bills where id = p_bill);
  v_said text;
begin
  execute 'select ' || p_what into v_said;
  return v_said || case when (select ctid from public.bills where id = p_bill) <> v_before then ', touched' else ', not touched' end;
end;
$$;
select pg_temp.order_at(19, :'d1', :'paneer') as o191 \gset
select pg_temp.order_at(19, :'d2', :'paneer') as o192 \gset
select pg_temp.bill_table(19) as bill19 \gset
select is(
  array[
    pg_temp.touches(:'bill19', format('pg_temp.guest_shares_dish(19, %L, %L, true)', :'d1', pg_temp.dish_of(:'o191'))),
    pg_temp.touches(:'bill19', format('pg_temp.guest_shares_dish(19, %L, %L, true)', :'d1', pg_temp.dish_of(:'o191'))),
    pg_temp.touches(:'bill19', format('pg_temp.move_dish(%L, %L, %L, 3)', :'mgr', :'bill19', pg_temp.dish_of(:'o191'))),
    pg_temp.touches(:'bill19', format('pg_temp.move_share(%L, %L, 3)', :'mgr', :'bill19')),
    pg_temp.touches(:'bill19', format('pg_temp.guest_split(19, %L, ''equal'', 2)', :'d2')),
    pg_temp.touches(:'bill19', format('pg_temp.guest_split(19, %L, ''equal'', 2)', :'d2')),
    pg_temp.touches(:'bill19', format('pg_temp.guest_paid(19, %L, 29400)', :'d2')),
    pg_temp.touches(:'bill19', format('pg_temp.receive(%L, %L, 1, 29400)', :'mgr', :'bill19')),
    pg_temp.touches(:'bill19', format('pg_temp.undo(%L, %L, 1)', :'mgr', :'bill19'))
  ],
  array['changed, touched', 'same, not touched', 'changed, touched', 'changed, touched', 'changed, touched', 'same, not touched',
        'changed, touched', 'unpaid, 29400 due, touched', '58800 due, touched'],
  'every change touches the bill, and a press that changes nothing doesn''t'
);

-- ─── Voiding ────────────────────────────────────────────────────────────────
select is(
  pg_temp.call_as(:'mgr', format('select public.admin_void_bill(%L, ''Wrong dishes'', true)', :'bill18')) ->> 'reopened', 'true',
  'a part-paid bill is voided, and its table opens again'
);
select is(
  (select jsonb_build_object('status', b.status, 'split', b.split_mode,
     'shares', (select count(*) from public.bill_shares s where s.bill_id = b.id),
     'live payments', (select count(*) from public.bill_payments p where p.bill_id = b.id and not p.is_void))
   from public.bills b where b.id = :'bill18'),
  '{"status": "void", "split": "dishes", "shares": 2, "live payments": 0}'::jsonb, 'its shares stay as history, its payments are void'
);
select is(
  array[pg_temp.receive(:'mgr', :'bill18', 2, 44100), pg_temp.staff_split(:'mgr', :'bill18', 'equal', 2), pg_temp.undo(:'mgr', :'bill18', 1),
        pg_temp.guest_split(18, :'d1', 'equal', 2)],
  array['BILL_VOID', 'BILL_VOID', 'BILL_VOID', 'NOT_FOUND'], 'and nothing about it changes any more'
);
select pg_temp.bill_table(18) as bill18_again \gset
select is(pg_temp.shares(:'bill18_again'), '1:441 2:441', 'the new bill is split afresh');

-- ─── The bill's own link ────────────────────────────────────────────────────
create function pg_temp.linked(p_bill uuid)
returns jsonb
language sql
as $$
  select pg_temp.call_as(null, format('select public.customer_get_bill(%L) -> ''split''', (select share_code from public.bills where id = p_bill)));
$$;
select pg_temp.receive(:'mgr', :'bill18_again', 1, 44100), pg_temp.guest_paid(18, :'d2', 44100);
select is(
  pg_temp.linked(:'bill18_again'),
  '{"upi_id": "p473@okicici", "shares": [{"number": 1, "amount_paise": 44100, "state": "received"},
    {"number": 2, "amount_paise": 44100, "state": "claimed"}]}'::jsonb,
  'the link lists the shares, how far each is, and where to pay'
);
select is(
  array[pg_temp.linked(:'bill5'), pg_temp.linked(:'bill18'), pg_temp.linked(:'bill11')], array['null', 'null', 'null']::jsonb[],
  'and nothing on a paid bill, a void one or one that isn''t split'
);
update public.restaurants set show_upi_qr_on_bill = false where id = :'rest_a';
select is(
  array[pg_temp.linked(:'bill18_again') -> 'upi_id', pg_temp.seen(18, :'d2') -> 'upi_id'], array['null', 'null']::jsonb[],
  'the UPI ID is given only when the restaurant prints its QR on bills'
);
update public.restaurants set show_upi_qr_on_bill = true where id = :'rest_a';

-- ─── Waiting for payment ────────────────────────────────────────────────────
create function pg_temp.waiting()
returns jsonb
language sql
as $$
  select pg_temp.call_as(m.user_id, 'select public.admin_billing_sessions()')
  from public.restaurant_members m join public.restaurants r on r.id = m.restaurant_id
  where r.slug = 'p11-473-alpha' and m.role = 'manager';
$$;
-- A minute apart in the order they were made, so "newest" means something.
update public.bills b
set generated_at = now() - make_interval(mins => (100 - b.invoice_seq)) where b.restaurant_id = :'rest_a';
select is(
  (select jsonb_agg(jsonb_build_array(u -> 'table_label', u -> 'order_type', u -> 'received_paise', u -> 'shares', u -> 'shares_received', u -> 'claimed') order by n)
   from jsonb_array_elements(pg_temp.waiting() -> 'unpaid') with ordinality as x(u, n)),
  '[["18", "dine_in", 44100, 2, 1, [2]], ["19", "dine_in", 0, 2, 0, [2]],
    ["15", "dine_in", 0, 2, 0, []], ["Takeaway 1", "takeaway", 0, 0, 0, []], ["12", "dine_in", 0, 0, 0, []],
    ["11", "dine_in", 0, 0, 0, []], ["10", "dine_in", 0, 0, 0, []]]'::jsonb,
  'bills still waiting: those whose guests say they paid first, then the newest; takeaway too, and none that is paid or void'
);
select is((pg_temp.waiting() ->> 'unpaid_total')::int, 7, 'and how many there are');
select is(
  (select jsonb_array_length(r -> 'unpaid') from pg_temp.call_as(:'b_mgr', 'select public.admin_billing_sessions()') as r), 0,
  'another restaurant has its own list'
);
-- Yesterday's business day is for Total orders.
select generated_at as made11 from public.bills where id = :'bill11' \gset
update public.bills set generated_at = now() - interval '2 days' where id = :'bill11';
select is((pg_temp.waiting() ->> 'unpaid_total')::int, 6, 'only the business day''s');
update public.bills set generated_at = :'made11' where id = :'bill11';

-- ─── Total orders and reports ───────────────────────────────────────────────
create function pg_temp.orders(p_filters jsonb)
returns jsonb
language sql
as $$
  select pg_temp.call_as(m.user_id, format('select public.admin_total_orders(%L)', p_filters))
  from public.restaurant_members m join public.restaurants r on r.id = m.restaurant_id
  where r.slug = 'p11-473-alpha' and m.role = 'manager';
$$;
create function pg_temp.order_row(p_bill uuid)
returns jsonb
language sql
as $$
  select jsonb_build_array(r -> 'payment_status', r -> 'received_paise', r -> 'modes')
  from jsonb_array_elements(pg_temp.orders('{}') -> 'rows') as r where (r ->> 'id')::uuid = p_bill;
$$;
-- Table 20: a card payment was undone and nothing else came in.
select pg_temp.order_at(20, :'d1', :'paneer'), pg_temp.order_at(20, :'d2', :'paneer');
select pg_temp.bill_table(20) as bill20 \gset
select pg_temp.receive(:'mgr', :'bill20', 1, 29400, 'card'), pg_temp.undo(:'mgr', :'bill20', 1);
select is(
  array[pg_temp.order_row(:'bill18_again'), pg_temp.order_row(:'bill20'), pg_temp.order_row(:'bill18'), pg_temp.order_row(:'bill5')],
  array['["unpaid", 44100, ["upi"]]', '["unpaid", 0, []]', '["unpaid", 0, ["cash", "card"]]', '["paid", 168000, ["cash", "card"]]']::jsonb[],
  'a row has what was received; an undone payment is no way the bill was paid, and a void bill shows its own'
);
select is(
  (select jsonb_build_array(
     (select jsonb_agg(r -> 'table_label' order by r ->> 'table_label') from jsonb_array_elements(pg_temp.orders('{"payment_mode": "card"}') -> 'rows') as r),
     (select count(*) from jsonb_array_elements(pg_temp.orders('{"payment_status": "unpaid", "show_void": false}') -> 'rows') as r
      where (r ->> 'received_paise')::bigint > 0)
   )),
  '[["18", "5"], 1]'::jsonb, 'the card filter skips the undone payment, and unpaid includes a part-paid bill'
);
select pg_temp.call_as(:'mgr', 'select public.admin_report_sales(''{}'') -> ''summary''') as sales \gset
select is(
  (select jsonb_build_array(
     (s ->> 'unpaid_bills')::int,
     (s ->> 'unpaid_paise')::bigint + (select sum(v::bigint) from jsonb_each_text(s -> 'collected') as c(k, v)) = (s ->> 'total_paise')::bigint,
     (s ->> 'unpaid_paise')::bigint = (
       select sum(b.grand_total_paise - private.bill_received(b)) from public.bills b
       where b.restaurant_id = :'rest_a' and b.status = 'active' and b.payment_status = 'unpaid'
     )
   ) from (select :'sales'::jsonb as s) as x),
  '[8, true, true]'::jsonb, 'collected and unpaid come to the total, a part-paid bill counting for what is still due'
);
select is(
  (select row(u.bills, u.split_bills, u.paid_cash_paise, u.paid_upi_paise, u.paid_card_paise)::text
   from private.metrics_usage_rows(current_date - 1, current_date + 1, :'rest_a', true) as u
   where u.bills > 0),
  (select row(
     (select count(*) from public.bills b where b.restaurant_id = :'rest_a' and b.status = 'active'),
     2,
     (select sum(p.amount_paise) from public.bill_payments p where p.restaurant_id = :'rest_a' and p.mode = 'cash' and not p.is_void),
     (select sum(p.amount_paise) from public.bill_payments p where p.restaurant_id = :'rest_a' and p.mode = 'upi' and not p.is_void),
     (select sum(p.amount_paise) from public.bill_payments p where p.restaurant_id = :'rest_a' and p.mode = 'card' and not p.is_void)
   )::text),
  'usage counts live payments, and a bill with more than one of them as split payments'
);

-- ─── Many random bills ──────────────────────────────────────────────────────
-- Random dishes from 2 to 6 phones and staff, every kind of tax, discount and service charge. Each
-- is billed, checked against the exact parts, then changed at random by guests and staff, and
-- finally paid. Returns how often each thing went wrong.
create function pg_temp.random_bills(p_restaurant uuid, p_manager uuid, p_bills int)
returns jsonb
language plpgsql
as $$
declare
  v_phones text[];
  v_session uuid;
  v_order uuid;
  v_bill public.bills;
  v_table public.dining_tables;
  v_dishes uuid[];
  v_sum_off int := 0; v_negative int := 0; v_far int := 0; v_parts_off int := 0;
  v_received_moved int := 0; v_surprises text[] := '{}'; v_not_paid int := 0; v_changes int := 0;
  v_said text;
  v_received text;
  v_known text[] := array['SPLIT_LOCKED', 'SPLIT_CHANGED', 'SPLIT_CLOSED', 'NO_OTHER_SHARE', 'SHARE_RECEIVED', 'PAYMENT_UNDONE',
                          'INVALID_INPUT', 'NOT_YOUR_ITEM', 'BILL_ALREADY_PAID', 'SPLIT_PAID', 'NOT_FOUND'];
begin
  for v_n in 1..p_bills loop
    update public.restaurants set
      gst_mode = (array['none', 'regular', 'regular', 'composition'])[1 + floor(random() * 4)::int]::public.gst_mode,
      gst_rate_bps = (array[500, 1800])[1 + floor(random() * 2)::int], prices_include_tax = random() < 0.4,
      service_charge_enabled = true, service_charge_bps = 1000
    where id = p_restaurant;
    select * into v_table from public.dining_tables where restaurant_id = p_restaurant and label = '40';
    insert into public.table_sessions (restaurant_id, dining_table_id, table_label_snapshot, is_approved, opened_at)
    values (p_restaurant, v_table.id, v_table.label, true, now() + make_interval(secs => v_n))
    returning id into v_session;
    v_phones := array(select gen_random_uuid()::text from generate_series(1, 2 + floor(random() * 5)::int));
    for v_round in 1..(cardinality(v_phones) + floor(random() * 4)::int) loop
      insert into public.orders (restaurant_id, session_id, round_number, status, placed_via, idempotency_key, client_device_id)
      values (
        p_restaurant, v_session, v_round, 'accepted', 'customer', gen_random_uuid()::text,
        -- Every phone once, then phones and staff at random.
        case when v_round <= cardinality(v_phones) then v_phones[v_round]
             when random() < 0.6 then v_phones[1 + floor(random() * cardinality(v_phones))::int] end
      )
      returning id into v_order;
      insert into public.order_items (restaurant_id, order_id, session_id, menu_item_id, item_name_snapshot, food_type_snapshot, unit_price_paise, quantity)
      select p_restaurant, v_order, v_session, i.id, i.name, i.food_type,
             case when random() < 0.05 then 0 when random() < 0.5 then floor(random() * 900)::bigint * 100 else floor(random() * 90000)::bigint end,
             1 + floor(random() * 4)::int
      from public.menu_items i cross join generate_series(1, 1 + floor(random() * 3)::int)
      where i.restaurant_id = p_restaurant and i.name = 'Paneer Tikka';
    end loop;
    v_said := coalesce((
      select r ->> 'error' from pg_temp.call_as(p_manager, format(
        'select public.admin_generate_bill(%L, %L, %L, ''Random'', %L)', v_session,
        case when random() < 0.5 then 'percent' else 'none' end, floor(random() * 5000)::int * (random() < 0.9)::int, random() < 0.5
      )) as r
    ), '');
    select * into v_bill from public.bills where session_id = v_session;
    if v_bill.id is null then
      v_surprises := v_surprises || ('bill: ' || v_said);
      continue;
    end if;
    continue when v_bill.grand_total_paise = 0;

    -- Against the exact part: total × (K × own + shared) ÷ (K × subtotal).
    with k as (select count(*) as n from public.bill_shares where bill_id = v_bill.id),
    dishes as (
      select i.share_number, oi.quantity * oi.unit_price_paise as paise
      from public.bill_share_items i join public.order_items oi on oi.id = i.order_item_id where i.bill_id = v_bill.id
    ),
    shared as (select coalesce(sum(paise), 0) as paise from dishes where share_number is null),
    checked as (
      select s.*, abs(s.amount_paise - v_bill.grand_total_paise::numeric
        * (k.n * coalesce((select sum(d.paise) from dishes d where d.share_number = s.share_number), 0) + shared.paise)
        / (k.n * v_bill.subtotal_paise)) as off
      from public.bill_shares s, k, shared where s.bill_id = v_bill.id
    )
    select
      v_far + count(*) filter (where c.off >= 100),
      v_parts_off + (sum(c.shared_paise) is distinct from (select paise from shared))::int
        + (count(*) <> cardinality(v_phones))::int
        + (v_bill.split_mode is distinct from 'dishes')::int
    into v_far, v_parts_off
    from checked c;

    v_dishes := array(select order_item_id from public.bill_share_items where bill_id = v_bill.id);
    for v_step in 1..12 loop
      v_received := (
        select string_agg(s.share_number || ':' || s.amount_paise || ':' || p.amount_paise, ' ' order by s.share_number)
        from public.bill_shares s join public.bill_payments p on p.share_id = s.id and not p.is_void where s.bill_id = v_bill.id
      );
      v_said := case floor(random() * 10)::int
        when 0 then (select pg_temp.said(pg_temp.call_as(null, format('select public.customer_split_bill(%L, %L, %L, %L)', v_table.qr_token,
          v_phones[1 + floor(random() * cardinality(v_phones))::int], (array['dishes', 'equal', 'equal', 'none'])[1 + floor(random() * 4)::int], 2 + floor(random() * 6)::int))))
        when 1 then (select pg_temp.said(pg_temp.call_as(null, format('select public.customer_share_dish(%L, %L, %L, %L)', v_table.qr_token,
          v_phones[1 + floor(random() * cardinality(v_phones))::int], v_dishes[1 + floor(random() * cardinality(v_dishes))::int], random() < 0.6))))
        when 2 then (select pg_temp.said(pg_temp.call_as(null, format('select public.customer_share_dish(%L, %L, %L, %L)', v_table.qr_token,
          (select o.client_device_id from public.orders o join public.order_items oi on oi.order_id = o.id where oi.id = v_dishes[1]), v_dishes[1], random() < 0.6))))
        when 3 then pg_temp.staff_split(p_manager, v_bill.id, 'equal', 2 + floor(random() * 6)::int)
        when 4 then pg_temp.staff_split(p_manager, v_bill.id, (array['dishes', 'dishes', 'none'])[1 + floor(random() * 3)::int])
        when 5 then pg_temp.move_dish(p_manager, v_bill.id, v_dishes[1 + floor(random() * cardinality(v_dishes))::int], nullif(floor(random() * 8)::int, 0))
        when 6 then pg_temp.move_share(p_manager, v_bill.id, 1 + floor(random() * 6)::int)
        when 7 then pg_temp.undo(p_manager, v_bill.id, 1 + floor(random() * 6)::int)
        else (
          select coalesce(max(pg_temp.receive(p_manager, v_bill.id, x.share_number, x.amount_paise)), 'same')
          from (
            select s.share_number, s.amount_paise from public.bill_shares s
            where s.bill_id = v_bill.id and s.amount_paise > 0
              and not exists (select 1 from public.bill_payments p where p.share_id = s.id and not p.is_void)
              -- Rarely the last one, so most bills stay open for more changes.
              and (random() < 0.2 or (select count(*) from public.bill_shares o where o.bill_id = v_bill.id
                and o.amount_paise > 0 and not exists (select 1 from public.bill_payments p where p.share_id = o.id and not p.is_void)) > 1)
            order by random() limit 1
          ) as x
        )
      end;
      if split_part(v_said, ' ', 1) = any (v_known) or v_said in ('same', 'changed') or v_said like '%due' then
        v_changes := v_changes + (v_said = 'changed' or v_said like '%due')::int;
      else
        v_surprises := v_surprises || v_said;
      end if;
      select * into v_bill from public.bills where id = v_bill.id;
      if v_bill.split_mode is not null then
        select
          v_sum_off + (sum(s.amount_paise) <> v_bill.grand_total_paise)::int,
          v_negative + (min(s.amount_paise) < 0 or bool_or(s.amount_paise % 100 <> 0))::int
        into v_sum_off, v_negative
        from public.bill_shares s where s.bill_id = v_bill.id;
      end if;
      -- Whatever was received before this step still is, for the same amount, unless it was undone.
      if exists (
        select 1 from unnest(string_to_array(v_received, ' ')) as before(x)
        where split_part(before.x, ':', 2) <> split_part(before.x, ':', 3)
          or not exists (
            select 1 from public.bill_shares s where s.bill_id = v_bill.id and s.share_number::text = split_part(before.x, ':', 1)
              and s.amount_paise::text = split_part(before.x, ':', 2)
          )
      ) then
        v_received_moved := v_received_moved + 1;
      end if;
    end loop;

    -- Then the rest in one go.
    if v_bill.payment_status = 'unpaid' then
      v_said := pg_temp.pay_rest(p_manager, v_bill.id, jsonb_build_array(jsonb_build_object(
        'mode', 'cash', 'amount_paise', v_bill.grand_total_paise - private.bill_received(v_bill))));
    end if;
    select * into v_bill from public.bills where id = v_bill.id;
    v_not_paid := v_not_paid + (v_bill.payment_status <> 'paid' or private.bill_received(v_bill) <> v_bill.grand_total_paise)::int;
  end loop;
  return jsonb_build_object('sum off', v_sum_off, 'negative or with paise', v_negative, 'a rupee or more off', v_far,
    'parts off', v_parts_off, 'received share moved', v_received_moved, 'not paid at the end', v_not_paid,
    'surprises', to_jsonb(v_surprises), 'enough changes', v_changes > p_bills * 3);
end;
$$;
select setseed(0.2027);
select is(
  pg_temp.random_bills(:'rest_a', :'mgr', 120),
  '{"sum off": 0, "negative or with paise": 0, "a rupee or more off": 0, "parts off": 0, "received share moved": 0,
    "not paid at the end": 0, "surprises": [], "enough changes": true}'::jsonb,
  '120 random bills: shares always come to the total, each within a rupee of its exact part, and stay so through every change'
);

-- More than 50 phones: no split by itself, and by dishes the phones past 50 share with everyone.
insert into public.table_sessions (restaurant_id, dining_table_id, table_label_snapshot, is_approved)
select t.restaurant_id, t.id, t.label, true from public.dining_tables t where t.restaurant_id = :'rest_a' and t.label = '39'
returning id as s39 \gset
with placed as (
  insert into public.orders (restaurant_id, session_id, round_number, status, placed_via, idempotency_key, client_device_id)
  select :'rest_a', :'s39', n, 'accepted', 'customer', gen_random_uuid()::text, gen_random_uuid()::text from generate_series(1, 52) as n
  returning id
)
insert into public.order_items (restaurant_id, order_id, session_id, menu_item_id, item_name_snapshot, food_type_snapshot, unit_price_paise, quantity)
select :'rest_a', p.id, :'s39', :'paneer', 'Paneer Tikka', 'veg', 10000, 1 from placed p;
update public.restaurants set gst_mode = 'none' where id = :'rest_a';
select pg_temp.bill_table(39) as bill39 \gset
select is(
  array[pg_temp.split_of(:'bill39'), pg_temp.staff_split(:'mgr', :'bill39', 'dishes')], array['not split', 'changed'],
  'more than fifty phones: no split by itself, but staff may start one'
);
select is(
  array[
    (select count(*) || ' shares, ' || min(amount_paise) || ' to ' || max(amount_paise) from public.bill_shares where bill_id = :'bill39'),
    (select count(*)::text from public.bill_share_items where bill_id = :'bill39' and share_number is null)
  ],
  array['50 shares, 10400 to 10400', '2'], 'with fifty shares at most, the phones past that sharing with everyone'
);

-- ─── Two people at once ─────────────────────────────────────────────────────
-- As in 250_billing_concurrency: dblink connections against a committed restaurant with a random
-- code, deleted again at the end. A holds the bill in an open transaction, B has to wait for it.
select format(
  'host=%s port=5432 dbname=postgres user=postgres password=postgres',
  host(inet_server_addr())
) as conn \gset
select substr(md5(random()::text || clock_timestamp()::text), 1, 10) as tag \gset
select 'p11-473-' || :'tag' as slug, 'P11' || upper(substr(:'tag', 1, 9)) || 'TBL5' as tok \gset
select extensions.dblink_connect('setup', :'conn');
select extensions.dblink_connect('race_a', :'conn');
select extensions.dblink_connect('race_b', :'conn');

create function pg_temp.setup(p_sql text)
returns text
language sql
as $$
  select value from extensions.dblink('setup', p_sql) as t(value text);
$$;
-- Opens a transaction on p_conn as this member, or as the guests' server (null).
create function pg_temp.begin_as(p_conn text, p_user uuid)
returns void
language plpgsql
as $$
begin
  perform extensions.dblink_exec(p_conn, 'begin');
  perform * from extensions.dblink(p_conn, case
    when p_user is null then 'select tests.as_service_role()::text'
    else format('select tests.authenticate_as(%L)::text', p_user)
  end) as t(done text);
end;
$$;
create function pg_temp.run_on(p_conn text, p_sql text)
returns text
language plpgsql
as $$
declare
  v_result text;
  v_detail text;
begin
  select result into v_result from extensions.dblink(p_conn, p_sql) as t(result text);
  return v_result;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
-- What the query sent on p_conn said, once it finished: its result, or the error.
create function pg_temp.result_of(p_conn text)
returns text
language plpgsql
as $$
declare
  v_result text;
  v_detail text;
begin
  select result into v_result from extensions.dblink_get_result(p_conn) as t(result text);
  perform * from extensions.dblink_get_result(p_conn) as t(result text);
  return v_result;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  perform * from extensions.dblink_get_result(p_conn) as t(result text);
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
-- Waits (up to 5 s) until the query containing p_marker on another connection is blocked on a lock.
create function pg_temp.wait_for_lock_wait(p_marker text)
returns boolean
language plpgsql
as $$
begin
  for i in 1..50 loop
    perform pg_stat_clear_snapshot();
    if exists (
      select 1 from pg_stat_activity
      where wait_event_type = 'Lock' and query like '%' || p_marker || '%' and pid <> pg_backend_pid()
    ) then
      return true;
    end if;
    perform pg_sleep(0.1);
  end loop;
  return false;
end;
$$;
-- A goes first and holds the bill; B is sent meanwhile and waits; then A commits and B finishes.
-- Returns what each said, and whether B waited.
create function pg_temp.race(p_user_a uuid, p_sql_a text, p_user_b uuid, p_sql_b text, p_marker text)
returns text[]
language plpgsql
as $$
declare
  v_a text;
  v_b text;
  v_waited boolean;
begin
  perform pg_temp.begin_as('race_a', p_user_a);
  v_a := pg_temp.run_on('race_a', p_sql_a);
  perform pg_temp.begin_as('race_b', p_user_b);
  perform extensions.dblink_send_query('race_b', format('select (%s)::text as %I', p_sql_b, p_marker));
  v_waited := pg_temp.wait_for_lock_wait(p_marker);
  perform extensions.dblink_exec('race_a', 'commit');
  v_b := pg_temp.result_of('race_b');
  perform extensions.dblink_exec('race_b', case when v_b like '{%' then 'commit' else 'rollback' end);
  return array[
    coalesce(v_a::jsonb ->> 'payment_status', v_a::jsonb ->> 'changed'),
    case when v_b like '{%' then coalesce(v_b::jsonb ->> 'payment_status', v_b::jsonb ->> 'changed') else v_b end,
    case when v_waited then 'B waited' else 'B did not wait' end
  ];
end;
$$;

select pg_temp.setup(format('select tests.create_restaurant(%L)', :'slug')) as rest \gset
select pg_temp.setup(format('select tests.create_ordering_fixture(%L, %L)', :'rest', :'tok')) as race_fx \gset
select
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'manager', 'counter_a')) as counter_a,
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'manager', 'counter_b')) as counter_b,
  gen_random_uuid() as phone_a, gen_random_uuid() as phone_b
\gset
select extensions.dblink_exec('setup', format('update public.restaurants set require_first_order_approval = false where id = %L', :'rest'));
select pg_temp.setup(format(
  'select public.customer_place_order(%L, %L, gen_random_uuid()::text, %L)', :'tok', d,
  jsonb_build_array(tests.line((:'race_fx'::jsonb ->> 'simple')::uuid))
)) from unnest(array[:'phone_a', :'phone_b']) as d;
select pg_temp.begin_as('setup', :'counter_a');
select pg_temp.setup(format(
  'select public.admin_generate_bill(s.id, ''none'', 0, null, false) ->> ''bill_id'' from public.table_sessions s where s.restaurant_id = %L', :'rest'
)) as race_bill \gset
select extensions.dblink_exec('setup', 'commit');
select is(pg_temp.shares(:'race_bill'), '1:280 2:280', 'a bill with two phones at the racing restaurant');

-- Two counters receive the same share.
select is(
  pg_temp.race(
    :'counter_a', format('select public.admin_receive_share(%L, 1, 28000, ''upi'')', :'race_bill'),
    :'counter_b', format('public.admin_receive_share(%L, 1, 28000, ''cash'')', :'race_bill'), :'tag' || '-same-share'
  ),
  array['unpaid', 'SHARE_RECEIVED', 'B waited'], 'two counters pressing Received on one share: the second is refused'
);
select is(
  (select jsonb_agg(jsonb_build_array(mode, amount_paise)) from public.bill_payments where bill_id = :'race_bill'), '[["upi", 28000]]'::jsonb,
  'and there is one payment'
);

-- A guest changes the split while staff receive, and the other way round.
select extensions.dblink_exec('setup', format('update public.bill_payments set is_void = true where bill_id = %L', :'race_bill'));
select is(
  pg_temp.race(
    :'counter_a', format('select public.admin_receive_share(%L, 1, 28000, ''upi'')', :'race_bill'),
    null, format('public.customer_split_bill(%L, %L, ''equal'', 4)', :'tok', :'phone_b'), :'tag' || '-guest-after'
  ),
  array['unpaid', 'SPLIT_CLOSED', 'B waited'], 'a guest''s change waits for the payment, then comes too late'
);
select is(pg_temp.shares(:'race_bill'), '1:280! 2:280', 'so nobody''s amount changed under it');
select extensions.dblink_exec('setup', format('update public.bill_payments set is_void = true where bill_id = %L', :'race_bill'));
select is(
  pg_temp.race(
    null, format('select public.customer_split_bill(%L, %L, ''equal'', 4)', :'tok', :'phone_b'),
    :'counter_a', format('public.admin_receive_share(%L, 1, 28000, ''upi'')', :'race_bill'), :'tag' || '-staff-after'
  ),
  array['true', 'SPLIT_CHANGED', 'B waited'], 'a payment waits for the guest''s change, then is refused for the old amount'
);
select is(
  array[pg_temp.shares(:'race_bill'), (select count(*)::text from public.bill_payments where bill_id = :'race_bill' and not is_void)],
  array['1:140 2:140 3:140 4:140', '0'], 'and nothing was received'
);

-- "I've paid" while staff divide the bill again.
select is(
  pg_temp.race(
    :'counter_b', format('select public.admin_split_bill(%L, ''equal'', 2)', :'race_bill'),
    null, format('public.customer_claim_share(%L, %L, 14000)', :'tok', :'phone_a'), :'tag' || '-claim-after'
  ),
  array['true', 'SPLIT_CHANGED', 'B waited'], 'a guest who paid the old amount is told the share changed'
);

-- Two counters receive the last two shares.
select is(
  pg_temp.race(
    :'counter_a', format('select public.admin_receive_share(%L, 1, 28000, ''upi'')', :'race_bill'),
    :'counter_b', format('public.admin_receive_share(%L, 2, 28000, ''cash'')', :'race_bill'), :'tag' || '-last-two'
  ),
  array['unpaid', 'paid', 'B waited'], 'the last two shares at once: both are in'
);
select is(
  (select jsonb_build_array(b.payment_status, b.paid_at is not null, (select sum(amount_paise) from public.bill_payments p where p.bill_id = b.id and not p.is_void))
   from public.bills b where b.id = :'race_bill'),
  '["paid", true, 56000]'::jsonb, 'and the bill is Paid, once'
);

select extensions.dblink_exec('setup', format($f$
  begin;
  delete from public.audit_logs where restaurant_id = %1$L;
  delete from public.bill_payments where restaurant_id = %1$L;
  delete from public.bill_share_items where restaurant_id = %1$L;
  delete from public.bill_shares where restaurant_id = %1$L;
  delete from public.bills where restaurant_id = %1$L;
  delete from public.invoice_counters where restaurant_id = %1$L;
  delete from public.order_items where restaurant_id = %1$L;
  delete from public.orders where restaurant_id = %1$L;
  delete from public.table_sessions where restaurant_id = %1$L;
  delete from public.restaurant_members where restaurant_id = %1$L;
  delete from auth.users where email like %2$L;
  delete from public.menu_item_variants where restaurant_id = %1$L;
  delete from public.menu_items where restaurant_id = %1$L;
  delete from public.menu_categories where restaurant_id = %1$L;
  delete from public.dining_tables where restaurant_id = %1$L;
  delete from public.restaurant_subscriptions where restaurant_id = %1$L;
  delete from public.restaurants where id = %1$L;
  commit;
$f$, :'rest', '%@' || :'slug' || '.test'));
select is(
  (select count(*) from public.restaurants where slug = :'slug')
    + (select count(*) from auth.users where email like '%@' || :'slug' || '.test')
    + (select count(*) from public.bill_shares where restaurant_id = :'rest'),
  0::bigint, 'the committed restaurant and its logins are removed'
);
select extensions.dblink_disconnect('setup');
select extensions.dblink_disconnect('race_a');
select extensions.dblink_disconnect('race_b');

select * from finish();
rollback;
