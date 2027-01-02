-- Kitchen tickets, or KOT (spec §8.4, §8.5, §9.3, §10, §12, §13.2, §15; docs/DECISIONS.md P11-24): a
-- paper ticket for each kitchen station of an accepted order, with what to make and no prices. When
-- a dish is cancelled, or the guests change tables, another ticket says so. The tickets are the print
-- queue as well: the page on the device beside the printer takes them one at a time.
--
-- The database makes them by itself as an order is saved, whichever screen accepted it, so the
-- functions that take, change and cancel orders stay as they are. A ticket never stops an order:
-- should making one fail, the order goes through without it and the log says why.
--
-- The other tables in use are changed in the five small files after this one: the categories' stations,
-- and the triggers on orders, dishes, tables and bills.
--
-- Error codes (P0001 message; DETAIL adds context):
--   STATION_NAME_TAKEN    two stations with the same name; DETAIL = the name
--   FEATURE_NOT_IN_PLAN   tickets turned on without the plan feature; DETAIL = kot_printing
--   NOT_FOUND             a ticket, station or category that is gone, or is another restaurant's
--   INVALID_INPUT         DETAIL = the offending field

-- ─── Tables ─────────────────────────────────────────────────────────────────
alter table public.restaurants
  add column kitchen_tickets_enabled boolean not null default false;

-- Where food is made and its ticket prints: Main kitchen, Tandoor, Juice counter. The first one (by
-- sort_order, created_at, id) also makes the categories without a station.
create table public.kitchen_stations (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id),
  name text not null check (name = btrim(name) and length(name) between 1 and 30),
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (restaurant_id, id),
  -- Checked when a statement ends, so one save can swap two names. A unique index would check
  -- row by row.
  constraint kitchen_stations_name_key
    exclude using btree (restaurant_id with =, lower(name) with =) deferrable initially immediate
);

-- No keys to table_sessions, orders or order_items. A key's check takes a share lock on the row it
-- points at, and two people changing one dish would then wait for each other: a guest's cancel holds
-- the dish and would want the session, while a waiter's removal holds the session and wants the dish.
-- Those rows are never deleted.
create table public.kitchen_tickets (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id),
  -- The table a ticket names is its session's, read when it prints.
  session_id uuid not null,
  -- Null on a moved ticket, and on a cancelled one with dishes of several orders.
  order_id uuid,
  -- Null once the station is gone; its name then is the one it had.
  station_id uuid,
  station_name text not null,
  kind text not null check (kind in ('order', 'cancelled', 'moved')),
  -- Counts from 1 each business day, over all kinds.
  ticket_date date not null,
  ticket_number int not null check (ticket_number > 0),
  moved_from text,
  moved_to text,
  status text not null default 'waiting'
    check (status in ('waiting', 'printing', 'printed', 'skipped')),
  -- How many copies were sent to a printer; at least 1 once someone said that the kitchen knows. Above
  -- 0, it says REPRINT the next time.
  attempts int not null default 0 check (attempts >= 0),
  -- The device that is printing it, or printed it.
  device text check (device ~ '^[A-Za-z0-9_-]{8,64}$'),
  -- When it last joined the queue. Later than created_at: someone asked for it again.
  queued_at timestamptz not null default now(),
  lease_until timestamptz,
  printed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (restaurant_id, ticket_date, ticket_number),
  unique (restaurant_id, id),
  foreign key (restaurant_id, station_id)
    references public.kitchen_stations (restaurant_id, id) on delete set null (station_id),
  constraint kitchen_tickets_kind_fields check (
    case kind
      when 'order' then order_id is not null and num_nonnulls(moved_from, moved_to) = 0
      when 'moved' then order_id is null and num_nulls(moved_from, moved_to) = 0
      else num_nonnulls(moved_from, moved_to) = 0
    end
  ),
  constraint kitchen_tickets_printing_fields check (
    case when status = 'printing' then num_nulls(device, lease_until) = 0 and attempts > 0
      else lease_until is null end
  ),
  constraint kitchen_tickets_printed_fields check (status <> 'printed' or printed_at is not null)
);
-- The queue, the page's last printed ones, a session's tickets, and the nightly clean-up.
create index kitchen_tickets_queue_idx on public.kitchen_tickets (restaurant_id, queued_at)
  where status in ('waiting', 'printing');
create index kitchen_tickets_printed_idx on public.kitchen_tickets (restaurant_id, printed_at)
  where status = 'printed';
create index kitchen_tickets_session_idx on public.kitchen_tickets (restaurant_id, session_id);
create index kitchen_tickets_created_idx on public.kitchen_tickets (created_at);

-- A ticket's dishes: how many to make on an order's ticket, how many were taken off on a cancelled
-- one. So what the kitchen has on paper of a dish is its order line less its cancelled lines. A moved
-- ticket has the dishes it is about.
create table public.kitchen_ticket_items (
  restaurant_id uuid not null references public.restaurants (id),
  ticket_id uuid not null,
  order_item_id uuid not null,
  quantity int not null check (quantity between 1 and 20),
  -- On an order's ticket: the first copy that had this dish (attempts then); null while none has. On a
  -- moved one: the last copy of the order's ticket before the guests moved.
  at_copy int check (at_copy > 0),
  primary key (ticket_id, order_item_id),
  foreign key (restaurant_id, ticket_id)
    references public.kitchen_tickets (restaurant_id, id) on delete cascade
);
create index kitchen_ticket_items_dish_idx
  on public.kitchen_ticket_items (restaurant_id, order_item_id);

-- Each restaurant's last ticket number. Locking this row is also what makes tickets one change at a
-- time (private.lock_ticket_counter).
create table public.kitchen_ticket_counters (
  restaurant_id uuid primary key references public.restaurants (id),
  ticket_date date not null,
  last_number int not null default 0 check (last_number >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger set_updated_at before update on public.kitchen_stations
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.kitchen_tickets
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.kitchen_ticket_counters
  for each row execute function private.set_updated_at();

alter table public.kitchen_stations enable row level security;
alter table public.kitchen_tickets enable row level security;
alter table public.kitchen_ticket_items enable row level security;
alter table public.kitchen_ticket_counters enable row level security;
revoke insert, update, delete
  on public.kitchen_stations, public.kitchen_tickets, public.kitchen_ticket_items from authenticated;
-- The counters are nobody's to read.
revoke select, insert, update, delete on public.kitchen_ticket_counters from authenticated;
create policy "members read kitchen stations" on public.kitchen_stations
  for select to authenticated
  using (restaurant_id in (select private.my_restaurant_ids()));
create policy "members read kitchen tickets" on public.kitchen_tickets
  for select to authenticated
  using (restaurant_id in (select private.my_restaurant_ids()));
create policy "members read kitchen ticket items" on public.kitchen_ticket_items
  for select to authenticated
  using (restaurant_id in (select private.my_restaurant_ids()));

-- Only the printer page listens to it (spec §12).
alter publication supabase_realtime add table public.kitchen_tickets;

-- ─── Making tickets ─────────────────────────────────────────────────────────
-- Turned on, and in the plan. One read while they are off.
create function private.kitchen_tickets_on(p_restaurant_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case when r.kitchen_tickets_enabled then private.has_feature(r.id, 'kot_printing') else false end
  from public.restaurants r
  where r.id = p_restaurant_id;
$$;

-- The station of the categories without one.
create function private.first_station(p_restaurant_id uuid)
returns uuid
language sql
stable
set search_path = ''
as $$
  select s.id
  from public.kitchen_stations s
  where s.restaurant_id = p_restaurant_id
  order by s.sort_order, s.created_at, s.id
  limit 1;
$$;

-- Whoever makes or changes a restaurant's tickets holds its counter first and reads the order only
-- then. So of an approval and a guest's cancel at the same moment, the second one always sees what
-- the first one did. A transaction takes the counter after all its other locks, and waits for no
-- order, dish or table while holding it, so this can't end in a deadlock.
create function private.lock_ticket_counter(p_restaurant_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.kitchen_ticket_counters c where c.restaurant_id = p_restaurant_id for update;
  if not found then
    insert into public.kitchen_ticket_counters (restaurant_id, ticket_date)
    select r.id, private.business_date(now(), r.timezone, r.business_day_start_hour)
    from public.restaurants r
    where r.id = p_restaurant_id
    on conflict (restaurant_id) do nothing;
    perform 1 from public.kitchen_ticket_counters c where c.restaurant_id = p_restaurant_id for update;
  end if;
end;
$$;

-- Tickets are locked after the counter, and in the order of their ids. A device that asks for the next
-- one passes over those locked at that moment (staff_next_kitchen_ticket), so whoever locks some also
-- writes them, or makes a new one: that tells the device to look again.
create function private.lock_tickets(p_restaurant_id uuid, p_ids uuid[])
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform 1
  from public.kitchen_tickets t
  where t.restaurant_id = p_restaurant_id and t.id = any (p_ids)
  order by t.id
  for update;
end;
$$;

-- A ticket's dishes as they are now, with the rules that everything below goes by:
--   wanted     how many the guests are to get: the dish's quantity, or 0 once it was cancelled or
--              removed. Also 0 if it wasn't served and its takeaway order was called off: that is when
--              the bill is void and the order wasn't opened again, nor handed over.
--   to_make    wanted, and neither ready nor served yet
--   awaited    wanted, and not served yet
--   cancelled  how many were taken off by cancelled tickets; pending: by those not printed yet
--   too_many   how many the ticket says beyond what is wanted; 0 for a dish that was served
create function private.ticket_dishes(p_ticket public.kitchen_tickets)
returns table (
  order_item_id uuid,
  quantity int,
  at_copy int,
  wanted int,
  to_make boolean,
  awaited boolean,
  cancelled int,
  pending int,
  too_many int
)
language plpgsql
stable
set search_path = ''
as $$
begin
  return query
  select
    l.order_item_id, l.quantity, l.at_copy, w.wanted,
    w.wanted > 0 and oi.status in ('placed', 'preparing'),
    w.wanted > 0 and oi.served_at is null,
    c.cancelled, c.pending,
    case when oi.served_at is null
      then l.quantity - w.wanted - case when l.at_copy is null then 0 else c.cancelled end
      else 0
    end
  from public.table_sessions s
  join public.kitchen_ticket_items l
    on l.restaurant_id = s.restaurant_id and l.ticket_id = p_ticket.id
  join public.order_items oi on oi.session_id = s.id and oi.id = l.order_item_id
  cross join lateral (
    select case
      when oi.status in ('cancelled', 'removed') then 0
      when s.order_type = 'takeaway' and oi.served_at is null and s.handed_over_at is null
        and not private.kitchen_open(s) then 0
      else oi.quantity
    end as wanted
  ) as w
  cross join lateral (
    select
      coalesce(sum(cl.quantity), 0)::int as cancelled,
      coalesce(sum(cl.quantity) filter (where t.status in ('waiting', 'printing')), 0)::int as pending
    from public.kitchen_ticket_items cl
    join public.kitchen_tickets t on t.restaurant_id = cl.restaurant_id and t.id = cl.ticket_id
    where cl.restaurant_id = l.restaurant_id and cl.order_item_id = l.order_item_id
      and t.kind = 'cancelled'
  ) as c
  where s.restaurant_id = p_ticket.restaurant_id and s.id = p_ticket.session_id;
end;
$$;

-- One ticket with the day's next number; the caller holds the counter. A number never goes back to an
-- earlier day, even if the hour the day starts at is changed meanwhile.
create function private.add_ticket(
  p_restaurant_id uuid,
  p_session_id uuid,
  p_order_id uuid,
  p_station_id uuid,
  p_kind text,
  p_dishes uuid[],
  p_quantities int[],
  p_copies int[] default null,
  p_moved_from text default null,
  p_moved_to text default null
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_today date;
  v_counter public.kitchen_ticket_counters;
  v_id uuid;
begin
  select private.business_date(now(), r.timezone, r.business_day_start_hour) into v_today
  from public.restaurants r
  where r.id = p_restaurant_id;
  update public.kitchen_ticket_counters c
  set ticket_date = greatest(c.ticket_date, v_today),
      last_number = case when v_today > c.ticket_date then 1 else c.last_number + 1 end
  where c.restaurant_id = p_restaurant_id
  returning * into v_counter;

  insert into public.kitchen_tickets (
    restaurant_id, session_id, order_id, station_id, station_name, kind, ticket_date, ticket_number,
    moved_from, moved_to
  )
  select p_restaurant_id, p_session_id, p_order_id, s.id, s.name, p_kind, v_counter.ticket_date,
         v_counter.last_number, p_moved_from, p_moved_to
  from public.kitchen_stations s
  where s.restaurant_id = p_restaurant_id and s.id = p_station_id
  returning id into v_id;
  insert into public.kitchen_ticket_items (restaurant_id, ticket_id, order_item_id, quantity, at_copy)
  select p_restaurant_id, v_id, d.order_item_id, d.quantity, d.at_copy
  from unnest(p_dishes, p_quantities, p_copies) as d(order_item_id, quantity, at_copy);
end;
$$;

-- An accepted order's tickets: one for each station with a dish to make. Only the first time.
create function private.add_order_tickets(p_restaurant_id uuid, p_session_id uuid, p_order_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_row record;
begin
  if exists (
    select 1 from public.kitchen_tickets t
    where t.restaurant_id = p_restaurant_id and t.session_id = p_session_id
      and t.order_id = p_order_id and t.kind = 'order'
  ) then
    return;
  end if;
  for v_row in
    select s.id as station_id, array_agg(oi.id) as dishes, array_agg(oi.quantity) as quantities
    from public.orders o
    join public.order_items oi
      on oi.restaurant_id = o.restaurant_id and oi.session_id = o.session_id and oi.order_id = o.id
    join public.menu_items mi on mi.restaurant_id = oi.restaurant_id and mi.id = oi.menu_item_id
    join public.menu_categories c on c.restaurant_id = mi.restaurant_id and c.id = mi.category_id
    join public.kitchen_stations s
      on s.restaurant_id = c.restaurant_id
      and s.id = coalesce(c.kitchen_station_id, private.first_station(p_restaurant_id))
    where o.restaurant_id = p_restaurant_id and o.id = p_order_id and o.status = 'accepted'
      and oi.status not in ('cancelled', 'removed')
      and c.prints_ticket
    group by s.id
    order by s.sort_order, s.created_at, s.id
  loop
    perform private.add_ticket(
      p_restaurant_id, p_session_id, p_order_id, v_row.station_id, 'order', v_row.dishes,
      v_row.quantities
    );
  end loop;
end;
$$;

-- After dishes were taken off, or a takeaway order was called off: takes back what its tickets say
-- beyond what is wanted now. A dish that is on no paper yet just leaves its ticket, and a ticket that
-- is empty before it was ever sent isn't printed. For the others each station gets one cancelled
-- ticket, however many dishes went: the first of them to come here does it for all, and finds nothing
-- left for the rest. p_since: only from tickets made after that.
-- p_set_back is a dish that was ready or served until a manager set it back. A first copy leaves those
-- out, so it may have to be made and be on no paper: then its ticket prints again.
create function private.settle_tickets(
  p_restaurant_id uuid,
  p_session_id uuid,
  p_since timestamptz default '-infinity',
  p_set_back uuid default null
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_ids uuid[] := array(
    select t.id
    from public.kitchen_tickets t
    where t.restaurant_id = p_restaurant_id and t.session_id = p_session_id and t.kind = 'order'
      and t.created_at > p_since
      and exists (
        select 1 from private.ticket_dishes(t) as d
        where d.too_many > 0 or (d.order_item_id = p_set_back and d.at_copy is null)
      )
  );
  v_tickets uuid[];
  v_dishes uuid[];
  v_quantities int[];
  v_on_paper boolean[];
  v_row record;
begin
  if v_ids = '{}' then
    return;
  end if;
  -- Locked before asking what is on paper, so no device takes one in between.
  perform private.lock_tickets(p_restaurant_id, v_ids);
  select
    array_agg(t.id), array_agg(d.order_item_id), array_agg(d.too_many),
    array_agg(d.at_copy is not null)
  into v_tickets, v_dishes, v_quantities, v_on_paper
  from public.kitchen_tickets t
  cross join lateral private.ticket_dishes(t) as d
  where t.restaurant_id = p_restaurant_id and t.id = any (v_ids) and d.too_many > 0;

  for v_row in
    select
      s.id as station_id,
      case when count(distinct t.order_id) = 1 then (array_agg(t.order_id))[1] end as order_id,
      array_agg(x.order_item_id) as dishes,
      array_agg(x.quantity) as quantities
    from unnest(v_tickets, v_dishes, v_quantities, v_on_paper)
      as x(ticket_id, order_item_id, quantity, on_paper)
    join public.kitchen_tickets t on t.restaurant_id = p_restaurant_id and t.id = x.ticket_id
    join public.kitchen_stations s
      on s.restaurant_id = t.restaurant_id
      and s.id = coalesce(t.station_id, private.first_station(p_restaurant_id))
    where x.on_paper
    group by s.id
    order by s.sort_order, s.created_at, s.id
  loop
    perform private.add_ticket(
      p_restaurant_id, p_session_id, v_row.order_id, v_row.station_id, 'cancelled', v_row.dishes,
      v_row.quantities
    );
  end loop;

  delete from public.kitchen_ticket_items l
  using unnest(v_tickets, v_dishes, v_quantities, v_on_paper)
    as x(ticket_id, order_item_id, quantity, on_paper)
  where not x.on_paper
    and l.ticket_id = x.ticket_id and l.order_item_id = x.order_item_id and l.quantity = x.quantity;
  update public.kitchen_ticket_items l
  set quantity = l.quantity - x.quantity
  from unnest(v_tickets, v_dishes, v_quantities, v_on_paper)
    as x(ticket_id, order_item_id, quantity, on_paper)
  where not x.on_paper
    and l.ticket_id = x.ticket_id and l.order_item_id = x.order_item_id and l.quantity > x.quantity;
  update public.kitchen_tickets t
  set status = case
    when t.status = 'waiting' and t.attempts = 0
      and not exists (select 1 from public.kitchen_ticket_items l where l.ticket_id = t.id)
      then 'skipped'
    else t.status
  end
  where t.restaurant_id = p_restaurant_id and t.id = any (v_ids);

  -- Also if a device is printing it right now: it isn't that device's any more.
  update public.kitchen_tickets t
  set status = 'waiting', queued_at = now(), device = null, lease_until = null
  where t.restaurant_id = p_restaurant_id and t.id = any (v_ids)
    and t.status in ('printed', 'printing')
    and exists (
      select 1 from private.ticket_dishes(t) as d
      where d.order_item_id = p_set_back and d.at_copy is null and d.to_make
    );
end;
$$;

-- The table that the kitchen knows for an order's ticket: the one on its last copy, until it is told of
-- a table change. So it is where the last change since that copy went, of those that were sent; if none
-- was, the table that the first one started from; and without any change since, p_otherwise.
create function private.known_table(p_ticket public.kitchen_tickets, p_otherwise text)
returns text
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (array_agg(m.moved_to order by m.ticket_date desc, m.ticket_number desc)
      filter (where m.attempts > 0))[1],
    (array_agg(m.moved_from order by m.ticket_date, m.ticket_number))[1],
    p_otherwise
  )
  from public.kitchen_ticket_items l
  join public.kitchen_ticket_items ml
    on ml.restaurant_id = l.restaurant_id and ml.order_item_id = l.order_item_id
  join public.kitchen_tickets m on m.restaurant_id = ml.restaurant_id and m.id = ml.ticket_id
  where l.restaurant_id = p_ticket.restaurant_id and l.ticket_id = p_ticket.id
    and m.kind = 'moved' and ml.at_copy = p_ticket.attempts;
$$;

-- After guests moved to another table: a ticket for each station that has dishes not served yet on
-- paper, from the table it knows to the new one. Those not sent yet print the new table by themselves.
-- An earlier change that wasn't sent yet goes, as the new ticket says it all. And when the guests are
-- back at the table the kitchen knows, there is nothing to say; but only if its last copy printed for
-- sure, and nobody told the kitchen another one since.
create function private.add_moved_tickets(
  p_restaurant_id uuid,
  p_session_id uuid,
  p_from text,
  p_to text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_ids uuid[] := array(
    select t.id
    from public.kitchen_tickets t
    where t.restaurant_id = p_restaurant_id and t.session_id = p_session_id and (
      (t.kind = 'moved' and t.status = 'waiting' and t.attempts = 0)
      or (t.kind = 'order' and exists (select 1 from private.ticket_dishes(t) as d where d.awaited))
    )
  );
  v_row record;
begin
  if v_ids = '{}' then
    return;
  end if;
  -- A device may be printing one right now, with the old table.
  perform private.lock_tickets(p_restaurant_id, v_ids);

  for v_row in
    select
      q.station_id, q.moved_from, array_agg(q.order_item_id) as dishes,
      array_agg(q.wanted) as quantities, array_agg(q.attempts) as copies
    from (
      select
        s.id as station_id, s.sort_order, s.created_at, d.order_item_id, d.wanted, t.attempts,
        coalesce(
          nullif(private.known_table(t, p_from), p_to),
          case when t.status <> 'printed' then p_from end
        ) as moved_from
      from public.kitchen_tickets t
      cross join lateral private.ticket_dishes(t) as d
      join public.kitchen_stations s
        on s.restaurant_id = t.restaurant_id
        and s.id = coalesce(t.station_id, private.first_station(p_restaurant_id))
      where t.restaurant_id = p_restaurant_id and t.id = any (v_ids) and t.kind = 'order'
        and d.awaited and d.at_copy is not null
    ) as q
    where q.moved_from is not null
    group by q.station_id, q.sort_order, q.created_at, q.moved_from
    order by q.sort_order, q.created_at, q.station_id, q.moved_from
  loop
    perform private.add_ticket(
      p_restaurant_id, p_session_id, null, v_row.station_id, 'moved', v_row.dishes,
      v_row.quantities, v_row.copies, v_row.moved_from, p_to
    );
  end loop;
  update public.kitchen_tickets t
  set status = case when t.kind = 'moved' and t.attempts = 0 then 'skipped' else t.status end
  where t.restaurant_id = p_restaurant_id and t.id = any (v_ids);
end;
$$;

-- The one trigger function of all four tables; the triggers are in the files after this one. It runs as
-- the transaction commits, as its owner: a deferred trigger would otherwise run with the rights of
-- whoever placed the order. Nothing in here may stop or undo what that person did, so every failure is
-- caught, a cancelled query included, and no lock is waited for longer than 3 seconds, once for
-- everything they changed. The failure is logged at LOG level: production's log leaves out warnings.
create function private.make_tickets()
returns trigger
language plpgsql
security definer
set search_path = ''
set lock_timeout = '3s'
as $$
begin
  if not (
    select r.kitchen_tickets_enabled from public.restaurants r where r.id = new.restaurant_id
  ) or current_setting('kitchen_tickets.gave_up', true) = 'yes' then
    return null;
  end if;
  begin
    perform private.lock_ticket_counter(new.restaurant_id);
    -- Asked again: they may have been turned off while this waited.
    if private.kitchen_tickets_on(new.restaurant_id) then
      case tg_table_name
        when 'orders' then
          perform private.add_order_tickets(new.restaurant_id, new.session_id, new.id);
        when 'order_items' then
          perform private.settle_tickets(
            new.restaurant_id, new.session_id,
            p_set_back => case when new.status in ('placed', 'preparing')
              and old.status in ('ready', 'served') then new.id end
          );
        when 'bills' then
          -- Not for an old order that nobody had marked handed over: its food is long gone.
          perform private.settle_tickets(
            new.restaurant_id, new.session_id, now() - interval '3 hours'
          );
        else
          perform private.add_moved_tickets(
            new.restaurant_id, new.id, old.table_label_snapshot, new.table_label_snapshot
          );
      end case;
    end if;
  exception when query_canceled or others then
    raise log 'no kitchen ticket for % %: % %', tg_table_name, new.id, sqlstate, sqlerrm;
    if sqlstate in ('55P03', '57014') then
      -- Out of time: the other dishes of this change don't wait as well.
      perform set_config('kitchen_tickets.gave_up', 'yes', true);
    end if;
  end;
  return null;
end;
$$;

-- ─── Reading tickets ────────────────────────────────────────────────────────
-- Is there a reason to print it now? This is asked each time and never written down: a tap on Ready can
-- be undone, and then the ticket is back. A cancelled one always has a reason. An order's has one while
-- a dish on it is to be made. A moved one has one while the guests are at the table it names and wait
-- for a dish that the kitchen has under the old one: once they move on, the next ticket says it all.
-- p_asked, or queued again later: a person wants another copy, made or not, as long as a dish is left.
create function private.ticket_needed(
  p_ticket public.kitchen_tickets,
  p_asked boolean default null
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from private.ticket_dishes(p_ticket) as d
    cross join (
      select coalesce(p_asked, p_ticket.queued_at > p_ticket.created_at) as asked
    ) as q
    where case p_ticket.kind
      when 'cancelled' then true
      when 'order' then d.to_make or (d.wanted > 0 and q.asked and p_ticket.attempts > 0)
      else p_ticket.moved_to = (
          select s.table_label_snapshot
          from public.table_sessions s
          where s.restaurant_id = p_ticket.restaurant_id and s.id = p_ticket.session_id
        )
        and case when q.asked then d.wanted > 0 else d.awaited and exists (
          select 1
          from public.kitchen_ticket_items l
          join public.kitchen_tickets t on t.restaurant_id = l.restaurant_id and t.id = l.ticket_id
          where l.restaurant_id = p_ticket.restaurant_id and l.order_item_id = d.order_item_id
            and t.kind = 'order' and t.attempts = d.at_copy
        ) end
    end
  );
$$;

-- One ticket, for the printer and the screens.
create function private.ticket_json(p_ticket public.kitchen_tickets)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_ticket.id,
    'number', p_ticket.ticket_number,
    'kind', p_ticket.kind,
    'status', p_ticket.status,
    'station_id', p_ticket.station_id,
    'station', coalesce(k.name, p_ticket.station_name),
    -- Where the guests sit now; on a moved ticket, where they went then.
    'table', coalesce(p_ticket.moved_to, s.table_label_snapshot),
    'token_number', s.token_number,
    'round_number', o.round_number,
    'moved_from', p_ticket.moved_from,
    -- The order tickets that a cancelled or moved one is about.
    'for_numbers', coalesce((
      select jsonb_agg(f.ticket_number order by f.ticket_date, f.ticket_number)
      from public.kitchen_tickets f
      where p_ticket.kind <> 'order'
        and f.restaurant_id = p_ticket.restaurant_id and f.session_id = p_ticket.session_id
        and f.kind = 'order'
        and exists (
          select 1
          from public.kitchen_ticket_items l
          join public.kitchen_ticket_items fl
            on fl.ticket_id = f.id and fl.order_item_id = l.order_item_id
          where l.ticket_id = p_ticket.id
        )
    ), '[]'::jsonb),
    'note', case when p_ticket.kind = 'order' then o.customer_note end,
    'lines', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          -- On an order's ticket, with what a cancelled one that isn't printed yet takes off: it comes
          -- out after this one, and the kitchen would take that off twice.
          'quantity', case p_ticket.kind when 'cancelled' then d.quantity else d.wanted + d.pending end,
          'name', oi.item_name_snapshot,
          'variant', oi.variant_name_snapshot,
          'addons', private.addon_names(oi.addons_snapshot),
          'note', oi.note
        )
        -- As on the board.
        order by r.round_number, oi.created_at, oi.item_name_snapshot, oi.id
      )
      from private.ticket_dishes(p_ticket) as d
      join public.order_items oi on oi.restaurant_id = p_ticket.restaurant_id and oi.id = d.order_item_id
      join public.orders r on r.restaurant_id = oi.restaurant_id and r.id = oi.order_id
      where case p_ticket.kind
        when 'cancelled' then true
        when 'order' then d.wanted > 0 and case
          -- The first copy leaves out what is ready or served by now: nobody has to make it.
          when p_ticket.attempts = 0 then d.to_make
          -- What is on the last copy (private.put_on_paper).
          when p_ticket.status in ('printing', 'printed') then d.at_copy is not null
          -- A reprint stands in for paper that may be lost, so it has everything.
          else true
        end
        else false
      end
    ), '[]'::jsonb),
    -- Sent to a printer before this time.
    'again', p_ticket.attempts
      > case when p_ticket.status in ('printing', 'printed') then 1 else 0 end,
    -- A device would take it by itself now (staff_next_kitchen_ticket).
    'claimable', p_ticket.queued_at > now() - interval '15 minutes' and (
      p_ticket.status = 'waiting'
      or (p_ticket.status = 'printing' and p_ticket.lease_until <= now())
    ),
    'created_at', p_ticket.created_at,
    'printed_at', p_ticket.printed_at
  )
  from public.table_sessions s
  left join public.orders o on o.restaurant_id = s.restaurant_id and o.id = p_ticket.order_id
  left join public.kitchen_stations k
    on k.restaurant_id = s.restaurant_id and k.id = p_ticket.station_id
  where s.restaurant_id = p_ticket.restaurant_id and s.id = p_ticket.session_id;
$$;

-- The tickets not on paper yet that are still needed, oldest first: queued in the last 3 hours, and
-- at least p_age ago.
create function private.waiting_tickets(
  p_restaurant_id uuid,
  p_station_ids uuid[],
  p_age interval,
  p_limit int
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(
    jsonb_agg(private.ticket_json(q.ticket) order by q.queued_at, q.ticket_date, q.ticket_number),
    '[]'::jsonb
  )
  from (
    select t as ticket, t.queued_at, t.ticket_date, t.ticket_number
    from public.kitchen_tickets t
    where t.restaurant_id = p_restaurant_id
      and t.status in ('waiting', 'printing')
      and t.queued_at > now() - interval '3 hours'
      and (p_age is null or t.queued_at <= now() - p_age)
      and (p_station_ids is null or t.station_id = any (p_station_ids))
      and private.ticket_needed(t)
    order by t.queued_at, t.ticket_date, t.ticket_number
    limit p_limit
  ) as q;
$$;

-- ─── The printer page ───────────────────────────────────────────────────────
-- Any staff login can use these, also while the restaurant is read-only, like the board. Without
-- p_station_ids: every station, and tickets of a station that is gone.
create function public.staff_get_kitchen_tickets(p_station_ids uuid[] default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_restaurant public.restaurants;
  v_on boolean;
begin
  perform private.refuse_in_support_session(v_ctx);
  select * into v_restaurant from public.restaurants r where r.id = v_ctx.restaurant_id;
  v_on := private.kitchen_tickets_on(v_restaurant.id);
  return jsonb_build_object(
    'enabled', v_on,
    'now', now(),
    'timezone', v_restaurant.timezone,
    'paper_width', v_restaurant.paper_width,
    'stations', case when v_on then coalesce((
      select jsonb_agg(
        jsonb_build_object('id', s.id, 'name', s.name) order by s.sort_order, s.created_at, s.id
      )
      from public.kitchen_stations s
      where s.restaurant_id = v_restaurant.id
    ), '[]'::jsonb) else '[]'::jsonb end,
    'waiting', case when v_on
      then private.waiting_tickets(v_restaurant.id, p_station_ids, null, 50)
      else '[]'::jsonb
    end,
    'printed', case when v_on then coalesce((
      select jsonb_agg(private.ticket_json(q.ticket) order by q.printed_at desc, q.ticket_number desc)
      from (
        select t as ticket, t.printed_at, t.ticket_number
        from public.kitchen_tickets t
        where t.restaurant_id = v_restaurant.id and t.status = 'printed'
          and t.printed_at > now() - interval '12 hours'
          and (p_station_ids is null or t.station_id = any (p_station_ids))
        order by t.printed_at desc, t.ticket_number desc
        limit 20
      ) as q
    ), '[]'::jsonb) else '[]'::jsonb end
  );
end;
$$;

-- Notes what the kitchen knows of an order's ticket from now on, as a copy is sent or someone told it:
-- a dish taken off after this gets a cancelled ticket. p_all: also the dishes that are ready or served.
-- The quantities are those of now, in case one was taken off while tickets were turned off.
create function private.put_on_paper(p_ticket public.kitchen_tickets, p_all boolean)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.kitchen_ticket_items l
  set at_copy = coalesce(l.at_copy, p_ticket.attempts), quantity = d.wanted + d.cancelled
  from private.ticket_dishes(p_ticket) as d
  where p_ticket.kind = 'order'
    and l.ticket_id = p_ticket.id and l.order_item_id = d.order_item_id
    and case when p_all then d.wanted > 0 else d.to_make end;
end;
$$;

-- Gives this device the next ticket to print, for 2 minutes, passing over those nobody needs now. Only
-- what was queued in the last 15 minutes: older ones wait for a person. A device prints one at a time.
-- If it has one and asks again, the answer that gave it got lost, and the same copy comes again: one that
-- was cut off while it printed says so first (staff_finish_kitchen_ticket, 'unsure'). With p_ticket_id
-- ("Print here"): that ticket, however old, unless another device is printing it or it is done. There
-- nobody says what became of the first copy, so asking again makes it a reprint.
create function public.staff_next_kitchen_ticket(
  p_device text,
  p_station_ids uuid[] default null,
  p_ticket_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_ticket public.kitchen_tickets;
  v_passed uuid[] := '{}';
  v_json jsonb;
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_device is null or p_device !~ '^[A-Za-z0-9_-]{8,64}$' then
    perform private.fail('INVALID_INPUT', 'device');
  end if;
  if not private.kitchen_tickets_on(v_ctx.restaurant_id) then
    return jsonb_build_object('enabled', false, 'ticket', null);
  end if;
  if p_ticket_id is not null and not exists (
    select 1 from public.kitchen_tickets t
    where t.restaurant_id = v_ctx.restaurant_id and t.id = p_ticket_id
  ) then
    perform private.fail('NOT_FOUND');
  end if;

  loop
    if p_ticket_id is null then
      select * into v_ticket
      from public.kitchen_tickets t
      where t.restaurant_id = v_ctx.restaurant_id
        and t.status in ('waiting', 'printing')
        and t.queued_at > now() - interval '15 minutes'
        and (t.status = 'waiting' or t.lease_until <= now() or t.device = p_device)
        and (p_station_ids is null or t.station_id = any (p_station_ids))
        and t.id <> all (v_passed)
        and private.ticket_needed(t)
      -- The one it has already comes first.
      order by coalesce(t.lease_until > now(), false) desc, t.queued_at, t.ticket_date, t.ticket_number
      limit 1
      for update skip locked;
    else
      select * into v_ticket
      from public.kitchen_tickets t
      where t.restaurant_id = v_ctx.restaurant_id and t.id = p_ticket_id
        and t.status in ('waiting', 'printing')
        and (t.status = 'waiting' or t.lease_until <= now() or t.device = p_device)
        and t.id <> all (v_passed)
      for update;
    end if;
    if not found then
      return jsonb_build_object('enabled', true, 'ticket', null);
    end if;
    -- Asked again now that it is locked: a dish may have been cancelled just before.
    exit when private.ticket_needed(v_ticket);
    v_passed := v_passed || v_ticket.id;
  end loop;

  update public.kitchen_tickets t
  set status = 'printing', device = p_device, lease_until = now() + interval '2 minutes',
      attempts = t.attempts + case when p_ticket_id is null and t.lease_until > now() then 0 else 1 end
  where t.id = v_ticket.id
  returning * into v_ticket;
  perform private.put_on_paper(v_ticket, v_ticket.attempts > 1);
  v_json := private.ticket_json(v_ticket);
  -- The same copy again has the table the kitchen knows by now: a change it hasn't heard of comes next.
  if v_ticket.kind = 'order' then
    v_json := jsonb_set(
      v_json, '{table}', to_jsonb(private.known_table(v_ticket, v_json ->> 'table'))
    );
  end if;
  return jsonb_build_object('enabled', true, 'ticket', v_json);
end;
$$;

-- What became of it: 'printed'; 'unsure' (something was sent, then it failed: it waits again and will
-- say REPRINT); or 'not_sent' (nothing left the device: it waits again as if it had never been taken).
-- Only from the device that has it; said twice, or after another device took it, nothing changes.
create function public.staff_finish_kitchen_ticket(p_ticket_id uuid, p_device text, p_result text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_ticket public.kitchen_tickets;
  v_dishes uuid[];
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_device is null or p_device !~ '^[A-Za-z0-9_-]{8,64}$' then
    perform private.fail('INVALID_INPUT', 'device');
  end if;
  if p_result is null or p_result not in ('printed', 'unsure', 'not_sent') then
    perform private.fail('INVALID_INPUT', 'result');
  end if;
  if p_result = 'not_sent' then
    -- What follows below changes other tickets of the session: the counter first, then all of them.
    perform private.lock_ticket_counter(v_ctx.restaurant_id);
    perform private.lock_tickets(v_ctx.restaurant_id, array(
      select t.id
      from public.kitchen_tickets x
      join public.kitchen_tickets t on t.restaurant_id = x.restaurant_id and t.session_id = x.session_id
      where x.restaurant_id = v_ctx.restaurant_id and x.id = p_ticket_id
    ));
  end if;
  select * into v_ticket
  from public.kitchen_tickets t
  where t.restaurant_id = v_ctx.restaurant_id and t.id = p_ticket_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_ticket.status <> 'printing' or v_ticket.device <> p_device then
    return jsonb_build_object('changed', false, 'status', v_ticket.status);
  end if;

  update public.kitchen_tickets t
  set status = case when p_result = 'printed' then 'printed' else 'waiting' end,
      attempts = t.attempts - case when p_result = 'not_sent' then 1 else 0 end,
      device = case when p_result = 'printed' then t.device end,
      lease_until = null,
      printed_at = case when p_result = 'printed' then now() else t.printed_at end
  where t.id = v_ticket.id
  returning * into v_ticket;

  -- There is no such copy, so what happened while the device had it needs no ticket. The dishes that
  -- were on no copy before leave the cancelled and moved ones made meanwhile, and those taken off leave
  -- this one too. For the others a table change came after the copy before.
  if p_result = 'not_sent' and v_ticket.kind = 'order' then
    v_dishes := array(
      select l.order_item_id from public.kitchen_ticket_items l
      where l.ticket_id = v_ticket.id and l.at_copy > v_ticket.attempts
    );
    delete from public.kitchen_ticket_items l
    using public.kitchen_tickets c
    where c.restaurant_id = v_ticket.restaurant_id and c.session_id = v_ticket.session_id
      and c.kind <> 'order' and c.status = 'waiting' and c.attempts = 0
      and l.ticket_id = c.id and l.order_item_id = any (v_dishes);
    update public.kitchen_ticket_items l
    set at_copy = nullif(v_ticket.attempts, 0)
    from public.kitchen_tickets m
    where m.restaurant_id = v_ticket.restaurant_id and m.session_id = v_ticket.session_id
      and m.kind = 'moved' and l.ticket_id = m.id and l.at_copy > v_ticket.attempts
      and l.order_item_id in (
        select o.order_item_id from public.kitchen_ticket_items o where o.ticket_id = v_ticket.id
      );
    update public.kitchen_ticket_items l
    set at_copy = null
    where l.ticket_id = v_ticket.id and l.order_item_id = any (v_dishes);
    perform private.settle_tickets(v_ticket.restaurant_id, v_ticket.session_id);
    select * into v_ticket from public.kitchen_tickets t where t.id = v_ticket.id;
  end if;
  return jsonb_build_object('changed', true, 'status', v_ticket.status);
end;
$$;

-- 'print' queues tickets again ("Print again", "Print all"), those of the last 24 hours with a dish
-- left on them. 'skip' drops waiting ones because the kitchen knows ("Clear", "Kitchen knows"): as good
-- as a copy, so what changes after that still gets a ticket. One that a device is printing right now
-- stays as it is. Returns how many changed.
create function public.staff_set_kitchen_tickets(p_ticket_ids uuid[], p_action text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_ticket public.kitchen_tickets;
  v_changed int := 0;
begin
  perform private.refuse_in_support_session(v_ctx);
  if coalesce(cardinality(p_ticket_ids), 0) not between 1 and 50 then
    perform private.fail('INVALID_INPUT', 'ticket_ids');
  end if;
  if p_action is null or p_action not in ('print', 'skip') then
    perform private.fail('INVALID_INPUT', 'action');
  end if;
  if not private.kitchen_tickets_on(v_ctx.restaurant_id) then
    return 0;
  end if;
  perform private.lock_tickets(v_ctx.restaurant_id, p_ticket_ids);

  if p_action = 'print' then
    update public.kitchen_tickets t
    set status = 'waiting', queued_at = now(), device = null, lease_until = null
    where t.restaurant_id = v_ctx.restaurant_id and t.id = any (p_ticket_ids)
      and t.created_at > now() - interval '24 hours'
      and (t.status <> 'printing' or t.lease_until <= now())
      and private.ticket_needed(t, true);
    get diagnostics v_changed = row_count;
  else
    for v_ticket in
      update public.kitchen_tickets t
      set status = 'skipped', attempts = greatest(t.attempts, 1), lease_until = null
      where t.restaurant_id = v_ctx.restaurant_id and t.id = any (p_ticket_ids)
        and (t.status = 'waiting' or (t.status = 'printing' and t.lease_until <= now()))
      returning *
    loop
      perform private.put_on_paper(v_ticket, true);
      v_changed := v_changed + 1;
    end loop;
  end if;
  return v_changed;
end;
$$;

-- ─── Settings ───────────────────────────────────────────────────────────────
-- Saves the whole tab. p_stations is every station in order, [{ key, id or null, name }]; those left
-- out are removed, and their waiting tickets go to the first one. p_categories is [{ id, station_key
-- or null, prints }], where null is the first station; categories left out stay as they are. Turning
-- tickets on needs the plan feature; later saves, and turning them off, don't. Off, the waiting tickets
-- stay as they are and nobody sees or takes them; on again, their age decides.
create function public.admin_save_kitchen_tickets(
  p_enabled boolean,
  p_stations jsonb,
  p_categories jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_row jsonb;
  v_name text;
  v_keys text[] := '{}';
  v_names text[] := '{}';
  v_known uuid[] := '{}';
  v_ids uuid[] := '{}';
  v_category_ids uuid[] := '{}';
  v_category_stations uuid[] := '{}';
  v_category_prints boolean[] := '{}';
  v_was_on boolean;
  v_orphans uuid[];
  v_before jsonb;
  v_after jsonb;
  v_categories jsonb;
  v_changed int;
begin
  perform private.assert_full_access(v_ctx.restaurant_id);
  if p_enabled is null then
    perform private.fail('INVALID_INPUT', 'enabled');
  end if;
  if jsonb_typeof(p_stations) is distinct from 'array'
    or jsonb_array_length(p_stations) not between 1 and 10
  then
    perform private.fail('INVALID_INPUT', 'stations');
  end if;
  if jsonb_typeof(p_categories) is distinct from 'array'
    or jsonb_array_length(p_categories) > 1000
  then
    perform private.fail('INVALID_INPUT', 'categories');
  end if;

  for v_row in select value from jsonb_array_elements(p_stations) loop
    perform private.assert_keys(v_row, array['key', 'id', 'name']);
    if coalesce(length(private.json_text(v_row, 'key')), 0) not between 1 and 64
      or v_row ->> 'key' = any (v_keys)
    then
      perform private.fail('INVALID_INPUT', 'key');
    end if;
    v_name := private.tidy_text(private.json_text(v_row, 'name'));
    if v_name is null or length(v_name) > 30 then
      perform private.fail('INVALID_INPUT', 'name');
    end if;
    if lower(v_name) = any (select lower(n) from unnest(v_names) as n) then
      perform private.fail('STATION_NAME_TAKEN', v_name);
    end if;
    if coalesce(jsonb_typeof(v_row -> 'id'), 'null') = 'null' then
      v_ids := v_ids || gen_random_uuid();
    else
      if private.json_uuid(v_row, 'id') = any (v_ids) then
        perform private.fail('INVALID_INPUT', 'id');
      end if;
      v_ids := v_ids || private.json_uuid(v_row, 'id');
      v_known := v_known || private.json_uuid(v_row, 'id');
    end if;
    v_keys := v_keys || (v_row ->> 'key');
    v_names := v_names || v_name;
  end loop;
  for v_row in select value from jsonb_array_elements(p_categories) loop
    perform private.assert_keys(v_row, array['id', 'station_key', 'prints']);
    if private.json_uuid(v_row, 'id') = any (v_category_ids) then
      perform private.fail('INVALID_INPUT', 'categories');
    end if;
    if private.json_text(v_row, 'station_key') <> all (v_keys) then
      perform private.fail('INVALID_INPUT', 'station_key');
    end if;
    v_category_ids := v_category_ids || private.json_uuid(v_row, 'id');
    v_category_stations := array_append(
      v_category_stations, v_ids[array_position(v_keys, v_row ->> 'station_key')]
    );
    v_category_prints := v_category_prints || private.json_bool(v_row, 'prints');
  end loop;

  -- One save at a time; orders only need the restaurant's row to stay. The categories come before the
  -- counter: whoever edits the menu may hold one for a while, and no order should wait for that.
  select r.kitchen_tickets_enabled into v_was_on
  from public.restaurants r
  where r.id = v_ctx.restaurant_id
  for no key update;
  if p_enabled and not v_was_on
    and not private.has_feature(v_ctx.restaurant_id, 'kot_printing')
  then
    perform private.fail('FEATURE_NOT_IN_PLAN', 'kot_printing');
  end if;
  perform 1
  from public.menu_categories c
  where c.restaurant_id = v_ctx.restaurant_id
  order by c.id
  for no key update;
  perform private.lock_ticket_counter(v_ctx.restaurant_id);

  if exists (
    select 1 from unnest(v_known) as k(id)
    where not exists (
      select 1 from public.kitchen_stations s
      where s.restaurant_id = v_ctx.restaurant_id and s.id = k.id
    )
  ) then
    perform private.fail('NOT_FOUND', 'station');
  end if;
  if exists (
    select 1 from unnest(v_category_ids) as k(id)
    where not exists (
      select 1 from public.menu_categories c
      where c.restaurant_id = v_ctx.restaurant_id and c.id = k.id
    )
  ) then
    perform private.fail('NOT_FOUND', 'category');
  end if;
  select
    jsonb_build_object(
      'enabled', v_was_on,
      'stations', coalesce((
        select jsonb_agg(s.name order by s.sort_order, s.created_at, s.id)
        from public.kitchen_stations s
        where s.restaurant_id = v_ctx.restaurant_id
      ), '[]'::jsonb)
    ),
    coalesce((
      select jsonb_object_agg(c.id, jsonb_build_array(c.kitchen_station_id, c.prints_ticket))
      from public.menu_categories c
      where c.restaurant_id = v_ctx.restaurant_id
    ), '{}'::jsonb)
  into v_before, v_categories;

  -- Stations out first, then renamed in one statement, then new ones: a name can go from one to
  -- another. A station that goes changes every ticket it had, so those are locked before, in the usual
  -- order: someone may be asking for some of them again.
  v_orphans := array(
    select t.id
    from public.kitchen_tickets t
    where t.restaurant_id = v_ctx.restaurant_id and t.station_id <> all (v_ids)
  );
  perform private.lock_tickets(v_ctx.restaurant_id, v_orphans);
  delete from public.kitchen_stations s
  where s.restaurant_id = v_ctx.restaurant_id and s.id <> all (v_ids);
  update public.kitchen_stations s
  set name = n.name, sort_order = n.place
  from unnest(v_ids, v_names) with ordinality as n(id, name, place)
  where s.restaurant_id = v_ctx.restaurant_id and s.id = n.id
    and (s.name, s.sort_order) is distinct from (n.name, n.place::int);
  insert into public.kitchen_stations (id, restaurant_id, name, sort_order)
  select n.id, v_ctx.restaurant_id, n.name, n.place
  from unnest(v_ids, v_names) with ordinality as n(id, name, place)
  where n.id <> all (v_known);
  update public.kitchen_tickets t
  set station_id = v_ids[1], station_name = v_names[1]
  where t.restaurant_id = v_ctx.restaurant_id and t.id = any (v_orphans)
    and t.status in ('waiting', 'printing');

  update public.menu_categories c
  set kitchen_station_id = n.station_id, prints_ticket = n.prints
  from unnest(v_category_ids, v_category_stations, v_category_prints) as n(id, station_id, prints)
  where c.restaurant_id = v_ctx.restaurant_id and c.id = n.id
    and (c.kitchen_station_id, c.prints_ticket) is distinct from (n.station_id, n.prints);
  select count(*) into v_changed
  from public.menu_categories c
  where c.restaurant_id = v_ctx.restaurant_id
    and v_categories -> c.id::text
      is distinct from jsonb_build_array(c.kitchen_station_id, c.prints_ticket);
  if p_enabled <> v_was_on then
    update public.restaurants set kitchen_tickets_enabled = p_enabled where id = v_ctx.restaurant_id;
  end if;

  v_after := jsonb_build_object('enabled', p_enabled, 'stations', to_jsonb(v_names));
  if v_after <> v_before or v_changed > 0 then
    perform private.audit_as(
      v_ctx, 'kitchen_tickets.updated', 'restaurant', v_ctx.restaurant_id, v_before,
      v_after || jsonb_build_object('categories_changed', v_changed)
    );
  end if;
end;
$$;

-- ─── The board ──────────────────────────────────────────────────────────────
-- As in 20260928100000_service_requests, plus the tickets that should be on paper by now: queued more
-- than a minute ago and still needed. Null without kitchen tickets, for one read.
create or replace function public.staff_get_board()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
begin
  return private.board_json(v_ctx.restaurant_id, v_ctx.role, v_ctx.member_id)
    || jsonb_build_object(
      'requests', case when v_ctx.role = 'kitchen' then '[]'::jsonb else coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', r.id, 'table_id', r.dining_table_id, 'type', r.type, 'status', r.status,
            'created_at', r.created_at
          )
          order by r.created_at
        )
        from public.service_requests r
        where r.restaurant_id = v_ctx.restaurant_id and r.status <> 'resolved'
      ), '[]'::jsonb) end,
      'kitchen_tickets', case when private.kitchen_tickets_on(v_ctx.restaurant_id)
        then private.waiting_tickets(v_ctx.restaurant_id, null, interval '60 seconds', 30)
      end
    );
end;
$$;

-- ─── Plans, usage and the daily job ─────────────────────────────────────────
update public.plans
set features = features || jsonb_build_object('kot_printing', code in ('growth', 'pro'));

-- As in 20261025100000_team, plus the new feature.
create or replace function public.platform_update_plan(p_plan_id uuid, p_patch jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('settings.manage');
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_plan public.plans;
  v_updated public.plans;
  v_key text;
  v_before jsonb := '{}'::jsonb;
  v_after jsonb := '{}'::jsonb;
  v_known_features constant text[] := array[
    'kds', 'discounts', 'split_payments', 'upi_qr_on_bill', 'advanced_reports',
    'waiter_reports', 'csv_export', 'remove_branding', 'kot_printing'
  ];
begin
  perform private.assert_keys(v_patch, array[
    'name', 'price_monthly_paise', 'price_yearly_paise', 'max_tables', 'max_staff', 'features',
    'razorpay_plan_id_monthly', 'razorpay_plan_id_yearly', 'is_active', 'sort_order'
  ]);

  select * into v_plan from public.plans p where p.id = p_plan_id for update;
  if not found then
    perform private.fail('PLAN_NOT_FOUND');
  end if;
  v_updated := v_plan;

  if v_patch ? 'name' then
    v_updated.name := private.tidy_text(private.json_text(v_patch, 'name'));
    if v_updated.name is null or length(v_updated.name) > 40 then
      perform private.fail('INVALID_INPUT', 'name');
    end if;
  end if;
  if v_patch ? 'price_monthly_paise' then
    v_updated.price_monthly_paise := private.json_int(v_patch, 'price_monthly_paise');
    if v_updated.price_monthly_paise not between 0 and 100000000 then
      perform private.fail('INVALID_INPUT', 'price_monthly_paise');
    end if;
  end if;
  if v_patch ? 'price_yearly_paise' then
    v_updated.price_yearly_paise := private.json_int(v_patch, 'price_yearly_paise');
    if v_updated.price_yearly_paise not between 0 and 100000000 then
      perform private.fail('INVALID_INPUT', 'price_yearly_paise');
    end if;
  end if;
  foreach v_key in array array['max_tables', 'max_staff'] loop
    if v_patch ? v_key and jsonb_typeof(v_patch -> v_key) <> 'null' then
      if private.json_int(v_patch, v_key) not between 1 and 10000 then
        perform private.fail('INVALID_INPUT', v_key);
      end if;
    end if;
  end loop;
  if v_patch ? 'max_tables' then
    v_updated.max_tables := (v_patch ->> 'max_tables')::int;
  end if;
  if v_patch ? 'max_staff' then
    v_updated.max_staff := (v_patch ->> 'max_staff')::int;
  end if;
  if v_patch ? 'features' then
    if jsonb_typeof(v_patch -> 'features') <> 'object' then
      perform private.fail('INVALID_INPUT', 'features');
    end if;
    for v_key in select jsonb_object_keys(v_patch -> 'features') loop
      if not v_key = any (v_known_features)
        or jsonb_typeof(v_patch -> 'features' -> v_key) <> 'boolean'
      then
        perform private.fail('INVALID_INPUT', 'features');
      end if;
    end loop;
    v_updated.features := v_plan.features || (v_patch -> 'features');
  end if;
  foreach v_key in array array['razorpay_plan_id_monthly', 'razorpay_plan_id_yearly'] loop
    if v_patch ? v_key then
      if coalesce(nullif(btrim(private.json_text(v_patch, v_key)), ''), 'plan_x') !~ '^[A-Za-z0-9_]{1,60}$' then
        perform private.fail('INVALID_INPUT', v_key);
      end if;
    end if;
  end loop;
  if v_patch ? 'razorpay_plan_id_monthly' then
    v_updated.razorpay_plan_id_monthly := nullif(btrim(v_patch ->> 'razorpay_plan_id_monthly'), '');
  end if;
  if v_patch ? 'razorpay_plan_id_yearly' then
    v_updated.razorpay_plan_id_yearly := nullif(btrim(v_patch ->> 'razorpay_plan_id_yearly'), '');
  end if;
  if v_patch ? 'is_active' then
    v_updated.is_active := private.json_bool(v_patch, 'is_active');
  end if;
  if v_patch ? 'sort_order' then
    v_updated.sort_order := private.json_int(v_patch, 'sort_order');
    if v_updated.sort_order not between 0 and 1000 then
      perform private.fail('INVALID_INPUT', 'sort_order');
    end if;
  end if;

  -- A Razorpay plan's amount can't change (P8-10): a new price needs a new
  -- Razorpay plan, unless a different id comes with it.
  if v_updated.price_monthly_paise <> v_plan.price_monthly_paise
     and v_updated.razorpay_plan_id_monthly is not distinct from v_plan.razorpay_plan_id_monthly then
    v_updated.razorpay_plan_id_monthly := null;
  end if;
  if v_updated.price_yearly_paise <> v_plan.price_yearly_paise
     and v_updated.razorpay_plan_id_yearly is not distinct from v_plan.razorpay_plan_id_yearly then
    v_updated.razorpay_plan_id_yearly := null;
  end if;

  update public.plans p
    set name = v_updated.name,
        price_monthly_paise = v_updated.price_monthly_paise,
        price_yearly_paise = v_updated.price_yearly_paise,
        max_tables = v_updated.max_tables,
        max_staff = v_updated.max_staff,
        features = v_updated.features,
        razorpay_plan_id_monthly = v_updated.razorpay_plan_id_monthly,
        razorpay_plan_id_yearly = v_updated.razorpay_plan_id_yearly,
        is_active = v_updated.is_active,
        sort_order = v_updated.sort_order
    where p.id = p_plan_id
    returning * into v_updated;

  -- Audit only what changed.
  for v_key in
    select jsonb_object_keys(v_patch)
    union select unnest(array['razorpay_plan_id_monthly', 'razorpay_plan_id_yearly'])
  loop
    if (to_jsonb(v_plan) -> v_key) is distinct from (to_jsonb(v_updated) -> v_key) then
      v_before := v_before || jsonb_build_object(v_key, to_jsonb(v_plan) -> v_key);
      v_after := v_after || jsonb_build_object(v_key, to_jsonb(v_updated) -> v_key);
    end if;
  end loop;
  if v_after <> '{}'::jsonb then
    perform private.audit_platform(
      v_admin, null, 'plan.updated', 'plan', p_plan_id,
      v_before || jsonb_build_object('code', v_plan.code),
      v_after
    );
  end if;

  return to_jsonb(v_updated) - 'created_at' - 'updated_at';
end;
$$;

-- As in 20261223150000_takeaway, plus kitchen tickets: turned on now.
create or replace function private.restaurant_features(
  p_restaurant_id uuid,
  p_from date,
  p_to date,
  p_counts jsonb
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'kitchen_view', private.has_feature(x.id, 'kds') and exists (
      select 1 from public.restaurant_members m
      where m.restaurant_id = x.id and m.role = 'kitchen' and m.is_active
    ),
    'waiter_assignment', coalesce((p_counts ->> 'waiter_bills')::bigint, 0) > 0,
    'upi_qr_on_bill', x.show_upi_qr_on_bill and x.upi_vpa is not null
      and private.has_feature(x.id, 'upi_qr_on_bill'),
    'hindi_staff', exists (
      select 1 from public.restaurant_members m
      where m.restaurant_id = x.id and m.is_active and m.ui_lang = 'hi'
    ),
    'hindi_menu', coalesce((p_counts ->> 'hindi_orders')::bigint, 0) > 0,
    'addons', coalesce((p_counts ->> 'addon_orders')::bigint, 0) > 0,
    'service_requests', coalesce((p_counts ->> 'service_requests')::bigint, 0) > 0,
    'discounts', coalesce((p_counts ->> 'discount_paise')::bigint, 0) > 0,
    'split_payments', coalesce((p_counts ->> 'split_bills')::bigint, 0) > 0,
    'takeaway', coalesce((p_counts ->> 'takeaway_bills')::bigint, 0) > 0,
    'kitchen_tickets', private.kitchen_tickets_on(x.id),
    'menu_photo_import', exists (
      select 1
      from public.menu_imports i
      cross join private.business_day_bounds(p_from, p_to, x.timezone, x.business_day_start_hour) as b
      where i.restaurant_id = x.id
        and i.source = 'photo'
        and i.status = 'imported'
        and i.completed_at >= b.starts_at and i.completed_at < b.ends_at
        -- By the restaurant: not by the team (a support session or the wizard).
        and exists (
          select 1 from public.restaurant_members m
          where m.restaurant_id = x.id and m.user_id = i.created_by
        )
    )
  )
  from public.restaurants x
  where x.id = p_restaurant_id;
$$;

-- The nightly job: tickets go after 30 days, with their dishes. The orders they copied stay.
create function public.kitchen_tickets_cleanup()
returns integer
language sql
security definer
set search_path = ''
as $$
  with gone as (
    delete from public.kitchen_tickets t where t.created_at < now() - interval '30 days' returning 1
  )
  select count(*)::integer from gone;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- New functions only; the replaced ones keep theirs.
revoke execute on function
  private.kitchen_tickets_on(uuid),
  private.first_station(uuid),
  private.lock_ticket_counter(uuid),
  private.lock_tickets(uuid, uuid[]),
  private.ticket_dishes(public.kitchen_tickets),
  private.add_ticket(uuid, uuid, uuid, uuid, text, uuid[], int[], int[], text, text),
  private.add_order_tickets(uuid, uuid, uuid),
  private.settle_tickets(uuid, uuid, timestamptz, uuid),
  private.known_table(public.kitchen_tickets, text),
  private.add_moved_tickets(uuid, uuid, text, text),
  private.make_tickets(),
  private.ticket_needed(public.kitchen_tickets, boolean),
  private.ticket_json(public.kitchen_tickets),
  private.waiting_tickets(uuid, uuid[], interval, int),
  private.put_on_paper(public.kitchen_tickets, boolean)
from public, anon, authenticated;

revoke execute on function public.kitchen_tickets_cleanup() from public, anon, authenticated;
grant execute on function public.kitchen_tickets_cleanup() to service_role;

revoke execute on function
  public.staff_get_kitchen_tickets(uuid[]),
  public.staff_next_kitchen_ticket(text, uuid[], uuid),
  public.staff_finish_kitchen_ticket(uuid, text, text),
  public.staff_set_kitchen_tickets(uuid[], text),
  public.admin_save_kitchen_tickets(boolean, jsonb, jsonb)
from public, anon;
grant execute on function
  public.staff_get_kitchen_tickets(uuid[]),
  public.staff_next_kitchen_ticket(text, uuid[], uuid),
  public.staff_finish_kitchen_ticket(uuid, text, text),
  public.staff_set_kitchen_tickets(uuid[], text),
  public.admin_save_kitchen_tickets(boolean, jsonb, jsonb)
to authenticated;
