-- Takeaway orders with a token number (spec §9.3, §10.1, §10.5, §11; docs/DECISIONS.md P11-22):
-- staff place them at the counter, the kitchen cooks them and a manager bills them, with no table
-- and no waiter. Tokens start again at 1 each business day. The bill can come before the food is
-- ready: the kitchen keeps working on a billed order until someone presses "Handed over".
--
-- A takeaway order is a table session without a table, so whatever lists tables, counts them
-- against the plan or finds one by its QR code needs no change.
--
-- Error codes (P0001 message; DETAIL adds context):
--   TAKEAWAY_NOT_BILLED    handed over before its bill was made

-- ─── Orders without a table ─────────────────────────────────────────────────
create type public.order_type as enum ('dine_in', 'takeaway');

alter table public.table_sessions
  alter column dining_table_id drop not null,
  add column order_type public.order_type not null default 'dine_in',
  -- The number the guest is told, and the business day it counts in.
  add column token_number int,
  add column token_date date,
  add column handed_over_at timestamptz,
  add column handed_over_by uuid,
  add constraint table_sessions_order_type_fields check (
    case order_type
      when 'dine_in' then dining_table_id is not null
        and num_nonnulls(token_number, token_date, handed_over_at, handed_over_by) = 0
      else dining_table_id is null and assigned_waiter_id is null
        and token_number is not null and token_number > 0 and token_date is not null
    end
  ),
  add constraint table_sessions_handed_over_once_billed
    check (handed_over_at is null or status = 'billed'),
  add constraint table_sessions_handed_over_by_with_time
    check (handed_over_by is null or handed_over_at is not null);

create unique index table_sessions_takeaway_token_key
  on public.table_sessions (restaurant_id, token_date, token_number) where order_type = 'takeaway';
-- The board's billed orders still to hand over. The date keeps out the ones nobody ever marked.
create index table_sessions_takeaway_waiting_idx
  on public.table_sessions (restaurant_id, token_date)
  where order_type = 'takeaway' and status = 'billed' and handed_over_at is null;

alter table public.bills
  add column order_type public.order_type not null default 'dine_in',
  add column token_number int,
  add column packing_charge_paise bigint not null default 0
    check (packing_charge_paise between 0 and 1000000),
  add constraint bills_order_type_fields check (
    case order_type
      when 'dine_in' then token_number is null and packing_charge_paise = 0
      else token_number is not null and token_number > 0
        and waiter_id is null and waiter_name_snapshot is null
        and service_charge_bps = 0 and service_charge_paise = 0
    end
  );

-- The usual packing charge of a takeaway order; whoever makes the bill can change or clear it.
alter table public.restaurants
  add column packing_charge_paise bigint not null default 0
    check (packing_charge_paise between 0 and 1000000);

-- Per business day, for feature adoption: bills for a takeaway order.
alter table public.metrics_usage_daily
  add column takeaway_bills int not null default 0;

-- ─── New takeaway order, and more dishes for one ────────────────────────────
-- Without p_session_id: a new order with the next token. With it: another round for that order, as
-- long as it isn't billed. Accepted at once, like every staff order; never given a waiter. A retried
-- submit gets back what it did the first time, if the same member sent it for the same thing.
create function public.staff_place_takeaway(
  p_items jsonb,
  p_idempotency_key text,
  p_note text default null,
  p_session_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_note text := private.tidy_text(p_note);
  v_restaurant public.restaurants;
  v_session public.table_sessions;
  v_order public.orders;
  v_lines jsonb;
  v_day date;
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{8,100}$' then
    perform private.fail('INVALID_INPUT', 'idempotency_key');
  end if;

  if p_session_id is null then
    -- One new order at a time per restaurant: the next one must see this one's token, and a second
    -- tap this one's key. Orders at tables don't wait: they only need the row to stay.
    select * into v_restaurant
    from public.restaurants r
    where r.id = v_ctx.restaurant_id
    for no key update;
  else
    v_session := private.locked_session(v_ctx, p_session_id);
    if v_session.order_type <> 'takeaway' then
      perform private.fail('NOT_FOUND');
    end if;
  end if;

  select * into v_order
  from public.orders o
  where o.restaurant_id = v_ctx.restaurant_id and o.idempotency_key = p_idempotency_key;
  if found then
    if p_session_id is null then
      select * into v_session from public.table_sessions s where s.id = v_order.session_id;
    end if;
    if v_order.placed_via <> 'staff'
       or v_order.placed_by_user_id is distinct from v_ctx.user_id
       or v_order.session_id <> v_session.id
       or v_session.order_type <> 'takeaway'
       or (p_session_id is null and v_order.round_number <> 1) then
      perform private.fail('INVALID_INPUT', 'idempotency_key');
    end if;
    return jsonb_build_object(
      'order_id', v_order.id,
      'session_id', v_session.id,
      'round_number', v_order.round_number,
      'status', v_order.status,
      'replayed', true,
      'token_number', v_session.token_number,
      'label', v_session.table_label_snapshot
    );
  end if;

  if (select a.state from public.restaurant_access(v_ctx.restaurant_id) a) is distinct from 'full' then
    perform private.fail('ORDERING_UNAVAILABLE');
  end if;
  if p_session_id is not null and v_session.status <> 'open' then
    perform private.fail('SESSION_NOT_OPEN');
  end if;

  v_lines := private.parse_order_lines(p_items, v_note);
  perform private.assert_orderable(v_ctx.restaurant_id, v_lines);

  if p_session_id is null then
    v_day := private.business_date(
      now(), v_restaurant.timezone, v_restaurant.business_day_start_hour
    );
    insert into public.table_sessions (
      restaurant_id, order_type, token_number, token_date, table_label_snapshot,
      is_approved, approved_by, approved_at
    )
    select v_ctx.restaurant_id, 'takeaway', t.token, v_day, 'Takeaway ' || t.token,
           true, v_ctx.user_id, now()
    from (
      select coalesce(max(s.token_number), 0) + 1 as token
      from public.table_sessions s
      where s.restaurant_id = v_ctx.restaurant_id
        and s.order_type = 'takeaway' and s.token_date = v_day
    ) as t
    returning * into v_session;
  end if;

  begin
    insert into public.orders (
      restaurant_id, session_id, round_number, status, placed_via,
      placed_by_user_id, idempotency_key, customer_note
    )
    values (
      v_ctx.restaurant_id,
      v_session.id,
      (select coalesce(max(o.round_number), 0) + 1 from public.orders o where o.session_id = v_session.id),
      'accepted',
      'staff',
      v_ctx.user_id,
      p_idempotency_key,
      v_note
    )
    returning * into v_order;
  exception when unique_violation then
    -- The same key sent for something else at the same moment.
    perform private.fail('INVALID_INPUT', 'idempotency_key');
  end;

  perform private.insert_order_items(v_ctx.restaurant_id, v_order.id, v_session.id, v_lines);

  return jsonb_build_object(
    'order_id', v_order.id,
    'session_id', v_session.id,
    'round_number', v_order.round_number,
    'status', v_order.status,
    'replayed', false,
    'token_number', v_session.token_number,
    'label', v_session.table_label_snapshot
  );
end;
$$;

-- As in 20261021100000_support_sessions, but a takeaway order's key is refused here: it has no table,
-- and <> let that through as this table's own retry.
create or replace function public.staff_place_order(
  p_dining_table_id uuid,
  p_items jsonb,
  p_idempotency_key text,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_note text := private.tidy_text(p_note);
  v_table public.dining_tables;
  v_restaurant public.restaurants;
  v_order public.orders;
  v_session public.table_sessions;
  v_waiter public.waiters;
  v_lines jsonb;
  v_assigned uuid;
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{8,100}$' then
    perform private.fail('INVALID_INPUT', 'idempotency_key');
  end if;

  select * into v_table
  from public.dining_tables t
  where t.id = p_dining_table_id and t.restaurant_id = v_ctx.restaurant_id and t.is_active
  for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;

  -- A retried submit gets back its round; the key only replays for the same
  -- staff member at the same table (docs/DECISIONS.md P4-15).
  select * into v_order
  from public.orders o
  where o.restaurant_id = v_table.restaurant_id and o.idempotency_key = p_idempotency_key;
  if found then
    select * into v_session from public.table_sessions s where s.id = v_order.session_id;
    if v_order.placed_via <> 'staff'
       or v_order.placed_by_user_id is distinct from v_ctx.user_id
       or v_session.dining_table_id is distinct from v_table.id then
      perform private.fail('INVALID_INPUT', 'idempotency_key');
    end if;
    return jsonb_build_object(
      'order_id', v_order.id,
      'session_id', v_order.session_id,
      'round_number', v_order.round_number,
      'status', v_order.status,
      'replayed', true,
      'assigned_waiter_id', v_session.assigned_waiter_id
    );
  end if;

  if (select a.state from public.restaurant_access(v_table.restaurant_id) a) is distinct from 'full' then
    perform private.fail('ORDERING_UNAVAILABLE');
  end if;
  select * into v_restaurant from public.restaurants r where r.id = v_table.restaurant_id;

  v_lines := private.parse_order_lines(p_items, v_note);
  perform private.assert_orderable(v_table.restaurant_id, v_lines);

  select * into v_session
  from public.table_sessions s
  where s.dining_table_id = v_table.id and s.status = 'open'
  for update;
  if not found then
    insert into public.table_sessions (
      restaurant_id, dining_table_id, table_label_snapshot, is_approved, approved_by, approved_at
    )
    values (v_table.restaurant_id, v_table.id, v_table.label, true, v_ctx.user_id, now())
    returning * into v_session;
  elsif not v_session.is_approved then
    -- Staff at the table vouch for it; rounds already waiting stay with staff.
    update public.table_sessions
    set is_approved = true, approved_by = v_ctx.user_id, approved_at = now()
    where id = v_session.id
    returning * into v_session;
  end if;

  begin
    insert into public.orders (
      restaurant_id, session_id, round_number, status, placed_via,
      placed_by_user_id, idempotency_key, customer_note
    )
    values (
      v_table.restaurant_id,
      v_session.id,
      (select coalesce(max(o.round_number), 0) + 1 from public.orders o where o.session_id = v_session.id),
      'accepted',
      'staff',
      v_ctx.user_id,
      p_idempotency_key,
      v_note
    )
    returning * into v_order;
  exception when unique_violation then
    perform private.fail('INVALID_INPUT', 'idempotency_key');
  end;

  perform private.insert_order_items(v_table.restaurant_id, v_order.id, v_session.id, v_lines);

  v_assigned := v_session.assigned_waiter_id;
  if v_assigned is null then
    select * into v_waiter
    from public.waiters w
    where w.restaurant_id = v_table.restaurant_id
      and w.member_id = v_ctx.member_id
      and w.is_active and w.on_duty
    for update;
    if found
       and cardinality(private.waiter_open_tables(v_table.restaurant_id, v_waiter.id, v_session.id))
         < v_restaurant.max_tables_per_waiter then
      perform private.start_assignment(v_ctx, v_session.id, v_waiter.id);
      v_assigned := v_waiter.id;
      perform private.audit_as(
        v_ctx, 'waiter.assigned', 'table_session', v_session.id,
        null,
        jsonb_build_object(
          'waiter_id', v_waiter.id, 'waiter_name', v_waiter.full_name,
          'table', v_table.label, 'auto', true
        )
      );
    end if;
  end if;

  return jsonb_build_object(
    'order_id', v_order.id,
    'session_id', v_session.id,
    'round_number', v_order.round_number,
    'status', v_order.status,
    'replayed', false,
    'assigned_waiter_id', v_assigned
  );
end;
$$;

-- ─── Handed over ────────────────────────────────────────────────────────────
-- The guest has the order: what the kitchen hadn't finished counts as served, and it leaves the
-- board. The bill comes first; paid or not is for the screen to ask about.
create function public.staff_hand_over(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_session public.table_sessions;
  v_bill public.bills;
  v_served int;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_session := private.locked_session(v_ctx, p_session_id);
  if v_session.order_type <> 'takeaway' then
    perform private.fail('NOT_FOUND');
  end if;
  if v_session.status = 'open' then
    perform private.fail('TAKEAWAY_NOT_BILLED');
  end if;
  -- Nothing to hand over once the order was cancelled or its bill voided.
  select * into v_bill
  from public.bills b
  where b.restaurant_id = v_session.restaurant_id and b.session_id = v_session.id
    and b.status = 'active';
  if not found then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  if v_session.handed_over_at is not null then
    return jsonb_build_object('session_id', v_session.id, 'changed', false, 'served', 0);
  end if;

  update public.order_items oi
  set status = 'served', served_at = now(), served_by = v_ctx.user_id,
      status_changed_at = now(), status_changed_by = v_ctx.user_id
  from public.orders o
  where oi.restaurant_id = v_session.restaurant_id and oi.session_id = v_session.id
    and o.restaurant_id = oi.restaurant_id and o.session_id = oi.session_id and o.id = oi.order_id
    and o.status = 'accepted' and oi.status in ('placed', 'preparing', 'ready');
  get diagnostics v_served = row_count;
  update public.table_sessions
  set handed_over_at = now(), handed_over_by = v_ctx.user_id
  where id = v_session.id;

  perform private.audit_as(
    v_ctx, 'session.handed_over', 'table_session', v_session.id, null,
    jsonb_build_object(
      'table', v_session.table_label_snapshot,
      'bill_id', v_bill.id,
      'payment_status', v_bill.payment_status,
      'served_items', v_served
    )
  );
  return jsonb_build_object('session_id', v_session.id, 'changed', true, 'served', v_served);
end;
$$;

-- ─── Dish steps ─────────────────────────────────────────────────────────────
-- May the dishes of this order still move? Until it is billed, and a takeaway order's until it is
-- handed over; not once its bill is void.
create function private.kitchen_open(p_session public.table_sessions)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_session.status = 'open' or (
    p_session.order_type = 'takeaway'
    and p_session.status = 'billed'
    and p_session.handed_over_at is null
    and exists (
      select 1 from public.bills b
      where b.restaurant_id = p_session.restaurant_id and b.session_id = p_session.id
        and b.status = 'active'
    )
  );
$$;

-- As in 20261021100000_support_sessions, plus takeaway: its dishes move after billing too, and none
-- is served by itself.
create or replace function public.staff_update_item_status(
  p_order_item_id uuid,
  p_status public.order_item_status
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_item public.order_items;
  v_order public.orders;
  v_session public.table_sessions;
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_status is null or p_status not in ('preparing', 'ready', 'served') then
    perform private.fail('INVALID_INPUT', 'status');
  end if;
  select * into v_item
  from public.order_items oi
  where oi.id = p_order_item_id and oi.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  v_session := private.locked_session(v_ctx, v_item.session_id);
  if v_session.order_type = 'takeaway' and p_status = 'served' then
    perform private.fail('INVALID_INPUT', 'status');
  end if;
  if not private.kitchen_open(v_session) then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  select * into v_order from public.orders o where o.id = v_item.order_id;
  if v_order.status <> 'accepted' then
    perform private.fail('ORDER_NOT_ACCEPTED');
  end if;
  select * into v_item from public.order_items oi where oi.id = p_order_item_id for update;
  if v_item.status in ('cancelled', 'removed') then
    perform private.fail('ITEM_NOT_ACTIVE');
  end if;

  if private.item_step(p_status) = private.item_step(v_item.status) then
    return jsonb_build_object('order_item_id', v_item.id, 'status', v_item.status, 'changed', false);
  end if;
  if private.item_step(p_status) < private.item_step(v_item.status) then
    perform private.fail('INVALID_STATUS_CHANGE', v_item.status::text);
  end if;

  update public.order_items
  set status = p_status,
      status_changed_at = now(),
      status_changed_by = v_ctx.user_id,
      served_at = case when p_status = 'served' then now() else served_at end,
      served_by = case when p_status = 'served' then v_ctx.user_id else served_by end
  where id = v_item.id;
  return jsonb_build_object('order_item_id', v_item.id, 'status', p_status, 'changed', true);
end;
$$;

-- As in 20261021100000_support_sessions, plus a billed takeaway order's dishes.
create or replace function public.staff_revert_item_status(
  p_order_item_id uuid,
  p_from_status public.order_item_status
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_item public.order_items;
  v_order public.orders;
  v_session public.table_sessions;
  v_previous public.order_item_status;
begin
  perform private.refuse_in_support_session(v_ctx);
  if p_from_status is null then
    perform private.fail('INVALID_INPUT', 'from_status');
  end if;
  select * into v_item
  from public.order_items oi
  where oi.id = p_order_item_id and oi.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  v_session := private.locked_session(v_ctx, v_item.session_id);
  if not private.kitchen_open(v_session) then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  select * into v_order from public.orders o where o.id = v_item.order_id;
  if v_order.status <> 'accepted' then
    perform private.fail('ORDER_NOT_ACCEPTED');
  end if;
  select * into v_item from public.order_items oi where oi.id = p_order_item_id for update;
  if v_item.status in ('cancelled', 'removed') then
    perform private.fail('ITEM_NOT_ACTIVE');
  end if;
  -- Someone already moved it (a double tap, or another manager): nothing to do.
  if v_item.status <> p_from_status then
    return jsonb_build_object('order_item_id', v_item.id, 'status', v_item.status, 'changed', false);
  end if;
  if v_item.status = 'placed' then
    perform private.fail('INVALID_STATUS_CHANGE', v_item.status::text);
  end if;

  v_previous := case v_item.status
    when 'preparing' then 'placed'
    when 'ready' then 'preparing'
    else 'ready'
  end;
  update public.order_items
  set status = v_previous,
      status_changed_at = now(),
      status_changed_by = v_ctx.user_id,
      served_at = case when v_item.status = 'served' then null else served_at end,
      served_by = case when v_item.status = 'served' then null else served_by end
  where id = v_item.id;

  perform private.audit_as(
    v_ctx, 'order_item.status_reverted', 'order_item', v_item.id,
    jsonb_build_object('status', v_item.status),
    jsonb_build_object('status', v_previous)
  );
  return jsonb_build_object('order_item_id', v_item.id, 'status', v_previous, 'changed', true);
end;
$$;

-- As in 20261021100000_support_sessions, for tables only: a takeaway order is handed over whole.
create or replace function public.staff_mark_order_served(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member();
  v_order public.orders;
  v_session public.table_sessions;
  v_served int;
begin
  perform private.refuse_in_support_session(v_ctx);
  select * into v_order
  from public.orders o
  where o.id = p_order_id and o.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  v_session := private.locked_session(v_ctx, v_order.session_id);
  if v_session.order_type = 'takeaway' then
    perform private.fail('INVALID_INPUT', 'order_type');
  end if;
  if v_session.status <> 'open' then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  select * into v_order from public.orders o where o.id = p_order_id for update;
  if v_order.status <> 'accepted' then
    perform private.fail('ORDER_NOT_ACCEPTED');
  end if;

  perform 1 from public.order_items oi
  where oi.restaurant_id = v_order.restaurant_id and oi.session_id = v_order.session_id
    and oi.order_id = v_order.id and oi.status in ('placed', 'preparing', 'ready')
  order by oi.id
  for update;
  update public.order_items
  set status = 'served', served_at = now(), served_by = v_ctx.user_id,
      status_changed_at = now(), status_changed_by = v_ctx.user_id
  where restaurant_id = v_order.restaurant_id and session_id = v_order.session_id
    and order_id = v_order.id and status in ('placed', 'preparing', 'ready');
  get diagnostics v_served = row_count;

  return jsonb_build_object('order_id', v_order.id, 'served', v_served);
end;
$$;

-- ─── No waiter, no other table ──────────────────────────────────────────────
-- As in 20261021100000_support_sessions, for tables only.
create or replace function public.admin_assign_waiter(
  p_session_id uuid,
  p_waiter_id uuid,
  p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_session public.table_sessions;
  v_waiter public.waiters;
  v_previous public.waiters;
  v_busy text[];
  v_max int;
  v_order public.orders;
  v_approved int := 0;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_session := private.locked_session(v_ctx, p_session_id);
  if v_session.order_type = 'takeaway' then
    perform private.fail('INVALID_INPUT', 'order_type');
  end if;
  if v_session.status <> 'open' then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  select * into v_waiter
  from public.waiters w
  where w.id = p_waiter_id and w.restaurant_id = v_ctx.restaurant_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if not v_waiter.is_active or not v_waiter.on_duty then
    perform private.fail('WAITER_NOT_AVAILABLE', v_waiter.full_name);
  end if;
  if v_session.assigned_waiter_id = v_waiter.id then
    return jsonb_build_object(
      'session_id', v_session.id, 'waiter_id', v_waiter.id, 'changed', false, 'approved_orders', 0
    );
  end if;

  select r.max_tables_per_waiter into v_max from public.restaurants r where r.id = v_ctx.restaurant_id;
  v_busy := private.waiter_open_tables(v_ctx.restaurant_id, v_waiter.id, v_session.id);
  if cardinality(v_busy) >= v_max and not coalesce(p_force, false) then
    perform private.fail('WAITER_BUSY', array_to_string(v_busy, ', '));
  end if;

  if v_session.assigned_waiter_id is not null then
    select * into v_previous from public.waiters w where w.id = v_session.assigned_waiter_id;
    perform private.end_assignment(v_session.id, 'reassigned');
  end if;
  perform private.start_assignment(v_ctx, v_session.id, v_waiter.id);

  for v_order in
    select * from public.orders o
    where o.restaurant_id = v_session.restaurant_id and o.session_id = v_session.id
      and private.is_waiting(o)
    order by o.round_number
    for update
  loop
    update public.orders
    set status = 'accepted', decided_by = v_ctx.user_id, decided_at = now()
    where id = v_order.id;
    perform private.audit_as(
      v_ctx, 'order.approved', 'order', v_order.id,
      jsonb_build_object('status', v_order.status),
      jsonb_build_object('status', 'accepted', 'round_number', v_order.round_number, 'via', 'assignment')
    );
    v_approved := v_approved + 1;
  end loop;
  if v_approved > 0 and not v_session.is_approved then
    update public.table_sessions
    set is_approved = true, approved_by = v_ctx.user_id, approved_at = now()
    where id = v_session.id;
  end if;

  perform private.audit_as(
    v_ctx,
    case when v_previous.id is null then 'waiter.assigned' else 'waiter.reassigned' end,
    'table_session', v_session.id,
    case when v_previous.id is null then null
      else jsonb_build_object('waiter_id', v_previous.id, 'waiter_name', v_previous.full_name)
    end,
    jsonb_build_object(
      'waiter_id', v_waiter.id, 'waiter_name', v_waiter.full_name,
      'table', v_session.table_label_snapshot,
      'forced', cardinality(v_busy) >= v_max
    )
  );
  return jsonb_build_object(
    'session_id', v_session.id, 'waiter_id', v_waiter.id, 'changed', true,
    'approved_orders', v_approved
  );
end;
$$;

-- As in 20261021100000_support_sessions, for tables only: a takeaway order has none to leave, and
-- the checks after this one compare table ids.
create or replace function public.staff_move_session(p_session_id uuid, p_target_table_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager,waiter}');
  v_source uuid;
  v_target public.dining_tables;
  v_session public.table_sessions;
begin
  perform private.refuse_in_support_session(v_ctx);
  select s.dining_table_id into v_source
  from public.table_sessions s
  where s.id = p_session_id and s.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_source is null then
    perform private.fail('INVALID_INPUT', 'order_type');
  end if;

  perform 1
  from public.dining_tables t
  where t.restaurant_id = v_ctx.restaurant_id and t.id in (v_source, p_target_table_id)
  order by t.id
  for update;

  select * into v_target
  from public.dining_tables t
  where t.id = p_target_table_id and t.restaurant_id = v_ctx.restaurant_id and t.is_active;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;

  select * into v_session from public.table_sessions s where s.id = p_session_id for update;
  if v_session.status <> 'open' or v_session.dining_table_id <> v_source then
    perform private.fail('SESSION_NOT_OPEN');
  end if;
  if v_target.id = v_source or exists (
    select 1 from public.table_sessions s
    where s.dining_table_id = v_target.id and s.status = 'open'
  ) then
    perform private.fail('TABLE_BUSY', v_target.label);
  end if;

  update public.table_sessions
  set dining_table_id = v_target.id, table_label_snapshot = v_target.label
  where id = v_session.id;

  update public.service_requests r
  set status = 'resolved', resolved_at = now(), resolved_by = v_ctx.user_id
  where r.dining_table_id = v_source
    and r.status <> 'resolved'
    and exists (
      select 1 from public.service_requests t
      where t.dining_table_id = v_target.id and t.type = r.type and t.status <> 'resolved'
    );
  update public.service_requests r
  set dining_table_id = v_target.id
  where r.dining_table_id = v_source and r.status <> 'resolved';

  perform private.audit_as(
    v_ctx, 'session.moved', 'table_session', v_session.id,
    jsonb_build_object('table', v_session.table_label_snapshot, 'dining_table_id', v_source),
    jsonb_build_object('table', v_target.label, 'dining_table_id', v_target.id)
  );

  return jsonb_build_object('session_id', v_session.id, 'table_id', v_target.id, 'table', v_target.label);
end;
$$;

-- ─── The live board and kitchen ─────────────────────────────────────────────
-- The rounds of these sessions as the board shows them, by session id: a table's and a takeaway
-- order's alike (moved out of private.board_json, unchanged). Asked for once for the whole board: a
-- call for each session made a busy board about 40% slower to read. The kitchen gets accepted rounds
-- only.
create function private.board_rounds(
  p_restaurant_id uuid,
  p_session_ids uuid[],
  p_kitchen boolean
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(r.session_id, r.rounds), '{}'::jsonb)
  from (
    select o.session_id, jsonb_agg(
             jsonb_build_object(
               'id', o.id,
               'round_number', o.round_number,
               'status', o.status,
               'placed_via', o.placed_via,
               'created_at', o.created_at,
               'accepted_at', case
                 when o.status = 'accepted' then coalesce(o.decided_at, o.created_at)
               end,
               'customer_note', o.customer_note,
               'reject_reason', o.reject_reason,
               'removed_reason', o.removed_reason,
               'removed_by_name', om.display_name,
               'is_waiting', private.is_waiting(o),
               'items', coalesce((
                 select jsonb_agg(
                          jsonb_build_object(
                            'id', oi.id,
                            'name', oi.item_name_snapshot,
                            -- ponytail: the dish's current Hindi name, not a
                            -- snapshot (P11-16); none once the dish has been
                            -- renamed, so the kitchen never reads another dish.
                            'name_hi', case
                              when mi.name = oi.item_name_snapshot
                                then coalesce(mi.name_hi, mi.name_hi_auto)
                            end,
                            'variant', oi.variant_name_snapshot,
                            'addons', private.addon_names(oi.addons_snapshot),
                            'food_type', oi.food_type_snapshot,
                            'quantity', oi.quantity,
                            'note', oi.note,
                            'status', oi.status,
                            'removed_reason', oi.removed_reason,
                            'removed_by_name', im.display_name
                          )
                          order by oi.created_at, oi.item_name_snapshot, oi.id
                        )
                 from public.order_items oi
                 left join public.restaurant_members im
                   on im.restaurant_id = oi.restaurant_id and im.user_id = oi.removed_by
                 left join public.menu_items mi
                   on mi.restaurant_id = oi.restaurant_id and mi.id = oi.menu_item_id
                 where oi.restaurant_id = o.restaurant_id
                   and oi.session_id = o.session_id
                   and oi.order_id = o.id
               ), '[]'::jsonb)
             )
             order by o.round_number
           ) as rounds
    from public.orders o
    left join public.restaurant_members om
      on om.restaurant_id = o.restaurant_id and om.user_id = o.removed_by
    where o.restaurant_id = p_restaurant_id
      and o.session_id = any (p_session_ids)
      and (not p_kitchen or o.status = 'accepted')
    group by o.session_id
  ) as r;
$$;

-- As in 20261013130000_member_language, plus the takeaway orders, oldest first.
create or replace function private.board_json(
  p_restaurant_id uuid,
  p_role public.member_role,
  p_member_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_restaurant public.restaurants;
  v_kitchen boolean := p_role = 'kitchen';
  v_today date;
  v_sessions uuid[];
  v_rounds jsonb;
  v_tables jsonb;
  v_takeaway jsonb;
  v_waiters jsonb;
begin
  select * into v_restaurant from public.restaurants r where r.id = p_restaurant_id;

  -- What is on the board: open orders, and takeaway orders billed but not handed over. One nobody
  -- marked leaves with its business day, but never within 3 hours of its bill.
  v_today := private.business_date(
    now(), v_restaurant.timezone, v_restaurant.business_day_start_hour
  );
  v_sessions := array(
    select s.id
    from public.table_sessions s
    where s.restaurant_id = p_restaurant_id and s.status = 'open'
    union all
    select s.id
    from public.table_sessions s
    where s.restaurant_id = p_restaurant_id and s.order_type = 'takeaway' and s.status = 'billed'
      and s.handed_over_at is null
      and (s.token_date >= v_today or s.billed_at > now() - interval '3 hours')
  );
  v_rounds := private.board_rounds(p_restaurant_id, v_sessions, v_kitchen);

  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', t.id,
             'label', t.label,
             'sort_order', t.sort_order,
             'session', (
               select jsonb_build_object(
                 'id', s.id,
                 'opened_at', s.opened_at,
                 'is_approved', s.is_approved,
                 'assigned_waiter_id', s.assigned_waiter_id,
                 'waiting_count', (
                   select count(*)
                   from public.orders o
                   where o.restaurant_id = s.restaurant_id and o.session_id = s.id
                     and private.is_waiting(o)
                 ),
                 'rounds', coalesce(v_rounds -> s.id::text, '[]'::jsonb)
               )
               from public.table_sessions s
               where s.restaurant_id = t.restaurant_id and s.dining_table_id = t.id and s.status = 'open'
             )
           )
           order by t.sort_order, t.label
         ), '[]'::jsonb)
  into v_tables
  from public.dining_tables t
  where t.restaurant_id = p_restaurant_id
    and (
      t.is_active
      or exists (
        select 1 from public.table_sessions s
        where s.restaurant_id = t.restaurant_id and s.dining_table_id = t.id and s.status = 'open'
      )
    );

  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', s.id,
             'token_number', s.token_number,
             'label', s.table_label_snapshot,
             'opened_at', s.opened_at,
             'bill', case
               when b.id is not null
                 then jsonb_build_object('id', b.id, 'payment_status', b.payment_status)
             end,
             'rounds', coalesce(v_rounds -> s.id::text, '[]'::jsonb)
           )
           order by s.opened_at, s.token_number
         ), '[]'::jsonb)
  into v_takeaway
  from public.table_sessions s
  left join public.bills b
    on b.restaurant_id = s.restaurant_id and b.session_id = s.id and b.status = 'active'
  where s.restaurant_id = p_restaurant_id and s.id = any (v_sessions) and s.order_type = 'takeaway'
    -- A bill voided without reopening takes its order off the board.
    and (s.status = 'open' or b.id is not null);

  select coalesce(jsonb_agg(
           jsonb_build_object('id', w.id, 'name', w.full_name, 'on_duty', w.on_duty)
           order by w.full_name, w.id
         ), '[]'::jsonb)
  into v_waiters
  from public.waiters w
  where w.restaurant_id = p_restaurant_id and w.is_active;

  return jsonb_build_object(
    'now', now(),
    'timezone', v_restaurant.timezone,
    'role', p_role,
    'my_waiter_id', (
      select w.id from public.waiters w
      where w.restaurant_id = p_restaurant_id and w.member_id = p_member_id and w.is_active
    ),
    'access_state', (select a.state from public.restaurant_access(p_restaurant_id) a),
    'settings', jsonb_build_object(
      'require_first_order_approval', v_restaurant.require_first_order_approval,
      'max_tables_per_waiter', v_restaurant.max_tables_per_waiter,
      'staff_can_remove_served_items', v_restaurant.staff_can_remove_served_items
    ),
    'tables', v_tables,
    'takeaway', v_takeaway,
    'waiters', v_waiters
  );
end;
$$;

-- ─── Bill maths: the packing charge ─────────────────────────────────────────
drop function private.calc_bill_totals(
  bigint, public.discount_type, bigint, boolean, int, public.gst_mode, int, boolean
);
drop function private.bill_pricing(
  public.restaurants, jsonb, public.discount_type, bigint, boolean
);
drop function private.bill_draft(public.table_sessions, public.discount_type, bigint, boolean);

-- As in 20260917100000_billing_calc, plus the packing charge: no discount touches it, and it is
-- taxed like the food, beside the service charge.
create function private.calc_bill_totals(
  p_subtotal_paise bigint,
  p_discount_type public.discount_type,
  p_discount_value bigint,
  p_apply_service_charge boolean,
  p_service_charge_bps int,
  p_gst_mode public.gst_mode,
  p_gst_rate_bps int,
  p_prices_include_tax boolean,
  p_packing_charge_paise bigint default 0
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_discount bigint;
  v_after_discount bigint;
  v_service_charge bigint;
  v_gross bigint;
  v_taxable bigint;
  v_tax bigint;
  v_pre_round bigint;
  v_cgst bigint;
  v_grand bigint;
begin
  if p_subtotal_paise is null or p_subtotal_paise < 0 then
    perform private.fail('INVALID_INPUT', 'subtotal');
  end if;
  if p_discount_type is null
    or p_discount_value is null
    or p_discount_value < 0
    or (p_discount_type = 'percent' and p_discount_value > 10000)
  then
    perform private.fail('INVALID_INPUT', 'discount_value');
  end if;
  if p_service_charge_bps is null or p_service_charge_bps not between 0 and 10000 then
    perform private.fail('INVALID_INPUT', 'service_charge_bps');
  end if;
  if p_gst_mode is null or p_gst_rate_bps is null or p_gst_rate_bps not between 0 and 2800 then
    perform private.fail('INVALID_INPUT', 'gst');
  end if;
  if p_packing_charge_paise is null or p_packing_charge_paise < 0 then
    perform private.fail('INVALID_INPUT', 'packing_charge');
  end if;

  v_discount := case p_discount_type
    when 'none' then 0
    when 'flat' then least(p_discount_value, p_subtotal_paise)
    else round(p_subtotal_paise::numeric * p_discount_value / 10000)::bigint
  end;
  v_after_discount := p_subtotal_paise - v_discount;
  v_service_charge := case
    when coalesce(p_apply_service_charge, false)
      then round(v_after_discount::numeric * p_service_charge_bps / 10000)::bigint
    else 0
  end;
  v_gross := v_after_discount + v_service_charge + p_packing_charge_paise;

  if p_gst_mode = 'regular' then
    if coalesce(p_prices_include_tax, false) then
      v_taxable := round(v_gross::numeric * 10000 / (10000 + p_gst_rate_bps))::bigint;
      v_tax := v_gross - v_taxable;
      v_pre_round := v_gross;
    else
      v_taxable := v_gross;
      v_tax := round(v_taxable::numeric * p_gst_rate_bps / 10000)::bigint;
      v_pre_round := v_taxable + v_tax;
    end if;
    v_cgst := v_tax / 2;
  else
    v_taxable := v_gross;
    v_tax := 0;
    v_pre_round := v_gross;
    v_cgst := 0;
  end if;

  v_grand := round(v_pre_round::numeric / 100)::bigint * 100;

  return jsonb_build_object(
    'subtotal_paise', p_subtotal_paise,
    'discount_paise', v_discount,
    'service_charge_paise', v_service_charge,
    'packing_charge_paise', p_packing_charge_paise,
    'taxable_paise', v_taxable,
    'cgst_paise', v_cgst,
    'sgst_paise', v_tax - v_cgst,
    'total_tax_paise', v_tax,
    'pre_round_paise', v_pre_round,
    'round_off_paise', v_grand - v_pre_round,
    'grand_total_paise', v_grand
  );
end;
$$;

-- As in 20260917100000_billing_calc, plus the packing charge, passed on, and among the settings the
-- restaurant's usual one.
create function private.bill_pricing(
  p_restaurant public.restaurants,
  p_lines jsonb,
  p_discount_type public.discount_type,
  p_discount_value bigint,
  p_apply_service_charge boolean,
  p_packing_charge_paise bigint default 0
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_discount_value bigint := case when p_discount_type = 'none' then 0 else p_discount_value end;
  v_apply boolean := coalesce(p_apply_service_charge, false) and p_restaurant.service_charge_enabled;
  v_discounts boolean := private.has_feature(p_restaurant.id, 'discounts');
  v_subtotal bigint;
begin
  if p_discount_type is null then
    perform private.fail('INVALID_INPUT', 'discount_type');
  end if;
  if p_discount_type <> 'none' and not v_discounts then
    perform private.fail('FEATURE_NOT_IN_PLAN', 'discounts');
  end if;

  select coalesce(sum((l ->> 'line_total_paise')::bigint), 0)
    into v_subtotal
    from jsonb_array_elements(p_lines) as l;

  return jsonb_build_object(
    'lines', p_lines,
    'document_type', case p_restaurant.gst_mode
      when 'regular' then 'tax_invoice'
      when 'composition' then 'bill_of_supply'
      else 'bill'
    end,
    'discount_type', p_discount_type,
    'discount_value', v_discount_value,
    'apply_service_charge', v_apply,
    'service_charge_bps', case when v_apply then p_restaurant.service_charge_bps else 0 end,
    'packing_charge_paise', p_packing_charge_paise,
    'settings', jsonb_build_object(
      'gst_mode', p_restaurant.gst_mode,
      'gst_rate_bps', p_restaurant.gst_rate_bps,
      'prices_include_tax', p_restaurant.prices_include_tax,
      'service_charge_enabled', p_restaurant.service_charge_enabled,
      'service_charge_bps', p_restaurant.service_charge_bps,
      'packing_charge_paise', p_restaurant.packing_charge_paise,
      'discounts', v_discounts
    ),
    'totals', private.calc_bill_totals(
      v_subtotal,
      p_discount_type,
      v_discount_value,
      v_apply,
      p_restaurant.service_charge_bps,
      p_restaurant.gst_mode,
      p_restaurant.gst_rate_bps,
      p_restaurant.prices_include_tax,
      p_packing_charge_paise
    )
  );
end;
$$;

-- As in 20260917100000_billing_calc, plus takeaway: a packing charge (null means the restaurant's
-- usual one; at most ₹10,000), no service charge and no waiter to assign. A table's bill has no
-- packing charge.
create function private.bill_draft(
  p_session public.table_sessions,
  p_discount_type public.discount_type,
  p_discount_value bigint,
  p_apply_service_charge boolean,
  p_packing_charge_paise bigint default null
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_restaurant public.restaurants;
  v_waiter public.waiters;
  v_takeaway boolean := p_session.order_type = 'takeaway';
  v_packing_charge bigint;
begin
  select * into v_restaurant from public.restaurants r where r.id = p_session.restaurant_id;
  if p_session.assigned_waiter_id is not null then
    select * into v_waiter
      from public.waiters w
      where w.restaurant_id = p_session.restaurant_id and w.id = p_session.assigned_waiter_id;
  end if;

  v_packing_charge := coalesce(
    p_packing_charge_paise, case when v_takeaway then v_restaurant.packing_charge_paise else 0 end
  );
  if v_packing_charge > (case when v_takeaway then 1000000 else 0 end) then
    perform private.fail('INVALID_INPUT', 'packing_charge');
  end if;

  return private.bill_pricing(
    v_restaurant,
    private.bill_lines(p_session.restaurant_id, p_session.id),
    p_discount_type,
    p_discount_value,
    p_apply_service_charge and not v_takeaway,
    v_packing_charge
  ) || jsonb_build_object(
    'session', jsonb_build_object(
      'id', p_session.id,
      'table_label', p_session.table_label_snapshot,
      'opened_at', p_session.opened_at,
      'status', p_session.status,
      'order_type', p_session.order_type,
      'token_number', p_session.token_number
    ),
    'waiter', case
      when v_waiter.id is null then null
      else jsonb_build_object('id', v_waiter.id, 'name', v_waiter.full_name)
    end,
    'waiter_required', not v_takeaway and p_session.assigned_waiter_id is null and exists (
      select 1 from public.waiters w
      where w.restaurant_id = p_session.restaurant_id and w.is_active
    ),
    'waiting_count', (
      select count(*)::int
      from public.orders o
      where o.restaurant_id = p_session.restaurant_id
        and o.session_id = p_session.id
        and private.is_waiting(o)
    ),
    'unserved', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'name', oi.item_name_snapshot,
            'variant', oi.variant_name_snapshot,
            'quantity', oi.quantity,
            'status', oi.status
          )
          order by o.round_number, oi.created_at, oi.item_name_snapshot
        ),
        '[]'::jsonb
      )
      from public.order_items oi
      join public.orders o
        on o.restaurant_id = oi.restaurant_id and o.session_id = oi.session_id and o.id = oi.order_id
      where oi.restaurant_id = p_session.restaurant_id
        and oi.session_id = p_session.id
        and o.status = 'accepted'
        and oi.status in ('placed', 'preparing', 'ready')
    )
  );
end;
$$;

-- ─── Billing ────────────────────────────────────────────────────────────────
-- The old argument lists go, so the API never has two versions to choose from. Calls without the
-- new argument work as before.
drop function public.admin_preview_bill(uuid, public.discount_type, bigint, boolean);
drop function public.admin_generate_bill(
  uuid, public.discount_type, bigint, text, boolean, bigint
);

-- As in 20260917100100_billing_functions, plus the packing charge.
create function public.admin_preview_bill(
  p_session_id uuid,
  p_discount_type public.discount_type,
  p_discount_value bigint,
  p_apply_service_charge boolean,
  p_packing_charge_paise bigint default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_session public.table_sessions;
  v_bill_id uuid;
begin
  select * into v_session
  from public.table_sessions s
  where s.id = p_session_id and s.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_session.status <> 'open' then
    select b.id into v_bill_id
    from public.bills b
    where b.restaurant_id = v_session.restaurant_id and b.session_id = v_session.id
      and b.status = 'active';
    if v_bill_id is not null then
      perform private.fail('ALREADY_BILLED', v_bill_id::text);
    end if;
    perform private.fail('SESSION_NOT_OPEN');
  end if;

  return private.bill_draft(
    v_session, p_discount_type, p_discount_value, p_apply_service_charge, p_packing_charge_paise
  );
end;
$$;

-- As in 20261021100000_support_sessions, plus takeaway: its bill keeps the token and the packing
-- charge, and the order stays on the board until it is handed over.
create function public.admin_generate_bill(
  p_session_id uuid,
  p_discount_type public.discount_type,
  p_discount_value bigint,
  p_discount_reason text,
  p_apply_service_charge boolean,
  p_expected_grand_total_paise bigint default null,
  p_packing_charge_paise bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_session public.table_sessions;
  v_restaurant public.restaurants;
  v_bill_id uuid;
  v_draft jsonb;
  v_totals jsonb;
  v_reason text;
  v_generated_at timestamptz := now();
  v_financial_year text;
  v_seq int;
  v_invoice_number text;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_session := private.locked_session(v_ctx, p_session_id, true);
  if v_session.status <> 'open' then
    select b.id into v_bill_id
    from public.bills b
    where b.restaurant_id = v_session.restaurant_id and b.session_id = v_session.id
      and b.status = 'active';
    if v_bill_id is not null then
      perform private.fail('ALREADY_BILLED', v_bill_id::text);
    end if;
    perform private.fail('SESSION_NOT_OPEN');
  end if;

  -- Customer cancels lock the dish; hold them until the bill is written.
  perform 1
  from public.order_items oi
  where oi.restaurant_id = v_session.restaurant_id and oi.session_id = v_session.id
  for update;

  v_draft := private.bill_draft(
    v_session, p_discount_type, p_discount_value, p_apply_service_charge, p_packing_charge_paise
  );
  if (v_draft ->> 'waiting_count')::int > 0 then
    perform private.fail('ORDERS_WAITING', v_draft ->> 'waiting_count');
  end if;
  if jsonb_array_length(v_draft -> 'lines') = 0 then
    perform private.fail('NOTHING_TO_BILL');
  end if;
  if (v_draft ->> 'waiter_required')::boolean then
    perform private.fail('WAITER_REQUIRED');
  end if;
  v_totals := v_draft -> 'totals';
  if p_expected_grand_total_paise is not null
    and (v_totals ->> 'grand_total_paise')::bigint <> p_expected_grand_total_paise
  then
    perform private.fail('BILL_CHANGED', v_totals ->> 'grand_total_paise');
  end if;
  if (v_totals ->> 'discount_paise')::bigint > 0 then
    v_reason := private.reason(p_discount_reason);
  end if;

  select * into v_restaurant from public.restaurants r where r.id = v_session.restaurant_id;
  v_financial_year := private.financial_year(v_generated_at, v_restaurant.timezone);
  insert into public.invoice_counters as c (restaurant_id, financial_year, last_seq)
  values (v_restaurant.id, v_financial_year, 1)
  on conflict (restaurant_id, financial_year) do update set last_seq = c.last_seq + 1
  returning c.last_seq into v_seq;
  -- lpad would cut a sixth digit off, so longer numbers are left as they are.
  v_invoice_number := v_restaurant.invoice_prefix || '/' || v_financial_year || '/'
    || case when v_seq < 100000 then lpad(v_seq::text, 5, '0') else v_seq::text end;

  insert into public.bills (
    restaurant_id, session_id, invoice_number, financial_year, invoice_seq, document_type,
    table_label_snapshot, order_type, token_number,
    waiter_id, waiter_name_snapshot, line_items, restaurant_snapshot,
    gst_mode, gst_rate_bps, prices_include_tax,
    subtotal_paise, discount_type, discount_value, discount_paise, discount_reason,
    service_charge_bps, service_charge_paise, packing_charge_paise,
    taxable_paise, cgst_paise, sgst_paise,
    total_tax_paise, round_off_paise, grand_total_paise, generated_by, generated_at
  )
  values (
    v_restaurant.id, v_session.id, v_invoice_number, v_financial_year, v_seq,
    (v_draft ->> 'document_type')::public.document_type,
    v_session.table_label_snapshot, v_session.order_type, v_session.token_number,
    (v_draft -> 'waiter' ->> 'id')::uuid, v_draft -> 'waiter' ->> 'name',
    v_draft -> 'lines', private.restaurant_bill_snapshot(v_restaurant),
    -- The tax settings the totals were worked out with (not a second read).
    (v_draft -> 'settings' ->> 'gst_mode')::public.gst_mode,
    (v_draft -> 'settings' ->> 'gst_rate_bps')::int,
    (v_draft -> 'settings' ->> 'prices_include_tax')::boolean,
    (v_totals ->> 'subtotal_paise')::bigint,
    (v_draft ->> 'discount_type')::public.discount_type,
    (v_draft ->> 'discount_value')::bigint,
    (v_totals ->> 'discount_paise')::bigint,
    v_reason,
    (v_draft ->> 'service_charge_bps')::int,
    (v_totals ->> 'service_charge_paise')::bigint,
    (v_totals ->> 'packing_charge_paise')::bigint,
    (v_totals ->> 'taxable_paise')::bigint,
    (v_totals ->> 'cgst_paise')::bigint,
    (v_totals ->> 'sgst_paise')::bigint,
    (v_totals ->> 'total_tax_paise')::bigint,
    (v_totals ->> 'round_off_paise')::bigint,
    (v_totals ->> 'grand_total_paise')::bigint,
    v_ctx.user_id, v_generated_at
  )
  returning id into v_bill_id;

  update public.table_sessions
  set status = 'billed', billed_at = v_generated_at
  where id = v_session.id;
  -- The waiter is free again; assigned_waiter_id stays as history (P4-11).
  perform private.end_assignment(v_session.id, 'billed');

  perform private.audit_as(
    v_ctx, 'bill.generated', 'bill', v_bill_id, null,
    jsonb_build_object(
      'invoice_number', v_invoice_number,
      'session_id', v_session.id,
      'table', v_session.table_label_snapshot,
      'order_type', v_session.order_type,
      'waiter_id', v_draft -> 'waiter' -> 'id',
      'subtotal_paise', v_totals -> 'subtotal_paise',
      'grand_total_paise', v_totals -> 'grand_total_paise'
    ) || case
      when v_session.order_type = 'takeaway'
        then jsonb_build_object('packing_charge_paise', v_totals -> 'packing_charge_paise')
      else '{}'::jsonb
    end
  );
  if v_reason is not null then
    perform private.audit_as(
      v_ctx, 'discount.applied', 'bill', v_bill_id, null,
      jsonb_build_object(
        'discount_type', v_draft -> 'discount_type',
        'discount_value', v_draft -> 'discount_value',
        'discount_paise', v_totals -> 'discount_paise'
      ),
      v_reason
    );
  end if;

  return jsonb_build_object(
    'bill_id', v_bill_id,
    'invoice_number', v_invoice_number,
    'grand_total_paise', (v_totals ->> 'grand_total_paise')::bigint
  );
end;
$$;

-- As in 20260917100100_billing_functions, plus what kind of order each row is.
create or replace function public.admin_billing_sessions()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
begin
  return jsonb_build_object(
    'now', now(),
    'sessions', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'session_id', s.id,
          'table_label', s.table_label_snapshot,
          'order_type', s.order_type,
          'token_number', s.token_number,
          'opened_at', s.opened_at,
          'waiter_id', s.assigned_waiter_id,
          'waiter_name', w.full_name,
          'items', d.items,
          'subtotal_paise', d.subtotal_paise,
          'unserved', d.unserved,
          'waiting', (
            select count(*)::int
            from public.orders o
            where o.restaurant_id = s.restaurant_id and o.session_id = s.id
              and private.is_waiting(o)
          )
        )
        order by s.opened_at, s.table_label_snapshot
      )
      from public.table_sessions s
      left join public.waiters w
        on w.restaurant_id = s.restaurant_id and w.id = s.assigned_waiter_id
      cross join lateral (
        select
          coalesce(sum(oi.quantity), 0)::int as items,
          coalesce(sum(oi.quantity * oi.unit_price_paise), 0)::bigint as subtotal_paise,
          coalesce(sum(oi.quantity) filter (where oi.status <> 'served'), 0)::int as unserved
        from public.order_items oi
        join public.orders o
          on o.restaurant_id = oi.restaurant_id and o.session_id = oi.session_id
          and o.id = oi.order_id
        where oi.restaurant_id = s.restaurant_id and oi.session_id = s.id
          and o.status = 'accepted'
          and oi.status in ('placed', 'preparing', 'ready', 'served')
      ) as d
      where s.restaurant_id = v_ctx.restaurant_id and s.status = 'open'
    ), '[]'::jsonb)
  );
end;
$$;

-- As in 20261223120000_bill_links, plus the kind of order, its token and the packing charge.
create or replace function private.bill_document(p_bill public.bills)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_bill.id,
    'is_sample', false,
    'session_id', p_bill.session_id,
    'invoice_number', p_bill.invoice_number,
    'document_type', p_bill.document_type,
    'status', p_bill.status,
    'payment_status', p_bill.payment_status,
    'table_label', p_bill.table_label_snapshot,
    'order_type', p_bill.order_type,
    'token_number', p_bill.token_number,
    'waiter_name', p_bill.waiter_name_snapshot,
    'generated_at', p_bill.generated_at,
    'generated_by_name', (
      select m.display_name from public.restaurant_members m
      where m.restaurant_id = p_bill.restaurant_id and m.user_id = p_bill.generated_by
    ),
    'lines', p_bill.line_items,
    'restaurant', p_bill.restaurant_snapshot,
    'gst_mode', p_bill.gst_mode,
    'gst_rate_bps', p_bill.gst_rate_bps,
    'prices_include_tax', p_bill.prices_include_tax,
    'subtotal_paise', p_bill.subtotal_paise,
    'discount_type', p_bill.discount_type,
    'discount_value', p_bill.discount_value,
    'discount_paise', p_bill.discount_paise,
    'discount_reason', p_bill.discount_reason,
    'service_charge_bps', p_bill.service_charge_bps,
    'service_charge_paise', p_bill.service_charge_paise,
    'packing_charge_paise', p_bill.packing_charge_paise,
    'taxable_paise', p_bill.taxable_paise,
    'cgst_paise', p_bill.cgst_paise,
    'sgst_paise', p_bill.sgst_paise,
    'total_tax_paise', p_bill.total_tax_paise,
    'round_off_paise', p_bill.round_off_paise,
    'grand_total_paise', p_bill.grand_total_paise,
    'print_count', p_bill.print_count,
    'paid_at', p_bill.paid_at,
    'void_reason', p_bill.void_reason,
    'voided_at', p_bill.voided_at,
    'voided_by_name', (
      select m.display_name from public.restaurant_members m
      where m.restaurant_id = p_bill.restaurant_id and m.user_id = p_bill.voided_by
    ),
    'share_code', p_bill.share_code
  );
$$;

-- As in 20260917100100_billing_functions, in the shape above: a table's bill.
create or replace function public.admin_sample_bill()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_restaurant public.restaurants;
  v_pricing jsonb;
  v_totals jsonb;
begin
  select * into v_restaurant from public.restaurants r where r.id = v_ctx.restaurant_id;
  v_pricing := private.bill_pricing(
    v_restaurant,
    jsonb_build_array(
      jsonb_build_object('name', 'Paneer Tikka', 'variant', null, 'qty', 1, 'unit_price_paise', 28000, 'line_total_paise', 28000, 'food_type', 'veg'),
      jsonb_build_object('name', 'Butter Naan', 'variant', null, 'qty', 3, 'unit_price_paise', 6000, 'line_total_paise', 18000, 'food_type', 'veg'),
      jsonb_build_object('name', 'Dal Makhani', 'variant', null, 'qty', 1, 'unit_price_paise', 24000, 'line_total_paise', 24000, 'food_type', 'veg')
    ),
    'none', 0, true
  );
  v_totals := v_pricing -> 'totals';

  return jsonb_build_object(
    'bill', jsonb_build_object(
      'id', null,
      'is_sample', true,
      'invoice_number', v_restaurant.invoice_prefix || '/'
        || private.financial_year(now(), v_restaurant.timezone) || '/00000',
      'document_type', v_pricing -> 'document_type',
      'status', 'active',
      'payment_status', 'unpaid',
      'table_label', '1',
      'order_type', 'dine_in',
      'token_number', null,
      'waiter_name', 'Sample waiter',
      'generated_at', now(),
      'generated_by_name', v_ctx.display_name,
      'lines', v_pricing -> 'lines',
      'restaurant', private.restaurant_bill_snapshot(v_restaurant),
      'gst_mode', v_restaurant.gst_mode,
      'gst_rate_bps', v_restaurant.gst_rate_bps,
      'prices_include_tax', v_restaurant.prices_include_tax,
      'discount_type', 'none',
      'discount_value', 0,
      'discount_reason', null,
      'service_charge_bps', v_pricing -> 'service_charge_bps',
      'print_count', 0,
      'paid_at', null,
      'void_reason', null,
      'voided_at', null,
      'voided_by_name', null
    ) || (v_totals - 'pre_round_paise'),
    'print', private.bill_print_settings(v_restaurant)
  );
end;
$$;

-- As in 20260917100200_bill_payments_and_void, plus takeaway: with no table to be taken, only the
-- reopen window counts.
create or replace function private.reopen_blocker(
  p_bill public.bills,
  p_session public.table_sessions,
  p_window_minutes int
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_bill.status = 'void' or p_session.status <> 'billed' then 'void'
    when p_window_minutes = 0
      or now() > p_bill.generated_at + make_interval(mins => p_window_minutes) then 'window'
    when p_session.order_type = 'takeaway' then null
    when not exists (
      select 1 from public.dining_tables t
      where t.restaurant_id = p_session.restaurant_id
        and t.id = p_session.dining_table_id
        and t.is_active
    ) then 'table_inactive'
    when exists (
      select 1 from public.table_sessions s
      where s.restaurant_id = p_session.restaurant_id
        and s.dining_table_id = p_session.dining_table_id
        and s.status = 'open'
    ) then 'table_busy'
    else null
  end;
$$;

-- As in 20260917100200_bill_payments_and_void, plus the kind of order and when it was handed over.
create or replace function public.admin_get_bill(p_bill_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_session public.table_sessions;
  v_restaurant public.restaurants;
  v_blocker text;
begin
  select * into v_bill
  from public.bills b
  where b.id = p_bill_id and b.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  select * into v_session from public.table_sessions s where s.id = v_bill.session_id;
  select * into v_restaurant from public.restaurants r where r.id = v_bill.restaurant_id;
  v_blocker := private.reopen_blocker(v_bill, v_session, v_restaurant.reopen_window_minutes);

  return jsonb_build_object(
    'now', now(),
    'bill', private.bill_document(v_bill),
    'session', jsonb_build_object(
      'id', v_session.id,
      'status', v_session.status,
      'opened_at', v_session.opened_at,
      'order_type', v_session.order_type,
      'handed_over_at', v_session.handed_over_at
    ),
    'payments', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', p.id,
          'mode', p.mode,
          'amount_paise', p.amount_paise,
          'reference', p.reference,
          'is_void', p.is_void,
          'created_at', p.created_at,
          'recorded_by_name', (
            select m.display_name from public.restaurant_members m
            where m.restaurant_id = p.restaurant_id and m.user_id = p.recorded_by
          )
        )
        order by p.created_at, p.amount_paise desc, p.id
      )
      from public.bill_payments p
      where p.restaurant_id = v_bill.restaurant_id and p.bill_id = v_bill.id
    ), '[]'::jsonb),
    'audit', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', a.id,
          'action', a.action,
          'actor_label', a.actor_label,
          'actor_role', a.actor_role,
          'reason', a.reason,
          'before', a.before,
          'after', a.after,
          'created_at', a.created_at
        )
        order by a.created_at, a.action
      )
      from public.audit_logs a
      where a.restaurant_id = v_bill.restaurant_id
        and (
          (a.entity_type = 'bill' and a.entity_id = v_bill.id)
          or (a.entity_type = 'table_session' and a.entity_id = v_bill.session_id)
        )
    ), '[]'::jsonb),
    'reopen', jsonb_build_object(
      'allowed', v_blocker is null,
      'blocker', v_blocker,
      'until', case
        when v_restaurant.reopen_window_minutes > 0
          then v_bill.generated_at + make_interval(mins => v_restaurant.reopen_window_minutes)
        else null
      end
    ),
    'features', jsonb_build_object(
      'split_payments', private.has_feature(v_bill.restaurant_id, 'split_payments')
    ),
    'print', private.bill_print_settings(v_restaurant)
  );
end;
$$;

-- As in 20261021100000_support_sessions, plus takeaway: a reopened order is no longer handed over,
-- so it is back on the board.
create or replace function public.admin_void_bill(p_bill_id uuid, p_reason text, p_reopen boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_session public.table_sessions;
  v_restaurant public.restaurants;
  v_reason text;
  v_blocker text;
  v_reopen boolean := coalesce(p_reopen, false);
  v_waiter public.waiters;
  v_restored boolean := false;
begin
  perform private.refuse_in_support_session(v_ctx);
  select * into v_bill
  from public.bills b
  where b.id = p_bill_id and b.restaurant_id = v_ctx.restaurant_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  v_session := private.locked_session(v_ctx, v_bill.session_id, true);
  select * into v_bill from public.bills b where b.id = p_bill_id for update;

  if v_bill.status = 'void' then
    return jsonb_build_object(
      'bill_id', v_bill.id, 'status', 'void', 'changed', false, 'reopened', false
    );
  end if;
  v_reason := private.reason(p_reason);

  select * into v_restaurant from public.restaurants r where r.id = v_bill.restaurant_id;
  if v_reopen then
    v_blocker := private.reopen_blocker(v_bill, v_session, v_restaurant.reopen_window_minutes);
    if v_blocker is not null then
      perform private.fail('REOPEN_NOT_ALLOWED', v_blocker);
    end if;
  end if;

  update public.bills
  set status = 'void', void_reason = v_reason, voided_by = v_ctx.user_id, voided_at = now()
  where id = v_bill.id;
  update public.bill_payments
  set is_void = true
  where restaurant_id = v_bill.restaurant_id and bill_id = v_bill.id;

  perform private.audit_as(
    v_ctx, 'bill.voided', 'bill', v_bill.id,
    jsonb_build_object(
      'status', v_bill.status,
      'payment_status', v_bill.payment_status,
      'invoice_number', v_bill.invoice_number,
      'grand_total_paise', v_bill.grand_total_paise
    ),
    jsonb_build_object('status', 'void', 'reopen', v_reopen),
    v_reason
  );

  if v_reopen then
    update public.table_sessions
    set status = 'open', billed_at = null,
        assigned_waiter_id = null, assigned_at = null, assigned_by = null,
        handed_over_at = null, handed_over_by = null
    where id = v_session.id;
    perform private.audit_as(
      v_ctx, 'session.reopened', 'table_session', v_session.id,
      jsonb_build_object('status', 'billed', 'invoice_number', v_bill.invoice_number),
      jsonb_build_object('status', 'open', 'table', v_session.table_label_snapshot),
      v_reason
    );

    if v_bill.waiter_id is not null then
      select * into v_waiter
      from public.waiters w
      where w.restaurant_id = v_bill.restaurant_id and w.id = v_bill.waiter_id
      for update;
      if v_waiter.is_active and v_waiter.on_duty
        and cardinality(private.waiter_open_tables(v_bill.restaurant_id, v_waiter.id, v_session.id))
          < v_restaurant.max_tables_per_waiter
      then
        perform private.start_assignment(v_ctx, v_session.id, v_waiter.id);
        v_restored := true;
        perform private.audit_as(
          v_ctx, 'waiter.assigned', 'table_session', v_session.id, null,
          jsonb_build_object(
            'waiter_id', v_waiter.id, 'waiter_name', v_waiter.full_name,
            'table', v_session.table_label_snapshot, 'via', 'reopen'
          )
        );
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'bill_id', v_bill.id,
    'status', 'void',
    'changed', true,
    'reopened', v_reopen,
    'session_id', v_session.id,
    'assigned_waiter_id', case when v_restored then v_waiter.id else null end
  );
end;
$$;

-- ─── Settings ───────────────────────────────────────────────────────────────
-- As in 20261021100000_support_sessions, plus the usual packing charge. A support session may not
-- change it, as with the service charge.
create or replace function public.admin_update_settings(p_patch jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_text_keys text[] := array[
    'name', 'legal_name', 'address_line', 'city', 'state', 'pincode', 'phone', 'email',
    'logo_path', 'accent_color', 'gstin', 'fssai_license', 'invoice_prefix',
    'bill_footer_text', 'upi_vpa', 'upi_payee_name'
  ];
  v_enum_keys text[] := array['gst_mode', 'paper_width'];
  v_int_keys text[] := array[
    'gst_rate_bps', 'service_charge_bps', 'packing_charge_paise', 'customer_cancel_window_seconds',
    'max_tables_per_waiter', 'reopen_window_minutes', 'business_day_start_hour'
  ];
  v_bool_keys text[] := array[
    'prices_include_tax', 'service_charge_enabled', 'show_upi_qr_on_bill',
    'require_first_order_approval', 'staff_can_remove_served_items', 'print_waiter_on_bill'
  ];
  v_patch jsonb := '{}';
  v_key text;
  v_value text;
  v_old public.restaurants%rowtype;
  v_new public.restaurants%rowtype;
  v_before jsonb;
  v_after jsonb;
  v_constraint text;
begin
  perform private.assert_full_access(v_ctx.restaurant_id);
  perform private.assert_keys(p_patch, v_text_keys || v_enum_keys || v_int_keys || v_bool_keys);

  -- Type-check and normalise every key.
  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key = any (v_text_keys) then
      v_value := nullif(btrim(private.json_text(p_patch, v_key)), '');
      v_value := case v_key
        when 'name' then private.tidy_text(v_value)
        when 'gstin' then upper(v_value)
        when 'upi_vpa' then lower(v_value)
        when 'accent_color' then lower(v_value)
        else v_value
      end;
      v_patch := v_patch || jsonb_build_object(v_key, v_value);
    elsif v_key = any (v_enum_keys) then
      if private.json_text(p_patch, v_key) is null then
        perform private.fail('INVALID_INPUT', v_key);
      end if;
      v_patch := v_patch || jsonb_build_object(v_key, p_patch -> v_key);
    elsif v_key = any (v_int_keys) then
      v_patch := v_patch || jsonb_build_object(v_key, private.json_int(p_patch, v_key));
    else
      v_patch := v_patch || jsonb_build_object(v_key, private.json_bool(p_patch, v_key));
    end if;
  end loop;

  select * into v_old from public.restaurants r where r.id = v_ctx.restaurant_id for update;
  begin
    v_new := jsonb_populate_record(v_old, v_patch);
  exception when invalid_text_representation or numeric_value_out_of_range then
    perform private.fail('INVALID_INPUT');
  end;

  -- Rules beyond the column checks.
  if v_new.name is null then
    perform private.fail('INVALID_INPUT', 'name');
  end if;
  if v_new.accent_color is null or v_new.invoice_prefix is null then
    perform private.fail('INVALID_INPUT', case when v_new.accent_color is null then 'accent_color' else 'invoice_prefix' end);
  end if;
  if v_new.email is not null and v_new.email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    perform private.fail('INVALID_INPUT', 'email');
  end if;
  if v_new.logo_path is not null
     and v_new.logo_path !~ ('^' || v_ctx.restaurant_id::text || '/[A-Za-z0-9._-]{1,100}$') then
    perform private.fail('INVALID_IMAGE_PATH');
  end if;
  if v_new.show_upi_qr_on_bill then
    if not v_old.show_upi_qr_on_bill and not private.has_feature(v_ctx.restaurant_id, 'upi_qr_on_bill') then
      perform private.fail('FEATURE_NOT_IN_PLAN', 'upi_qr_on_bill');
    end if;
    if v_new.upi_vpa is null then
      perform private.fail('UPI_VPA_REQUIRED');
    end if;
  end if;

  begin
    update public.restaurants r
      set name = v_new.name,
          legal_name = v_new.legal_name,
          address_line = v_new.address_line,
          city = v_new.city,
          state = v_new.state,
          pincode = v_new.pincode,
          phone = v_new.phone,
          email = v_new.email,
          logo_path = v_new.logo_path,
          accent_color = v_new.accent_color,
          gstin = v_new.gstin,
          fssai_license = v_new.fssai_license,
          gst_mode = v_new.gst_mode,
          gst_rate_bps = v_new.gst_rate_bps,
          prices_include_tax = v_new.prices_include_tax,
          service_charge_enabled = v_new.service_charge_enabled,
          service_charge_bps = v_new.service_charge_bps,
          packing_charge_paise = v_new.packing_charge_paise,
          invoice_prefix = v_new.invoice_prefix,
          bill_footer_text = v_new.bill_footer_text,
          paper_width = v_new.paper_width,
          show_upi_qr_on_bill = v_new.show_upi_qr_on_bill,
          upi_vpa = v_new.upi_vpa,
          upi_payee_name = v_new.upi_payee_name,
          require_first_order_approval = v_new.require_first_order_approval,
          customer_cancel_window_seconds = v_new.customer_cancel_window_seconds,
          max_tables_per_waiter = v_new.max_tables_per_waiter,
          staff_can_remove_served_items = v_new.staff_can_remove_served_items,
          print_waiter_on_bill = v_new.print_waiter_on_bill,
          reopen_window_minutes = v_new.reopen_window_minutes,
          business_day_start_hour = v_new.business_day_start_hour
      where r.id = v_ctx.restaurant_id;
  exception when check_violation then
    get stacked diagnostics v_constraint = constraint_name;
    perform private.fail('INVALID_INPUT', v_constraint);
  end;

  select jsonb_object_agg(k, to_jsonb(v_old) -> k), jsonb_object_agg(k, to_jsonb(v_new) -> k)
    into v_before, v_after
    from jsonb_object_keys(v_patch) as k
    where (to_jsonb(v_old) -> k) is distinct from (to_jsonb(v_new) -> k);

  -- In a support session, what moves money stays the owner's (SA-49).
  if v_ctx.support_session_id is not null then
    select k into v_key
      from jsonb_object_keys(coalesce(v_after, '{}')) as k
      where k = any (array[
        'gst_mode', 'gst_rate_bps', 'prices_include_tax', 'service_charge_enabled',
        'service_charge_bps', 'packing_charge_paise', 'gstin', 'fssai_license', 'legal_name',
        'invoice_prefix',
        'upi_vpa', 'upi_payee_name', 'show_upi_qr_on_bill', 'reopen_window_minutes',
        'staff_can_remove_served_items', 'business_day_start_hour'
      ])
      limit 1;
    if v_key is not null then
      perform private.fail('SUPPORT_REFUSED', v_key);
    end if;
  end if;
  -- A logo replaced under the same name changes no column; a session's is
  -- still listed for the owner (SA-50).
  if v_after is null and p_patch ? 'logo_path' then
    perform private.audit_support(
      v_ctx, 'settings.logo_replaced', 'restaurant', v_ctx.restaurant_id,
      jsonb_build_object('logo_path', v_new.logo_path)
    );
  end if;

  if v_after is not null then
    perform private.audit_as(
      v_ctx, 'settings.updated', 'restaurant', v_ctx.restaurant_id, v_before, v_after
    );
  end if;
end;
$$;

-- ─── Total orders and reports ───────────────────────────────────────────────
-- As in 20260919100300_board_and_total_orders_cores, plus the order_type filter for both views, the
-- kind of order on each row, and the takeaway bills and their total in the summary.
create or replace function private.total_orders_json(p_restaurant_id uuid, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_restaurant public.restaurants;
  v_today date;
  v_from date;
  v_to date;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_table_id uuid;
  v_waiter_id uuid;
  v_payment_status text;
  v_payment_mode text;
  v_order_type text;
  v_invoice text;
  v_show_void boolean := true;
  v_view text;
  v_page bigint := 1;
  v_page_size constant int := 50;
  v_summary jsonb;
  v_rows jsonb;
  v_total bigint;
  v_ids uuid[];
begin
  perform private.assert_keys(
    v_filters,
    array['from', 'to', 'table_id', 'waiter_id', 'payment_status', 'payment_mode', 'invoice',
          'show_void', 'view', 'page', 'order_type']
  );
  select * into v_restaurant from public.restaurants r where r.id = p_restaurant_id;

  v_today := (
    private.business_day_start(now(), v_restaurant.timezone, v_restaurant.business_day_start_hour)
      at time zone v_restaurant.timezone
  )::date;
  v_from := coalesce(private.json_date(v_filters, 'from'), v_today);
  v_to := coalesce(private.json_date(v_filters, 'to'), v_from);
  if v_to < v_from or v_to - v_from > 366 then
    perform private.fail('INVALID_INPUT', 'to');
  end if;
  select b.starts_at, b.ends_at into v_starts_at, v_ends_at
  from private.business_day_bounds(
    v_from, v_to, v_restaurant.timezone, v_restaurant.business_day_start_hour
  ) as b;

  if coalesce(jsonb_typeof(v_filters -> 'table_id'), 'null') <> 'null' then
    v_table_id := private.json_uuid(v_filters, 'table_id');
  end if;
  if coalesce(jsonb_typeof(v_filters -> 'waiter_id'), 'null') <> 'null' then
    v_waiter_id := private.json_uuid(v_filters, 'waiter_id');
  end if;
  v_payment_status := private.json_text(v_filters, 'payment_status');
  if v_payment_status is not null and v_payment_status not in ('paid', 'unpaid') then
    perform private.fail('INVALID_INPUT', 'payment_status');
  end if;
  v_payment_mode := private.json_text(v_filters, 'payment_mode');
  if v_payment_mode is not null and v_payment_mode not in ('cash', 'upi', 'card', 'other') then
    perform private.fail('INVALID_INPUT', 'payment_mode');
  end if;
  v_order_type := private.json_text(v_filters, 'order_type');
  if v_order_type is not null and v_order_type not in ('dine_in', 'takeaway') then
    perform private.fail('INVALID_INPUT', 'order_type');
  end if;
  v_invoice := private.tidy_text(private.json_text(v_filters, 'invoice'));
  if length(v_invoice) > 40 then
    perform private.fail('INVALID_INPUT', 'invoice');
  end if;
  if coalesce(jsonb_typeof(v_filters -> 'show_void'), 'null') <> 'null' then
    v_show_void := private.json_bool(v_filters, 'show_void');
  end if;
  v_view := coalesce(private.json_text(v_filters, 'view'), 'bills');
  if v_view not in ('bills', 'closed_unbilled') then
    perform private.fail('INVALID_INPUT', 'view');
  end if;
  if coalesce(jsonb_typeof(v_filters -> 'page'), 'null') <> 'null' then
    v_page := private.json_int(v_filters, 'page');
    if v_page not between 1 and 10000 then
      perform private.fail('INVALID_INPUT', 'page');
    end if;
  end if;

  -- Ids of the bills in range matching the filters, void ones included; each
  -- use below decides whether they count.
  select coalesce(array_agg(b.id), '{}')
  into v_ids
  from public.bills b
  join public.table_sessions s on s.restaurant_id = b.restaurant_id and s.id = b.session_id
  where b.restaurant_id = v_restaurant.id
    and b.generated_at >= v_starts_at and b.generated_at < v_ends_at
    and (v_table_id is null or s.dining_table_id = v_table_id)
    and (v_waiter_id is null or b.waiter_id = v_waiter_id)
    and (v_order_type is null or b.order_type::text = v_order_type)
    and (v_payment_status is null or b.payment_status::text = v_payment_status)
    and (
      v_payment_mode is null
      or exists (
        select 1 from public.bill_payments p
        where p.restaurant_id = b.restaurant_id and p.bill_id = b.id and p.mode::text = v_payment_mode
      )
    )
    and (
      v_invoice is null
      or strpos(lower(b.invoice_number), lower(v_invoice)) > 0
    );

  select jsonb_build_object(
    'bills', count(*),
    'orders', coalesce(sum((
      select count(*) from public.orders o
      where o.restaurant_id = b.restaurant_id and o.session_id = b.session_id and o.status = 'accepted'
    )), 0),
    'items', coalesce(sum((
      select coalesce(sum((l ->> 'qty')::bigint), 0) from jsonb_array_elements(b.line_items) as l
    )), 0),
    'gross_paise', coalesce(sum(b.subtotal_paise), 0),
    'discount_paise', coalesce(sum(b.discount_paise), 0),
    'tax_paise', coalesce(sum(b.total_tax_paise), 0),
    'total_paise', coalesce(sum(b.grand_total_paise), 0),
    'collected_paise', coalesce(sum((
      select coalesce(sum(p.amount_paise), 0) from public.bill_payments p
      where p.restaurant_id = b.restaurant_id and p.bill_id = b.id and not p.is_void
        and (v_payment_mode is null or p.mode::text = v_payment_mode)
    )), 0),
    'unpaid_bills', count(*) filter (where b.payment_status = 'unpaid'),
    'takeaway_bills', count(*) filter (where b.order_type = 'takeaway'),
    'takeaway_paise', coalesce(
      sum(b.grand_total_paise) filter (where b.order_type = 'takeaway'), 0
    ),
    'void_bills', (
      select count(*) from public.bills v
      where v.restaurant_id = v_restaurant.id and v.id = any (v_ids) and v.status = 'void'
    ),
    'closed_unbilled', (
      select count(*) from public.table_sessions s
      where s.restaurant_id = v_restaurant.id and s.status = 'closed_unbilled'
        and s.closed_at >= v_starts_at and s.closed_at < v_ends_at
        and (v_table_id is null or s.dining_table_id = v_table_id)
        and (v_waiter_id is null or s.assigned_waiter_id = v_waiter_id)
        and (v_order_type is null or s.order_type::text = v_order_type)
    )
  )
  into v_summary
  from public.bills b
  where b.restaurant_id = v_restaurant.id and b.id = any (v_ids) and b.status = 'active';

  if v_view = 'bills' then
    select count(*) into v_total
    from public.bills b
    where b.restaurant_id = v_restaurant.id and b.id = any (v_ids)
      and (v_show_void or b.status = 'active');

    select coalesce(jsonb_agg(r.row order by r.generated_at desc, r.invoice_seq desc), '[]'::jsonb)
    into v_rows
    from (
      select b.generated_at, b.invoice_seq, jsonb_build_object(
        'id', b.id,
        'invoice_number', b.invoice_number,
        'status', b.status,
        'payment_status', b.payment_status,
        'table_label', b.table_label_snapshot,
        'order_type', b.order_type,
        'waiter_name', b.waiter_name_snapshot,
        'opened_at', s.opened_at,
        'generated_at', b.generated_at,
        'minutes', floor(extract(epoch from b.generated_at - s.opened_at) / 60)::int,
        'items', (
          select coalesce(sum((l ->> 'qty')::bigint), 0) from jsonb_array_elements(b.line_items) as l
        ),
        'grand_total_paise', b.grand_total_paise,
        'modes', coalesce((
          select jsonb_agg(distinct p.mode)
          from public.bill_payments p
          where p.restaurant_id = b.restaurant_id and p.bill_id = b.id
        ), '[]'::jsonb),
        'generated_by_name', (
          select m.display_name from public.restaurant_members m
          where m.restaurant_id = b.restaurant_id and m.user_id = b.generated_by
        )
      ) as row
      from public.bills b
      join public.table_sessions s on s.restaurant_id = b.restaurant_id and s.id = b.session_id
      where b.restaurant_id = v_restaurant.id and b.id = any (v_ids)
        and (v_show_void or b.status = 'active')
      order by b.generated_at desc, b.invoice_seq desc
      limit v_page_size offset (v_page - 1) * v_page_size
    ) as r;
  else
    select count(*) into v_total
    from public.table_sessions s
    where s.restaurant_id = v_restaurant.id and s.status = 'closed_unbilled'
      and s.closed_at >= v_starts_at and s.closed_at < v_ends_at
      and (v_table_id is null or s.dining_table_id = v_table_id)
      and (v_waiter_id is null or s.assigned_waiter_id = v_waiter_id)
      and (v_order_type is null or s.order_type::text = v_order_type);

    select coalesce(jsonb_agg(r.row order by r.closed_at desc, r.id), '[]'::jsonb)
    into v_rows
    from (
      select s.closed_at, s.id, jsonb_build_object(
        'session_id', s.id,
        'table_label', s.table_label_snapshot,
        'order_type', s.order_type,
        'waiter_name', w.full_name,
        'opened_at', s.opened_at,
        'closed_at', s.closed_at,
        'closed_by_name', (
          select m.display_name from public.restaurant_members m
          where m.restaurant_id = s.restaurant_id and m.user_id = s.closed_by
        ),
        'reason', s.close_reason
      ) as row
      from public.table_sessions s
      left join public.waiters w on w.restaurant_id = s.restaurant_id and w.id = s.assigned_waiter_id
      where s.restaurant_id = v_restaurant.id and s.status = 'closed_unbilled'
        and s.closed_at >= v_starts_at and s.closed_at < v_ends_at
        and (v_table_id is null or s.dining_table_id = v_table_id)
        and (v_waiter_id is null or s.assigned_waiter_id = v_waiter_id)
        and (v_order_type is null or s.order_type::text = v_order_type)
      order by s.closed_at desc, s.id
      limit v_page_size offset (v_page - 1) * v_page_size
    ) as r;
  end if;

  return jsonb_build_object(
    'today', v_today,
    'from', v_from,
    'to', v_to,
    'view', v_view,
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'summary', v_summary,
    'rows', v_rows,
    'tables', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'label', t.label) order by t.sort_order, t.label)
      from public.dining_tables t
      where t.restaurant_id = v_restaurant.id
    ), '[]'::jsonb),
    'waiters', coalesce((
      select jsonb_agg(
        jsonb_build_object('id', w.id, 'name', w.full_name, 'is_active', w.is_active)
        order by w.is_active desc, w.full_name
      )
      from public.waiters w
      where w.restaurant_id = v_restaurant.id
    ), '[]'::jsonb)
  );
end;
$$;

-- As in 20260918100000_reports_sales, plus the packing charges, and the takeaway bills and their
-- total.
create or replace function private.sales_totals(p_restaurant_id uuid, p_bill_ids uuid[])
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'bills', count(*),
    'gross_paise', coalesce(sum(b.subtotal_paise), 0),
    'discount_paise', coalesce(sum(b.discount_paise), 0),
    'service_charge_paise', coalesce(sum(b.service_charge_paise), 0),
    'packing_charge_paise', coalesce(sum(b.packing_charge_paise), 0),
    'tax_paise', coalesce(sum(b.total_tax_paise), 0),
    'round_off_paise', coalesce(sum(b.round_off_paise), 0),
    'net_paise', coalesce(sum(b.taxable_paise), 0),
    'total_paise', coalesce(sum(b.grand_total_paise), 0),
    'average_paise', case
      when count(*) = 0 then 0
      else round(sum(b.grand_total_paise)::numeric / count(*))::bigint
    end,
    'takeaway_bills', count(*) filter (where b.order_type = 'takeaway'),
    'takeaway_paise', coalesce(
      sum(b.grand_total_paise) filter (where b.order_type = 'takeaway'), 0
    ),
    'unpaid_bills', count(*) filter (where b.payment_status = 'unpaid'),
    'unpaid_paise', coalesce(sum(b.grand_total_paise) filter (where b.payment_status = 'unpaid'), 0),
    'collected', (
      select jsonb_build_object(
        'cash', coalesce(sum(p.amount_paise) filter (where p.mode = 'cash'), 0),
        'upi', coalesce(sum(p.amount_paise) filter (where p.mode = 'upi'), 0),
        'card', coalesce(sum(p.amount_paise) filter (where p.mode = 'card'), 0),
        'other', coalesce(sum(p.amount_paise) filter (where p.mode = 'other'), 0)
      )
      from public.bill_payments p
      where p.restaurant_id = p_restaurant_id and p.bill_id = any (p_bill_ids) and not p.is_void
    )
  )
  from public.bills b
  where b.restaurant_id = p_restaurant_id and b.id = any (p_bill_ids);
$$;

-- As in 20260918100100_reports_items_tables, from visits to a table only.
create or replace function public.admin_report_tables(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_window private.report_scope;
  v_rows jsonb;
  v_overall jsonb;
begin
  perform private.assert_keys(v_filters, array['from', 'to', 'export']);
  v_window := private.report_window(v_ctx, v_filters, 'advanced_reports');

  with visits as (
    select
      s.dining_table_id,
      extract(epoch from b.generated_at - s.opened_at) / 60 as minutes,
      b.grand_total_paise
    from public.bills b
    join public.table_sessions s on s.restaurant_id = b.restaurant_id and s.id = b.session_id
    where b.restaurant_id = v_window.restaurant_id and b.status = 'active'
      and b.order_type = 'dine_in'
      and b.generated_at >= v_window.starts_at and b.generated_at < v_window.ends_at
  ),
  per_table as (
    select
      t.sort_order,
      t.label,
      count(v.dining_table_id) as sessions,
      jsonb_build_object(
        'table_id', t.id,
        'label', t.label,
        'is_active', t.is_active,
        'sessions', count(v.dining_table_id),
        'minutes', coalesce(round(avg(v.minutes)), 0)::int,
        'total_paise', coalesce(sum(v.grand_total_paise), 0),
        'average_paise', case
          when count(v.dining_table_id) = 0 then 0
          else round(sum(v.grand_total_paise)::numeric / count(v.dining_table_id))::bigint
        end
      ) as row
    from public.dining_tables t
    left join visits v on v.dining_table_id = t.id
    where t.restaurant_id = v_window.restaurant_id
      and (t.is_active or exists (select 1 from visits x where x.dining_table_id = t.id))
    group by t.id, t.label, t.is_active, t.sort_order
  ),
  rows as (
    select
      coalesce(jsonb_agg(p.row order by p.sessions desc, p.sort_order, p.label), '[]'::jsonb) as json,
      count(*) as tables
    from per_table p
  ),
  overall as (
    select
      count(*) as sessions,
      coalesce(round(avg(v.minutes)), 0)::int as minutes,
      coalesce(sum(v.grand_total_paise), 0) as total_paise
    from visits v
  )
  select
    rows.json,
    jsonb_build_object(
      'sessions', overall.sessions,
      'minutes', overall.minutes,
      'total_paise', overall.total_paise,
      'tables', rows.tables,
      'per_table', case
        when rows.tables = 0 then 0
        else round(overall.sessions::numeric / rows.tables, 2)
      end
    )
  into v_rows, v_overall
  from rows, overall;

  return jsonb_build_object(
    'today', v_window.today,
    'from', v_window.from_date,
    'to', v_window.to_date,
    'overall', v_overall,
    'tables', v_rows
  );
end;
$$;

-- ─── Usage ──────────────────────────────────────────────────────────────────
-- As in 20261023100000_usage, plus the takeaway bills; the average time is a table's alone.
create or replace function private.metrics_usage_rows(
  p_from date,
  p_to date,
  p_restaurant_id uuid default null,
  p_live boolean default false
)
returns setof public.metrics_usage_daily
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  v_today date;
  v_from date;
  v_to date;
  v_starts timestamptz;
  v_ends timestamptz;
begin
  for r in
    select x.id, x.timezone as tz, x.business_day_start_hour as h
    from public.restaurants x
    where (p_restaurant_id is null or x.id = p_restaurant_id)
      and (not p_live or x.id in (
        select o.restaurant_id from public.orders o where o.created_at >= now() - interval '3 days'
        union
        select b.restaurant_id from public.bills b where b.generated_at >= now() - interval '3 days'
        union
        select q.restaurant_id from public.service_requests q
        where q.created_at >= now() - interval '3 days'
      ))
  loop
    v_today := private.business_date(now(), r.tz, r.h);
    if p_live then
      v_from := greatest(p_from, v_today - 1);
      v_to := least(p_to, v_today);
    else
      v_from := p_from;
      v_to := least(p_to, v_today - 1);
    end if;
    continue when v_to < v_from;
    select b.starts_at, b.ends_at into v_starts, v_ends
    from private.business_day_bounds(v_from, v_to, r.tz, r.h) as b;

    return query
    with bill_days as (
      select
        ((b.generated_at at time zone r.tz) - make_interval(hours => r.h))::date as day,
        count(*)::int as bills,
        sum(b.grand_total_paise) as gmv,
        sum(b.discount_paise) as discount,
        sum(b.total_tax_paise) as tax,
        round(avg(extract(epoch from b.generated_at - s.opened_at) / 60)
          filter (where b.order_type = 'dine_in'))::int as minutes,
        sum(pay.cash) as cash,
        sum(pay.upi) as upi,
        sum(pay.card) as card,
        sum(pay.other) as other,
        sum(it.items)::int as items,
        (count(*) filter (where b.waiter_id is not null))::int as waiter_bills,
        (count(*) filter (where pay.n > 1))::int as split_bills,
        (count(*) filter (where b.order_type = 'takeaway'))::int as takeaway_bills
      from public.bills b
      join public.table_sessions s on s.id = b.session_id
      cross join lateral (
        select
          coalesce(sum(p.amount_paise) filter (where p.mode = 'cash'), 0) as cash,
          coalesce(sum(p.amount_paise) filter (where p.mode = 'upi'), 0) as upi,
          coalesce(sum(p.amount_paise) filter (where p.mode = 'card'), 0) as card,
          coalesce(sum(p.amount_paise) filter (where p.mode = 'other'), 0) as other,
          count(*) as n
        from public.bill_payments p
        where p.restaurant_id = r.id and p.bill_id = b.id and not p.is_void
      ) as pay
      cross join lateral (
        select coalesce(sum(i.quantity), 0) as items
        from public.order_items i
        join public.orders o on o.restaurant_id = i.restaurant_id and o.id = i.order_id
        where i.restaurant_id = r.id
          and i.session_id = b.session_id
          and o.status = 'accepted'
          and i.status in ('placed', 'preparing', 'ready', 'served')
      ) as it
      where b.restaurant_id = r.id
        and b.status = 'active'
        and b.generated_at >= v_starts and b.generated_at < v_ends
      group by 1
    ),
    placed as (
      select
        ((o.created_at at time zone r.tz) - make_interval(hours => r.h))::date as day,
        extract(hour from o.created_at at time zone r.tz)::int as hour,
        o.placed_via,
        o.guest_lang,
        exists (
          select 1 from public.order_items i
          where i.restaurant_id = r.id and i.session_id = o.session_id and i.order_id = o.id
            and i.addons_snapshot <> '[]'::jsonb
        ) as with_addons
      from public.orders o
      where o.restaurant_id = r.id
        and o.status = 'accepted'
        and o.created_at >= v_starts and o.created_at < v_ends
    ),
    placed_hours as (
      select pl.day, pl.hour, count(*)::int as n from placed pl group by pl.day, pl.hour
    ),
    order_days as (
      select
        pl.day,
        count(*)::int as orders,
        (count(*) filter (where pl.placed_via = 'customer'))::int as customer_orders,
        (count(*) filter (where pl.placed_via = 'staff'))::int as staff_orders,
        (count(*) filter (where pl.with_addons))::int as addon_orders,
        (count(*) filter (where pl.guest_lang = 'hi'))::int as hindi_orders,
        array(
          select coalesce((select h.n from placed_hours h where h.day = pl.day and h.hour = g), 0)
          from generate_series(0, 23) as g
          order by g
        ) as hourly
      from placed pl
      group by pl.day
    ),
    request_days as (
      select
        ((q.created_at at time zone r.tz) - make_interval(hours => r.h))::date as day,
        count(*)::int as requests
      from public.service_requests q
      where q.restaurant_id = r.id
        and q.created_at >= v_starts and q.created_at < v_ends
      group by 1
    ),
    days as (
      select day from bill_days
      union select day from order_days
      union select day from request_days
    )
    select
      r.id, d.day,
      coalesce(od.orders, 0), coalesce(od.customer_orders, 0), coalesce(od.staff_orders, 0),
      coalesce(bd.items, 0), coalesce(bd.bills, 0), bd.minutes, coalesce(bd.bills, 0),
      coalesce(bd.gmv, 0)::bigint, coalesce(bd.discount, 0)::bigint, coalesce(bd.tax, 0)::bigint,
      coalesce(bd.cash, 0)::bigint, coalesce(bd.upi, 0)::bigint, coalesce(bd.card, 0)::bigint,
      coalesce(bd.other, 0)::bigint,
      coalesce(rd.requests, 0), coalesce(od.hourly, array_fill(0, array[24])),
      coalesce(bd.waiter_bills, 0), coalesce(bd.split_bills, 0),
      coalesce(od.addon_orders, 0), coalesce(od.hindi_orders, 0),
      coalesce(bd.takeaway_bills, 0)
    from days d
    left join bill_days bd on bd.day = d.day
    left join order_days od on od.day = d.day
    left join request_days rd on rd.day = d.day
    where d.day between v_from and v_to;
  end loop;
end;
$$;

-- As in 20261023100000_usage, plus takeaway, from the summed `takeaway_bills`.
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

-- As in 20261023100000_usage, plus the takeaway bills.
create or replace function public.platform_restaurant_usage(p_restaurant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_to date;
  v_hour int;
  v_counts jsonb;
begin
  perform private.require_platform_permission('restaurants.view');
  select private.business_date(now(), r.timezone, r.business_day_start_hour) - 2,
    r.business_day_start_hour
  into v_to, v_hour
  from public.restaurants r where r.id = p_restaurant_id;
  if not found then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;

  -- The last 30 finished days: stored up to v_to, the last finished day live.
  select jsonb_build_object(
    'waiter_bills', coalesce(sum(u.waiter_bills), 0),
    'split_bills', coalesce(sum(u.split_bills), 0),
    'discount_paise', coalesce(sum(u.discount_paise), 0),
    'service_requests', coalesce(sum(u.service_requests), 0),
    'addon_orders', coalesce(sum(u.addon_orders), 0),
    'hindi_orders', coalesce(sum(u.hindi_orders), 0),
    'takeaway_bills', coalesce(sum(u.takeaway_bills), 0)
  )
  into v_counts
  from (
    select m.* from public.metrics_usage_daily m
    where m.restaurant_id = p_restaurant_id and m.business_day between v_to - 28 and v_to
    union all
    select l.* from private.metrics_usage_rows(v_to + 1, v_to + 1, p_restaurant_id, true) as l
  ) as u;

  return jsonb_build_object(
    'from', v_to - 83,
    'to', v_to,
    'start_hour', v_hour,
    'hours', coalesce((
      select jsonb_agg(jsonb_build_object('weekday', x.weekday, 'hour', x.hour, 'orders', x.orders)
        order by x.weekday, x.hour)
      from (
        select extract(isodow from m.business_day)::int as weekday, (h.idx - 1)::int as hour,
          sum(h.n)::int as orders
        from public.metrics_usage_daily m
        cross join lateral unnest(m.hourly_orders) with ordinality as h(n, idx)
        where m.restaurant_id = p_restaurant_id
          and m.business_day between v_to - 83 and v_to
          and h.n > 0
        group by 1, 2
      ) as x
    ), '[]'::jsonb),
    'limit_hits', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', x.kind, 'feature', x.feature, 'count', x.n, 'last_at', x.last_at
      ) order by x.last_at desc)
      from (
        select e.kind, e.feature, count(*) as n, max(e.created_at) as last_at
        from public.plan_limit_events e
        where e.restaurant_id = p_restaurant_id and e.created_at >= now() - interval '90 days'
        group by e.kind, e.feature
      ) as x
    ), '[]'::jsonb),
    'features_from', v_to - 28,
    'features_to', v_to + 1,
    'features', private.restaurant_features(p_restaurant_id, v_to - 28, v_to + 1, v_counts)
  );
end;
$$;

-- As in 20261101100100_close_account, plus the takeaway bills. Table time: each day's average is
-- weighted by its tables' bills, as only those are in it.
create or replace function public.platform_usage_report(
  p_from date,
  p_to date,
  p_compare boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_start date;
  v_live public.metrics_usage_daily[];
  v_result jsonb;
  v_days jsonb;
  v_hours jsonb;
begin
  perform private.require_platform_permission('insights.view');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 366 then
    perform private.fail('INVALID_INPUT', 'dates');
  end if;
  v_start := case when p_compare then p_from - (p_to - p_from + 1) else p_from end;
  v_live := array(select l from private.metrics_usage_rows(v_start, p_to, null, true) as l);

  -- Materialized: each restaurant's today once, not once per stored day.
  with r as materialized (
    select
      x.id, x.name,
      nullif(btrim(x.city), '') as city,
      nullif(btrim(x.state), '') as region,
      p.code as plan_code, p.name as plan_name,
      private.business_date(now(), x.timezone, x.business_day_start_hour) as today,
      -- By business date, like the days counted: one opened at 1 am belongs to the day before.
      private.business_date(x.created_at, x.timezone, x.business_day_start_hour) <= p_to
        and not exists (
          select 1 from public.restaurant_closures c
          where c.restaurant_id = x.id
            and private.business_date(c.closed_at, x.timezone, x.business_day_start_hour) < p_from
        ) as counted
    from public.restaurants x
    left join public.restaurant_subscriptions s on s.restaurant_id = x.id
    left join public.plans p on p.id = s.plan_id
  ),
  days as (
    select m.*
    from public.metrics_usage_daily m
    join r on r.id = m.restaurant_id
    where m.business_day between v_start and p_to and m.business_day <= r.today - 2
    union all
    select l.* from unnest(v_live) as l
  ),
  per as (
    select
      d.restaurant_id,
      coalesce(sum(d.orders) filter (where d.business_day >= p_from), 0) as orders,
      coalesce(sum(d.customer_orders) filter (where d.business_day >= p_from), 0) as customer_orders,
      coalesce(sum(d.staff_orders) filter (where d.business_day >= p_from), 0) as staff_orders,
      coalesce(sum(d.items) filter (where d.business_day >= p_from), 0) as items,
      coalesce(sum(d.bills) filter (where d.business_day >= p_from), 0) as bills,
      coalesce(sum(d.gmv_paise) filter (where d.business_day >= p_from), 0) as gmv_paise,
      coalesce(sum(d.discount_paise) filter (where d.business_day >= p_from), 0) as discount_paise,
      coalesce(sum(d.paid_cash_paise) filter (where d.business_day >= p_from), 0) as cash,
      coalesce(sum(d.paid_upi_paise) filter (where d.business_day >= p_from), 0) as upi,
      coalesce(sum(d.paid_card_paise) filter (where d.business_day >= p_from), 0) as card,
      coalesce(sum(d.paid_other_paise) filter (where d.business_day >= p_from), 0) as other,
      -- Table time: each day's average weighted by its tables' bills (SA-62).
      coalesce(sum(d.avg_session_minutes * (d.sessions_billed - d.takeaway_bills))
        filter (where d.business_day >= p_from), 0) as table_minutes,
      coalesce(sum(d.sessions_billed - d.takeaway_bills)
        filter (where d.business_day >= p_from and d.avg_session_minutes is not null), 0)
        as timed_bills,
      coalesce(sum(d.service_requests) filter (where d.business_day >= p_from), 0)
        as service_requests,
      coalesce(sum(d.waiter_bills) filter (where d.business_day >= p_from), 0) as waiter_bills,
      coalesce(sum(d.split_bills) filter (where d.business_day >= p_from), 0) as split_bills,
      coalesce(sum(d.addon_orders) filter (where d.business_day >= p_from), 0) as addon_orders,
      coalesce(sum(d.hindi_orders) filter (where d.business_day >= p_from), 0) as hindi_orders,
      coalesce(sum(d.takeaway_bills) filter (where d.business_day >= p_from), 0) as takeaway_bills,
      coalesce(sum(d.orders) filter (where d.business_day < p_from), 0) as prev_orders,
      coalesce(sum(d.customer_orders) filter (where d.business_day < p_from), 0)
        as prev_customer_orders,
      coalesce(sum(d.staff_orders) filter (where d.business_day < p_from), 0) as prev_staff_orders,
      coalesce(sum(d.items) filter (where d.business_day < p_from), 0) as prev_items,
      coalesce(sum(d.bills) filter (where d.business_day < p_from), 0) as prev_bills,
      coalesce(sum(d.gmv_paise) filter (where d.business_day < p_from), 0) as prev_gmv_paise
    from days d
    group by d.restaurant_id
  ),
  listed as (
    select r.*, coalesce(p.orders, 0) as orders, coalesce(p.gmv_paise, 0) as gmv_paise
    from r
    left join per p on p.restaurant_id = r.id
    where r.counted
  ),
  ranked as (
    select p.restaurant_id as id, r.name, r.city, p.orders, p.gmv_paise
    from per p
    join r on r.id = p.restaurant_id
    where p.orders > 0 or p.gmv_paise > 0
  ),
  paid as (
    -- Active Paid restaurants: paid now and an accepted order in the dates.
    select private.restaurant_features(p.restaurant_id, p_from, p_to, jsonb_build_object(
      'waiter_bills', p.waiter_bills, 'split_bills', p.split_bills,
      'discount_paise', p.discount_paise, 'service_requests', p.service_requests,
      'addon_orders', p.addon_orders, 'hindi_orders', p.hindi_orders,
      'takeaway_bills', p.takeaway_bills
    )) as used
    from per p
    join public.restaurants x on x.id = p.restaurant_id
    left join public.restaurant_subscriptions s on s.restaurant_id = x.id
    cross join lateral private.restaurant_access(x.id) as a
    where p.orders > 0
      and private.subscription_state(x.status::text, a.state, s.status::text, s.source::text) = 'paid'
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'previous_from', case when p_compare then v_start end,
    'previous_to', case when p_compare then p_from - 1 end,
    'totals', (
      select jsonb_build_object(
        'restaurants', (select count(*) from r where r.counted),
        'active', count(*) filter (where p.orders > 0),
        'orders', coalesce(sum(p.orders), 0),
        'customer_orders', coalesce(sum(p.customer_orders), 0),
        'staff_orders', coalesce(sum(p.staff_orders), 0),
        'items', coalesce(sum(p.items), 0),
        'bills', coalesce(sum(p.bills), 0),
        'gmv_paise', coalesce(sum(p.gmv_paise), 0),
        'discount_paise', coalesce(sum(p.discount_paise), 0),
        'collected', jsonb_build_object(
          'cash', coalesce(sum(p.cash), 0), 'upi', coalesce(sum(p.upi), 0),
          'card', coalesce(sum(p.card), 0), 'other', coalesce(sum(p.other), 0)
        ),
        'table_minutes', case when sum(p.timed_bills) > 0
          then round(sum(p.table_minutes) / sum(p.timed_bills)) end,
        'service_requests', coalesce(sum(p.service_requests), 0)
      )
      from per p
    ),
    'previous', case when p_compare then (
      select jsonb_build_object(
        'active', count(*) filter (where p.prev_orders > 0),
        'orders', coalesce(sum(p.prev_orders), 0),
        'customer_orders', coalesce(sum(p.prev_customer_orders), 0),
        'staff_orders', coalesce(sum(p.prev_staff_orders), 0),
        'items', coalesce(sum(p.prev_items), 0),
        'bills', coalesce(sum(p.prev_bills), 0),
        'gmv_paise', coalesce(sum(p.prev_gmv_paise), 0)
      )
      from per p
    ) end,
    'by_city', (
      select coalesce(jsonb_agg(g order by g.gmv_paise desc, g.restaurants desc), '[]'::jsonb)
      from (
        select
          mode() within group (order by l.city) as name, count(*) as restaurants,
          count(*) filter (where l.orders > 0) as active,
          sum(l.orders) as orders, sum(l.gmv_paise) as gmv_paise
        from listed l
        group by lower(l.city)
      ) as g
    ),
    'by_state', (
      select coalesce(jsonb_agg(g order by g.gmv_paise desc, g.restaurants desc), '[]'::jsonb)
      from (
        select
          mode() within group (order by l.region) as name, count(*) as restaurants,
          count(*) filter (where l.orders > 0) as active,
          sum(l.orders) as orders, sum(l.gmv_paise) as gmv_paise
        from listed l
        group by lower(l.region)
      ) as g
    ),
    'by_plan', (
      select coalesce(jsonb_agg(g order by g.gmv_paise desc, g.restaurants desc), '[]'::jsonb)
      from (
        select
          l.plan_code as code, l.plan_name as name, count(*) as restaurants,
          count(*) filter (where l.orders > 0) as active,
          sum(l.orders) as orders, sum(l.gmv_paise) as gmv_paise
        from listed l
        group by l.plan_code, l.plan_name
      ) as g
    ),
    'top_gmv', (
      select coalesce(jsonb_agg(t order by t.gmv_paise desc, t.name, t.id), '[]'::jsonb)
      from (
        select * from ranked where gmv_paise > 0 order by gmv_paise desc, name, id limit 10
      ) as t
    ),
    'bottom_gmv', (
      select coalesce(jsonb_agg(t order by t.gmv_paise, t.name, t.id), '[]'::jsonb)
      from (
        select * from ranked where orders > 0 order by gmv_paise, name, id limit 10
      ) as t
    ),
    'top_orders', (
      select coalesce(jsonb_agg(t order by t.orders desc, t.name, t.id), '[]'::jsonb)
      from (
        select * from ranked where orders > 0 order by orders desc, name, id limit 10
      ) as t
    ),
    'bottom_orders', (
      select coalesce(jsonb_agg(t order by t.orders, t.name, t.id), '[]'::jsonb)
      from (
        select * from ranked where orders > 0 order by orders, name, id limit 10
      ) as t
    ),
    'features', jsonb_build_object(
      'restaurants', (select count(*) from paid),
      'used', (
        select coalesce(jsonb_object_agg(f.key, f.n), '{}'::jsonb)
        from (
          select e.key, count(*) filter (where e.value = 'true'::jsonb) as n
          from paid
          cross join lateral jsonb_each(paid.used) as e
          group by e.key
        ) as f
      )
    )
  )
  into v_result;

  -- GMV and orders by business day.
  select coalesce(jsonb_agg(jsonb_build_object(
    'day', x.day, 'gmv_paise', x.gmv_paise, 'orders', x.orders
  ) order by x.day), '[]'::jsonb)
  into v_days
  from (
    with stored as materialized (
      select x.id,
        private.business_date(now(), x.timezone, x.business_day_start_hour) - 2 as last_day
      from public.restaurants x
    )
    select d.business_day as day, sum(d.gmv_paise) as gmv_paise, sum(d.orders) as orders
    from (
      select m.business_day, m.gmv_paise, m.orders
      from public.metrics_usage_daily m
      join stored on stored.id = m.restaurant_id
      where m.business_day between p_from and p_to and m.business_day <= stored.last_day
      union all
      select l.business_day, l.gmv_paise, l.orders
      from unnest(v_live) as l
      where l.business_day >= p_from
    ) as d
    group by d.business_day
  ) as x;

  -- Accepted orders by the business day's weekday and the restaurant's clock
  -- hour (SA-62).
  select coalesce(jsonb_agg(jsonb_build_object(
    'weekday', x.weekday, 'hour', x.hour, 'orders', x.orders
  ) order by x.weekday, x.hour), '[]'::jsonb)
  into v_hours
  from (
    with stored as materialized (
      select x.id,
        private.business_date(now(), x.timezone, x.business_day_start_hour) - 2 as last_day
      from public.restaurants x
    )
    select extract(isodow from d.business_day)::int as weekday, (h.idx - 1)::int as hour,
      sum(h.n)::int as orders
    from (
      select m.business_day, m.hourly_orders
      from public.metrics_usage_daily m
      join stored on stored.id = m.restaurant_id
      where m.business_day between p_from and p_to and m.orders > 0
        and m.business_day <= stored.last_day
      union all
      select l.business_day, l.hourly_orders
      from unnest(v_live) as l
      where l.business_day >= p_from and l.orders > 0
    ) as d
    cross join lateral unnest(d.hourly_orders) with ordinality as h(n, idx)
    where h.n > 0
    group by 1, 2
  ) as x;

  return v_result || jsonb_build_object('days', v_days, 'hours', v_hours);
end;
$$;

-- As in 20261028100000_offers: "Open tables now" leaves takeaway orders out.
create or replace function public.platform_home(p_period text default 'today')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_money boolean;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_from date;
  v_counts jsonb;
  v_mrr bigint;
  v_mrr_before bigint;
  v_collected jsonb;
  v_gmv bigint;
  v_orders bigint;
  v_open bigint;
  v_mrr_series jsonb;
  v_usage_series jsonb;
  v_new_series jsonb;
  v_last date;
begin
  perform private.require_platform_permission('restaurants.view');
  v_money := private.has_platform_permission('money.view');
  if p_period is null or p_period not in ('today', 'month') then
    perform private.fail('INVALID_INPUT', 'period');
  end if;
  v_from := case when p_period = 'today' then v_today else date_trunc('month', v_today)::date end;

  with states as (
    select st.state, private.restaurant_mrr_paise(st.state, p, s.billing_cycle, s.effective_monthly_paise) as mrr
    from public.restaurants r
    left join public.restaurant_subscriptions s on s.restaurant_id = r.id
    left join public.plans p on p.id = s.plan_id
    cross join lateral private.restaurant_access(r.id) as a
    cross join lateral (
      select private.subscription_state(r.status::text, a.state, s.status::text, s.source::text) as state
    ) as st
  )
  select
    jsonb_build_object(
      'total', count(*),
      'paid', count(*) filter (where state = 'paid'),
      'trial', count(*) filter (where state = 'trial'),
      'payment_failed', count(*) filter (where state = 'payment_failed'),
      'read_only', count(*) filter (where state = 'read_only'),
      'suspended', count(*) filter (where state = 'suspended'),
      'cancelled', count(*) filter (where state = 'cancelled')
    ),
    coalesce(sum(mrr), 0)
  into v_counts, v_mrr
  from states;

  -- The same India date a month ago, from that night's snapshot.
  select sum(m.mrr_paise) into v_mrr_before
  from public.metrics_subscription_daily m
  where m.day = (v_today - interval '1 month')::date;

  select jsonb_build_object(
    'base_paise', coalesce(sum(p.base_paise), 0),
    'gst_paise', coalesce(sum(p.gst_paise), 0),
    'count', count(*)
  )
  into v_collected
  from public.subscription_payments p
  where p.created_at >= v_from::timestamp at time zone 'Asia/Kolkata'
    and p.created_at < (v_today + 1)::timestamp at time zone 'Asia/Kolkata';

  -- Today is each restaurant's current business day, as its own dashboard
  -- shows it; This month is the business days in this India month. The chart
  -- has the last 30 days every restaurant has finished: before 04:00 India
  -- time yesterday is still open for most.
  select coalesce(min(private.business_date(now(), r.timezone, r.business_day_start_hour)), v_today) - 1
  into v_last
  from public.restaurants r;
  with u as (
    select * from private.platform_usage(least(v_from, v_last - 29), v_today)
  ),
  numbers as (
    select coalesce(sum(u.gmv_paise), 0) as gmv, coalesce(sum(u.orders), 0) as orders
    from u
    where case when p_period = 'today' then u.today else u.business_day >= v_from end
  ),
  days as (
    select u.business_day as day, sum(u.gmv_paise) as gmv, sum(u.orders) as orders
    from u
    where not u.today and u.business_day between v_last - 29 and v_last
    group by u.business_day
  )
  select
    n.gmv, n.orders,
    (select jsonb_agg(jsonb_build_object(
       'day', g.day::date,
       'gmv_paise', coalesce(d.gmv, 0),
       'orders', coalesce(d.orders, 0)
     ) order by g.day)
     from generate_series(v_last - 29, v_last, interval '1 day') as g(day)
     left join days d on d.day = g.day::date)
  into v_gmv, v_orders, v_usage_series
  from numbers n;

  select count(*) into v_open
  from public.table_sessions ts
  join public.restaurants r on r.id = ts.restaurant_id
  where ts.status = 'open' and ts.order_type = 'dine_in' and r.status = 'active';

  -- Each night's MRR for the last 12 months, and today's as it stands.
  select jsonb_agg(jsonb_build_object('day', x.day, 'mrr_paise', x.mrr) order by x.day)
  into v_mrr_series
  from (
    select m.day, sum(m.mrr_paise) as mrr
    from public.metrics_subscription_daily m
    where m.day >= v_today - 365 and m.day < v_today
    group by m.day
    union all
    select v_today, v_mrr
  ) as x;

  -- New restaurants by India week (Monday first): signups and the team's.
  select jsonb_agg(jsonb_build_object('week', c.week, 'signup', c.signup, 'team', c.team)
    order by c.week)
  into v_new_series
  from (
    select
      w.week::date as week,
      count(x.id) filter (where x.signup) as signup,
      count(x.id) filter (where not x.signup) as team
    from generate_series(
      date_trunc('week', v_today::timestamp) - interval '11 weeks',
      date_trunc('week', v_today::timestamp),
      interval '1 week'
    ) as w(week)
    left join lateral (
      select r.id, exists (select 1 from public.trial_claims t where t.restaurant_id = r.id) as signup
      from public.restaurants r
      where r.created_at >= w.week at time zone 'Asia/Kolkata'
        and r.created_at < (w.week + interval '1 week') at time zone 'Asia/Kolkata'
    ) as x on true
    group by w.week
  ) as c;

  return jsonb_build_object(
    'period', p_period,
    'money', v_money,
    'restaurants', v_counts,
    'mrr_paise', case when v_money then v_mrr end,
    'mrr_month_ago_paise', case when v_money then v_mrr_before end,
    'collected', case when v_money then v_collected end,
    'gmv_paise', v_gmv,
    'orders', v_orders,
    'open_tables', v_open,
    'history_starts_on', (select min(m.day) from public.metrics_subscription_daily m),
    'charts', jsonb_build_object(
      'mrr', case when v_money then v_mrr_series end,
      'usage', coalesce(v_usage_series, '[]'::jsonb),
      'new_restaurants', coalesce(v_new_series, '[]'::jsonb)
    )
  );
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- New functions, and those whose argument list changed; the rest keep theirs.
revoke execute on function private.kitchen_open(public.table_sessions) from public, anon, authenticated;
revoke execute on function private.board_rounds(uuid, uuid[], boolean)
  from public, anon, authenticated;
revoke execute on function private.calc_bill_totals(
  bigint, public.discount_type, bigint, boolean, int, public.gst_mode, int, boolean, bigint
) from public, anon, authenticated;
revoke execute on function private.bill_pricing(
  public.restaurants, jsonb, public.discount_type, bigint, boolean, bigint
) from public, anon, authenticated;
revoke execute on function private.bill_draft(
  public.table_sessions, public.discount_type, bigint, boolean, bigint
) from public, anon, authenticated;

revoke execute on function public.staff_place_takeaway(jsonb, text, text, uuid) from public, anon;
revoke execute on function public.staff_hand_over(uuid) from public, anon;
revoke execute on function public.admin_preview_bill(
  uuid, public.discount_type, bigint, boolean, bigint
) from public, anon;
revoke execute on function public.admin_generate_bill(
  uuid, public.discount_type, bigint, text, boolean, bigint, bigint
) from public, anon;

grant execute on function public.staff_place_takeaway(jsonb, text, text, uuid) to authenticated;
grant execute on function public.staff_hand_over(uuid) to authenticated;
grant execute on function public.admin_preview_bill(
  uuid, public.discount_type, bigint, boolean, bigint
) to authenticated;
grant execute on function public.admin_generate_bill(
  uuid, public.discount_type, bigint, text, boolean, bigint, bigint
) to authenticated;
