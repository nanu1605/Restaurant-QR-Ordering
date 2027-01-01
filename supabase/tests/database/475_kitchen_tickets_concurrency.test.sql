-- Kitchen tickets with two people acting at once (docs/DECISIONS.md P11-24): an approval and a
-- guest's cancel, two orders, two printers, a printer and someone changing the order, the Settings
-- tab and an order or Print again; that nothing ends in a deadlock; and that an order doesn't wait
-- long for its ticket. As in 250_billing_concurrency: two dblink connections against a committed
-- restaurant with a random code, deleted again at the end. Tickets are made as a transaction commits;
-- where one has to have made its tickets and not be done yet, its constraints are fired early.
begin;

create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select no_plan();

select format(
  'host=%s port=5432 dbname=postgres user=postgres password=postgres',
  host(inet_server_addr())
) as conn \gset
select substr(md5(random()::text || clock_timestamp()::text), 1, 10) as tag \gset
select 'p11-475-' || :'tag' as slug, 'P475' || upper(substr(:'tag', 1, 9)) || 'T' as tok \gset
select extensions.dblink_connect('setup', :'conn');
select extensions.dblink_connect('race_a', :'conn');
select extensions.dblink_connect('race_b', :'conn');
-- One that waits where it shouldn't fails its test, instead of holding up the run.
select extensions.dblink_exec(c, 'set lock_timeout = ''10s''') from unnest(array['race_a', 'race_b']) as c;

-- ─── Helpers ────────────────────────────────────────────────────────────────
-- Runs p_sql on the setup connection, committed straight away.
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
-- What p_sql returned on p_conn, or the error.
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
-- Makes the tickets of the transaction open on p_conn now, which keeps their locks until it is done.
create function pg_temp.make_tickets(p_conn text)
returns text
language sql
as $$ select extensions.dblink_exec(p_conn, 'set constraints all immediate') $$;
-- Sends a statement without waiting for it; p_marker tells it from others while it waits.
create function pg_temp.send(p_conn text, p_sql text, p_marker text)
returns int
language sql
as $$ select extensions.dblink_send_query(p_conn, p_sql || ' /* ' || p_marker || ' */') $$;
-- What the statement sent on p_conn said, once it finished: its result, or the error.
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
exception when query_canceled or others then
  get stacked diagnostics v_detail = pg_exception_detail;
  perform * from extensions.dblink_get_result(p_conn) as t(result text);
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
-- Waits (up to 5 s) until the statement with p_marker is blocked on a lock.
create function pg_temp.waits(p_marker text)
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

-- ─── Committed fixture ──────────────────────────────────────────────────────
-- Tables 10 to 29. Paneer Tikka and Butter Chicken go to the tandoor, a dish called Dal to the main
-- kitchen. It is about noon there whenever this runs, so the numbers don't start again halfway.
select pg_temp.setup(format('select tests.create_restaurant(%L)', :'slug')) as rest \gset
select pg_temp.setup(format('select tests.create_ordering_fixture(%L, %L)', :'rest', :'tok' || '05')) as fx \gset
select extensions.dblink_exec('setup', format(
  $f$
  update public.restaurants set timezone = %3$L where id = %1$L;
  insert into public.dining_tables (restaurant_id, label, qr_token, sort_order)
  select %1$L, n::text, %2$L || n, n from generate_series(10, 29) as n;
  with c as (
    insert into public.menu_categories (restaurant_id, name, sort_order) values (%1$L, 'Mains', 9) returning id
  )
  insert into public.menu_items (restaurant_id, category_id, name, food_type, price_paise)
  select %1$L, c.id, 'Dal', 'veg', 20000 from c;
  $f$, :'rest', :'tok', 'Etc/GMT' || to_char(extract(hour from now() at time zone 'UTC')::int - 12, 'FMSG90')
));
select
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'manager', 'manager')) as manager,
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'waiter', 'waiter')) as waiter,
  pg_temp.setup(format('select tests.add_member(%L, %L, %L)', :'rest', 'kitchen', 'kitchen')) as kitchen,
  gen_random_uuid() as phone
\gset
select pg_temp.begin_as('setup', :'manager');
select pg_temp.setup(format(
  'select public.admin_save_kitchen_tickets(true, %L, %L)::text',
  '[{"key": "main", "name": "Main kitchen"}, {"key": "tandoor", "name": "Tandoor"}]',
  jsonb_build_array(jsonb_build_object('id', :'fx'::jsonb ->> 'starters', 'station_key', 'tandoor', 'prints', true))
)) as saved \gset
select extensions.dblink_exec('setup', 'commit');
select
  (select id from public.kitchen_stations where restaurant_id = :'rest' and name = 'Main kitchen') as main,
  (select id from public.kitchen_stations where restaurant_id = :'rest' and name = 'Tandoor') as tandoor
\gset

-- "2 Paneer, 1 Chicken" as order lines.
create temp table dish as
select case i.name when 'Paneer Tikka' then 'Paneer' when 'Butter Chicken' then 'Chicken' else i.name end as name, i.id,
  (select v.id from public.menu_item_variants v where v.menu_item_id = i.id and v.name = 'Full') as variant_id
from public.menu_items i where i.restaurant_id = :'rest' and i.name in ('Paneer Tikka', 'Butter Chicken', 'Dal');
create function pg_temp.lines(p_text text)
returns jsonb
language sql
as $$
  select jsonb_agg(tests.line(d.id, split_part(x, ' ', 1)::int, d.variant_id) order by n)
  from unnest(string_to_array(p_text, ', ')) with ordinality as l(x, n)
  join dish d on d.name = split_part(x, ' ', 2);
$$;
create temp table racing as select :'rest'::uuid as restaurant_id, :'tok' as tok, :'phone'::text as phone, :'kitchen'::uuid as kitchen;
create function pg_temp.order_sql(p_table int, p_dishes text)
returns text
language sql
as $$
  select format(
    'select public.customer_place_order(%L, %L, gen_random_uuid()::text, %L) ->> ''order_id''',
    tok || p_table, gen_random_uuid(), pg_temp.lines(p_dishes)
  ) from racing;
$$;
-- A guest's order, committed: its id.
create function pg_temp.order_at(p_table int, p_dishes text)
returns uuid
language sql
as $$ select pg_temp.setup(pg_temp.order_sql(p_table, p_dishes))::uuid $$;
create function pg_temp.dish_in(p_order uuid, p_name text)
returns uuid
language sql
as $$
  select oi.id from public.order_items oi join dish d on d.id = oi.menu_item_id where oi.order_id = p_order and d.name = p_name;
$$;
-- The guest who ordered a dish cancels it.
create function pg_temp.cancel_sql(p_dish uuid)
returns text
language sql
as $$
  select format('select public.customer_cancel_item(%L, %L, %L) ->> ''status''', t.qr_token, o.client_device_id, oi.id)
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
  join public.table_sessions s on s.id = oi.session_id
  join public.dining_tables t on t.id = s.dining_table_id
  where oi.id = p_dish;
$$;
create function pg_temp.next_sql(p_device text, p_ticket uuid default null)
returns text
language sql
as $$ select format('select public.staff_next_kitchen_ticket(%L, null, %L) #>> ''{ticket,number}''', p_device, p_ticket) $$;
create function pg_temp.approve_sql(p_order uuid)
returns text
language sql
as $$ select format('select public.staff_approve_order(%L) ->> ''status''', p_order) $$;

-- The restaurant's tickets in short, by number: "waiting CANCELLED 3 Tandoor T12 for [1]: 2 Paneer".
create function pg_temp.brief(t public.kitchen_tickets)
returns text
language sql
as $$
  select concat_ws(' ',
    t.status, case t.kind when 'cancelled' then 'CANCELLED' when 'moved' then 'MOVED' end, t.ticket_number, j ->> 'station', 'T' || (j ->> 'table'),
    'from ' || t.moved_from, case when t.kind <> 'order' then 'for ' || (j ->> 'for_numbers') end
  ) || coalesce(': ' || (
    select string_agg(l ->> 'quantity' || ' ' || d.name, ', ' order by n)
    from jsonb_array_elements(j -> 'lines') with ordinality as x(l, n)
    join public.menu_items i on i.restaurant_id = t.restaurant_id and i.name = l ->> 'name'
    join dish d on d.id = i.id
  ), '')
  from private.ticket_json(t) as j;
$$;
create function pg_temp.tickets()
returns text[]
language sql
as $$
  select coalesce(array_agg(pg_temp.brief(t) order by t.ticket_number), '{}') from public.kitchen_tickets t, racing r where t.restaurant_id = r.restaurant_id;
$$;
-- The dishes stored on the ticket with this number: what is on paper once it is sent.
create function pg_temp.stored(p_number int)
returns text
language sql
as $$
  select string_agg(l.quantity || ' ' || d.name, ', ' order by d.name)
  from racing r
  join public.kitchen_tickets t on t.restaurant_id = r.restaurant_id and t.ticket_number = p_number
  join public.kitchen_ticket_items l on l.ticket_id = t.id
  join public.order_items oi on oi.id = l.order_item_id
  join dish d on d.id = oi.menu_item_id;
$$;
create function pg_temp.last_ticket()
returns public.kitchen_tickets
language sql
as $$
  select t.* from public.kitchen_tickets t, racing r where t.restaurant_id = r.restaurant_id order by t.ticket_number desc limit 1;
$$;
-- No tickets, numbers from 1.
create function pg_temp.fresh()
returns void
language sql
as $$
  select extensions.dblink_exec('setup', format('delete from public.kitchen_tickets where restaurant_id = %L', restaurant_id)),
    extensions.dblink_exec('setup', format('update public.kitchen_ticket_counters set last_number = 0 where restaurant_id = %L', restaurant_id))
  from racing;
$$;

-- ─── An approval and the guest's cancel ─────────────────────────────────────
-- Orders waiting for approval at tables 10 to 12.
select
  pg_temp.order_at(10, '1 Paneer, 1 Chicken') as wait10, pg_temp.order_at(11, '1 Paneer, 1 Chicken') as wait11,
  pg_temp.order_at(12, '1 Paneer, 1 Chicken') as wait12
\gset
select is(pg_temp.tickets(), '{}', 'three orders wait for approval, without tickets');

-- Approved but not committed yet; the guest cancels and is done first.
select pg_temp.begin_as('race_a', :'waiter');
select pg_temp.run_on('race_a', pg_temp.approve_sql(:'wait10')) as approved \gset
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'wait10', 'Paneer'))) as cancelled \gset
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[:'approved', :'cancelled', pg_temp.stored(1)] || pg_temp.tickets(), array['accepted', 'cancelled', '1 Chicken', 'waiting 1 Tandoor T10: 1 Chicken'],
  'a dish cancelled while an approval is on its way is not on the ticket'
);

-- The approval has made its ticket, with both dishes; the guest's cancel has to wait, then sees it.
select pg_temp.begin_as('race_a', :'waiter');
select pg_temp.run_on('race_a', pg_temp.approve_sql(:'wait11')) as approved \gset
select pg_temp.make_tickets('race_a');
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'wait11', 'Paneer'))) as cancelled \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-cancel-after');
select ok(pg_temp.waits(:'tag' || '-cancel-after'), 'the cancel''s commit waits for the approval''s ticket');
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[:'cancelled', pg_temp.result_of('race_b'), pg_temp.stored(2), (pg_temp.tickets())[2]], array['cancelled', 'COMMIT', '1 Chicken', 'waiting 2 Tandoor T11: 1 Chicken'],
  'then takes the dish off it'
);

-- The other way round: the cancel holds the counter, and the approval waits.
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'wait12', 'Paneer'))) as cancelled \gset
select pg_temp.make_tickets('race_b');
select pg_temp.begin_as('race_a', :'waiter');
select pg_temp.run_on('race_a', pg_temp.approve_sql(:'wait12')) as approved \gset
select pg_temp.send('race_a', 'commit', :'tag' || '-approve-after');
select ok(pg_temp.waits(:'tag' || '-approve-after'), 'an approval''s commit waits for a cancel');
select extensions.dblink_exec('race_b', 'commit');
select is(
  array[:'approved', pg_temp.result_of('race_a'), pg_temp.stored(3), (pg_temp.tickets())[3]], array['accepted', 'COMMIT', '1 Chicken', 'waiting 3 Tandoor T12: 1 Chicken'],
  'and makes a ticket without the dish'
);
select extensions.dblink_exec('setup', format('update public.restaurants set require_first_order_approval = false where id = %L', :'rest'));

-- ─── Two orders ─────────────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.begin_as('race_a', null);
select pg_temp.run_on('race_a', pg_temp.order_sql(13, '1 Dal, 1 Paneer')) is not null as placed \gset
select pg_temp.make_tickets('race_a');
select pg_temp.send('race_b', pg_temp.order_sql(14, '2 Dal, 2 Paneer'), :'tag' || '-order-two');
select ok(pg_temp.waits(:'tag' || '-order-two'), 'an order at another table waits for the numbers the first one is taking');
select extensions.dblink_exec('race_a', 'commit');
select pg_temp.result_of('race_b') is not null as placed \gset
select is(
  pg_temp.tickets(),
  array['waiting 1 Main kitchen T13: 1 Dal', 'waiting 2 Tandoor T13: 1 Paneer', 'waiting 3 Main kitchen T14: 2 Dal', 'waiting 4 Tandoor T14: 2 Paneer'],
  'two orders at once: every ticket has a number of its own'
);

-- ─── Two printers ───────────────────────────────────────────────────────────
-- Tickets 1 to 4 wait. A holds the one it took; B doesn't wait for it and gets the next.
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.run_on('race_a', pg_temp.next_sql('device-aaaa')) as got_a \gset
select pg_temp.begin_as('race_b', :'kitchen');
select pg_temp.run_on('race_b', pg_temp.next_sql('device-bbbb')) as got_b \gset
select extensions.dblink_exec('race_b', 'commit');
select extensions.dblink_exec('race_a', 'commit');
select is(array[:'got_a', :'got_b'], array['1', '2'], 'two printers asking at once get two tickets, without waiting');
-- 40 tickets, and two connections that ask at the same moment, 20 times each.
select pg_temp.fresh();
select count(pg_temp.order_at(15 + n % 5, '1 Dal')) from generate_series(1, 40) as n;
create temp table taken (number int);
do $$
declare
  v_kitchen uuid := (select kitchen from racing);
begin
  for i in 1..20 loop
    perform pg_temp.begin_as('race_a', v_kitchen);
    perform pg_temp.begin_as('race_b', v_kitchen);
    perform extensions.dblink_send_query('race_a', pg_temp.next_sql('device-a-' || i));
    perform extensions.dblink_send_query('race_b', pg_temp.next_sql('device-b-' || i));
    insert into taken values (pg_temp.result_of('race_a')::int), (pg_temp.result_of('race_b')::int);
    perform extensions.dblink_exec('race_b', 'commit');
    perform extensions.dblink_exec('race_a', 'commit');
  end loop;
end;
$$;
select is(
  (select array[count(*), count(distinct number), min(number), max(number)] from taken), array[40, 40, 1, 40]::bigint[],
  '40 tickets taken by two printers as fast as they can: each once, and none left out'
);

-- ─── A printer and someone changing the order ───────────────────────────────
-- The printer has just taken the ticket: the cancel waits, and finds it was sent.
select pg_temp.fresh();
select pg_temp.order_at(20, '2 Paneer, 1 Chicken') as o20 \gset
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.run_on('race_a', pg_temp.next_sql('device-aaaa')) as got \gset
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'o20', 'Paneer'))) as cancelled \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-cancel-printing');
select ok(pg_temp.waits(:'tag' || '-cancel-printing'), 'a cancel waits for a printer that is taking the ticket');
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[:'got', pg_temp.result_of('race_b'), pg_temp.stored(1)] || pg_temp.tickets(),
  array['1', 'COMMIT', '1 Chicken, 2 Paneer', 'printing 1 Tandoor T20: 1 Chicken', 'waiting CANCELLED 2 Tandoor T20 for [1]: 2 Paneer'],
  'and makes a CANCELLED ticket, as the dish is on paper'
);
-- The cancel has the ticket: the printer passes it over, and gets it without the dish afterwards.
select pg_temp.fresh();
select pg_temp.order_at(21, '2 Paneer, 1 Chicken') as o21 \gset
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'o21', 'Paneer'))) as cancelled \gset
select pg_temp.make_tickets('race_b');
select (pg_temp.last_ticket()).updated_at as before \gset
select pg_temp.begin_as('race_a', :'kitchen');
select coalesce(pg_temp.run_on('race_a', pg_temp.next_sql('device-aaaa')), 'nothing') as got \gset
select extensions.dblink_exec('race_a', 'commit');
select extensions.dblink_exec('race_b', 'commit');
select is(
  array[:'got', ((pg_temp.last_ticket()).updated_at > :'before')::text] || pg_temp.tickets(), array['nothing', 'true', 'waiting 1 Tandoor T21: 1 Chicken'],
  'a printer doesn''t wait for a cancel; the change of the ticket calls it back, and the dish is gone'
);
-- A table change while the printer prints the old table.
select pg_temp.fresh();
select pg_temp.order_at(22, '1 Dal') as o22 \gset
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.run_on('race_a', 'select public.staff_next_kitchen_ticket(''device-aaaa'') #>> ''{ticket,table}''') as on_paper \gset
select pg_temp.begin_as('race_b', :'waiter');
select pg_temp.run_on('race_b', format(
  'select public.staff_move_session(%L, %L) ->> ''table''', (select session_id from public.orders where id = :'o22'),
  (select id from public.dining_tables where restaurant_id = :'rest' and label = '23')
)) as moved \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-move-printing');
select ok(pg_temp.waits(:'tag' || '-move-printing'), 'so does a table change');
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[:'on_paper', :'moved', pg_temp.result_of('race_b')] || pg_temp.tickets(),
  array['22', '23', 'COMMIT', 'printing 1 Main kitchen T23: 1 Dal', 'waiting MOVED 2 Main kitchen T23 from 22 for [1]'],
  'and tells the kitchen, which has the old table on paper'
);
-- A manager sets a ready dish back while the printer takes the first copy, which leaves it out.
select pg_temp.fresh();
select pg_temp.order_at(22, '2 Paneer, 1 Chicken') as o22b \gset
select extensions.dblink_exec('setup', format('update public.order_items set status = ''ready'' where id = %L', pg_temp.dish_in(:'o22b', 'Paneer')));
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.run_on('race_a', 'select (public.staff_next_kitchen_ticket(''device-aaaa'') #> ''{ticket,lines}'')::text') as on_paper \gset
select pg_temp.begin_as('race_b', :'manager');
select pg_temp.run_on('race_b', format('select public.staff_revert_item_status(%L, ''ready'') ->> ''status''', pg_temp.dish_in(:'o22b', 'Paneer'))) as set_back \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-set-back-printing');
select ok(pg_temp.waits(:'tag' || '-set-back-printing'), 'a dish set back waits for a printer that is taking its ticket');
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[(select string_agg(l ->> 'name', ', ') from jsonb_array_elements(:'on_paper'::jsonb) as l), :'set_back', pg_temp.result_of('race_b'), (pg_temp.last_ticket()).attempts::text] || pg_temp.tickets(),
  array['Butter Chicken', 'preparing', 'COMMIT', '1', 'waiting 1 Tandoor T22: 1 Chicken, 2 Paneer'],
  'and the ticket is in the queue again, as the dish isn''t on that copy'
);
-- Given back unprinted while a guest cancels.
select pg_temp.fresh();
select pg_temp.order_at(24, '2 Paneer, 1 Chicken') as o24 \gset
select pg_temp.begin_as('setup', :'kitchen');
select pg_temp.setup(pg_temp.next_sql('device-aaaa')) as got \gset
select extensions.dblink_exec('setup', 'commit');
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.run_on('race_a', format('select public.staff_finish_kitchen_ticket(%L, ''device-aaaa'', ''not_sent'') ->> ''status''', (pg_temp.last_ticket()).id)) as given_back \gset
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.cancel_sql(pg_temp.dish_in(:'o24', 'Paneer'))) as cancelled \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-cancel-given-back');
select ok(pg_temp.waits(:'tag' || '-cancel-given-back'), 'a cancel waits for a ticket that is being given back');
select extensions.dblink_exec('race_a', 'commit');
select is(
  array[:'given_back', pg_temp.result_of('race_b'), pg_temp.stored(1)] || pg_temp.tickets(), array['waiting', 'COMMIT', '1 Chicken', 'waiting 1 Tandoor T24: 1 Chicken'],
  'and takes the dish off it, as it was never sent'
);

-- ─── No deadlock ────────────────────────────────────────────────────────────
-- A guest cancels a dish and a waiter removes the same one: the guest holds the dish, the waiter the
-- table, and each would now want the other's if a ticket needed the table's row.
select pg_temp.fresh();
select pg_temp.order_at(25, '1 Paneer, 1 Chicken') as o25 \gset
select pg_temp.begin_as('setup', :'kitchen');
select pg_temp.setup(pg_temp.next_sql('device-aaaa')) as got \gset
select extensions.dblink_exec('setup', 'commit');
select pg_temp.begin_as('race_a', null);
select pg_temp.run_on('race_a', pg_temp.cancel_sql(pg_temp.dish_in(:'o25', 'Paneer'))) as cancelled \gset
select pg_temp.begin_as('race_b', :'waiter');
select pg_temp.send('race_b', format('select public.staff_remove_item(%L, 1, ''Out of stock'') ->> ''status''', pg_temp.dish_in(:'o25', 'Paneer')), :'tag' || '-remove');
select ok(pg_temp.waits(:'tag' || '-remove'), 'the waiter has the table and waits for the dish');
select is(
  array[:'cancelled', extensions.dblink_exec('race_a', 'commit'), pg_temp.result_of('race_b')], array['cancelled', 'COMMIT', 'ITEM_NOT_ACTIVE'],
  'the guest''s cancel commits with its ticket, without needing the table; the waiter is told the dish is gone'
);
select extensions.dblink_exec('race_b', 'rollback');
-- The waiter first, with the next dish.
select pg_temp.begin_as('race_b', :'waiter');
select pg_temp.run_on('race_b', format('select public.staff_remove_item(%L, 1, ''Out of stock'') ->> ''status''', pg_temp.dish_in(:'o25', 'Chicken'))) as removed \gset
select pg_temp.begin_as('race_a', null);
select pg_temp.send('race_a', pg_temp.cancel_sql(pg_temp.dish_in(:'o25', 'Chicken')), :'tag' || '-cancel-removed');
select ok(pg_temp.waits(:'tag' || '-cancel-removed'), 'the other way round, the guest waits for the dish');
select is(
  array[:'removed', extensions.dblink_exec('race_b', 'commit'), pg_temp.result_of('race_a')], array['removed', 'COMMIT', 'ITEM_NOT_CANCELLABLE'],
  'and hears it can''t be cancelled any more'
);
select extensions.dblink_exec('race_a', 'rollback');
select is(
  pg_temp.tickets(),
  array['printing 1 Tandoor T25', 'waiting CANCELLED 2 Tandoor T25 for [1]: 1 Paneer', 'waiting CANCELLED 3 Tandoor T25 for [1]: 1 Chicken'],
  'each dish is on one CANCELLED ticket'
);

-- Someone prints three old tickets again while a station that two of them are from is removed. Both lock
-- them in the order of their ids. The removal changes them in another order, as they stand in the table:
-- here the last one first. So it has to lock them before, or each would wait for the other.
select pg_temp.fresh();
select pg_temp.order_at(23, '1 Dal') as o23 \gset
select pg_temp.setup(format('insert into public.kitchen_stations (restaurant_id, name, sort_order) values (%L, ''Grill'', 3) returning id::text', :'rest')) as grill \gset
select array_agg(overlay(gen_random_uuid()::text placing n::text from 1 for 1)) as again from generate_series(1, 3) as n \gset
select extensions.dblink_exec('setup', format($f$
  insert into public.kitchen_tickets
    (id, restaurant_id, session_id, order_id, station_id, station_name, kind, ticket_date, ticket_number, status, attempts, printed_at)
  select i.id, t.restaurant_id, t.session_id, t.order_id, case when i.n = 2 then t.station_id else %2$L end, case when i.n = 2 then t.station_name else 'Grill' end,
    'order', t.ticket_date, 10 + i.n, 'printed', 1, now()
  from public.kitchen_tickets t, unnest(%3$L::uuid[]) with ordinality as i(id, n)
  where t.restaurant_id = %1$L
  order by i.n desc;
  insert into public.kitchen_ticket_items (restaurant_id, ticket_id, order_item_id, quantity, at_copy)
  select l.restaurant_id, i.id, l.order_item_id, l.quantity, 1
  from public.kitchen_ticket_items l, unnest(%3$L::uuid[]) as i(id)
  where l.restaurant_id = %1$L;
$f$, :'rest', :'grill', :'again'));
-- The second one is held for a moment, so the first two wait one after the other.
select extensions.dblink_exec('setup', 'begin');
select pg_temp.setup(format('select id::text from public.kitchen_tickets where id = (%L::uuid[])[2] for update', :'again')) as held \gset
select pg_temp.begin_as('race_a', :'kitchen');
select pg_temp.send('race_a', format('select public.staff_set_kitchen_tickets(%L, ''print'')::text', :'again'), :'tag' || '-print-again');
select ok(pg_temp.waits(:'tag' || '-print-again'), 'Print again has the first ticket and waits for the second');
select pg_temp.begin_as('race_b', :'manager');
select pg_temp.send('race_b', format('select ''saved'' || public.admin_save_kitchen_tickets(true, %L, ''[]'')::text', jsonb_build_array(
  jsonb_build_object('key', 'main', 'id', :'main', 'name', 'Main kitchen'), jsonb_build_object('key', 'tandoor', 'id', :'tandoor', 'name', 'Tandoor')
)), :'tag' || '-remove-station');
select ok(pg_temp.waits(:'tag' || '-remove-station'), 'removing the station waits for the first');
select extensions.dblink_exec('setup', 'rollback');
select pg_temp.result_of('race_a') as queued, extensions.dblink_exec('race_a', 'commit') as done_a,
  pg_temp.result_of('race_b') as saved, extensions.dblink_exec('race_b', 'commit') as done_b \gset
select is(
  array[:'queued', :'done_a', :'saved', :'done_b']
    || (select array_agg(status || ' ' || station_name || ' ' || (station_id = :'main')::text order by id) from public.kitchen_tickets where id = any (:'again')),
  array['3', 'COMMIT', 'saved', 'COMMIT', 'waiting Main kitchen true', 'waiting Main kitchen true', 'waiting Main kitchen true'],
  'both go through: the tickets are queued, and go to the first station'
);

-- ─── The Settings tab and an order ──────────────────────────────────────────
-- The tandoor is being removed while an order for it comes in.
select pg_temp.fresh();
select pg_temp.begin_as('race_a', :'manager');
select pg_temp.run_on('race_a', format(
  'select public.admin_save_kitchen_tickets(true, %L, ''[]'')::text', jsonb_build_array(jsonb_build_object('key', 'main', 'id', :'main', 'name', 'Main kitchen'))
)) as saved \gset
select pg_temp.send('race_b', pg_temp.order_sql(26, '1 Paneer'), :'tag' || '-order-settings');
select ok(pg_temp.waits(:'tag' || '-order-settings'), 'an order waits for stations being saved');
select extensions.dblink_exec('race_a', 'commit');
select pg_temp.result_of('race_b') is not null as placed \gset
select is(pg_temp.tickets(), array['waiting 1 Main kitchen T26: 1 Paneer'], 'and its ticket goes to a station that is there');
-- An order has made its ticket; tickets are turned off; another order comes in meanwhile.
select jsonb_build_array(jsonb_build_object('key', 'main', 'id', :'main', 'name', 'Main kitchen')) as one \gset
select pg_temp.begin_as('race_a', null);
select pg_temp.run_on('race_a', pg_temp.order_sql(27, '1 Paneer')) is not null as placed \gset
select pg_temp.make_tickets('race_a');
select pg_temp.begin_as('race_b', :'manager');
select pg_temp.send('race_b', format('select public.admin_save_kitchen_tickets(false, %L, ''[]'')::text', :'one'), :'tag' || '-turn-off');
select ok(pg_temp.waits(:'tag' || '-turn-off'), 'turning tickets off waits for the order that is making one');
select extensions.dblink_exec('race_a', 'commit');
select pg_temp.result_of('race_b') as saved \gset
select pg_temp.send('race_a', pg_temp.order_sql(28, '1 Paneer'), :'tag' || '-order-off');
select ok(pg_temp.waits(:'tag' || '-order-off'), 'the next order saw them on, and waits');
select extensions.dblink_exec('race_b', 'commit');
select pg_temp.result_of('race_a') is not null as placed \gset
select is(
  pg_temp.tickets(), array['waiting 1 Main kitchen T26: 1 Paneer', 'waiting 2 Main kitchen T27: 1 Paneer'], 'every ticket made before stays, and none is made after'
);

-- ─── An order doesn't wait long ─────────────────────────────────────────────
-- Something holds the counter and doesn't let go: an order is saved after 3 seconds, without a
-- ticket, also when a statement may take only 1 second. So is one deleted with three dishes: it
-- doesn't wait for each of them.
select pg_temp.begin_as('setup', :'manager');
select pg_temp.setup(format('select public.admin_save_kitchen_tickets(true, %L, ''[]'')::text', :'one')) as saved \gset
select extensions.dblink_exec('setup', 'commit');
select pg_temp.order_at(28, '1 Paneer, 1 Chicken, 1 Dal') as deleted \gset
select pg_temp.fresh();
select extensions.dblink_exec('race_a', 'begin');
select pg_temp.run_on('race_a', format('select last_number::text from public.kitchen_ticket_counters where restaurant_id = %L for update', :'rest')) as held \gset
select extensions.dblink_exec('race_b', 'set statement_timeout = ''1s''');
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.order_sql(29, '1 Paneer')) as stuck \gset
select clock_timestamp() as sent_at \gset
select extensions.dblink_exec('race_b', 'commit') as committed \gset
select is(
  array[:'committed', (clock_timestamp() - :'sent_at'::timestamptz between interval '2.9 seconds' and interval '8 seconds')::text,
    (select status::text from public.orders where id = :'stuck')] || pg_temp.tickets(),
  array['COMMIT', 'true', 'accepted'], 'an order waits at most 3 seconds for its ticket, and is saved'
);
select pg_temp.begin_as('race_b', :'manager');
select pg_temp.run_on('race_b', format('select public.admin_remove_order(%L, ''Guests left'') ->> ''removed_items''', :'deleted')) as removed \gset
select clock_timestamp() as sent_at \gset
select extensions.dblink_exec('race_b', 'commit') as committed \gset
select is(
  array[:'removed', :'committed', (clock_timestamp() - :'sent_at'::timestamptz between interval '2.9 seconds' and interval '8 seconds')::text,
    (select status::text from public.orders where id = :'deleted')],
  array['3', 'COMMIT', 'true', 'removed'], 'deleting one with three dishes waits no longer'
);
-- Someone cancels the query of an order that waits for its ticket: too late to undo the order.
select pg_temp.begin_as('race_b', null);
select pg_temp.run_on('race_b', pg_temp.order_sql(29, '2 Paneer')) as stopped \gset
select pg_temp.send('race_b', 'commit', :'tag' || '-commit-cancelled');
select ok(pg_temp.waits(:'tag' || '-commit-cancelled'), 'another order waits for the counter');
select pg_cancel_backend(pid) from pg_stat_activity where query like 'commit%' || :'tag' || '-commit-cancelled%';
select pg_temp.result_of('race_b') as committed \gset
select is(
  array[:'committed', (select status::text from public.orders where id = :'stopped')] || pg_temp.tickets(), array['COMMIT', 'accepted'],
  'and is saved even when its query is cancelled'
);
select extensions.dblink_exec('race_a', 'rollback');
select extensions.dblink_exec('race_b', 'reset statement_timeout');
select pg_temp.order_at(29, '3 Paneer') is not null as placed \gset
select is(pg_temp.tickets(), array['waiting 1 Main kitchen T29: 3 Paneer'], 'once it is free, tickets go on');

-- ─── Clean up the committed fixture ─────────────────────────────────────────
select extensions.dblink_exec('setup', format($f$
  begin;
  delete from public.audit_logs where restaurant_id = %1$L;
  delete from public.kitchen_tickets where restaurant_id = %1$L;
  delete from public.kitchen_ticket_counters where restaurant_id = %1$L;
  delete from public.order_items where restaurant_id = %1$L;
  delete from public.orders where restaurant_id = %1$L;
  delete from public.table_sessions where restaurant_id = %1$L;
  delete from public.restaurant_members where restaurant_id = %1$L;
  delete from auth.users where email like %2$L;
  delete from public.menu_item_variants where restaurant_id = %1$L;
  delete from public.menu_items where restaurant_id = %1$L;
  delete from public.menu_categories where restaurant_id = %1$L;
  delete from public.kitchen_stations where restaurant_id = %1$L;
  delete from public.dining_tables where restaurant_id = %1$L;
  delete from public.restaurant_subscriptions where restaurant_id = %1$L;
  delete from public.restaurants where id = %1$L;
  commit;
$f$, :'rest', '%@' || :'slug' || '.test'));
select is(
  (select count(*) from public.restaurants where slug = :'slug')
    + (select count(*) from auth.users where email like '%@' || :'slug' || '.test')
    + (select count(*) from public.kitchen_tickets where restaurant_id = :'rest')
    + (select count(*) from public.kitchen_ticket_items where restaurant_id = :'rest')
    + (select count(*) from public.kitchen_stations where restaurant_id = :'rest')
    + (select count(*) from public.orders where restaurant_id = :'rest'),
  0::bigint, 'the committed restaurant, its logins and its tickets are removed'
);
select extensions.dblink_disconnect('setup');
select extensions.dblink_disconnect('race_a');
select extensions.dblink_disconnect('race_b');

select * from finish();
rollback;
