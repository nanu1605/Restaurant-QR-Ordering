-- Kitchen tickets (docs/DECISIONS.md P11-24): which tickets an order makes, whichever way it was
-- accepted; what a cancelled dish or a table change does to them; their numbers; the print queue and
-- what a device may take from it; the lists and the warning; the Settings tab; who may do what; and
-- that an order goes through when its ticket fails. Two people at once: 475_kitchen_tickets_concurrency.
begin;

create extension if not exists pgtap with schema extensions;

select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
-- Alpha (Growth) is the main restaurant; Bravo another tenant; Charlie is on Starter. In Alpha's
-- timezone it is now between 12:00 and 13:00, whenever this runs, so the start of its business day
-- can be set on either side of now.
select tests.create_restaurant('p11-474-alpha') as rest_a \gset
select tests.create_restaurant('p11-474-bravo') as rest_b \gset
select tests.create_restaurant('p11-474-charlie') as rest_c \gset
select tests.set_plan(:'rest_c', 'starter');
select 'Etc/GMT' || to_char(extract(hour from now() at time zone 'UTC')::int - 12, 'FMSG90') as noon_tz \gset
update public.restaurants
set timezone = :'noon_tz', business_day_start_hour = 4, require_first_order_approval = false,
    max_tables_per_waiter = 10
where id in (:'rest_a', :'rest_b', :'rest_c');
select (now() at time zone :'noon_tz')::date as today \gset

select tests.create_ordering_fixture(:'rest_a', 'P11474A000TABLE5') as fx \gset
select tests.create_ordering_fixture(:'rest_b', 'P11474B000TABLE5') as fx_b \gset
select tests.create_ordering_fixture(:'rest_c', 'P11474C000TABLE5') as fx_c \gset
insert into public.dining_tables (restaurant_id, label, qr_token, sort_order)
select :'rest_a', n::text, 'P11474A000TABL' || n, n from generate_series(10, 40) as n;

select tests.add_member(:'rest_a', 'owner', 'owner') as owner \gset
select tests.add_member(:'rest_a', 'manager', 'mgr') as mgr \gset
select tests.add_member(:'rest_a', 'waiter', 'waiter') as waiter \gset
select tests.add_member(:'rest_a', 'kitchen', 'kitchen') as kitchen \gset
select tests.add_member(:'rest_a', 'kitchen', 'former') as former \gset
update public.restaurant_members set is_active = false where user_id = :'former';
select tests.add_member(:'rest_b', 'manager', 'b_mgr') as b_mgr \gset
select tests.add_member(:'rest_c', 'manager', 'c_mgr') as c_mgr \gset
select tests.add_waiter(:'rest_a', 'Ravi') as ravi \gset

-- Four more categories, each with a dish: Dal (no station of its own), Roti (the tandoor, like the
-- fixture's Starters), Lassi (the juice counter) and Water (no ticket).
create temp table dish (name text primary key, id uuid);
grant select on dish to authenticated, service_role;
with c as (
  insert into public.menu_categories (restaurant_id, name, sort_order)
  select :'rest_a', x.name, 10 + x.n
  from (values (1, 'Mains'), (2, 'Breads'), (3, 'Drinks'), (4, 'Bottles')) as x(n, name)
  returning id, name
), i as (
  insert into public.menu_items (restaurant_id, category_id, name, food_type, price_paise)
  select :'rest_a', c.id, x.dish, 'veg', 10000
  from (values ('Mains', 'Dal'), ('Breads', 'Roti'), ('Drinks', 'Lassi'), ('Bottles', 'Water')) as x(category, dish)
  join c on c.name = x.category
  returning name, id
)
insert into dish select name, id from i;
insert into dish values
  ('Paneer', (:'fx'::jsonb ->> 'simple')::uuid), ('Chicken', (:'fx'::jsonb ->> 'variant_item')::uuid);
select
  (select id from public.menu_categories where restaurant_id = :'rest_a' and name = 'Mains') as mains,
  (select id from public.menu_categories where restaurant_id = :'rest_a' and name = 'Breads') as breads,
  (select id from public.menu_categories where restaurant_id = :'rest_a' and name = 'Drinks') as drinks,
  (select id from public.menu_categories where restaurant_id = :'rest_a' and name = 'Bottles') as bottles,
  :'fx'::jsonb ->> 'starters' as starters, :'fx'::jsonb ->> 'full' as full
\gset
\set printer 'printer-0001'
\set tablet 'tablet-00002'

-- ─── Helpers ────────────────────────────────────────────────────────────────
-- What p_sql returns as this member, or for a guest (null: the server, as the service role), or
-- {"error": "CODE detail"}. The triggers waiting for the commit fire as they would then: after the
-- call, still with that person's rights.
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
  set constraints all immediate;
  set constraints public.tickets_for_new_order, public.tickets_for_approved_order,
    public.tickets_for_dish_taken_off, public.tickets_for_table_change deferred;
  perform tests.clear_auth();
  return v_result;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return jsonb_build_object('error', sqlerrm || coalesce(' ' || nullif(v_detail, ''), ''));
end;
$$;

-- "2 Roti, 1 Chicken full/extra spicy" as order lines.
create function pg_temp.lines(p_text text)
returns jsonb
language sql
as $$
  select jsonb_agg(tests.line(
    d.id, split_part(x, ' ', 1)::int,
    case when split_part(x, '/', 1) like '% full' then (
      select v.id from public.menu_item_variants v where v.menu_item_id = d.id and v.name = 'Full'
    ) end,
    nullif(split_part(x, '/', 2), '')
  ) order by n)
  from unnest(string_to_array(p_text, ', ')) with ordinality as l(x, n)
  join dish d on d.name = split_part(split_part(x, '/', 1), ' ', 2);
$$;
create function pg_temp.table_of(p_label text)
returns uuid
language sql
stable
as $$ select id from public.dining_tables where qr_token = 'P11474A000TABL' || case p_label when '5' then 'E5' else p_label end $$;
-- An order at one of Alpha's tables: from the kitchen's login, or from a guest's phone, a new one each
-- time. Its id, or the error.
create function pg_temp.order_at(p_table text, p_dishes text, p_guest boolean default false, p_note text default null)
returns text
language sql
as $$
  select coalesce(r ->> 'order_id', r ->> 'error')
  from pg_temp.call_as(
    case when not p_guest then (
      select m.user_id from public.restaurant_members m
      where m.username = 'kitchen' and m.restaurant_id = (select restaurant_id from public.dining_tables where id = pg_temp.table_of(p_table))
    ) end,
    case when p_guest
      then format('select public.customer_place_order(%L, %L, %L, %L, %L)',
        (select qr_token from public.dining_tables where id = pg_temp.table_of(p_table)), gen_random_uuid(), 'p474-' || gen_random_uuid(), pg_temp.lines(p_dishes), p_note)
      else format('select public.staff_place_order(%L, %L, %L, %L)', pg_temp.table_of(p_table), pg_temp.lines(p_dishes), 'p474-' || gen_random_uuid(), p_note)
    end
  ) as r;
$$;
create function pg_temp.dish_in(p_order text, p_name text)
returns uuid
language sql
as $$
  select oi.id from public.order_items oi
  join dish d on d.id = oi.menu_item_id
  where oi.order_id = p_order::uuid and d.name = p_name;
$$;
-- Staff take a dish off an order, all of it or some.
create function pg_temp.take_off(p_user uuid, p_dish uuid, p_quantity int default null)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r ->> 'status')
  from pg_temp.call_as(p_user, format(
    'select public.staff_remove_item(%L, %L, ''Out of stock'')', p_dish,
    coalesce(p_quantity, (select quantity from public.order_items where id = p_dish))
  )) as r;
$$;
-- The guest who ordered it cancels it.
create function pg_temp.guest_cancels(p_dish uuid)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r ->> 'status')
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
  join public.table_sessions s on s.id = oi.session_id
  join public.dining_tables t on t.id = s.dining_table_id
  cross join lateral pg_temp.call_as(null, format(
    'select public.customer_cancel_item(%L, %L, %L)', t.qr_token, o.client_device_id, oi.id
  )) as r
  where oi.id = p_dish;
$$;
create function pg_temp.mark(p_user uuid, p_dish uuid, p_status text)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r ->> 'status')
  from pg_temp.call_as(p_user, format('select public.staff_update_item_status(%L, %L)', p_dish, p_status)) as r;
$$;
create function pg_temp.move(p_user uuid, p_from text, p_to text)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r ->> 'table')
  from pg_temp.call_as(p_user, format(
    'select public.staff_move_session(%L, %L)',
    (select id from public.table_sessions where dining_table_id = pg_temp.table_of(p_from) and status = 'open'),
    pg_temp.table_of(p_to)
  )) as r;
$$;

-- A ticket in short: "REPRINT CANCELLED 3 Tandoor T12 for [1]: 2 Roti, 1 Paneer".
create function pg_temp.brief(t jsonb)
returns text
language sql
as $$
  select concat_ws(' ',
    case when (t ->> 'again')::boolean then 'REPRINT' end,
    case t ->> 'kind' when 'cancelled' then 'CANCELLED' when 'moved' then 'MOVED' end,
    t ->> 'number', t ->> 'station', 'T' || (t ->> 'table'), 'from ' || (t ->> 'moved_from'),
    case when t -> 'for_numbers' <> '[]'::jsonb then 'for ' || (t ->> 'for_numbers') end
  ) || coalesce(': ' || (
    select string_agg(l ->> 'quantity' || ' ' || coalesce(d.name, l ->> 'name'), ', ' order by n)
    from jsonb_array_elements(t -> 'lines') with ordinality as x(l, n)
    left join (values ('Paneer Tikka', 'Paneer'), ('Butter Chicken', 'Chicken')) as d(long, name) on d.long = l ->> 'name'
  ), '');
$$;
-- Every ticket of Alpha with its status, by number, as the printer and the screens would show it.
create function pg_temp.tickets()
returns text[]
language sql
as $$
  select coalesce(array_agg(t.status || ' ' || pg_temp.brief(private.ticket_json(t)) order by t.ticket_date, t.ticket_number), '{}')
  from public.kitchen_tickets t
  where t.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5');
$$;
-- The dishes stored on a ticket, which is what is on paper once it was sent: "4 Roti, 1 Paneer".
create function pg_temp.stored(p_number int)
returns text
language sql
as $$
  select string_agg(l.quantity || ' ' || d.name, ', ' order by d.name)
  from public.kitchen_tickets t
  join public.kitchen_ticket_items l on l.ticket_id = t.id
  join public.order_items oi on oi.id = l.order_item_id
  join dish d on d.id = oi.menu_item_id
  where t.ticket_number = p_number
    and t.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5');
$$;
-- Their statuses alone: "printed skipped waiting".
create function pg_temp.statuses()
returns text
language sql
as $$
  select string_agg(t.status, ' ' order by t.ticket_date, t.ticket_number) from public.kitchen_tickets t
  where t.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5');
$$;
create function pg_temp.ticket(p_number int)
returns public.kitchen_tickets
language sql
as $$
  select t.* from public.kitchen_tickets t
  where t.ticket_number = p_number
    and t.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5');
$$;
-- What a device gets to print next, in short; null when there is nothing.
create function pg_temp.next(p_user uuid, p_device text, p_stations uuid[] default null, p_ticket uuid default null)
returns text
language sql
as $$
  select case
    when r ? 'error' then r ->> 'error'
    when not (r ->> 'enabled')::boolean then 'off'
    when r -> 'ticket' <> 'null'::jsonb then pg_temp.brief(r -> 'ticket')
  end
  from pg_temp.call_as(p_user, format('select public.staff_next_kitchen_ticket(%L, %L, %L)', p_device, p_stations, p_ticket)) as r;
$$;
-- What the device says became of it: "changed, printed", "same, waiting", or the error.
create function pg_temp.finish(p_user uuid, p_device text, p_number int, p_result text)
returns text
language sql
as $$
  select coalesce(r ->> 'error', case when (r ->> 'changed')::boolean then 'changed, ' else 'same, ' end || (r ->> 'status'))
  from pg_temp.call_as(p_user, format('select public.staff_finish_kitchen_ticket(%L, %L, %L)', (pg_temp.ticket(p_number)).id, p_device, p_result)) as r;
$$;
-- Prints everything that waits, one after another, and returns what came out of the printer.
create function pg_temp.print_all(p_user uuid, p_device text)
returns text[]
language plpgsql
as $$
declare
  v_out text[] := '{}';
  v_next jsonb;
begin
  loop
    v_next := pg_temp.call_as(p_user, format('select public.staff_next_kitchen_ticket(%L)', p_device)) -> 'ticket';
    exit when coalesce(v_next, 'null') = 'null'::jsonb;
    v_out := v_out || pg_temp.brief(v_next);
    perform pg_temp.call_as(p_user, format('select public.staff_finish_kitchen_ticket(%L, %L, ''printed'')', v_next ->> 'id', p_device));
  end loop;
  return v_out;
end;
$$;
create function pg_temp.set_to(p_user uuid, p_numbers int[], p_action text)
returns text
language sql
as $$
  select coalesce(r ->> 'error', r #>> '{}')
  from pg_temp.call_as(p_user, format(
    'select to_jsonb(public.staff_set_kitchen_tickets(%L, %L))',
    array(select (pg_temp.ticket(n)).id from unnest(p_numbers) as n), p_action
  )) as r;
$$;
-- The tickets are this much older than now.
create function pg_temp.age(p_numbers int[], p_by interval)
returns void
language sql
as $$
  update public.kitchen_tickets t
  set created_at = t.created_at - p_by, queued_at = t.queued_at - p_by,
      printed_at = t.printed_at - p_by, lease_until = t.lease_until - p_by
  where t.ticket_number = any (p_numbers)
    and t.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5');
$$;
-- A clean slate: no tickets, the day's numbers from 1, every table free.
create function pg_temp.fresh()
returns void
language sql
as $$
  delete from public.kitchen_tickets t using public.dining_tables d
  where d.qr_token = 'P11474A000TABLE5' and t.restaurant_id = d.restaurant_id;
  update public.kitchen_ticket_counters c set last_number = 0 from public.dining_tables d
  where d.qr_token = 'P11474A000TABLE5' and c.restaurant_id = d.restaurant_id;
  update public.table_sessions s set status = 'billed', billed_at = now() from public.dining_tables d
  where d.qr_token = 'P11474A000TABLE5' and s.restaurant_id = d.restaurant_id and s.status = 'open';
$$;

-- ─── Off ────────────────────────────────────────────────────────────────────
select is(
  (select array_agg(kitchen_tickets_enabled) from public.restaurants where id in (:'rest_a', :'rest_b', :'rest_c')),
  array[false, false, false], 'a restaurant starts without kitchen tickets'
);
select pg_temp.order_at('5', '2 Paneer') as o_off \gset
select is(
  (select count(*) from public.kitchen_tickets where restaurant_id = :'rest_a')
    + (select count(*) from public.kitchen_ticket_counters where restaurant_id = :'rest_a'),
  0::bigint, 'an order makes none then'
);
select is(
  pg_temp.call_as(:'kitchen', 'select public.staff_get_kitchen_tickets()') - 'now',
  jsonb_build_object('enabled', false, 'timezone', :'noon_tz', 'paper_width', '80mm', 'stations', '[]'::jsonb,
    'waiting', '[]'::jsonb, 'printed', '[]'::jsonb),
  'the printer page is told they are off'
);
select is(pg_temp.next(:'kitchen', :'printer'), 'off', 'and a printer gets nothing');
select is(
  pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') -> 'kitchen_tickets', 'null'::jsonb,
  'the board says null'
);

-- ─── The Settings tab ───────────────────────────────────────────────────────
-- Three stations, and every category but Mains gets its own; Bottles print nowhere.
create function pg_temp.save(p_user uuid, p_enabled boolean, p_stations jsonb, p_categories jsonb default '[]')
returns text
language sql
as $$
  select coalesce(r ->> 'error', 'saved')
  from pg_temp.call_as(p_user, format(
    'select to_jsonb(public.admin_save_kitchen_tickets(%L, %L, %L)::text)', p_enabled, p_stations, p_categories
  )) as r;
$$;
create function pg_temp.stations(p_rest uuid)
returns text[]
language sql
as $$ select array_agg(name order by sort_order, created_at, id) from public.kitchen_stations where restaurant_id = p_rest $$;
create function pg_temp.categories()
returns text
language sql
as $$
  select string_agg(c.name || ': ' || case when c.prints_ticket then coalesce(s.name, 'first') else 'none' end, ', ' order by c.sort_order)
  from public.menu_categories c
  left join public.kitchen_stations s on s.id = c.kitchen_station_id
  where c.restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5')
    and c.name in ('Starters', 'Mains', 'Breads', 'Drinks', 'Bottles');
$$;
select
  '[{"key": "k1", "name": " Main   kitchen "}, {"key": "k2", "id": null, "name": "Tandoor"}, {"key": "k3", "name": "Juice"}]' as new_stations,
  jsonb_build_array(
    jsonb_build_object('id', :'starters', 'station_key', 'k2', 'prints', true),
    jsonb_build_object('id', :'breads', 'station_key', 'k2', 'prints', true),
    jsonb_build_object('id', :'drinks', 'station_key', 'k3', 'prints', true),
    jsonb_build_object('id', :'bottles', 'station_key', null, 'prints', false)
  ) as new_categories
\gset

select is(
  pg_temp.save(:'mgr', true, :'new_stations', :'new_categories'), 'saved', 'a manager turns tickets on'
);
select is(pg_temp.stations(:'rest_a'), array['Main kitchen', 'Tandoor', 'Juice'], 'the stations are there, in order and tidied');
select is(
  pg_temp.categories(), 'Starters: Tandoor, Mains: first, Breads: Tandoor, Drinks: Juice, Bottles: none',
  'each category has what was chosen, and one left out goes to the first station'
);
select is(
  (select jsonb_build_array(actor_role, entity_type, entity_id, before, after) from public.audit_logs
   where restaurant_id = :'rest_a' and action = 'kitchen_tickets.updated'),
  jsonb_build_array(
    'manager', 'restaurant', :'rest_a', '{"enabled": false, "stations": []}'::jsonb,
    '{"enabled": true, "stations": ["Main kitchen", "Tandoor", "Juice"], "categories_changed": 4}'::jsonb
  ), 'and it is in the activity log'
);
select
  (select id from public.kitchen_stations where restaurant_id = :'rest_a' and name = 'Main kitchen') as main,
  (select id from public.kitchen_stations where restaurant_id = :'rest_a' and name = 'Tandoor') as tandoor,
  (select id from public.kitchen_stations where restaurant_id = :'rest_a' and name = 'Juice') as juice
\gset
select jsonb_build_array(
  jsonb_build_object('key', 'k1', 'id', :'main', 'name', 'Main kitchen'),
  jsonb_build_object('key', 'k2', 'id', :'tandoor', 'name', 'Tandoor'),
  jsonb_build_object('key', 'k3', 'id', :'juice', 'name', 'Juice')
) as as_saved \gset
select is(pg_temp.save(:'owner', true, :'as_saved', :'new_categories'), 'saved', 'the owner saves it once more, unchanged');
select is(
  (select count(*) from public.audit_logs where restaurant_id = :'rest_a' and action = 'kitchen_tickets.updated'),
  1::bigint, 'which the log doesn''t mention'
);

-- ─── What an order makes ────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '2 Roti, 1 Dal, 1 Paneer/less spicy, 1 Chicken full, 1 Lassi, 3 Water', false, 'serve together') as o1 \gset
select is(
  pg_temp.tickets(),
  array['waiting 1 Main kitchen T12: 1 Dal', 'waiting 2 Tandoor T12: 1 Chicken, 1 Paneer, 2 Roti', 'waiting 3 Juice T12: 1 Lassi'],
  'an accepted order makes a ticket for each station, in the stations'' order, and none for Water'
);
select is(
  private.ticket_json(pg_temp.ticket(2)),
  jsonb_build_object(
    'id', (pg_temp.ticket(2)).id, 'number', 2, 'kind', 'order', 'status', 'waiting', 'station_id', :'tandoor',
    'station', 'Tandoor', 'table', '12', 'token_number', null, 'round_number', 1, 'moved_from', null,
    'for_numbers', '[]'::jsonb, 'note', 'serve together',
    'lines', '[{"quantity": 1, "name": "Butter Chicken", "variant": "Full", "addons": [], "note": null},
               {"quantity": 1, "name": "Paneer Tikka", "variant": null, "addons": [], "note": "less spicy"},
               {"quantity": 2, "name": "Roti", "variant": null, "addons": [], "note": null}]'::jsonb,
    'again', false, 'claimable', true, 'created_at', now(), 'printed_at', null
  ), 'a ticket has its station, table, round, time, dishes and notes'
);
select is(
  (select jsonb_agg(l -> 'name' order by n) from jsonb_array_elements(private.ticket_json(pg_temp.ticket(2)) -> 'lines') with ordinality as x(l, n)),
  (select jsonb_agg(i -> 'name' order by n)
   from jsonb_array_elements(pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') -> 'tables') as t,
     jsonb_array_elements(t #> '{session,rounds,0,items}') with ordinality as x(i, n)
   where t ->> 'label' = '12' and i ->> 'name' not in ('Dal', 'Lassi', 'Water')),
  'its dishes stand in the board''s order'
);
-- Add-ons, as the board prints them.
insert into public.menu_addon_groups (restaurant_id, name, min_select, max_select) values (:'rest_a', 'Extras', 0, 2) returning id as extras \gset
insert into public.menu_addons (restaurant_id, group_id, name, price_paise, sort_order)
values (:'rest_a', :'extras', 'Mint chutney', 0, 1), (:'rest_a', :'extras', 'Onions', 1000, 2);
insert into public.menu_item_addon_groups (restaurant_id, menu_item_id, group_id) select :'rest_a', id, :'extras' from dish where name = 'Paneer';
select pg_temp.call_as(:'kitchen', format(
  'select public.staff_place_order(%L, %L, ''p474-addons'')', pg_temp.table_of('13'),
  jsonb_build_array(tests.line((select id from dish where name = 'Paneer')) || jsonb_build_object(
    'addon_ids', (select jsonb_agg(id) from public.menu_addons where group_id = :'extras')
  ))
)) ->> 'order_id' as o_addons \gset
select is(
  private.ticket_json(pg_temp.ticket(4)) #> '{lines,0,addons}', '["Mint chutney", "Onions"]'::jsonb,
  'add-ons are on it by name'
);
select is(
  pg_temp.order_at('14', '2 Water') is not null and cardinality(pg_temp.tickets()) = 4, true,
  'an order with nothing but dishes without a ticket makes none, and uses no number'
);

-- ─── Every way an order is accepted ─────────────────────────────────────────
select pg_temp.fresh();
-- A guest, where orders need no approval.
select pg_temp.order_at('5', '1 Dal', true) as o_guest \gset
-- A guest whose first order waits for approval: approved by a waiter, then a round that needs none.
update public.restaurants set require_first_order_approval = true where id = :'rest_a';
select pg_temp.order_at('12', '2 Dal', true) as o_wait \gset
select is(pg_temp.tickets(), array['waiting 1 Main kitchen T5: 1 Dal'], 'an order waiting for approval has no ticket yet');
select pg_temp.call_as(:'waiter', format('select public.staff_approve_order(%L)', :'o_wait')) ->> 'status' as approved \gset
select pg_temp.order_at('12', '3 Dal', true) as o_round2 \gset
-- Two rounds waiting, approved by giving the table a waiter.
select pg_temp.order_at('13', '4 Dal', true) as o_assign1 \gset
select pg_temp.order_at('13', '5 Dal', true) as o_assign2 \gset
select pg_temp.call_as(:'mgr', format(
  'select public.admin_assign_waiter(session_id, %L) from public.orders where id = %L', :'ravi', :'o_assign1'
)) ->> 'approved_orders' as approved \gset
-- Staff, and a takeaway order with a second round.
select pg_temp.order_at('14', '6 Dal') as o_staff \gset
select pg_temp.call_as(:'waiter', format('select public.staff_place_takeaway(%L, ''p474-takeaway-1'', ''pack well'')', pg_temp.lines('7 Dal'))) ->> 'session_id' as s_takeaway \gset
select pg_temp.call_as(:'waiter', format('select public.staff_place_takeaway(%L, ''p474-takeaway-2'', null, %L)', pg_temp.lines('8 Dal'), :'s_takeaway')) ->> 'label' as takeaway \gset
select is(
  pg_temp.tickets(),
  array[
    'waiting 1 Main kitchen T5: 1 Dal', 'waiting 2 Main kitchen T12: 2 Dal', 'waiting 3 Main kitchen T12: 3 Dal',
    'waiting 4 Main kitchen T13: 4 Dal', 'waiting 5 Main kitchen T13: 5 Dal', 'waiting 6 Main kitchen T14: 6 Dal',
    'waiting 7 Main kitchen T' || :'takeaway' || ': 7 Dal', 'waiting 8 Main kitchen T' || :'takeaway' || ': 8 Dal'
  ], 'each has one: a guest''s, an approved one, its next round, two approved by assigning a waiter, staff''s, takeaway and its second round'
);
select is(
  (select jsonb_agg(jsonb_build_array(t -> 'round_number', t -> 'token_number', t -> 'note') order by n)
   from (select n, private.ticket_json(pg_temp.ticket(n)) as t from unnest(array[3, 8, 7]) as n) as q),
  '[[2, null, null], [1, 1, "pack well"], [2, 1, null]]'::jsonb, 'with its round, and a takeaway order''s token and note'
);
-- A rejected order, and the same request sent twice.
select pg_temp.order_at('15', '1 Dal', true) as o_reject \gset
select pg_temp.call_as(:'waiter', format('select public.staff_reject_order(%L, ''Prank'')', :'o_reject')) ->> 'status' as rejected \gset
select pg_temp.call_as(:'waiter', format('select public.staff_approve_order(%L)', :'o_wait')) ->> 'changed' as again \gset
select pg_temp.call_as(:'waiter', format('select public.staff_place_takeaway(%L, ''p474-takeaway-1'', ''pack well'')', pg_temp.lines('7 Dal'))) ->> 'replayed' as replayed \gset
select is(
  array[:'rejected', :'again', :'replayed', cardinality(pg_temp.tickets())::text], array['rejected', 'false', 'true', '8'],
  'a rejected order, a second approval and a repeated request make none'
);
-- Approved after the guest took one of two dishes off, and after taking off both.
select pg_temp.order_at('16', '1 Dal, 1 Roti', true) as o_half \gset
select pg_temp.order_at('17', '1 Dal', true) as o_gone \gset
select pg_temp.guest_cancels(pg_temp.dish_in(:'o_half', 'Roti')) as c1 \gset
select pg_temp.guest_cancels(pg_temp.dish_in(:'o_gone', 'Dal')) as c2 \gset
select pg_temp.call_as(:'waiter', format('select public.staff_approve_order(%L)', o)) ->> 'status' as approved
from unnest(array[:'o_half', :'o_gone']) as o;
select is(
  array[:'c1', :'c2', cardinality(pg_temp.tickets())::text, (pg_temp.tickets())[9]],
  array['cancelled', 'cancelled', '9', 'waiting 9 Main kitchen T16: 1 Dal'],
  'dishes the guest cancelled before the approval are on no ticket'
);
update public.restaurants set require_first_order_approval = false where id = :'rest_a';
-- Without an active waiter, a bill needs none.
update public.waiters set is_active = false where id = :'ravi';

-- ─── Numbers ────────────────────────────────────────────────────────────────
-- The day started at 4:00 and it is 12-something. Starting it at 13:00 makes this still yesterday.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal') as n1 \gset
update public.restaurants set business_day_start_hour = 13 where id = :'rest_a';
select pg_temp.order_at('12', '1 Roti') as n2 \gset
select is(
  (select jsonb_agg(jsonb_build_array(ticket_date, ticket_number) order by ticket_number) from public.kitchen_tickets where restaurant_id = :'rest_a'),
  jsonb_build_array(jsonb_build_array(:'today'::date, 1), jsonb_build_array(:'today'::date, 2)),
  'numbers go on in the day they are in, not back to yesterday, when the day''s start is moved'
);
update public.restaurants set business_day_start_hour = 4 where id = :'rest_a';
update public.kitchen_ticket_counters set ticket_date = ticket_date - 1, last_number = 88 where restaurant_id = :'rest_a';
update public.kitchen_tickets set ticket_date = ticket_date - 1, ticket_number = ticket_number + 86 where restaurant_id = :'rest_a';
select pg_temp.order_at('12', '1 Lassi') as n3 \gset
select is(
  (select jsonb_agg(jsonb_build_array(ticket_date, ticket_number) order by ticket_date, ticket_number) from public.kitchen_tickets where restaurant_id = :'rest_a'),
  jsonb_build_array(jsonb_build_array(:'today'::date - 1, 87), jsonb_build_array(:'today'::date - 1, 88), jsonb_build_array(:'today'::date, 1)),
  'and start again at 1 with the next business day'
);
select is(
  pg_temp.save(:'b_mgr', true, '[{"key": "a", "name": "Main kitchen"}]'), 'saved', 'another restaurant turns them on'
);
select pg_temp.call_as(:'b_mgr', format(
  'select public.staff_place_order(%L, %L, ''p474-b-order-1'')', :'fx_b'::jsonb ->> 'table', jsonb_build_array(tests.line((:'fx_b'::jsonb ->> 'simple')::uuid))
)) ->> 'status' as b_order \gset
select is(
  (select array_agg(ticket_number) from public.kitchen_tickets where restaurant_id = :'rest_b'), array[1], 'and has numbers of its own'
);
select id as b_ticket from public.kitchen_tickets where restaurant_id = :'rest_b' \gset

-- ─── Taken off before the ticket was sent ───────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '4 Roti, 2 Paneer, 1 Lassi', true) as o1 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 1) as r1 \gset
select is(
  array[pg_temp.stored(1)] || pg_temp.tickets(),
  array['2 Paneer, 3 Roti', 'waiting 1 Tandoor T12: 2 Paneer, 3 Roti', 'waiting 2 Juice T12: 1 Lassi'], 'one of four rotis less: the ticket says three'
);
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti')) as r2 \gset
select is(pg_temp.stored(1), '2 Paneer', 'the rest of them: the line goes');
select pg_temp.guest_cancels(pg_temp.dish_in(:'o1', 'Paneer')) as r3 \gset
select is(
  array[:'r1', :'r2', :'r3'] || pg_temp.tickets(),
  array['placed', 'removed', 'cancelled', 'skipped 1 Tandoor T12', 'waiting 2 Juice T12: 1 Lassi'],
  'the guest cancels the last dish: nothing is left to print there, and no CANCELLED ticket is made'
);

-- ─── Taken off after it was sent ────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '4 Roti, 2 Paneer, 1 Dal', true) as o1 \gset
select is(
  pg_temp.print_all(:'kitchen', :'printer'), array['1 Main kitchen T12: 1 Dal', '2 Tandoor T12: 2 Paneer, 4 Roti'], 'both tickets are printed'
);
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 1) as r1 \gset
select is(
  (pg_temp.tickets())[3], 'waiting CANCELLED 3 Tandoor T12 for [2]: 1 Roti',
  'one roti less is a CANCELLED ticket for the tandoor, with what was taken off and the ticket it was on'
);
select is(
  private.ticket_json(pg_temp.ticket(3)) - '{id,station_id,created_at}'::text[],
  '{"number": 3, "kind": "cancelled", "status": "waiting", "station": "Tandoor", "table": "12", "token_number": null,
    "round_number": 1, "moved_from": null, "for_numbers": [2], "note": null, "again": false, "claimable": true, "printed_at": null,
    "lines": [{"quantity": 1, "name": "Roti", "variant": null, "addons": [], "note": null}]}'::jsonb,
  'all of it'
);
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 2) as r2 \gset
select pg_temp.guest_cancels(pg_temp.dish_in(:'o1', 'Roti')) as r3 \gset
select is(
  (pg_temp.tickets())[4:],
  array['waiting CANCELLED 4 Tandoor T12 for [2]: 2 Roti', 'waiting CANCELLED 5 Tandoor T12 for [2]: 1 Roti'],
  'two more, then the guest cancels the last: each change has its own, with only what it took'
);
select is(
  array[pg_temp.stored(2)] || pg_temp.print_all(:'kitchen', :'printer'),
  array['2 Paneer, 4 Roti', 'CANCELLED 3 Tandoor T12 for [2]: 1 Roti', 'CANCELLED 4 Tandoor T12 for [2]: 2 Roti', 'CANCELLED 5 Tandoor T12 for [2]: 1 Roti'],
  'they print in order; the order''s ticket keeps what it said'
);
-- A dish marked ready still counts as on its way; one that was served doesn't.
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Paneer'), 'ready') as m1 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Dal'), 'served') as m2 \gset
select pg_temp.take_off(:'mgr', pg_temp.dish_in(:'o1', 'Dal')) as r4 \gset
select pg_temp.take_off(:'mgr', pg_temp.dish_in(:'o1', 'Paneer'), 1) as r5 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Paneer'), 'served') as m3 \gset
select pg_temp.take_off(:'mgr', pg_temp.dish_in(:'o1', 'Paneer')) as r6 \gset
select is(
  array[:'m1', :'m2', :'r4', :'r5', :'m3', :'r6'] || (pg_temp.tickets())[6:],
  array['ready', 'served', 'removed', 'ready', 'served', 'removed', 'waiting CANCELLED 6 Tandoor T12 for [2]: 1 Paneer'],
  'a ready dish taken off is on a CANCELLED ticket; a served one, all or some of it, isn''t'
);
-- A category that prints no more: what is on paper from it is still taken back.
select pg_temp.order_at('13', '1 Roti, 1 Water') as o2 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
update public.menu_categories set prints_ticket = false where id = :'breads';
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o2', 'Water')) as r7 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o2', 'Roti')) as r8 \gset
update public.menu_categories set prints_ticket = true where id = :'breads';
select is(
  (pg_temp.tickets())[7:], array['printed 7 Tandoor T13', 'waiting CANCELLED 8 Tandoor T13 for [7]: 1 Roti'],
  'a dish from a category switched to no ticket since is taken back too, and one that never had a ticket isn''t'
);

-- ─── Everything at once ─────────────────────────────────────────────────────
-- Delete order: five dishes, two of the three tickets sent.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 2 Roti, 1 Paneer, 1 Chicken full, 1 Lassi') as o1 \gset
select pg_temp.next(:'kitchen', :'printer') as t1 \gset
select pg_temp.finish(:'kitchen', :'printer', 1, 'printed') as f1 \gset
select pg_temp.next(:'kitchen', :'printer') as t2 \gset
select pg_temp.call_as(:'mgr', format('select public.admin_remove_order(%L, ''Guests left'')', :'o1')) ->> 'removed_items' as removed \gset
select is(
  array[:'removed'] || pg_temp.tickets(),
  array[
    '5', 'printed 1 Main kitchen T12', 'printing 2 Tandoor T12', 'skipped 3 Juice T12',
    'waiting CANCELLED 4 Main kitchen T12 for [1]: 1 Dal', 'waiting CANCELLED 5 Tandoor T12 for [2]: 1 Chicken, 1 Paneer, 2 Roti'
  ], 'deleting an order makes one CANCELLED ticket for each station that was sent one, with all its dishes'
);
select is(
  (select array_agg(order_id::text) from public.kitchen_tickets where restaurant_id = :'rest_a' and kind = 'cancelled'), array[:'o1', :'o1'],
  'for that order'
);

-- Close without bill: three rounds, one dish served.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Roti, 1 Dal') as o1 \gset
select pg_temp.order_at('12', '2 Roti') as o2 \gset
select cardinality(pg_temp.print_all(:'kitchen', :'printer')) as printed \gset
select pg_temp.order_at('12', '3 Roti') as o3 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Dal'), 'served') as m1 \gset
select pg_temp.call_as(:'mgr', format(
  'select public.staff_close_session_unbilled(session_id, ''Guests left'') from public.orders where id = %L', :'o1'
)) ->> 'cancelled_items' as cancelled \gset
select is(
  array[:'printed', :'cancelled'] || (pg_temp.tickets())[4:],
  array['3', '3', 'skipped 4 Tandoor T12', 'waiting CANCELLED 5 Tandoor T12 for [2, 3]: 1 Roti, 2 Roti'],
  'closing a table makes one for the tandoor, over two rounds, and none for the dish that was served'
);
select is(
  (select jsonb_build_array(order_id, private.ticket_json(t) -> 'round_number') from public.kitchen_tickets t where restaurant_id = :'rest_a' and ticket_number = 5),
  '[null, null]'::jsonb, 'with dishes of several orders it names no round'
);
select is(pg_temp.print_all(:'kitchen', :'printer'), array['CANCELLED 5 Tandoor T12 for [2, 3]: 1 Roti, 2 Roti'], 'and prints although the table is closed');

-- ─── Reprints, and dishes taken off in the middle ───────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '4 Roti, 1 Paneer, 1 Chicken full') as o1 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 1) as r1 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.age('{1,2}', interval '5 minutes');
select pg_temp.set_to(:'kitchen', '{1}', 'print') as queued \gset
-- The reprint waits; now the paneer is taken off, and another roti.
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Paneer')) as r2 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 1) as r3 \gset
select is(
  array[:'queued'] || pg_temp.print_all(:'kitchen', :'printer'),
  array['1', 'REPRINT 1 Tandoor T12: 1 Chicken, 3 Roti', 'CANCELLED 3 Tandoor T12 for [1]: 1 Paneer', 'CANCELLED 4 Tandoor T12 for [1]: 1 Roti'],
  'a reprint has no dish that is cancelled by now, and a count the CANCELLED ticket after it still comes off'
);
select pg_temp.set_to(:'kitchen', '{1}', 'print') as queued \gset
select is(
  pg_temp.print_all(:'kitchen', :'printer'), array['REPRINT 1 Tandoor T12: 1 Chicken, 2 Roti'],
  'the next one says what is wanted now: what was printed less what was cancelled'
);

-- Taken by a device, a dish taken off, then given back unprinted: as if it had never been taken.
select pg_temp.fresh();
select pg_temp.order_at('12', '4 Roti, 1 Paneer, 1 Chicken full') as o1 \gset
select pg_temp.next(:'kitchen', :'printer') as t1 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 1) as r1 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Paneer')) as r2 \gset
select is(
  array[pg_temp.finish(:'kitchen', :'printer', 1, 'not_sent'), pg_temp.stored(1)] || pg_temp.tickets(),
  array['changed, waiting', '1 Chicken, 3 Roti', 'waiting 1 Tandoor T12: 1 Chicken, 3 Roti', 'skipped CANCELLED 2 Tandoor T12', 'skipped CANCELLED 3 Tandoor T12'],
  'the dishes leave both tickets when nothing of it reached the paper'
);
select pg_temp.next(:'kitchen', :'printer') as t1 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti')) as r3 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Chicken')) as r4 \gset
select is(
  array[:'t1', pg_temp.finish(:'kitchen', :'printer', 1, 'not_sent'), (pg_temp.tickets())[1]] || pg_temp.print_all(:'kitchen', :'printer'),
  array['1 Tandoor T12: 1 Chicken, 3 Roti', 'changed, skipped', 'skipped 1 Tandoor T12'], 'all of them: nothing is left to print'
);

-- ─── Another table ──────────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Roti, 1 Dal, 1 Lassi', false, 'no onion') as o1 \gset
select pg_temp.order_at('12', '2 Roti') as o2 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.order_at('12', '3 Roti') as o3 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Lassi'), 'served') as m1 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Dal'), 'ready') as m2 \gset
select is(pg_temp.move(:'waiter', '12', '20'), '20', 'a waiter moves table 12''s guests to table 20');
select is(
  (pg_temp.tickets())[5:],
  array['waiting 5 Tandoor T20: 3 Roti', 'waiting MOVED 6 Main kitchen T20 from 12 for [1]', 'waiting MOVED 7 Tandoor T20 from 12 for [2, 4]'],
  'the kitchen and the tandoor hear of it, for the tickets they have; the juice counter has nothing left to serve, and a ticket not sent yet says 20'
);
select is(
  private.ticket_json(pg_temp.ticket(7)) - '{id,station_id,created_at}'::text[],
  '{"number": 7, "kind": "moved", "status": "waiting", "station": "Tandoor", "table": "20", "token_number": null, "round_number": null,
    "moved_from": "12", "for_numbers": [2, 4], "note": null, "again": false, "claimable": true, "printed_at": null, "lines": []}'::jsonb,
  'all of one'
);
select pg_temp.next(:'kitchen', :'printer', null, (pg_temp.ticket(6)).id) as t6 \gset
select pg_temp.finish(:'kitchen', :'printer', 6, 'printed') as f6 \gset
select pg_temp.move(:'waiter', '20', '21') as moved \gset
select is(
  pg_temp.print_all(:'kitchen', :'printer') || pg_temp.set_to(:'kitchen', '{6}', 'print') || (pg_temp.ticket(7)).status,
  array['5 Tandoor T21: 3 Roti', 'MOVED 8 Main kitchen T21 from 20 for [1]', 'MOVED 9 Tandoor T21 from 20 for [2, 4]', '0', 'skipped'],
  'moved again: one that waits, or is asked for again, would send the food to the wrong table, and the next one says it all'
);
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti')) as r1 \gset
select is((pg_temp.tickets())[10], 'waiting CANCELLED 10 Tandoor T21 for [2]: 1 Roti', 'a dish cancelled later names the table the guests are at');
select pg_temp.age('{1,2,3,4,5}', interval '5 minutes');
select pg_temp.set_to(:'kitchen', '{1}', 'print') as queued \gset
select is((pg_temp.tickets())[1], 'waiting REPRINT 1 Main kitchen T21: 1 Dal', 'and so does a reprint');
-- A device had one of two tickets and gives it back unprinted: it says the new table by itself.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal') as o1 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.order_at('12', '2 Dal, 1 Roti') as o2 \gset
select pg_temp.next(:'kitchen', :'printer') || ', ' || pg_temp.next(:'kitchen', :'tablet') as taken \gset
select pg_temp.move(:'waiter', '12', '20') as moved \gset
select pg_temp.finish(:'kitchen', :'printer', 2, 'not_sent') || ', ' || pg_temp.finish(:'kitchen', :'tablet', 3, 'not_sent') as given_back \gset
select is(
  array[:'taken', :'given_back'] || (pg_temp.tickets())[2:],
  array['2 Main kitchen T12: 2 Dal, 3 Tandoor T12: 1 Roti', 'changed, waiting, changed, waiting', 'waiting 2 Main kitchen T20: 2 Dal', 'waiting 3 Tandoor T20: 1 Roti',
        'waiting MOVED 4 Main kitchen T20 from 12 for [1]', 'skipped MOVED 5 Tandoor T20 from 12'],
  'a ticket given back unprinted says the new table, and the MOVED ticket leaves it out'
);
-- Guests whose order still waits for approval.
select pg_temp.fresh();
update public.restaurants set require_first_order_approval = true where id = :'rest_a';
select pg_temp.order_at('12', '1 Dal', true) as o1 \gset
select pg_temp.move(:'waiter', '12', '22') as moved \gset
select pg_temp.call_as(:'waiter', format('select public.staff_approve_order(%L)', :'o1')) ->> 'status' as approved \gset
update public.restaurants set require_first_order_approval = false where id = :'rest_a';
select is(
  array[:'moved', :'approved'] || pg_temp.tickets(), array['22', 'accepted', 'waiting 1 Main kitchen T22: 1 Dal'],
  'moved before the approval, the kitchen hears only of the new table'
);

-- ─── The queue ──────────────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 1 Roti') as o1 \gset
select pg_temp.order_at('13', '2 Dal') as o2 \gset
select is(
  array[pg_temp.next(:'kitchen', :'printer'), pg_temp.next(:'waiter', :'tablet'), pg_temp.next(:'mgr', 'third-device'), pg_temp.next(:'owner', 'fourth-device')],
  array['1 Main kitchen T12: 1 Dal', '2 Tandoor T12: 1 Roti', '3 Main kitchen T13: 2 Dal', null],
  'devices get the oldest ticket nobody else has; any login can print'
);
select is(
  (select jsonb_build_array(status, attempts, device, lease_until = now() + interval '2 minutes', printed_at) from public.kitchen_tickets
   where restaurant_id = :'rest_a' and ticket_number = 1),
  '["printing", 1, "printer-0001", true, null]'::jsonb, 'a device has it for 2 minutes'
);
select is(
  array[
    pg_temp.finish(:'kitchen', :'tablet', 1, 'printed'), pg_temp.finish(:'kitchen', :'printer', 1, 'printed'), pg_temp.finish(:'kitchen', :'printer', 1, 'printed'),
    pg_temp.finish(:'kitchen', :'printer', 1, 'unsure'), pg_temp.finish(:'kitchen', :'printer', 1, 'not_sent')
  ],
  array['same, printing', 'changed, printed', 'same, printed', 'same, printed', 'same, printed'],
  'only the device that has it can say it printed, and only once'
);
select is(
  (select jsonb_build_array(status, attempts, device, lease_until, printed_at = now()) from public.kitchen_tickets where restaurant_id = :'rest_a' and ticket_number = 1),
  '["printed", 1, "printer-0001", null, true]'::jsonb, 'with the time'
);
-- Given back: nothing was sent, then something was.
select is(
  array[pg_temp.finish(:'waiter', :'tablet', 2, 'not_sent'), pg_temp.next(:'waiter', :'tablet')],
  array['changed, waiting', '2 Tandoor T12: 1 Roti'], 'given back unsent, it comes again as new'
);
select is(
  array[pg_temp.finish(:'waiter', :'tablet', 2, 'unsure'), pg_temp.next(:'waiter', :'tablet'), pg_temp.finish(:'waiter', :'tablet', 2, 'not_sent'), pg_temp.next(:'waiter', :'tablet')],
  array['changed, waiting', 'REPRINT 2 Tandoor T12: 1 Roti', 'changed, waiting', 'REPRINT 2 Tandoor T12: 1 Roti'],
  'after something was sent it is a reprint, and stays one'
);
-- The same device asks again (a reloaded page), and a lease that ran out.
select is(pg_temp.next(:'waiter', :'tablet'), 'REPRINT 2 Tandoor T12: 1 Roti', 'a device that asks again gets the one it has, as a reprint');
update public.kitchen_tickets set lease_until = now() where restaurant_id = :'rest_a' and ticket_number = 3;
select is(
  array[pg_temp.next(:'kitchen', :'printer'), pg_temp.finish(:'mgr', 'third-device', 3, 'printed'), (pg_temp.ticket(3)).device],
  array['REPRINT 3 Main kitchen T13: 2 Dal', 'same, printing', 'printer-0001'],
  'one whose 2 minutes ran out goes to another device, and the first one''s answer comes too late'
);
-- The lease ran out but nobody took it: the answer still counts.
update public.kitchen_tickets set lease_until = now() - interval '10 minutes' where restaurant_id = :'rest_a' and ticket_number = 3;
select is(pg_temp.finish(:'kitchen', :'printer', 3, 'printed'), 'changed, printed', 'a late answer counts while nobody else took it');

-- Stations.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 1 Roti, 1 Lassi') as o1 \gset
select is(
  array[
    pg_temp.next(:'kitchen', :'printer', array[:'juice', :'tandoor']::uuid[]), pg_temp.next(:'kitchen', :'tablet', array[:'juice']::uuid[]),
    pg_temp.next(:'kitchen', 'third-device', array[:'juice', :'tandoor']::uuid[]), pg_temp.next(:'kitchen', 'third-device', '{}')
  ],
  array['2 Tandoor T12: 1 Roti', '3 Juice T12: 1 Lassi', null, null], 'a device prints only for the stations it was set up for'
);

-- 15 minutes, and a person who decides.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal') as o1 \gset
select pg_temp.order_at('12', '2 Dal') as o2 \gset
select pg_temp.order_at('12', '3 Dal') as o3 \gset
select pg_temp.age('{1,2}', interval '15 minutes');
select pg_temp.age('{3}', interval '14 minutes 59 seconds');
select is(
  array(select (private.ticket_json(pg_temp.ticket(n)) ->> 'claimable') from unnest(array[1, 2, 3]) as n) || array[pg_temp.next(:'kitchen', :'printer'), pg_temp.next(:'kitchen', :'tablet')],
  array['false', 'false', 'true', '3 Main kitchen T12: 3 Dal', null], 'a ticket prints by itself for 15 minutes; after that it waits for a person'
);
select is(
  array[
    pg_temp.next(:'kitchen', :'tablet', null, (pg_temp.ticket(2)).id), pg_temp.next(:'kitchen', :'printer', null, (pg_temp.ticket(2)).id),
    pg_temp.next(:'kitchen', :'tablet', array[:'juice']::uuid[], (pg_temp.ticket(2)).id)
  ],
  array['2 Main kitchen T12: 2 Dal', null, 'REPRINT 2 Main kitchen T12: 2 Dal'],
  '"Print here" takes one however old, whatever the stations, but not from another device'
);
select pg_temp.finish(:'kitchen', :'tablet', 2, 'printed') as f \gset
select is(pg_temp.next(:'kitchen', :'printer', null, (pg_temp.ticket(2)).id), null, 'nor one that printed meanwhile');
select is(
  array[pg_temp.set_to(:'kitchen', '{1}', 'print'), pg_temp.next(:'kitchen', :'tablet')], array['1', '1 Main kitchen T12: 1 Dal'],
  'queued again, it prints by itself, and isn''t a reprint when it never was sent'
);

-- No longer needed.
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 1 Roti, 1 Paneer') as o1 \gset
select pg_temp.order_at('13', '2 Dal') as o2 \gset
select pg_temp.order_at('14', '3 Dal') as o3 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Dal'), 'ready') as m1 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 'served') as m2 \gset
select pg_temp.call_as(:'kitchen', format('select public.staff_mark_order_served(%L)', :'o2')) ->> 'served' as m3 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o3', 'Dal'), 'preparing') as m4 \gset
select pg_temp.call_as(:'mgr', format(
  'select public.admin_generate_bill(session_id, ''none'', 0, null, false) from public.orders where id = %L', :'o3'
)) ? 'bill_id' as billed \gset
select is(
  array[:'billed'] || pg_temp.print_all(:'kitchen', :'printer') || pg_temp.tickets(),
  array[
    't', '2 Tandoor T12: 1 Paneer, 1 Roti', '4 Main kitchen T14: 3 Dal',
    'skipped 1 Main kitchen T12: 1 Dal', 'printed 2 Tandoor T12: 1 Paneer, 1 Roti', 'skipped 3 Main kitchen T13: 2 Dal', 'printed 4 Main kitchen T14: 3 Dal'
  ], 'a ticket whose dishes are all ready or served is skipped on the way; a bill doesn''t stop one'
);
select pg_temp.order_at('18', '1 Roti') as o5 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o5', 'Roti'), 'ready') as m5 \gset
select is(
  array[pg_temp.next(:'kitchen', :'tablet', null, (pg_temp.ticket(5)).id), (pg_temp.ticket(5)).status], array[null, 'skipped'], 'also when it was asked for by "Print here"'
);
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 1 Roti, 1 Paneer') as o1 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Dal'), 'ready') as m1 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Roti'), 'served') as m2 \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o1', 'Paneer'), 'ready') as m3 \gset
-- A person asks for the finished ones again.
select pg_temp.age('{1,2}', interval '5 minutes');
select is(
  array[pg_temp.set_to(:'kitchen', '{1,2}', 'print')] || pg_temp.print_all(:'kitchen', :'printer'),
  array['2', '1 Main kitchen T12: 1 Dal', 'REPRINT 2 Tandoor T12: 1 Paneer, 1 Roti'], 'asked for again, it prints, made or not'
);
-- A moved ticket, once the table is billed.
select pg_temp.order_at('15', '1 Dal') as o4 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.move(:'waiter', '15', '16') as moved \gset
select is(pg_temp.next(:'kitchen', :'printer'), 'MOVED 4 Main kitchen T16 from 15 for [3]', 'a moved ticket is needed while the table is open');
select pg_temp.finish(:'kitchen', :'printer', 4, 'unsure') as f \gset
select pg_temp.call_as(:'mgr', format('select public.admin_generate_bill(session_id, ''none'', 0, null, false) from public.orders where id = %L', :'o4')) ? 'bill_id' as billed \gset
select is(
  array[pg_temp.next(:'kitchen', :'printer'), (pg_temp.ticket(4)).status], array[null, 'skipped'], 'and skipped once it isn''t'
);
-- Moved, then every dish served.
select pg_temp.order_at('18', '1 Dal') as o5 \gset
select pg_temp.print_all(:'kitchen', :'printer') as printed \gset
select pg_temp.move(:'waiter', '18', '19') as moved \gset
select pg_temp.mark(:'kitchen', pg_temp.dish_in(:'o5', 'Dal'), 'served') as m \gset
select is(
  array[pg_temp.next(:'kitchen', :'printer'), (pg_temp.ticket(6)).status], array[null, 'skipped'], 'or once all its dishes are served'
);

-- ─── Print again, Clear ─────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', n || ' Dal') from generate_series(1, 7) as n;
-- 1 is printed, 2 skipped, 3 being printed, 4's device went quiet, 5 waits, 6 is over a day old, 7 printed and cancelled.
select pg_temp.next(:'kitchen', :'printer', null, (pg_temp.ticket(n)).id) from unnest(array[1, 3, 4, 7]) as n;
select pg_temp.finish(:'kitchen', :'printer', n, 'printed') from unnest(array[1, 7]) as n;
select pg_temp.set_to(:'kitchen', '{2}', 'skip') as skipped \gset
select pg_temp.take_off(:'mgr', (select order_item_id from public.kitchen_ticket_items where ticket_id = (pg_temp.ticket(7)).id)) as r \gset
select pg_temp.age('{1,2,3,4,5,7,8}', interval '20 minutes');
select pg_temp.age('{6}', interval '24 hours');
update public.kitchen_tickets set lease_until = now() + interval '1 second' where restaurant_id = :'rest_a' and ticket_number = 3;
select is(
  array[:'skipped', pg_temp.set_to(:'kitchen', '{1,2,3,4,5,6,7}', 'print')] || pg_temp.tickets(),
  array['1', '4',
    'waiting REPRINT 1 Main kitchen T12: 1 Dal', 'waiting 2 Main kitchen T12: 2 Dal', 'printing 3 Main kitchen T12: 3 Dal',
    'waiting REPRINT 4 Main kitchen T12: 4 Dal', 'waiting 5 Main kitchen T12: 5 Dal', 'waiting 6 Main kitchen T12: 6 Dal', 'printed 7 Main kitchen T12',
    'waiting CANCELLED 8 Main kitchen T12 for [7]: 7 Dal'
  ], 'print queues what was printed, skipped, waiting or left by its device; not one being printed, a day old or with nothing left'
);
select is(
  (select array_agg(ticket_number order by ticket_number) from public.kitchen_tickets where restaurant_id = :'rest_a' and queued_at = now()), array[1, 2, 4, 5],
  'from now on'
);
select pg_temp.age('{4}', interval '20 minutes');
update public.kitchen_tickets set status = 'printing', attempts = 2, device = :'printer', lease_until = now() where restaurant_id = :'rest_a' and ticket_number = 4;
select is(
  array[pg_temp.set_to(:'kitchen', '{1,2,3,4,5,6,7,8}', 'skip'), pg_temp.statuses()],
  array['6', 'skipped skipped printing skipped skipped skipped printed skipped'], 'skip drops what waits or was left by its device, and nothing else'
);

-- ─── The lists and the warning ──────────────────────────────────────────────
create function pg_temp.numbers(p_list jsonb)
returns text
language sql
as $$ select string_agg(t ->> 'number', ' ' order by n) from jsonb_array_elements(p_list) with ordinality as x(t, n) $$;
select pg_temp.fresh();
select pg_temp.order_at((10 + n)::text, '1 Dal, 1 Roti') from generate_series(1, 4) as n;
select pg_temp.mark(:'kitchen', pg_temp.dish_in(t.order_id::text, 'Dal'), 'ready') as m from public.kitchen_tickets t where t.restaurant_id = :'rest_a' and ticket_number = 7 \gset
-- 1 and 2 are over 3 hours old, 3 a minute, 4 a second less, 5 is being printed for 2 minutes now, 7 is ready.
select pg_temp.age('{1,2}', interval '3 hours');
select pg_temp.age('{3}', interval '60 seconds');
select pg_temp.age('{4}', interval '59 seconds');
select pg_temp.next(:'kitchen', :'printer', null, (pg_temp.ticket(5)).id) as t \gset
select pg_temp.age('{5}', interval '119 seconds');
select pg_temp.call_as(:'waiter', 'select public.staff_get_kitchen_tickets()') as state \gset
select is(
  array[:'state'::jsonb ->> 'enabled', pg_temp.numbers(:'state'::jsonb -> 'waiting'), pg_temp.numbers(:'state'::jsonb -> 'printed')], array['true', '5 3 4 6 8', null],
  'the page lists what is waiting or printing and still needed, up to 3 hours old, oldest first'
);
select is(
  :'state'::jsonb -> 'stations',
  jsonb_build_array(jsonb_build_object('id', :'main', 'name', 'Main kitchen'), jsonb_build_object('id', :'tandoor', 'name', 'Tandoor'), jsonb_build_object('id', :'juice', 'name', 'Juice')),
  'with the stations in order'
);
select is(
  (select jsonb_build_array(t -> 'status', t -> 'claimable', t -> 'again') from jsonb_array_elements(:'state'::jsonb -> 'waiting') as t where t ->> 'number' = '5'),
  '["printing", false, false]'::jsonb, 'one that is being printed says so'
);
select is(
  array(select pg_temp.numbers(pg_temp.call_as(u::uuid, 'select public.staff_get_board()') -> 'kitchen_tickets') from unnest(array[:'owner', :'mgr', :'waiter', :'kitchen']) as u),
  array['5 3', '5 3', '5 3', '5 3'], 'the board warns everyone of those queued 60 seconds ago or more'
);
select is(
  pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') #> '{kitchen_tickets,1}', private.ticket_json(pg_temp.ticket(3)), 'with the whole ticket'
);
select is(
  pg_temp.numbers(pg_temp.call_as(:'kitchen', format('select public.staff_get_kitchen_tickets(%L)', array[:'tandoor'])) -> 'waiting'), '4 6 8', 'a device set up for one station lists only its own'
);
-- Printed, skipped or ready, the warning goes.
select pg_temp.finish(:'kitchen', :'printer', 5, 'printed') as f \gset
select pg_temp.set_to(:'kitchen', '{3}', 'skip') as s \gset
select is(pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') -> 'kitchen_tickets', '[]'::jsonb, 'printed or skipped, there is nothing to warn of');
-- An old one that someone asked for just now is listed again.
select is(
  array[pg_temp.set_to(:'kitchen', '{1}', 'print'), pg_temp.numbers(pg_temp.call_as(:'kitchen', 'select public.staff_get_kitchen_tickets()') -> 'waiting')],
  array['1', '4 1 6 8'], 'one made hours ago is back in the list once it is queued again'
);
-- At most 50, 20 and 30.
select pg_temp.fresh();
insert into public.kitchen_tickets (restaurant_id, session_id, order_id, station_id, station_name, kind, ticket_date, ticket_number, queued_at, status, attempts, printed_at)
select :'rest_a'::uuid, o.session_id, o.id, :'main'::uuid, 'Main kitchen', 'cancelled', :'today'::date, n, now() - make_interval(mins => 170 - n), 'waiting', 0, null
from generate_series(1, 60) as n, public.orders o where o.id = :'o1'
union all
select :'rest_a'::uuid, o.session_id, o.id, :'main'::uuid, 'Main kitchen', 'cancelled', :'today'::date, 100 + n, now() - interval '13 hours', 'printed', 1, now() - make_interval(mins => 745 - 20 * n)
from generate_series(1, 30) as n, public.orders o where o.id = :'o1';
insert into public.kitchen_ticket_items (restaurant_id, ticket_id, order_item_id, quantity)
select t.restaurant_id, t.id, pg_temp.dish_in(:'o1', 'Dal'), 1 from public.kitchen_tickets t where t.restaurant_id = :'rest_a';
select pg_temp.call_as(:'kitchen', 'select public.staff_get_kitchen_tickets()') as state \gset
select is(
  array[
    jsonb_array_length(:'state'::jsonb -> 'waiting')::text, :'state'::jsonb #>> '{waiting,0,number}', :'state'::jsonb #>> '{waiting,49,number}',
    jsonb_array_length(:'state'::jsonb -> 'printed')::text, :'state'::jsonb #>> '{printed,0,number}', :'state'::jsonb #>> '{printed,19,number}',
    jsonb_array_length(pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') -> 'kitchen_tickets')::text
  ], array['50', '1', '50', '20', '130', '111', '30'], 'the lists hold the 50 oldest waiting and the 20 printed last; the warning 30'
);
update public.kitchen_tickets set printed_at = now() - interval '12 hours' where restaurant_id = :'rest_a' and status = 'printed' and ticket_number < 130;
select is(
  pg_temp.numbers(pg_temp.call_as(:'kitchen', 'select public.staff_get_kitchen_tickets()') -> 'printed'), '130', 'and nothing printed 12 hours ago'
);

-- ─── Many random evenings ───────────────────────────────────────────────────
-- Orders, dishes taken off, table changes, reprints and a printer that often fails, in any order,
-- while the kitchen goes by its papers: an order's ticket takes the place of an earlier copy, and what
-- a CANCELLED one says is crossed out on it, once. In the end everything still waiting prints, and the
-- papers have to say what is wanted, and where.
create temp table sheet (number int, dish text, quantity int);
create temp table sheet_table (number int primary key, label text);
create temp table crossed_out (sheet int, slip int);
create function pg_temp.comes_out(t jsonb)
returns void
language plpgsql
as $$
declare
  v_number int := t ->> 'number';
  v_sheet int;
begin
  if t ->> 'kind' = 'order' then
    delete from sheet where number = v_number;
    delete from crossed_out c where c.sheet = v_number;
    insert into sheet select v_number, l ->> 'note', (l ->> 'quantity')::int from jsonb_array_elements(t -> 'lines') as l;
    insert into sheet_table values (v_number, t ->> 'table') on conflict (number) do update set label = excluded.label;
  elsif t ->> 'kind' = 'moved' then
    update sheet_table s set label = t ->> 'table' where t -> 'for_numbers' @> to_jsonb(s.number);
  else
    for v_sheet in select n::int from jsonb_array_elements_text(t -> 'for_numbers') as n loop
      continue when exists (select 1 from crossed_out c where c.sheet = v_sheet and c.slip = v_number);
      insert into crossed_out values (v_sheet, v_number);
      update sheet s set quantity = s.quantity - (l ->> 'quantity')::int from jsonb_array_elements(t -> 'lines') as l
      where s.number = v_sheet and s.dish = l ->> 'note';
    end loop;
  end if;
end;
$$;
create function pg_temp.random_evenings(p_restaurant uuid, p_kitchen uuid, p_manager uuid, p_evenings int)
returns jsonb
language plpgsql
as $$
declare
  v_table text := '12';
  v_dishes int := 0;
  v_ticket jsonb;
  v_end text;
  v_dish uuid;
  v_quantity int;
  v_one uuid;
  v_to text;
  v_papers int := 0; v_reprints int := 0; v_cancelled int := 0; v_moved int := 0; v_wrong text[] := '{}';
begin
  for v_evening in 1..p_evenings loop
    perform pg_temp.fresh();
    truncate sheet, sheet_table, crossed_out;
    -- From step 15 on, only the printer, until it has nothing left.
    for v_step in 1..200 loop
      update public.kitchen_tickets t set created_at = t.created_at - interval '1 second', queued_at = t.queued_at - interval '1 second'
      where t.restaurant_id = p_restaurant;
      v_dish := null;
      if v_step = 1 or v_step < 15 and random() < 0.3 then
        -- One to three dishes; the note tells each from the others.
        perform pg_temp.order_at(v_table, (
          select string_agg(format('%s %s/dish %s', 1 + floor(random() * 5)::int, name, v_dishes + n), ', ')
          from (select name, row_number() over () as n from (select name from dish where name <> 'Chicken' order by random() limit 1 + floor(random() * 3)::int) as q) as d
        ));
        v_dishes := v_dishes + 3;
      end if;
      if v_step < 15 and random() < 0.45 then
        select oi.id, oi.quantity into v_dish, v_quantity from public.order_items oi join public.table_sessions s on s.id = oi.session_id
        where s.dining_table_id = pg_temp.table_of(v_table) and s.status = 'open' and oi.status not in ('cancelled', 'removed') order by random() limit 1;
      end if;
      if v_step < 15 and random() < 0.07 then
        v_to := (select label from public.dining_tables where restaurant_id = p_restaurant and label between '11' and '19' and label <> v_table order by random() limit 1);
        v_table := pg_temp.move(p_manager, v_table, v_to);
      end if;
      if v_step < 15 and random() < 0.15 then
        select t.id into v_one from public.kitchen_tickets t where t.restaurant_id = p_restaurant and t.kind = 'order' and t.status = 'printed' order by random() limit 1;
        perform pg_temp.call_as(p_kitchen, format('select to_jsonb(public.staff_set_kitchen_tickets(array[%L]::uuid[], ''print''))', v_one));
      end if;
      -- The next ticket, or now and then another one ("Print here"). Something is sent or not; the
      -- device says so, or is never heard of again. A dish may be taken off or served meanwhile.
      v_one := null;
      if v_step < 15 and random() < 0.25 then
        select t.id into v_one from public.kitchen_tickets t where t.restaurant_id = p_restaurant and t.status = 'waiting' order by random() limit 1;
      end if;
      v_end := case when v_step < 15 then (array['printed', 'printed', 'unsure', 'unsure, blank', 'not_sent', 'gone', 'gone, blank'])[1 + floor(random() * 7)::int] else 'printed' end;
      v_ticket := case when v_step >= 15 or random() < 0.7 then pg_temp.call_as(p_kitchen, format(
        'select public.staff_next_kitchen_ticket(''printer-0001'', null, %L) -> ''ticket''', v_one
      )) end;
      exit when v_step >= 15 and v_ticket = 'null'::jsonb;
      if v_ticket <> 'null'::jsonb and v_end in ('printed', 'unsure', 'gone') then
        perform pg_temp.comes_out(v_ticket);
        v_papers := v_papers + 1;
        v_reprints := v_reprints + (v_ticket ->> 'again')::boolean::int;
        v_cancelled := v_cancelled + (v_ticket ->> 'kind' = 'cancelled')::int;
        v_moved := v_moved + (v_ticket ->> 'kind' = 'moved')::int;
      end if;
      if v_dish is not null and random() < 0.2 then
        perform pg_temp.mark(p_kitchen, v_dish, (array['ready', 'served'])[1 + floor(random() * 2)::int]);
      elsif v_dish is not null then
        perform pg_temp.take_off(p_manager, v_dish, 1 + floor(random() * v_quantity)::int);
      end if;
      if v_ticket <> 'null'::jsonb and v_end like 'gone%' then
        update public.kitchen_tickets set lease_until = now() where id = (v_ticket ->> 'id')::uuid and status = 'printing';
      elsif v_ticket <> 'null'::jsonb then
        perform pg_temp.call_as(p_kitchen, format('select public.staff_finish_kitchen_ticket(%L, ''printer-0001'', %L)', v_ticket ->> 'id', split_part(v_end, ',', 1)));
      end if;
    end loop;

    select v_wrong || array_agg(format('evening %s: %s %s of %s, on paper %s at %s', v_evening, oi.status, oi.quantity, oi.note, s.quantity, t.label))
    into v_wrong
    from public.table_sessions ts
    join public.order_items oi on oi.session_id = ts.id and oi.served_at is null
    join public.menu_items mi on mi.id = oi.menu_item_id and mi.name <> 'Water'
    left join sheet s on s.dish = oi.note
    left join sheet_table t on t.number = s.number
    where ts.dining_table_id = pg_temp.table_of(v_table) and ts.status = 'open' and case
      when oi.status in ('cancelled', 'removed') then s.quantity <> 0
      when oi.status = 'placed' then (s.quantity, t.label) is distinct from (oi.quantity, v_table)
    end;
  end loop;
  return jsonb_build_object('wrong', to_jsonb(v_wrong), 'papers', v_papers > 8 * p_evenings, 'reprints', v_reprints > p_evenings,
    'cancelled', v_cancelled > p_evenings, 'moved', v_moved > p_evenings / 4);
end;
$$;
select setseed(0.2027);
select is(
  pg_temp.random_evenings(:'rest_a', :'kitchen', :'mgr', 30),
  '{"wrong": [], "papers": true, "reprints": true, "cancelled": true, "moved": true}'::jsonb,
  '30 random evenings: whatever went wrong on the way, in the end the kitchen''s papers say what is wanted, and the right table'
);

-- ─── Changing the stations ──────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal, 1 Roti, 1 Lassi') as o1 \gset
select pg_temp.next(:'kitchen', :'printer', array[:'tandoor']::uuid[]) as t \gset
select pg_temp.finish(:'kitchen', :'printer', 2, 'printed') as f \gset
select pg_temp.order_at('12', '2 Roti') as o2 \gset
-- Two names swapped, one of them now first, and a new station with the removed one's name in capitals.
select is(
  pg_temp.save(:'mgr', true, jsonb_build_array(
    jsonb_build_object('key', 'a', 'id', :'tandoor', 'name', 'Main kitchen'), jsonb_build_object('key', 'b', 'id', :'main', 'name', 'Tandoor'),
    jsonb_build_object('key', 'c', 'id', null, 'name', 'JUICE')
  ), jsonb_build_array(jsonb_build_object('id', :'drinks', 'station_key', 'c', 'prints', true))), 'saved', 'two stations swap names in one save'
);
select is(
  array[array_to_string(pg_temp.stations(:'rest_a'), ', '), pg_temp.categories()],
  array['Main kitchen, Tandoor, JUICE', 'Starters: Main kitchen, Mains: first, Breads: Main kitchen, Drinks: JUICE, Bottles: none'],
  'and keep their categories'
);
select is(
  (select jsonb_build_array(before, after) from public.audit_logs
   where restaurant_id = :'rest_a' and action = 'kitchen_tickets.updated' and after -> 'stations' ->> 2 = 'JUICE'),
  '[{"enabled": true, "stations": ["Main kitchen", "Tandoor", "Juice"]},
    {"enabled": true, "stations": ["Main kitchen", "Tandoor", "JUICE"], "categories_changed": 1}]'::jsonb, 'the log has the names before and after'
);
select is(
  (select jsonb_agg(jsonb_build_array(ticket_number, status, station_name, station_id = :'tandoor') order by ticket_number) from public.kitchen_tickets where restaurant_id = :'rest_a'),
  '[[1, "waiting", "Main kitchen", false], [2, "printed", "Tandoor", true], [3, "waiting", "Main kitchen", true], [4, "waiting", "Tandoor", true]]'::jsonb,
  'a removed station''s waiting ticket goes to the first one'
);
-- The old tandoor goes altogether: what it printed stays, without a station.
select id as juice from public.kitchen_stations where restaurant_id = :'rest_a' and name = 'JUICE' \gset
select is(
  pg_temp.save(:'mgr', true, jsonb_build_array(jsonb_build_object('key', 'b', 'id', :'main', 'name', 'Hot kitchen'), jsonb_build_object('key', 'c', 'id', :'juice', 'name', 'Juice'))),
  'saved', 'a station with printed tickets is removed'
);
select is(
  pg_temp.tickets(),
  array['waiting 1 Hot kitchen T12: 1 Dal', 'printed 2 Tandoor T12: 1 Roti', 'waiting 3 Hot kitchen T12: 1 Lassi', 'waiting 4 Hot kitchen T12: 2 Roti'],
  'its printed ticket keeps the name it had; the others show their station''s name now'
);
select is(
  array[(pg_temp.ticket(2)).station_id::text, pg_temp.categories()], array[null, 'Starters: first, Mains: first, Breads: first, Drinks: Juice, Bottles: none'],
  'its categories go to the first station'
);
select is(
  (select array_agg(pg_temp.numbers(pg_temp.call_as(:'kitchen', format('select public.staff_get_kitchen_tickets(%L)', s)) -> 'printed')) from unnest(array[null, array[:'main', :'juice']::text]) as s),
  array['2', null], 'a device that prints for every station lists it too'
);
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Roti')) as r \gset
select is((pg_temp.tickets())[5], 'waiting CANCELLED 5 Hot kitchen T12 for [2]: 1 Roti', 'a dish cancelled after that is the first station''s to know');
select pg_temp.move(:'waiter', '12', '13') as m \gset
select is(cardinality(pg_temp.tickets()), 5, 'and a table change tells nobody when no dish sent is left');

-- What the save refuses.
select jsonb_build_array(jsonb_build_object('key', 'b', 'id', :'main', 'name', 'Hot kitchen'), jsonb_build_object('key', 'c', 'id', :'juice', 'name', 'Juice')) as two \gset
select is(pg_temp.save(:'mgr', enabled, stations, categories), expected, label)
from (values
  (null, :'two', '[]'::jsonb, 'INVALID_INPUT enabled', 'on or off has to be said'),
  (true, '[]', '[]', 'INVALID_INPUT stations', 'there is at least one station'),
  (true, '{}', '[]', 'INVALID_INPUT stations', 'in a list'),
  (true, null, '[]', 'INVALID_INPUT stations', 'that is there'),
  (true, (select jsonb_agg(jsonb_build_object('key', 'k' || n, 'name', 'Station ' || n)) from generate_series(1, 11) as n), '[]', 'INVALID_INPUT stations', 'and at most ten'),
  (true, '[{"key": "a", "name": "  "}]', '[]', 'INVALID_INPUT name', 'a station has a name'),
  (true, jsonb_build_array(jsonb_build_object('key', 'a', 'name', repeat('x', 31))), '[]', 'INVALID_INPUT name', 'of at most 30 characters'),
  (true, '[{"name": "Main kitchen"}]', '[]', 'INVALID_INPUT key', 'and a key'),
  (true, '[{"key": "a", "name": "One"}, {"key": "a", "name": "Two"}]', '[]', 'INVALID_INPUT key', 'of its own'),
  (true, '[{"key": "a", "name": "Main kitchen"}, {"key": "b", "name": " MAIN  kitchen "}]', '[]', 'STATION_NAME_TAKEN MAIN kitchen', 'two stations with one name are refused, in any case'),
  (true, '[{"key": "a", "name": "One", "printer": "x"}]', '[]', 'INVALID_INPUT printer', 'nothing else is taken'),
  (true, jsonb_build_array(jsonb_build_object('key', 'a', 'id', :'main', 'name', 'One'), jsonb_build_object('key', 'b', 'id', :'main', 'name', 'Two')), '[]', 'INVALID_INPUT id', 'a station is in the list once'),
  (true, jsonb_build_array(jsonb_build_object('key', 'a', 'id', :'tandoor', 'name', 'One')), '[]', 'NOT_FOUND station', 'one removed meanwhile is not found'),
  (true, (select jsonb_build_array(jsonb_build_object('key', 'a', 'id', id, 'name', 'One')) from public.kitchen_stations where restaurant_id = :'rest_b'), '[]', 'NOT_FOUND station', 'nor another restaurant''s'),
  (true, :'two', jsonb_build_array(jsonb_build_object('id', :'fx_b'::jsonb ->> 'starters', 'station_key', 'b', 'prints', true)), 'NOT_FOUND category', 'nor its categories'),
  (true, :'two', jsonb_build_array(jsonb_build_object('id', :'mains', 'station_key', 'z', 'prints', true)), 'INVALID_INPUT station_key', 'a category''s station is one of the list'),
  (true, :'two', jsonb_build_array(jsonb_build_object('id', :'mains', 'station_key', 'b')), 'INVALID_INPUT prints', 'and it says whether it prints'),
  (true, :'two', jsonb_build_array(jsonb_build_object('id', :'mains', 'prints', true), jsonb_build_object('id', :'mains', 'prints', false)), 'INVALID_INPUT categories', 'once'),
  (true, :'two', null, 'INVALID_INPUT categories', 'the categories are a list too')
) as t(enabled, stations, categories, expected, label);
select is(pg_temp.stations(:'rest_a'), array['Hot kitchen', 'Juice'], 'nothing refused changed anything');
select throws_ok(
  format($$ insert into public.kitchen_stations (restaurant_id, name) values (%L, 'JUICE') $$, :'rest_a'), '23P01', null, 'the table itself keeps a name once in a restaurant, in any case'
);
select lives_ok(format($$ insert into public.kitchen_stations (restaurant_id, name) values (%L, 'Juice') $$, :'rest_b'), 'another restaurant may use it');
select is(
  array(select pg_temp.save(u::uuid, true, :'two') from unnest(array[:'waiter', :'kitchen', :'former']) as u), array['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN'],
  'only an owner or a manager changes them'
);

-- ─── Turned off, or not in the plan ─────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal') as o1 \gset
select pg_temp.order_at('12', '2 Dal') as o2 \gset
select pg_temp.order_at('12', '3 Dal') as o3 \gset
select pg_temp.next(:'kitchen', :'printer') as t1 \gset
select pg_temp.finish(:'kitchen', :'printer', 1, 'printed') as f \gset
select pg_temp.next(:'kitchen', :'printer') as t2 \gset
select is(pg_temp.save(:'mgr', false, :'two'), 'saved', 'a manager turns tickets off');
select is(
  array[pg_temp.statuses(), pg_temp.finish(:'kitchen', :'printer', 2, 'printed')],
  array['printed skipped skipped', 'same, skipped'], 'everything waiting is skipped, and the device that had one hears of it'
);
select pg_temp.order_at('12', '4 Dal') as o4 \gset
select pg_temp.take_off(:'kitchen', pg_temp.dish_in(:'o1', 'Dal')) as r \gset
select pg_temp.move(:'waiter', '12', '13') as m \gset
select is(
  array[cardinality(pg_temp.tickets())::text, pg_temp.set_to(:'kitchen', '{1,2}', 'print'), pg_temp.next(:'kitchen', :'printer')], array['3', '0', 'off'],
  'orders, cancelled dishes and table changes make none, and nothing is printed again'
);
select is(
  (select after - 'stations' from public.audit_logs where restaurant_id = :'rest_a' and action = 'kitchen_tickets.updated' and not (after -> 'enabled')::boolean),
  '{"enabled": false, "categories_changed": 0}'::jsonb, 'the log says they were turned off'
);
-- The plan.
select is(
  array[
    pg_temp.save(:'c_mgr', true, '[{"key": "a", "name": "Main kitchen"}]'), pg_temp.save(:'c_mgr', false, '[{"key": "a", "name": "Main kitchen"}]'),
    array_to_string(pg_temp.stations(:'rest_c'), ', ')
  ], array['FEATURE_NOT_IN_PLAN kot_printing', 'saved', 'Main kitchen'], 'without the plan feature they can''t be turned on, but the rest is saved'
);
select is(pg_temp.save(:'mgr', true, :'two'), 'saved', 'on again at Alpha');
select tests.set_plan(:'rest_a', 'starter');
select pg_temp.order_at('14', '1 Dal') as o5 \gset
select is(
  array[
    cardinality(pg_temp.tickets())::text, pg_temp.next(:'kitchen', :'printer'), pg_temp.call_as(:'kitchen', 'select public.staff_get_kitchen_tickets()') ->> 'enabled',
    (pg_temp.call_as(:'kitchen', 'select public.staff_get_board()') -> 'kitchen_tickets')::text, pg_temp.save(:'mgr', true, :'two')
  ], array['3', 'off', 'false', 'null', 'saved'], 'on a plan without them they stand still, though saving with them on still works'
);
select tests.set_plan(:'rest_a', 'pro');
select pg_temp.order_at('14', '2 Dal') as o6 \gset
select is((pg_temp.tickets())[4], 'waiting 4 Hot kitchen T14: 2 Dal', 'and go on with the next plan');
select is(
  (select jsonb_object_agg(code, features -> 'kot_printing') from public.plans), '{"starter": false, "growth": true, "pro": true}'::jsonb, 'Growth and Pro have them'
);

-- ─── Who may ────────────────────────────────────────────────────────────────
select is(
  (select array_agg(has_function_privilege(r, f, 'execute') order by r, f)
   from unnest(array['anon', 'authenticated']) as r, unnest(array[
     'public.staff_get_kitchen_tickets(uuid[])', 'public.staff_next_kitchen_ticket(text, uuid[], uuid)', 'public.staff_finish_kitchen_ticket(uuid, text, text)',
     'public.staff_set_kitchen_tickets(uuid[], text)', 'public.admin_save_kitchen_tickets(boolean, jsonb, jsonb)'
   ]) as f),
  array_fill(false, array[5]) || array_fill(true, array[5]), 'signed-in staff can call the functions, anonymous visitors can''t'
);
select is(
  array(select pg_temp.call_as(:'former', sql) ->> 'error' from unnest(array[
    'select public.staff_get_kitchen_tickets()', 'select public.staff_next_kitchen_ticket(''device-0001'')',
    'select public.staff_finish_kitchen_ticket(gen_random_uuid(), ''device-0001'', ''printed'')', 'select to_jsonb(public.staff_set_kitchen_tickets(array[gen_random_uuid()], ''skip''))'
  ]) as sql), array_fill('FORBIDDEN'::text, array[4]), 'someone who left can''t'
);
select is(
  array[
    pg_temp.next(:'mgr', :'printer', null, :'b_ticket'), pg_temp.call_as(:'mgr', format('select public.staff_finish_kitchen_ticket(%L, %L, ''printed'')', :'b_ticket', :'printer')) ->> 'error',
    pg_temp.call_as(:'mgr', format('select to_jsonb(public.staff_set_kitchen_tickets(array[%L]::uuid[], ''skip''))', :'b_ticket')) #>> '{}',
    pg_temp.numbers(pg_temp.call_as(:'b_mgr', 'select public.staff_get_kitchen_tickets()') -> 'waiting')
  ], array['NOT_FOUND', 'NOT_FOUND', '0', '1'], 'another restaurant''s ticket is out of reach'
);
select is(pg_temp.call_as(:'kitchen', sql) ->> 'error', expected, label)
from (values
  ('select public.staff_next_kitchen_ticket(null)', 'INVALID_INPUT device', 'a device has a name'),
  ('select public.staff_next_kitchen_ticket(''short'')', 'INVALID_INPUT device', 'of 8 characters or more'),
  ('select public.staff_next_kitchen_ticket(''with space 1'')', 'INVALID_INPUT device', 'without spaces'),
  (format('select public.staff_next_kitchen_ticket(''device-0001'', null, %L)', gen_random_uuid()), 'NOT_FOUND', 'an unknown ticket is not found'),
  (format('select public.staff_finish_kitchen_ticket(%L, ''device-0001'', ''printed'')', gen_random_uuid()), 'NOT_FOUND', 'nor finished'),
  (format('select public.staff_finish_kitchen_ticket(%L, ''device-0001'', ''not_sent'')', gen_random_uuid()), 'NOT_FOUND', 'nor given back'),
  (format('select public.staff_finish_kitchen_ticket(%L, ''device-0001'', ''maybe'')', (pg_temp.ticket(4)).id), 'INVALID_INPUT result', 'a result is one of three'),
  (format('select public.staff_finish_kitchen_ticket(%L, ''device-0001'', null)', (pg_temp.ticket(4)).id), 'INVALID_INPUT result', 'and there is one'),
  (format('select public.staff_finish_kitchen_ticket(%L, null, ''printed'')', (pg_temp.ticket(4)).id), 'INVALID_INPUT device', 'from a device'),
  ('select to_jsonb(public.staff_set_kitchen_tickets(''{}'', ''skip''))', 'INVALID_INPUT ticket_ids', 'at least one ticket is changed'),
  ('select to_jsonb(public.staff_set_kitchen_tickets(null, ''skip''))', 'INVALID_INPUT ticket_ids', 'named'),
  ('select to_jsonb(public.staff_set_kitchen_tickets(array(select gen_random_uuid() from generate_series(1, 51)), ''skip''))', 'INVALID_INPUT ticket_ids', 'at most 50'),
  ('select to_jsonb(public.staff_set_kitchen_tickets(array[gen_random_uuid()], ''delete''))', 'INVALID_INPUT action', 'to print or to skip')
) as t(sql, expected, label);
-- Read-only, like the board: the kitchen goes on with what is open.
select tests.suspend(:'rest_a');
select is(
  array[pg_temp.next(:'kitchen', :'printer'), pg_temp.finish(:'kitchen', :'printer', 4, 'printed'), pg_temp.save(:'mgr', true, :'two')],
  array['4 Hot kitchen T14: 2 Dal', 'changed, printed', 'RESTAURANT_READ_ONLY'], 'a read-only restaurant still prints, but its settings are closed'
);
update public.restaurants set status = 'active', suspended_reason = null where id = :'rest_a';

-- Members read the tables of their own restaurant; nobody writes them or reads the counters.
select tests.authenticate_as(:'waiter');
select is(
  (select jsonb_build_array((select count(*) > 0 from public.kitchen_tickets), (select count(*) from public.kitchen_tickets where restaurant_id <> :'rest_a'),
    (select count(*) from public.kitchen_stations), (select count(*) > 0 from public.kitchen_ticket_items), (select count(*) from public.kitchen_ticket_items where restaurant_id <> :'rest_a'))),
  '[true, 0, 2, true, 0]'::jsonb, 'a waiter reads their restaurant''s stations, tickets and lines'
);
select throws_ok(sql, '42501', null, label)
from (values
  ('select * from public.kitchen_ticket_counters', 'not the counters'),
  ('update public.kitchen_tickets set status = ''printed''', 'and changes no ticket'),
  ('delete from public.kitchen_ticket_items', 'no line'),
  (format('insert into public.kitchen_stations (restaurant_id, name) values (%L, ''Mine'')', :'rest_a'), 'no station'),
  ('update public.menu_categories set prints_ticket = false', 'and no category directly')
) as t(sql, label);
select tests.clear_auth();

-- ─── Support sessions ───────────────────────────────────────────────────────
select tests.create_platform_admin('p474-team@admin.test') as team \gset
select pg_temp.call_as(:'owner', 'select to_jsonb(public.admin_allow_support_access(1))') is not null as allowed \gset
select pg_temp.order_at('15', '1 Dal') as o7 \gset
select pg_temp.age('{5}', interval '2 minutes');
select tests.authenticate_as_platform_admin(:'team');
select public.platform_start_support_session(:'rest_a', 'Priya') is not null as started \gset
select throws_ok(sql, 'P0001', 'SUPPORT_REFUSED', 'a support session can''t ' || label)
from (values
  ('open the printer page', 'select public.staff_get_kitchen_tickets()'),
  ('print', 'select public.staff_next_kitchen_ticket(''device-0001'')'),
  ('say a ticket printed', 'select public.staff_finish_kitchen_ticket(gen_random_uuid(), ''device-0001'', ''printed'')'),
  ('clear tickets', 'select public.staff_set_kitchen_tickets(array[gen_random_uuid()], ''skip'')')
) as t(label, sql);
select is(pg_temp.numbers(public.staff_get_board() -> 'kitchen_tickets'), '5', 'but sees the warning on the board');
select lives_ok(
  format($$ select public.admin_save_kitchen_tickets(true, %L, '[]') $$, jsonb_set(:'two', '{0,name}', '"Kitchen"')), 'and sets up stations, like the ordering settings'
);
select tests.clear_auth();
select is(
  (select jsonb_build_array(actor_type, actor_label, support_session_id is not null, after -> 'stations') from public.audit_logs
   where restaurant_id = :'rest_a' and action = 'kitchen_tickets.updated' and after -> 'stations' ->> 0 = 'Kitchen'),
  '["platform_admin", "MenuMesh support", true, ["Kitchen", "Juice"]]'::jsonb, 'which the owner sees in the log'
);
update public.support_sessions set ended_at = now() where restaurant_id = :'rest_a';

-- ─── The daily job ──────────────────────────────────────────────────────────
select pg_temp.fresh();
select pg_temp.order_at('12', '1 Dal') as o1 \gset
select pg_temp.order_at('12', '2 Dal') as o2 \gset
select pg_temp.age('{1}', interval '30 days 1 second');
select pg_temp.age('{2}', interval '29 days 23 hours');
select (pg_temp.ticket(1)).id as old_ticket \gset
select is(
  array[
    pg_temp.call_as(:'owner', 'select to_jsonb(public.kitchen_tickets_cleanup())') ->> 'error' like 'permission denied%',
    (pg_temp.call_as(null, 'select to_jsonb(public.kitchen_tickets_cleanup())') #>> '{}')::int >= 1
  ], array[true, true], 'the server alone deletes old tickets'
);
select is(
  array[array_length(pg_temp.tickets(), 1), (select count(*)::int from public.kitchen_ticket_items where ticket_id = :'old_ticket'), (select count(*)::int from public.orders where id in (:'o1', :'o2'))],
  array[1, 0, 2], 'after 30 days, with what was on them; the orders stay'
);

-- ─── A ticket never stops an order ──────────────────────────────────────────
-- Each time something else is broken: the order, the cancelled dish and the table change go through.
create function pg_temp.broken(p_break text, p_mend text)
returns text[]
language plpgsql
as $$
declare
  v_order text;
  v_result text[];
  v_kitchen uuid := (select user_id from public.restaurant_members where username = 'kitchen' and restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5'));
  v_manager uuid := (select user_id from public.restaurant_members where username = 'mgr' and restaurant_id = (select restaurant_id from public.dining_tables where qr_token = 'P11474A000TABLE5'));
begin
  perform pg_temp.fresh();
  perform pg_temp.order_at('12', '2 Dal, 1 Roti');
  perform pg_temp.print_all(v_kitchen, 'printer-0001');
  execute p_break;
  v_order := pg_temp.order_at('12', '1 Dal', true);
  v_result := array[
    (select o.status::text from public.orders o where o.id::text = v_order),
    pg_temp.take_off(v_kitchen, (
      select oi.id from public.order_items oi join public.table_sessions s on s.id = oi.session_id
      where s.dining_table_id = pg_temp.table_of('12') and s.status = 'open' and oi.quantity = 2
    )),
    pg_temp.move(v_manager, '12', '13')
  ];
  execute p_mend;
  return v_result || cardinality(pg_temp.tickets())::text;
end;
$$;
create function pg_temp.fails() returns trigger language plpgsql as $$ begin raise exception 'the printer is on fire'; end $$;
create function pg_temp.sleeps() returns trigger language plpgsql as $$ begin perform pg_sleep(0.3); return new; end $$;
select is(pg_temp.broken(p_break, p_mend), array['accepted', 'removed', '13', '1'], label)
from (values
  ('alter table public.kitchen_tickets rename to lost_tickets', 'alter table public.lost_tickets rename to kitchen_tickets', 'without the tickets'' table an order, a removal and a move go through'),
  ('alter table public.kitchen_ticket_counters rename to lost_counters', 'alter table public.lost_counters rename to kitchen_ticket_counters', 'without the counters too'),
  ('alter table public.kitchen_ticket_items drop constraint kitchen_ticket_items_quantity_check, add constraint broken check (quantity > 20) not valid',
   'alter table public.kitchen_ticket_items drop constraint broken, add constraint kitchen_ticket_items_quantity_check check (quantity between 1 and 20)', 'when a dish''s line can''t be written, half a ticket isn''t left behind'),
  ('create trigger on_fire before insert on public.kitchen_tickets for each row execute function pg_temp.fails()', 'drop trigger on_fire on public.kitchen_tickets', 'and when something raises an error')
) as t(p_break, p_mend, label);

select * from finish();
rollback;
