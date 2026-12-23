-- Takeaway orders with a token number (docs/DECISIONS.md P11-22): placing them and adding to them,
-- tokens per restaurant and business day, retried keys, the board, kitchen steps after billing, the
-- packing charge and its GST, handing over, voiding, and where they show in Total orders, reports and
-- usage. Two devices ordering at once are raced at the end.
begin;

create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
-- Alpha is the main restaurant, with a waiter profile, a service charge and 5% GST; Bravo another
-- tenant; Charlie goes read-only. In Alpha's timezone it is now between 12:00 and 13:00, whenever
-- this runs, so the start of its business day can be set on either side of now.
select tests.create_restaurant('p11-472-alpha') as rest_a \gset
select tests.create_restaurant('p11-472-bravo') as rest_b \gset
select tests.create_restaurant('p11-472-charlie') as rest_c \gset
select 'Etc/GMT' || to_char(extract(hour from now() at time zone 'UTC')::int - 12, 'FMSG90') as noon_tz \gset
update public.restaurants
set timezone = :'noon_tz', business_day_start_hour = 4, gst_mode = 'regular', gst_rate_bps = 500,
    prices_include_tax = false, service_charge_enabled = true, service_charge_bps = 1000,
    reopen_window_minutes = 30
where id = :'rest_a';
select (now() at time zone :'noon_tz')::date as today \gset

select tests.create_ordering_fixture(:'rest_a', 'P11472A000TABLE5') as fx \gset
select tests.create_ordering_fixture(:'rest_b', 'P11472B000TABLE5') as fx_b \gset
select tests.create_ordering_fixture(:'rest_c', 'P11472C000TABLE5') as fx_c \gset
select
  :'fx'::jsonb ->> 'table' as table5,
  :'fx'::jsonb ->> 'simple' as simple,
  :'fx'::jsonb ->> 'variant_item' as variant_item,
  :'fx'::jsonb ->> 'full' as full,
  :'fx'::jsonb ->> 'unavailable' as unavailable,
  jsonb_build_array(tests.line((:'fx'::jsonb ->> 'simple')::uuid)) as one,
  jsonb_build_array(tests.line((:'fx'::jsonb ->> 'simple')::uuid, 2)) as two,
  jsonb_build_array(tests.line((:'fx_b'::jsonb ->> 'simple')::uuid)) as b_one,
  jsonb_build_array(tests.line((:'fx_c'::jsonb ->> 'simple')::uuid)) as c_one
\gset
insert into public.dining_tables (restaurant_id, label, qr_token, sort_order)
values (:'rest_a', '6', 'P11472A000TABLE6', 6) returning id as table6 \gset

select tests.add_member(:'rest_a', 'owner', 'owner') as owner \gset
select tests.add_member(:'rest_a', 'manager', 'mgr') as mgr \gset
select tests.add_member(:'rest_a', 'waiter', 'ravi') as ravi \gset
select tests.add_member(:'rest_a', 'kitchen', 'kitchen') as kitchen \gset
select tests.add_member(:'rest_b', 'manager', 'b_mgr') as b_mgr \gset
select tests.add_member(:'rest_c', 'manager', 'c_mgr') as c_mgr \gset
select tests.create_user('outsider@p11-472.test') as outsider \gset
-- Ravi is on duty and free: an order he placed at a table would make it his.
select tests.add_waiter(:'rest_a', 'Ravi', :'ravi') as w_ravi \gset

-- ─── Helpers ────────────────────────────────────────────────────────────────
-- The error code plus DETAIL of a failed statement, or 'no error'.
create function pg_temp.error_of(p_sql text)
returns text
language plpgsql
as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'no error';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;

-- The constraint or unique index a statement breaks, or 'none'.
create function pg_temp.broken_by(p_sql text)
returns text
language plpgsql
as $$
declare
  v_name text;
begin
  execute p_sql;
  return 'none';
exception when check_violation or unique_violation then
  get stacked diagnostics v_name = constraint_name;
  return v_name;
end;
$$;

-- What went wrong when the signed-in member placed one dish.
create function pg_temp.place_error(p_items jsonb, p_key text, p_session uuid default null, p_note text default null)
returns text
language sql
as $$
  select pg_temp.error_of(format(
    'select public.staff_place_takeaway(%L, %L, %L, %L)', p_items, p_key, p_note, p_session
  ));
$$;

-- One dish of an order: "status by whom".
create function pg_temp.dishes(p_session uuid)
returns text[]
language sql
as $$
  select array_agg(
    oi.status::text || coalesce(' by ' || m.username, '')
    order by o.round_number, oi.created_at, oi.item_name_snapshot
  )
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
  left join public.restaurant_members m
    on m.restaurant_id = oi.restaurant_id and m.user_id = oi.served_by
  where oi.session_id = p_session;
$$;

create function pg_temp.first_dish(p_session uuid)
returns uuid
language sql
as $$
  select oi.id from public.order_items oi
  join public.orders o on o.id = oi.order_id
  where oi.session_id = p_session
  order by o.round_number, oi.created_at, oi.item_name_snapshot
  limit 1;
$$;

-- The board as the signed-in member gets it: the takeaway labels in order, and one order of it.
create function pg_temp.board_labels()
returns text[]
language sql
as $$
  select coalesce(array_agg(t ->> 'label' order by n), '{}')
  from jsonb_array_elements(public.staff_get_board() -> 'takeaway') with ordinality as x(t, n);
$$;
create function pg_temp.board_order(p_session text)
returns jsonb
language sql
as $$
  select t from jsonb_array_elements(public.staff_get_board() -> 'takeaway') as t where t ->> 'id' = p_session;
$$;

create function pg_temp.keys_of(p_object jsonb)
returns text
language sql
as $$
  select string_agg(k, ',' order by k) from jsonb_object_keys(p_object) k;
$$;

-- ─── The order's own rules, in the table ────────────────────────────────────
-- What refuses an open takeaway order (token 7 of 5 January) with these columns instead, or 'none'.
create function pg_temp.new_order(p_restaurant uuid, p_columns jsonb default '{}')
returns text
language plpgsql
as $$
declare
  v_name text;
begin
  insert into public.table_sessions
  select * from jsonb_populate_record(
    null::public.table_sessions,
    jsonb_build_object(
      'id', gen_random_uuid(), 'restaurant_id', p_restaurant, 'order_type', 'takeaway',
      'token_number', 7, 'token_date', '2026-01-05', 'table_label_snapshot', 'Takeaway 7',
      'status', 'open', 'is_approved', true, 'opened_at', now(), 'created_at', now(), 'updated_at', now()
    ) || p_columns
  );
  return 'none';
exception when check_violation or unique_violation then
  get stacked diagnostics v_name = constraint_name;
  return v_name;
end;
$$;
select
  jsonb_build_object('status', 'billed', 'billed_at', now()) as billed,
  jsonb_build_object('order_type', 'dine_in', 'dining_table_id', :'table5', 'token_number', null, 'token_date', null)
    as at_table
\gset

select is(
  array[
    pg_temp.new_order(:'rest_a', jsonb_build_object('dining_table_id', :'table5')),
    pg_temp.new_order(:'rest_a', jsonb_build_object('assigned_waiter_id', :'w_ravi')),
    pg_temp.new_order(:'rest_a', '{"token_number": null}'),
    pg_temp.new_order(:'rest_a', '{"token_number": 0}'),
    pg_temp.new_order(:'rest_a', '{"token_date": null}')
  ],
  array_fill('table_sessions_order_type_fields'::text, array[5]),
  'a takeaway order has no table, no waiter, and a token from 1 with its day'
);
select is(
  array[
    pg_temp.new_order(:'rest_a', :'at_table'::jsonb || '{"dining_table_id": null}'),
    pg_temp.new_order(:'rest_a', :'at_table'::jsonb || '{"token_number": 7}'),
    pg_temp.new_order(:'rest_a', :'at_table'::jsonb || '{"token_date": "2026-01-05"}'),
    pg_temp.new_order(:'rest_a', :'at_table'::jsonb || :'billed' || jsonb_build_object('handed_over_at', now()))
  ],
  array_fill('table_sessions_order_type_fields'::text, array[4]),
  'an order at a table has the table, no token and no hand-over'
);
select is(
  array[
    pg_temp.new_order(:'rest_a', jsonb_build_object('handed_over_at', now())),
    pg_temp.new_order(:'rest_a', :'billed'::jsonb || jsonb_build_object('handed_over_by', :'mgr'))
  ],
  array['table_sessions_handed_over_once_billed', 'table_sessions_handed_over_by_with_time'],
  'handed over only once billed, and by someone only at some time'
);
select is(
  array[
    pg_temp.new_order(:'rest_a'),
    pg_temp.new_order(:'rest_a', :'billed'::jsonb || jsonb_build_object('handed_over_at', now())),
    pg_temp.new_order(:'rest_a', '{"token_date": "2026-01-06"}'),
    pg_temp.new_order(:'rest_b')
  ],
  array['none', 'table_sessions_takeaway_token_key', 'none', 'none'],
  'a token is used once a day in a restaurant; another day and another restaurant have their own'
);
delete from public.table_sessions where token_date in ('2026-01-05', '2026-01-06');

-- ─── Who may ────────────────────────────────────────────────────────────────
select is(
  (select array_agg(has_function_privilege(r, f, 'execute') order by r, f)
   from unnest(array['anon', 'authenticated']) as r,
     unnest(array['public.staff_place_takeaway(jsonb, text, text, uuid)', 'public.staff_hand_over(uuid)']) as f),
  array[false, false, true, true],
  'signed-in staff can call the two new functions, anonymous visitors cannot'
);
select tests.authenticate_as(:'outsider');
select is(
  pg_temp.place_error(:'one', 'p472-outsider'), 'FORBIDDEN',
  'someone who is not a member cannot place takeaway orders'
);

-- ─── A new order ────────────────────────────────────────────────────────────
select tests.authenticate_as(:'mgr');
select public.staff_place_takeaway(
  jsonb_build_array(tests.line(:'simple', 2, null, ' less   oil '), tests.line(:'variant_item', 1, :'full')),
  'p472-order-1', '  pack   separately '
) as t1 \gset
select tests.clear_auth();
select :'t1'::jsonb ->> 'session_id' as s1, :'t1'::jsonb ->> 'order_id' as o1 \gset
select is(
  :'t1'::jsonb,
  jsonb_build_object(
    'order_id', :'o1'::uuid, 'session_id', :'s1'::uuid, 'round_number', 1, 'status', 'accepted',
    'replayed', false, 'token_number', 1, 'label', 'Takeaway 1'
  ),
  'the first order gets token 1 and is accepted at once'
);
select results_eq(
  format(
    $f$ select restaurant_id, order_type::text, dining_table_id, table_label_snapshot, token_number, token_date,
               status::text, is_approved, approved_by, approved_at is not null, assigned_waiter_id, handed_over_at
        from public.table_sessions where id = %L $f$,
    :'s1'
  ),
  format(
    $f$ values (%L::uuid, 'takeaway', null::uuid, 'Takeaway 1', 1, %L::date, 'open', true, %L::uuid, true,
                null::uuid, null::timestamptz) $f$,
    :'rest_a', :'today', :'mgr'
  ),
  'it is a session without a table, approved by whoever placed it, with no waiter'
);
select results_eq(
  format(
    $f$ select o.status::text, o.placed_via::text, o.placed_by_user_id, o.customer_note,
               (select array_agg(concat_ws(' ', oi.item_name_snapshot, oi.quantity, oi.unit_price_paise, oi.note)
                  order by oi.item_name_snapshot)
                from public.order_items oi where oi.order_id = o.id)
        from public.orders o where o.id = %L $f$,
    :'o1'
  ),
  format(
    $f$ values ('accepted', 'staff', %L::uuid, 'pack separately',
                array['Butter Chicken 1 48000', 'Paneer Tikka 2 28000 less oil']) $f$,
    :'mgr'
  ),
  'its round is a staff order, priced from the menu'
);

-- ─── Tokens ─────────────────────────────────────────────────────────────────
select tests.authenticate_as(:'kitchen');
select public.staff_place_takeaway(:'one', 'p472-order-2') as t2 \gset
select tests.authenticate_as(:'ravi');
select public.staff_place_takeaway(:'one', 'p472-order-3') as t3 \gset
select tests.authenticate_as(:'b_mgr');
select public.staff_place_takeaway(:'b_one', 'p472-order-b') as t_b \gset
select tests.clear_auth();
select
  :'t2'::jsonb ->> 'session_id' as s2, :'t3'::jsonb ->> 'session_id' as s3,
  :'t3'::jsonb ->> 'order_id' as o3, :'t_b'::jsonb ->> 'session_id' as s_b
\gset
select is(
  array[:'t2'::jsonb ->> 'label', :'t3'::jsonb ->> 'label', :'t_b'::jsonb ->> 'label'],
  array['Takeaway 2', 'Takeaway 3', 'Takeaway 1'],
  'the kitchen''s and a waiter''s orders get the next tokens; another restaurant starts at 1'
);
select is(
  (select jsonb_build_array(
     s.assigned_waiter_id, (select count(*) from public.session_waiter_assignments a where a.session_id = s.id)
   )
   from public.table_sessions s where s.id = :'s3'),
  '[null, 0]'::jsonb, 'a free waiter who places one doesn''t get it as a table'
);

-- An order that was refused takes no token.
select tests.authenticate_as(:'mgr');
select is(
  array[
    pg_temp.place_error(jsonb_build_array(tests.line(:'unavailable')), 'p472-refused-1'),
    pg_temp.place_error('[]', 'p472-refused-2'),
    pg_temp.place_error(:'one', 'p472-refused-3', null, repeat('x', 201)),
    pg_temp.place_error(:'one', 'short'),
    pg_temp.place_error(:'one', null)
  ],
  array['ITEM_UNAVAILABLE ' || :'unavailable', 'INVALID_INPUT items', 'INVALID_INPUT note',
        'INVALID_INPUT idempotency_key', 'INVALID_INPUT idempotency_key'],
  'dishes, note and key are checked as at a table'
);
select is(
  public.staff_place_takeaway(:'one', 'p472-order-4') ->> 'token_number', '4',
  'refused orders leave no gap'
);

-- The business day starts at 13:00: it is still yesterday's, which has no token yet.
select tests.clear_auth();
update public.restaurants set business_day_start_hour = 13 where id = :'rest_a';
select tests.authenticate_as(:'mgr');
select public.staff_place_takeaway(:'one', 'p472-yesterday') as t_y \gset
select tests.clear_auth();
-- It starts at 12:00: the hour itself belongs to today.
update public.restaurants set business_day_start_hour = 12 where id = :'rest_a';
select tests.authenticate_as(:'mgr');
select public.staff_place_takeaway(:'one', 'p472-order-5') as t5 \gset
select tests.clear_auth();
update public.restaurants set business_day_start_hour = 4 where id = :'rest_a';
select :'t_y'::jsonb ->> 'session_id' as s_y, :'t5'::jsonb ->> 'session_id' as s5 \gset
select results_eq(
  format(
    'select token_number, token_date from public.table_sessions where id in (%L, %L) order by token_date',
    :'s_y', :'s5'
  ),
  format('values (1, %L::date - 1), (5, %L::date)', :'today', :'today'),
  'tokens count by the business day, from its start hour on: each day starts at 1'
);

-- ─── Retried keys ───────────────────────────────────────────────────────────
select tests.authenticate_as(:'mgr');
select is(
  public.staff_place_takeaway(:'one', 'p472-order-1'),
  :'t1'::jsonb || '{"replayed": true}',
  'a repeated key gives back the first order'
);
select is(
  public.staff_place_takeaway(:'one', 'p472-order-1', null, :'s1'),
  :'t1'::jsonb || '{"replayed": true}',
  'with its own order named, too'
);
select public.staff_place_order(:'table6', :'one', 'p472-table-6') ->> 'session_id' as s_t6 \gset
select is(
  array[
    pg_temp.place_error(:'one', 'p472-order-3'),
    pg_temp.place_error(:'one', 'p472-order-1', :'s2'),
    pg_temp.place_error(:'one', 'p472-table-6'),
    pg_temp.error_of(format('select public.staff_place_order(%L, %L, %L)', :'table6', :'one', 'p472-order-1'))
  ],
  array_fill('INVALID_INPUT idempotency_key'::text, array[4]),
  'a key is refused from another member, for another order, and between a table and takeaway either way'
);

-- ─── More dishes for an open order ──────────────────────────────────────────
select public.staff_place_takeaway(:'two', 'p472-round-2', 'extra', :'s1') as r2 \gset
select is(
  :'r2'::jsonb - 'order_id',
  jsonb_build_object(
    'session_id', :'s1'::uuid, 'round_number', 2, 'status', 'accepted', 'replayed', false,
    'token_number', 1, 'label', 'Takeaway 1'
  ),
  'more dishes are round 2 of the same order, with its token'
);
select is(
  public.staff_place_takeaway(:'two', 'p472-round-2', 'extra', :'s1'), :'r2'::jsonb || '{"replayed": true}',
  'a repeated key gives back that round'
);
select is(
  pg_temp.place_error(:'two', 'p472-round-2'), 'INVALID_INPUT idempotency_key',
  'its key never stands for a new order'
);
select is(
  array[
    pg_temp.place_error(:'one', 'p472-foreign', :'s_b'),
    pg_temp.place_error(:'one', 'p472-at-table', :'s_t6'),
    pg_temp.place_error(:'one', 'p472-nowhere', gen_random_uuid())
  ],
  array_fill('NOT_FOUND'::text, array[3]),
  'another restaurant''s order, a table''s order and no order are not found'
);

-- ─── Read-only, and support sessions ────────────────────────────────────────
select tests.authenticate_as(:'c_mgr');
select public.staff_place_takeaway(:'c_one', 'p472-c-1') as t_c \gset
select tests.clear_auth();
select tests.suspend(:'rest_c');
select tests.authenticate_as(:'c_mgr');
select is(
  array[
    pg_temp.place_error(:'c_one', 'p472-c-2'),
    pg_temp.place_error(:'c_one', 'p472-c-3', (:'t_c'::jsonb ->> 'session_id')::uuid)
  ],
  array_fill('ORDERING_UNAVAILABLE'::text, array[2]),
  'a read-only restaurant takes no new order and no more dishes'
);
select is(
  public.staff_place_takeaway(:'c_one', 'p472-c-1') -> 'replayed', 'true'::jsonb,
  'an order it had taken before is still given back'
);
-- What was ordered is still billed and handed over.
select public.admin_generate_bill((:'t_c'::jsonb ->> 'session_id')::uuid, 'none', 0, null, false);
select is(
  public.staff_hand_over((:'t_c'::jsonb ->> 'session_id')::uuid) - 'session_id',
  '{"changed": true, "served": 1}'::jsonb, 'and can be billed and handed over'
);

select tests.authenticate_as(:'owner');
select public.admin_allow_support_access(4);
select tests.clear_auth();
select tests.create_platform_admin('support@p11-472.test') as support \gset
select tests.authenticate_as_platform_admin(:'support');
select public.platform_start_support_session(:'rest_a', 'Priya');
select is(
  array[
    pg_temp.place_error(:'one', 'p472-support'),
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s1')),
    pg_temp.error_of($$ select public.admin_update_settings('{"packing_charge_paise": 2000}') $$)
  ],
  array['SUPPORT_REFUSED', 'SUPPORT_REFUSED', 'SUPPORT_REFUSED packing_charge_paise'],
  'a support session places nothing, hands nothing over and sets no packing charge'
);
select tests.authenticate_as(:'owner');
select public.admin_end_support_access();

-- ─── The board ──────────────────────────────────────────────────────────────
-- Order 3 came in first, an hour ago; the rest just now.
select tests.clear_auth();
update public.table_sessions set opened_at = now() - interval '1 hour' where id = :'s3';
select tests.authenticate_as(:'mgr');
select is(
  pg_temp.board_labels(),
  array['Takeaway 3', 'Takeaway 1', 'Takeaway 1', 'Takeaway 2', 'Takeaway 4', 'Takeaway 5'],
  'open orders are listed oldest first, yesterday''s still open one too'
);
select is(
  pg_temp.board_order(:'s1') - 'rounds',
  jsonb_build_object(
    'id', :'s1'::uuid, 'token_number', 1, 'label', 'Takeaway 1', 'opened_at', now(), 'bill', null
  ),
  'an order has its token, label, when it came in, and no bill yet'
);
select is(
  (select row(pg_temp.keys_of(r), pg_temp.keys_of(r -> 'items' -> 0))::text
   from jsonb_path_query_first(pg_temp.board_order(:'s1'), '$.rounds[0]') as r),
  (select row(pg_temp.keys_of(r), pg_temp.keys_of(r -> 'items' -> 0))::text
   from jsonb_path_query_first(public.staff_get_board(), '$.tables[*].session.rounds[0]') as r),
  'its rounds have the shape of a table''s'
);
select is(
  (select jsonb_agg(jsonb_build_array(t ->> 'label', jsonb_typeof(t -> 'session')) order by t ->> 'label')
   from jsonb_array_elements(public.staff_get_board() -> 'tables') as t),
  '[["5", "null"], ["6", "object"]]'::jsonb,
  'the tables are as they were'
);
select tests.authenticate_as(:'b_mgr');
select is(pg_temp.board_labels(), array['Takeaway 1'], 'another restaurant sees only its own');

-- The kitchen sees the accepted rounds.
select tests.authenticate_as(:'mgr');
select public.admin_remove_order((:'r2'::jsonb ->> 'order_id')::uuid, 'Entered twice');
select tests.authenticate_as(:'kitchen');
select is(
  array[jsonb_array_length(pg_temp.board_order(:'s1') -> 'rounds'), cardinality(pg_temp.board_labels())], array[1, 6],
  'the kitchen gets the same orders without the deleted round'
);
select tests.authenticate_as(:'mgr');
select is(
  (select jsonb_agg(r -> 'status') from jsonb_array_elements(pg_temp.board_order(:'s1') -> 'rounds') as r),
  '["accepted", "removed"]'::jsonb, 'a manager sees it as deleted'
);

-- ─── No waiter, no table to move to ─────────────────────────────────────────
select is(
  array[
    pg_temp.error_of(format('select public.staff_move_session(%L, %L)', :'s1', :'table5')),
    pg_temp.error_of(format('select public.admin_assign_waiter(%L, %L)', :'s1', :'w_ravi')),
    pg_temp.error_of(format('select public.staff_mark_order_served(%L)', :'o1'))
  ],
  array_fill('INVALID_INPUT order_type'::text, array[3]),
  'a takeaway order can''t be moved to a table, given a waiter or marked served'
);
select is(
  public.admin_unassign_waiter(:'s1') -> 'changed', 'false'::jsonb, 'it has no waiter to take off'
);

-- ─── The usual packing charge ───────────────────────────────────────────────
select public.admin_update_settings('{"packing_charge_paise": 2000}');
select is(
  (select row(r.packing_charge_paise, a.before, a.after)::text
   from public.restaurants r, public.audit_logs a
   where r.id = :'rest_a' and a.restaurant_id = r.id and a.action = 'settings.updated'),
  row(2000::bigint, '{"packing_charge_paise": 0}'::jsonb, '{"packing_charge_paise": 2000}'::jsonb)::text,
  'a manager sets it, and the change is audited'
);
select is(
  array[
    pg_temp.error_of($$ select public.admin_update_settings('{"packing_charge_paise": 10.5}') $$),
    pg_temp.error_of($$ select public.admin_update_settings('{"packing_charge_paise": -1}') $$),
    pg_temp.error_of($$ select public.admin_update_settings('{"packing_charge_paise": 1000001}') $$)
  ],
  array['INVALID_INPUT packing_charge_paise', 'INVALID_INPUT restaurants_packing_charge_paise_check',
        'INVALID_INPUT restaurants_packing_charge_paise_check'],
  'whole paise, from 0 to ₹10,000'
);

-- ─── Making the bill ────────────────────────────────────────────────────────
-- Order 1: 2 Paneer Tikka and a full Butter Chicken, ₹1,040.
select is(
  (select jsonb_agg(jsonb_build_array(s -> 'table_label', s -> 'order_type', s -> 'token_number', s -> 'waiter_id')
     order by s ->> 'table_label')
   from jsonb_array_elements(public.admin_billing_sessions() -> 'sessions') as s
   where s ->> 'session_id' in (:'s1', :'s_t6')),
  '[["6", "dine_in", null, null], ["Takeaway 1", "takeaway", 1, null]]'::jsonb,
  'the billing list says which orders are takeaway'
);

-- The draft's packing charge and totals, asked for with the service charge ticked.
create function pg_temp.draft(p_session uuid, p_packing bigint)
returns jsonb
language sql
as $$
  select jsonb_build_array(
    d -> 'packing_charge_paise', d -> 'settings' -> 'packing_charge_paise', d -> 'service_charge_bps',
    d -> 'totals' -> 'service_charge_paise', d -> 'totals' -> 'taxable_paise', d -> 'totals' -> 'cgst_paise',
    d -> 'totals' -> 'sgst_paise', d -> 'totals' -> 'round_off_paise', d -> 'totals' -> 'grand_total_paise'
  )
  from public.admin_preview_bill(p_session, 'percent', 1000, true, p_packing) as d;
$$;
-- 104000 - 10% = 93600, + 2000 = 95600, + 5% = 4780: ₹1,003.80, rounded to ₹1,004.
select is(
  pg_temp.draft(:'s1', null), '[2000, 2000, 0, 0, 95600, 2390, 2390, 20, 100400]'::jsonb,
  'the usual packing charge is added after the discount and taxed with the food; no service charge'
);
select is(
  array[pg_temp.draft(:'s1', 3530), pg_temp.draft(:'s1', 0)],
  array['[3530, 2000, 0, 0, 97130, 2428, 2429, 13, 102000]'::jsonb,
        '[0, 2000, 0, 0, 93600, 2340, 2340, 20, 98300]'::jsonb],
  'it can be changed or cleared for one bill'
);
select tests.clear_auth();
update public.restaurants set prices_include_tax = true where id = :'rest_a';
select tests.authenticate_as(:'mgr');
select is(
  pg_temp.draft(:'s1', null), '[2000, 2000, 0, 0, 91048, 2276, 2276, 0, 95600]'::jsonb,
  'with prices that include GST, the packing charge includes it too'
);
select tests.clear_auth();
update public.restaurants set prices_include_tax = false, gst_mode = 'composition' where id = :'rest_a';
select tests.authenticate_as(:'mgr');
select is(
  pg_temp.draft(:'s1', null), '[2000, 2000, 0, 0, 95600, 0, 0, 0, 95600]'::jsonb,
  'a composition restaurant adds it without tax'
);
select tests.clear_auth();
update public.restaurants set gst_mode = 'none' where id = :'rest_a';
select tests.authenticate_as(:'mgr');
select is(
  pg_temp.draft(:'s1', 2050), '[2050, 2000, 0, 0, 95650, 0, 0, 50, 95700]'::jsonb, 'and so does one without GST'
);
select tests.clear_auth();
update public.restaurants set gst_mode = 'regular' where id = :'rest_a';

select tests.authenticate_as(:'mgr');
select is(
  array[
    pg_temp.error_of(format($$ select public.admin_preview_bill(%L, 'none', 0, false, 1000001) $$, :'s1')),
    pg_temp.error_of(format($$ select public.admin_preview_bill(%L, 'none', 0, false, -1) $$, :'s1')),
    pg_temp.error_of(format($$ select public.admin_preview_bill(%L, 'none', 0, false, 1) $$, :'s_t6')),
    pg_temp.error_of(format($$ select public.admin_generate_bill(%L, 'none', 0, null, false, null, 1000001) $$, :'s1')),
    pg_temp.error_of(format($$ select public.admin_generate_bill(%L, 'none', 0, null, false, null, 1) $$, :'s_t6'))
  ],
  array_fill('INVALID_INPUT packing_charge'::text, array[5]),
  'above ₹10,000, below zero and on a table''s bill, it is refused'
);
select is(
  (select jsonb_build_array(d -> 'session' -> 'order_type', d -> 'session' -> 'token_number', d -> 'waiter_required',
     d -> 'packing_charge_paise', d -> 'totals' -> 'packing_charge_paise', d -> 'totals' -> 'service_charge_paise')
   from public.admin_preview_bill(:'s_t6', 'none', 0, true) as d),
  '["dine_in", null, true, 0, 0, 2800]'::jsonb,
  'a table''s bill is as before: a waiter first, the service charge, no packing charge'
);
select is(
  (select jsonb_build_array(d -> 'session' -> 'order_type', d -> 'session' -> 'token_number',
     d -> 'waiter_required', d -> 'waiter')
   from public.admin_preview_bill(:'s1', 'none', 0, true) as d),
  '["takeaway", 1, false, null]'::jsonb,
  'a takeaway order needs no waiter'
);
select is(
  pg_temp.error_of(format($$ select public.admin_generate_bill(%L, 'none', 0, null, true, 109200, 3000) $$, :'s1')),
  'BILL_CHANGED 112400', 'a total that isn''t the one confirmed is refused, packing charge included'
);

select public.admin_generate_bill(:'s1', 'none', 0, null, true, 111300, null) ->> 'bill_id' as bill1 \gset
select tests.clear_auth();
-- 104000 + 2000 = 106000, + 5% = 5300.
select results_eq(
  format(
    $f$ select order_type::text, token_number, table_label_snapshot, waiter_id, waiter_name_snapshot,
               service_charge_bps, service_charge_paise, packing_charge_paise, taxable_paise, total_tax_paise,
               grand_total_paise
        from public.bills where id = %L $f$,
    :'bill1'
  ),
  $f$ values ('takeaway', 1, 'Takeaway 1', null::uuid, null::text, 0, 0::bigint, 2000::bigint, 106000::bigint,
              5300::bigint, 111300::bigint) $f$,
  'the bill keeps the token and the usual packing charge, with no waiter and no service charge'
);
select is(
  (select jsonb_build_array(a.after -> 'table', a.after -> 'order_type', a.after -> 'packing_charge_paise',
     a.after -> 'waiter_id')
   from public.audit_logs a where a.entity_id = :'bill1' and a.action = 'bill.generated'),
  '["Takeaway 1", "takeaway", 2000, null]'::jsonb,
  'and so does the audit log'
);
select is(
  (select jsonb_build_array(status, billed_at is not null, handed_over_at)
   from public.table_sessions where id = :'s1'),
  '["billed", true, null]'::jsonb, 'the order is billed, not handed over'
);

-- The bill's own rules, in the table.
select tests.authenticate_as(:'mgr');
select public.admin_assign_waiter(:'s_t6', :'w_ravi');
select public.admin_generate_bill(:'s_t6', 'none', 0, null, true) ->> 'bill_id' as bill_t6 \gset
select tests.clear_auth();
select is(
  array[
    pg_temp.broken_by(format('update public.bills set token_number = 6 where id = %L', :'bill_t6')),
    pg_temp.broken_by(format('update public.bills set packing_charge_paise = 100 where id = %L', :'bill_t6')),
    pg_temp.broken_by(format('update public.bills set token_number = null where id = %L', :'bill1')),
    pg_temp.broken_by(format('update public.bills set token_number = 0 where id = %L', :'bill1')),
    pg_temp.broken_by(format('update public.bills set waiter_id = %L where id = %L', :'w_ravi', :'bill1')),
    pg_temp.broken_by(format('update public.bills set service_charge_paise = 100 where id = %L', :'bill1'))
  ],
  array_fill('bills_order_type_fields'::text, array[6]),
  'a table''s bill has no token or packing charge, a takeaway bill a token, no waiter and no service charge'
);
select is(
  array[
    pg_temp.broken_by(format('update public.bills set packing_charge_paise = 1000001 where id = %L', :'bill1')),
    pg_temp.broken_by(format('update public.bills set packing_charge_paise = -1 where id = %L', :'bill1'))
  ],
  array_fill('bills_packing_charge_paise_check'::text, array[2]),
  'a packing charge is at most ₹10,000'
);
select is(
  (select a.after -> 'order_type' || jsonb_build_object('packing', a.after ? 'packing_charge_paise')
   from public.audit_logs a where a.entity_id = :'bill_t6' and a.action = 'bill.generated'),
  '["dine_in", {"packing": false}]'::jsonb,
  'a table''s bill is audited as dine-in'
);

-- The documents: staff's, the guest's link and the test print.
create function pg_temp.on_paper(p_document jsonb)
returns jsonb
language sql
as $$
  select jsonb_build_array(b -> 'order_type', b -> 'token_number', b -> 'packing_charge_paise')
  from (select p_document -> 'bill') as x(b);
$$;
select tests.authenticate_as(:'mgr');
select public.admin_get_bill(:'bill1') as page1 \gset
select is(
  pg_temp.on_paper(:'page1'), '["takeaway", 1, 2000]'::jsonb, 'the bill has the token and the packing charge'
);
select is(
  jsonb_build_array(
    :'page1'::jsonb -> 'session' -> 'order_type', :'page1'::jsonb -> 'session' -> 'handed_over_at',
    :'page1'::jsonb -> 'reopen' -> 'allowed'
  ),
  '["takeaway", null, true]'::jsonb,
  'its page says the order isn''t handed over yet, and that it can be reopened'
);
select is(pg_temp.on_paper(public.admin_sample_bill()), '["dine_in", null, 0]'::jsonb, 'the test print is a table''s');
select tests.clear_auth();
select tests.as_service_role();
select is(
  pg_temp.on_paper(public.customer_get_bill((select share_code from public.bills where id = :'bill1'))),
  '["takeaway", 1, 2000]'::jsonb, 'the guest''s copy has them too'
);
select tests.clear_auth();

-- ─── Billed, still being cooked ─────────────────────────────────────────────
select tests.authenticate_as(:'kitchen');
select is(
  pg_temp.board_order(:'s1') -> 'bill',
  jsonb_build_object('id', :'bill1'::uuid, 'payment_status', 'unpaid'),
  'a billed order stays on the board, with its bill'
);
select pg_temp.first_dish(:'s1') as dish1, pg_temp.first_dish(:'s2') as dish2 \gset
select is(
  array[
    public.staff_update_item_status(:'dish1', 'preparing') ->> 'status',
    public.staff_update_item_status(:'dish1', 'ready') ->> 'status',
    public.staff_update_item_status(:'dish2', 'preparing') ->> 'status'
  ],
  array['preparing', 'ready', 'preparing'],
  'the kitchen works on billed and open takeaway orders alike'
);
select is(
  array[
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'served') $$, :'dish1')),
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'served') $$, :'dish2'))
  ],
  array_fill('INVALID_INPUT status'::text, array[2]),
  'no takeaway dish is served by itself, billed or not'
);
select tests.authenticate_as(:'mgr');
select is(
  public.staff_revert_item_status(:'dish1', 'ready') ->> 'status', 'preparing',
  'a manager can take a step back after billing'
);
select is(
  array[
    pg_temp.place_error(:'one', 'p472-after-bill', :'s1'),
    pg_temp.error_of(format($$ select public.staff_remove_item(%L, 1, 'Gone') $$, :'dish1')),
    pg_temp.error_of(format($$ select public.admin_remove_order(%L, 'Gone') $$, :'o1')),
    pg_temp.error_of(format($$ select public.staff_close_session_unbilled(%L, 'Gone') $$, :'s1')),
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'ready') $$, pg_temp.first_dish(:'s_t6')))
  ],
  array_fill('SESSION_NOT_OPEN'::text, array[5]),
  'nothing is added, removed or cancelled once billed, and a billed table''s dishes stay as they are'
);
select public.admin_record_payment(:'bill1', '[{"mode": "upi", "amount_paise": 111300}]');
select is(pg_temp.board_order(:'s1') -> 'bill' ->> 'payment_status', 'paid', 'the board shows it paid');

-- ─── Handing over ───────────────────────────────────────────────────────────
-- Order 1 has one dish ready and one the kitchen hasn't started.
select tests.authenticate_as(:'ravi');
select public.staff_update_item_status(:'dish1', 'ready');
select is(
  array[
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s2')),
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s_b')),
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s_t6')),
    pg_temp.error_of(format('select public.staff_hand_over(%L)', gen_random_uuid()))
  ],
  array['TAKEAWAY_NOT_BILLED', 'NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND'],
  'the bill comes first; another restaurant''s order, a table''s and none are not found'
);
select is(
  public.staff_hand_over(:'s1'),
  jsonb_build_object('session_id', :'s1'::uuid, 'changed', true, 'served', 2),
  'any member hands it over'
);
select is(
  public.staff_hand_over(:'s1'),
  jsonb_build_object('session_id', :'s1'::uuid, 'changed', false, 'served', 0),
  'a second press changes nothing'
);
select tests.clear_auth();
select is(
  pg_temp.dishes(:'s1'), array['served by ravi', 'served by ravi', 'removed'],
  'its dishes are served, by whoever handed it over; a deleted one stays deleted'
);
select results_eq(
  format('select status::text, handed_over_at, handed_over_by from public.table_sessions where id = %L', :'s1'),
  format($$ values ('billed', now(), %L::uuid) $$, :'ravi'),
  'the order says when and by whom'
);
select results_eq(
  format(
    $f$ select actor_user_id, entity_type, after from public.audit_logs
        where entity_id = %L and action = 'session.handed_over' $f$,
    :'s1'
  ),
  format(
    $f$ values (%L::uuid, 'table_session',
                '{"table": "Takeaway 1", "bill_id": "%s", "payment_status": "paid", "served_items": 2}'::jsonb) $f$,
    :'ravi', :'bill1'
  ),
  'it is audited once'
);
select tests.authenticate_as(:'mgr');
select is(pg_temp.board_order(:'s1'), null, 'it leaves the board');
select is(
  array[
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'ready') $$, :'dish1')),
    pg_temp.error_of(format($$ select public.staff_revert_item_status(%L, 'served') $$, :'dish1'))
  ],
  array_fill('SESSION_NOT_OPEN'::text, array[2]),
  'and its dishes no longer move'
);
select ok(
  (select d -> 'session' ->> 'handed_over_at' is not null
     and d -> 'audit' @> '[{"action": "session.handed_over"}]'
   from public.admin_get_bill(:'bill1') as d),
  'the bill page has it in its history'
);

-- ─── Voiding ────────────────────────────────────────────────────────────────
-- Order 1, handed over, is opened again.
select is(
  public.admin_void_bill(:'bill1', 'A dish is missing', true) - 'bill_id',
  jsonb_build_object(
    'status', 'void', 'changed', true, 'reopened', true, 'session_id', :'s1'::uuid, 'assigned_waiter_id', null
  ),
  'a handed-over order can be reopened, with no table in the way'
);
select is(
  (select jsonb_build_array(status, billed_at, handed_over_at, handed_over_by, assigned_waiter_id)
   from public.table_sessions where id = :'s1'),
  '["open", null, null, null, null]'::jsonb, 'it is open and no longer handed over'
);
select is(pg_temp.board_order(:'s1') -> 'bill', 'null'::jsonb, 'back on the board, without a bill');
select is(
  public.staff_revert_item_status(:'dish1', 'served') ->> 'status', 'ready', 'and a manager can send a dish back'
);

-- Order 2 is billed (its usual packing charge cleared) and voided for good.
select public.admin_generate_bill(:'s2', 'none', 0, null, false, null, 0) ->> 'bill_id' as bill2 \gset
select ok(pg_temp.board_order(:'s2') is not null, 'billed, it is on the board');
select tests.clear_auth();
update public.bills set generated_at = now() - interval '31 minutes' where id = :'bill2';
select tests.authenticate_as(:'mgr');
select is(
  array[
    public.admin_get_bill(:'bill2') -> 'reopen' ->> 'blocker',
    pg_temp.error_of(format('select public.admin_void_bill(%L, %L, true)', :'bill2', 'Too late'))
  ],
  array['window', 'REOPEN_NOT_ALLOWED window'], 'after the reopen window it can''t be opened again'
);
select public.admin_void_bill(:'bill2', 'Never collected', false);
select is(pg_temp.board_order(:'s2'), null, 'voided without reopening, it leaves the board at once');
select is(
  array[
    public.admin_get_bill(:'bill2') -> 'reopen' ->> 'blocker',
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s2')),
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'ready') $$, :'dish2')),
    pg_temp.error_of(format($$ select public.staff_revert_item_status(%L, 'preparing') $$, :'dish2')),
    pg_temp.place_error(:'one', 'p472-after-void', :'s2')
  ],
  array['void', 'SESSION_NOT_OPEN', 'SESSION_NOT_OPEN', 'SESSION_NOT_OPEN', 'SESSION_NOT_OPEN'],
  'there is nothing left to hand over, cook or add to'
);

-- ─── Cancelled ──────────────────────────────────────────────────────────────
select tests.authenticate_as(:'ravi');
select is(
  pg_temp.error_of(format($$ select public.staff_close_session_unbilled(%L, 'Left') $$, :'s3')), 'REQUIRES_MANAGER',
  'with dishes accepted, only a manager cancels an order'
);
select tests.authenticate_as(:'mgr');
select is(
  public.staff_close_session_unbilled(:'s3', 'Guest left') ->> 'cancelled_items', '1', 'a manager does'
);
select is(
  array[
    pg_temp.board_order(:'s3')::text,
    pg_temp.error_of(format('select public.staff_hand_over(%L)', :'s3')),
    pg_temp.error_of(format($$ select public.staff_update_item_status(%L, 'ready') $$, pg_temp.first_dish(:'s3'))),
    pg_temp.place_error(:'one', 'p472-after-cancel', :'s3')
  ],
  array[null, 'SESSION_NOT_OPEN', 'SESSION_NOT_OPEN', 'SESSION_NOT_OPEN'],
  'it leaves the board, and nothing more happens to it'
);

-- ─── Orders nobody marked handed over ───────────────────────────────────────
-- Yesterday's order, billed just now; today's order 5, billed 5 hours ago.
select public.admin_generate_bill(:'s_y', 'none', 0, null, false, null, 0);
select public.admin_generate_bill(:'s5', 'none', 0, null, false, null, 0);
select tests.clear_auth();
update public.table_sessions set billed_at = now() - interval '5 hours' where id = :'s5';
update public.table_sessions set billed_at = now() - interval '2 hours 59 minutes' where id = :'s_y';
select tests.authenticate_as(:'kitchen');
select is(
  array[pg_temp.board_order(:'s5') ->> 'label', pg_temp.board_order(:'s_y') ->> 'label'],
  array['Takeaway 5', 'Takeaway 1'],
  'today''s stay all day, yesterday''s for 3 hours after its bill'
);
select tests.clear_auth();
update public.table_sessions set billed_at = now() - interval '3 hours' where id = :'s_y';
select tests.authenticate_as(:'kitchen');
select is(
  array[pg_temp.board_order(:'s5') ->> 'label', pg_temp.board_order(:'s_y') ->> 'label'],
  array['Takeaway 5', null],
  'then it is gone'
);
select public.staff_update_item_status(pg_temp.first_dish(:'s_y'), 'preparing');
select is(
  public.staff_hand_over(:'s_y') - 'session_id', '{"changed": true, "served": 1}'::jsonb,
  'it can still be cooked and marked handed over'
);

-- ─── Total orders ───────────────────────────────────────────────────────────
-- Today's bills: table 6 (₹280, a ₹28 service charge and 5%: ₹323), order 5 (₹294) and yesterday's
-- order (₹294); the void bills of orders 1 and 2; order 3 cancelled.
select tests.authenticate_as(:'mgr');
select is(
  (select jsonb_object_agg(k, v)
   from jsonb_each(public.admin_total_orders('{}') -> 'summary') as x(k, v)
   where k in ('bills', 'total_paise', 'takeaway_bills', 'takeaway_paise', 'void_bills', 'closed_unbilled')),
  '{"bills": 3, "total_paise": 91100, "takeaway_bills": 2, "takeaway_paise": 58800, "void_bills": 2,
    "closed_unbilled": 1}'::jsonb,
  'the summary has the takeaway bills and their total, void ones left out'
);
create function pg_temp.listed(p_filters jsonb)
returns jsonb
language sql
as $$
  select jsonb_build_object(
    'rows', (
      select coalesce(
        jsonb_agg(jsonb_build_array(r -> 'table_label', r -> 'order_type') order by r ->> 'table_label'), '[]'
      )
      from jsonb_array_elements(o -> 'rows') as r
    ),
    'total', o -> 'total',
    'bills', o -> 'summary' -> 'bills',
    'takeaway', o -> 'summary' -> 'takeaway_bills',
    'closed', o -> 'summary' -> 'closed_unbilled'
  )
  from public.admin_total_orders(p_filters) as o;
$$;
select is(
  array[
    pg_temp.listed('{"order_type": "takeaway", "show_void": false}'),
    pg_temp.listed('{"order_type": "dine_in"}')
  ],
  array[
    '{"rows": [["Takeaway 1", "takeaway"], ["Takeaway 5", "takeaway"]], "total": 2, "bills": 2, "takeaway": 2,
      "closed": 1}'::jsonb,
    '{"rows": [["6", "dine_in"]], "total": 1, "bills": 1, "takeaway": 0, "closed": 0}'::jsonb
  ],
  'the filter keeps one kind, in the rows and in the summary'
);
select is(
  array[
    pg_temp.listed('{"view": "closed_unbilled"}') -> 'rows',
    pg_temp.listed('{"view": "closed_unbilled", "order_type": "takeaway"}') -> 'rows',
    pg_temp.listed('{"view": "closed_unbilled", "order_type": "dine_in"}') -> 'rows',
    pg_temp.listed(jsonb_build_object('table_id', :'table6'::text)) -> 'rows'
  ],
  array['[["Takeaway 3", "takeaway"]]', '[["Takeaway 3", "takeaway"]]', '[]', '[["6", "dine_in"]]']::jsonb[],
  'orders cancelled without a bill too; a table''s filter leaves takeaway out'
);
select is(
  array[
    pg_temp.error_of($$ select public.admin_total_orders('{"order_type": "delivery"}') $$),
    pg_temp.error_of($$ select public.admin_total_orders('{"order_type": ""}') $$),
    pg_temp.error_of($$ select public.admin_total_orders('{"order_type": true}') $$),
    pg_temp.error_of($$ select public.admin_total_orders('{"order_type": null}') $$)
  ],
  array['INVALID_INPUT order_type', 'INVALID_INPUT order_type', 'INVALID_INPUT order_type', 'no error'],
  'there are only two kinds; none asked for means both'
);

-- ─── Reports ────────────────────────────────────────────────────────────────
-- Order 1, reopened above, is billed again: ₹1,040 with ₹35.50 of packing is ₹1,129.
select public.admin_generate_bill(:'s1', 'none', 0, null, false, null, 3550);
select is(
  (select jsonb_build_object(
     'summary', (s -> 'summary') - 'collected' - 'unpaid_bills' - 'unpaid_paise' - 'discount_paise',
     'day', (s -> 'days' -> 0 -> 'takeaway_paise') || (s -> 'days' -> 0 -> 'packing_charge_paise')
   )
   from public.admin_report_sales('{}') as s),
  '{"summary": {"bills": 4, "gross_paise": 188000, "service_charge_paise": 2800, "packing_charge_paise": 3550,
                "tax_paise": 9718, "round_off_paise": -68, "net_paise": 194350, "total_paise": 204000,
                "average_paise": 51000, "takeaway_bills": 3, "takeaway_paise": 171700},
    "day": [171700, 3550]}'::jsonb,
  'the sales report has the packing charges and the takeaway bills, in all and by day'
);
select is(
  (select jsonb_build_array(r -> 'overall' -> 'sessions', r -> 'overall' -> 'total_paise',
     (select jsonb_agg(jsonb_build_array(t -> 'label', t -> 'sessions', t -> 'total_paise') order by t ->> 'label')
      from jsonb_array_elements(r -> 'tables') as t))
   from public.admin_report_tables('{}') as r),
  '[1, 32300, [["5", 0, 0], ["6", 1, 32300]]]'::jsonb,
  'the tables report has visits to tables only, in the rows and overall'
);
select is(
  (select jsonb_agg(jsonb_build_array(i -> 'name', i -> 'qty') order by i ->> 'name')
   from jsonb_array_elements(public.admin_report_items('{}') -> 'items') as i),
  '[["Butter Chicken", 1], ["Paneer Tikka", 5]]'::jsonb,
  'the dishes report counts takeaway dishes as any other'
);
select tests.clear_auth();

-- ─── Usage, and the platform's pages ────────────────────────────────────────
-- Delta, in early 2020 so no other restaurant counts. 3 February: a table billed after an hour, and
-- three takeaway orders after 6 minutes. 4 February: takeaway only. 5 February: a table's half hour.
select tests.create_restaurant('p11-472-delta') as rest_d \gset
select tests.create_ordering_fixture(:'rest_d', 'P11472D000TABLE5') ->> 'table' as d_table \gset
update public.restaurants
set timezone = 'Asia/Kolkata', business_day_start_hour = 4, created_at = '2020-01-01 10:00+05:30'
where id = :'rest_d';
update public.restaurant_subscriptions set status = 'active', source = 'manual' where restaurant_id = :'rest_d';

create function pg_temp.old_bill(p_seq int, p_at timestamptz, p_minutes int, p_table uuid default null)
returns void
language plpgsql
as $$
declare
  v_session uuid;
  v_restaurant uuid := (select id from public.restaurants where slug = 'p11-472-delta');
  v_type public.order_type := case when p_table is null then 'takeaway' else 'dine_in' end;
  v_token int := case when p_table is null then p_seq end;
begin
  insert into public.table_sessions (
    restaurant_id, order_type, dining_table_id, token_number, token_date, table_label_snapshot, status,
    is_approved, opened_at, billed_at
  )
  values (
    v_restaurant, v_type, p_table, v_token, case when p_table is null then p_at::date end,
    coalesce('Takeaway ' || v_token, '5'), 'billed', true, p_at - make_interval(mins => p_minutes), p_at
  )
  returning id into v_session;
  insert into public.orders (restaurant_id, session_id, round_number, status, placed_via, idempotency_key, created_at)
  values (
    v_restaurant, v_session, 1, 'accepted', 'staff', 'p472-old-' || p_seq, p_at - make_interval(mins => p_minutes)
  );
  insert into public.bills (
    restaurant_id, session_id, invoice_number, financial_year, invoice_seq, document_type, table_label_snapshot,
    order_type, token_number, line_items, restaurant_snapshot, gst_mode, gst_rate_bps, prices_include_tax,
    subtotal_paise, taxable_paise, grand_total_paise, generated_at
  )
  values (
    v_restaurant, v_session, 'INV/2019-20/' || p_seq, '2019-20', p_seq, 'bill', coalesce('Takeaway ' || v_token, '5'),
    v_type, v_token, '[]', '{}', 'none', 0, false, 10000, 10000, 10000, p_at
  );
end;
$$;
select pg_temp.old_bill(1, '2020-02-03 13:00+05:30', 60, :'d_table');
select pg_temp.old_bill(n, '2020-02-03 14:00+05:30', 6) from generate_series(2, 4) as n;
select pg_temp.old_bill(5, '2020-02-04 14:00+05:30', 6);
select pg_temp.old_bill(6, '2020-02-05 14:00+05:30', 30, :'d_table');

select private.metrics_usage_rebuild('2020-02-01', '2020-02-10', :'rest_d');
select results_eq(
  format(
    $f$ select business_day, bills, sessions_billed, avg_session_minutes, takeaway_bills, gmv_paise
        from public.metrics_usage_daily where restaurant_id = %L order by business_day $f$,
    :'rest_d'
  ),
  $f$ values ('2020-02-03'::date, 4, 4, 60, 3, 40000::bigint), ('2020-02-04', 1, 1, null, 1, 10000),
             ('2020-02-05', 1, 1, 30, 0, 10000) $f$,
  'a day''s usage counts its takeaway bills, and times tables alone'
);
select is(
  (select row(u.takeaway_bills, u.avg_session_minutes)::text
   from private.metrics_usage_rows(:'today'::date - 1, :'today'::date + 1, :'rest_a', true) as u
   where u.business_day = :'today'),
  '(3,0)', 'today is counted the same way as it happens'
);
select is(
  (select array_agg((private.restaurant_features(:'rest_d', '2020-02-01', '2020-02-10', c) -> 'takeaway')::text)
   from unnest(array['{"takeaway_bills": 1}', '{"takeaway_bills": 0}', '{}']::jsonb[]) as c),
  array['true', 'false', 'false'],
  'a takeaway bill in the period is using takeaway'
);
select tests.authenticate_as_platform_admin(:'support');
select is(
  (select jsonb_build_array(r -> 'totals' -> 'table_minutes', r -> 'totals' -> 'bills',
     r -> 'features' -> 'restaurants', r -> 'features' -> 'used' -> 'takeaway')
   from public.platform_usage_report('2020-02-01', '2020-02-10') as r),
  '[45, 6, 1, 1]'::jsonb,
  'the usage report counts who uses takeaway, and averages table time over tables only'
);
select is(
  (select r -> 'features' -> 'used' -> 'takeaway' from public.platform_usage_report('2020-02-05', '2020-02-05') as r),
  '0'::jsonb, 'nobody did on a day without takeaway'
);
select is(
  public.platform_restaurant_usage(:'rest_a') -> 'features' -> 'takeaway', 'false'::jsonb,
  'a restaurant''s own page looks at finished days'
);

-- "Open tables now" counts tables; the support board shows the restaurant's takeaway orders.
select (public.platform_home('today') ->> 'open_tables')::int as open_before \gset
select tests.authenticate_as(:'mgr');
select public.staff_place_takeaway(:'one', 'p472-not-a-table');
select tests.authenticate_as_platform_admin(:'support');
select is(
  (public.platform_home('today') ->> 'open_tables')::int, :'open_before'::int,
  'a takeaway order isn''t an open table'
);
select is(
  (select array_agg(t ->> 'label' order by n)
   from jsonb_array_elements(public.platform_support_view(:'rest_a', 'board') -> 'data' -> 'takeaway')
     with ordinality as x(t, n)),
  array['Takeaway 1', 'Takeaway 4', 'Takeaway 5', 'Takeaway 6'],
  'the support view has the board''s takeaway orders'
);
select tests.clear_auth();

-- ─── Two devices at once ────────────────────────────────────────────────────
-- As in 200_staff_concurrency: two dblink connections against a committed restaurant with a random
-- code, deleted again at the end. A keeps its transaction open; B waits for it.
select format(
  'host=%s port=5432 dbname=postgres user=postgres password=postgres',
  host(inet_server_addr())
) as conn \gset
select substr(md5(random()::text), 1, 10) as tag \gset
select
  'p11-472-' || :'tag' as slug,
  :'tag' || '-counter-a' as key_a,
  :'tag' || '-counter-b' as key_b,
  :'tag' || '-tapped-twice' as key_twice,
  :'tag' || '-table' as key_table
\gset
select extensions.dblink_connect('setup', :'conn');
select extensions.dblink_connect('race_a', :'conn');
select extensions.dblink_connect('race_b', :'conn');

create function pg_temp.setup(p_sql text)
returns text
language sql
as $$
  select value from extensions.dblink('setup', p_sql) as t(value text);
$$;
create function pg_temp.begin_as(p_conn text, p_user uuid)
returns void
language plpgsql
as $$
begin
  perform extensions.dblink_exec(p_conn, 'begin');
  perform * from extensions.dblink(p_conn, format('select tests.authenticate_as(%L)', p_user)) as t(done text);
end;
$$;
create function pg_temp.run_on(p_conn text, p_sql text)
returns jsonb
language sql
as $$
  select result from extensions.dblink(p_conn, p_sql) as t(result jsonb);
$$;
-- What the query sent on p_conn returned, once it finished.
create function pg_temp.result_of(p_conn text)
returns jsonb
language plpgsql
as $$
declare
  v_result jsonb;
begin
  select result into v_result from extensions.dblink_get_result(p_conn) as t(result jsonb);
  perform * from extensions.dblink_get_result(p_conn) as t(result jsonb);
  return v_result;
end;
$$;
-- Wait (up to 5 s) until the query containing p_marker on another connection is blocked on a lock.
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

select pg_temp.setup(format('select tests.create_restaurant(%L)', :'slug')) as rest \gset
select pg_temp.setup(format(
  'select tests.create_ordering_fixture(%L, %L)', :'rest', 'P11' || upper(substr(:'tag', 1, 9)) || 'TBL5'
)) as race_fx \gset
select
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'manager', 'counter_a')) as counter_a,
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'waiter', 'counter_b')) as counter_b,
  jsonb_build_array(tests.line((:'race_fx'::jsonb ->> 'simple')::uuid)) as race_items
\gset
select
  format('select public.staff_place_takeaway(%L, %L)', :'race_items', :'key_a') as order_a,
  format('select public.staff_place_takeaway(%L, %L)', :'race_items', :'key_b') as order_b,
  format('select public.staff_place_takeaway(%L, %L)', :'race_items', :'key_twice') as order_twice
\gset

select pg_temp.begin_as('race_a', :'counter_a');
select pg_temp.run_on('race_a', :'order_a') as first \gset
select pg_temp.begin_as('race_b', :'counter_b');
select extensions.dblink_send_query('race_b', :'order_b');
select ok(pg_temp.wait_for_lock_wait(:'key_b'), 'the second counter''s order waits for the first');
-- An order at a table doesn't (and if it did, this would fail rather than hang).
select extensions.dblink_exec('setup', 'set lock_timeout = ''2s''');
select extensions.dblink_exec('setup', 'begin');
select pg_temp.setup(format('select tests.authenticate_as(%L)::text', :'counter_a'));
select is(
  pg_temp.run_on('setup', format(
    'select public.staff_place_order(%L, %L, %L)', :'race_fx'::jsonb ->> 'table', :'race_items', :'key_table'
  )) ->> 'status',
  'accepted', 'an order at a table goes through meanwhile'
);
select extensions.dblink_exec('setup', 'commit');
select extensions.dblink_exec('race_a', 'commit');
select pg_temp.result_of('race_b') as second \gset
select extensions.dblink_exec('race_b', 'commit');
select is(
  array[:'first'::jsonb ->> 'token_number', :'second'::jsonb ->> 'token_number'], array['1', '2'],
  'two devices ordering at once get two tokens'
);

-- The same tap sent twice: the second waits, then gets the first one's order.
select pg_temp.begin_as('race_a', :'counter_a');
select pg_temp.run_on('race_a', :'order_twice') as first \gset
select pg_temp.begin_as('race_b', :'counter_a');
select extensions.dblink_send_query('race_b', :'order_twice');
select ok(pg_temp.wait_for_lock_wait(:'key_twice'), 'a double tap waits for the first');
select extensions.dblink_exec('race_a', 'commit');
select is(
  pg_temp.result_of('race_b'), :'first'::jsonb || '{"replayed": true}', 'and gets the same order and token'
);
select extensions.dblink_exec('race_b', 'commit');
select is(
  (select array_agg(token_number order by token_number) from public.table_sessions
   where restaurant_id = :'rest' and order_type = 'takeaway'),
  array[1, 2, 3], 'three takeaway orders, three tokens'
);

select extensions.dblink_exec('setup', format($f$
  begin;
  delete from public.audit_logs where restaurant_id = %1$L;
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
    + (select count(*) from auth.users where email like '%@' || :'slug' || '.test'),
  0::bigint, 'the committed restaurant and its logins are removed'
);
select extensions.dblink_disconnect('setup');
select extensions.dblink_disconnect('race_a');
select extensions.dblink_disconnect('race_b');

select * from finish();
rollback;
