-- Fair split (spec §8.6, §9.2, §9.3, §10.5, §13.1, §13.3, §15; docs/DECISIONS.md P11-23): one bill,
-- paid in shares. By dishes, each phone pays for what it ordered and an equal part of what is shared;
-- equally, the total is divided between a number of people. Guests and staff may change the split
-- until the first share is received. Staff receive each share, and the bill turns Paid once
-- everything is in.
--
-- A bill keeps payment_status 'unpaid' until then: "part paid" is worked out (unpaid with something
-- received) and never stored, so the app version before this one can still read every bill.
--
-- Error codes (P0001 message; DETAIL adds context):
--   SPLIT_LOCKED       staff: something was received, so no dish moves and the split stays
--   SPLIT_CLOSED       guests: one of them said they paid, the shares were printed, or one was received
--   SPLIT_CHANGED      the share or the split isn't what the screen showed
--   SHARE_RECEIVED     this share was received already
--   NO_OTHER_SHARE     nobody else has anything left to pay
--   PAYMENT_UNDONE     this payment was undone already
--   SPLIT_PAID         the whole bill is paid, so only voiding it corrects a payment
--   NOT_FOUND          also: this phone has no bill here any more
--   PAYMENT_MISMATCH   admin_record_payment; DETAIL = what is still due

-- ─── Tables ─────────────────────────────────────────────────────────────────
alter table public.bills
  -- Null while the bill isn't split.
  add column split_mode text check (split_mode in ('dishes', 'equal')),
  -- From then on guests may no longer change the split.
  add column split_closed_at timestamptz,
  -- A guest started it, so guests may also stop it.
  add column split_by_guest boolean not null default false,
  add constraint bills_split_fields check (
    split_mode is not null or (split_closed_at is null and not split_by_guest)
  ),
  add constraint bills_split_dine_in check (split_mode is null or order_type = 'dine_in');

create table public.bill_shares (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id),
  bill_id uuid not null,
  share_number int not null check (share_number between 1 and 50),
  amount_paise bigint not null check (amount_paise >= 0),
  -- What the amount is made of, for the guest: its part of the dishes shared by all, and what came
  -- from a share moved to the others once something was received. Its own dishes are in
  -- bill_share_items; what is left is tax, discount and charges.
  shared_paise bigint not null default 0 check (shared_paise >= 0),
  moved_paise bigint not null default 0 check (moved_paise >= 0),
  -- The guest's "I've paid", and the amount their phone showed. Only a note to staff.
  claimed_at timestamptz,
  claimed_paise bigint check (claimed_paise >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (bill_id, share_number),
  unique (restaurant_id, bill_id, id),
  foreign key (restaurant_id, bill_id) references public.bills (restaurant_id, id),
  constraint bill_shares_claim_fields check ((claimed_at is null) = (claimed_paise is null))
);

-- Whose each dish is: a share's, or nobody's in particular (null, shared by all). One row per dish
-- on the bill, written the first time it is split by dishes. The share is a number, not a key into
-- bill_shares, so dividing the bill equally and going back keeps every mark.
create table public.bill_share_items (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id),
  bill_id uuid not null,
  order_item_id uuid not null,
  share_number int check (share_number between 1 and 50),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (bill_id, order_item_id),
  foreign key (restaurant_id, bill_id) references public.bills (restaurant_id, id),
  foreign key (restaurant_id, order_item_id) references public.order_items (restaurant_id, id)
);
create index bill_share_items_bill_idx on public.bill_share_items (restaurant_id, bill_id);

-- The share a payment was for; null when it was for the whole bill, or for all that was left. An
-- undone payment outlives its share when the bill is divided again.
alter table public.bill_payments
  add column share_id uuid,
  add constraint bill_payments_share_fkey foreign key (restaurant_id, bill_id, share_id)
    references public.bill_shares (restaurant_id, bill_id, id) on delete set null (share_id);
-- The last word when two counters receive the same share at once: one payment a share.
create unique index bill_payments_one_per_share
  on public.bill_payments (share_id) where share_id is not null and not is_void;

create trigger set_updated_at before update on public.bill_shares
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.bill_share_items
  for each row execute function private.set_updated_at();

alter table public.bill_shares enable row level security;
alter table public.bill_share_items enable row level security;
revoke insert, update, delete on public.bill_shares, public.bill_share_items from authenticated;
create policy "members read bill shares" on public.bill_shares
  for select to authenticated
  using (restaurant_id in (select private.my_restaurant_ids()));
create policy "members read bill share items" on public.bill_share_items
  for select to authenticated
  using (restaurant_id in (select private.my_restaurant_ids()));

-- ─── Amounts ────────────────────────────────────────────────────────────────
-- Shares p_total out by weight: whole rupees (paise, should the total have any), the rupees left
-- over to the largest remainders, ties to the first. Always adds up to p_total exactly. Every amount
-- of a split comes from here.
create function private.allocate_paise(p_total bigint, p_weights numeric[])
returns bigint[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_unit bigint := case when p_total % 100 = 0 then 100 else 1 end;
  v_sum numeric := (select sum(w) from unnest(p_weights) as w);
  v_parts bigint[];
begin
  if p_total is null or p_total < 0 or v_sum is null or v_sum <= 0
    or exists (select 1 from unnest(p_weights) as w where w is null or w < 0)
  then
    raise exception 'allocate_paise: % cannot be shared out by %', p_total, p_weights;
  end if;

  with exact as (
    select
      w.n,
      div(p_total / v_unit * w.weight, v_sum) as whole,
      mod(p_total / v_unit * w.weight, v_sum) as remainder
    from unnest(p_weights) with ordinality as w(weight, n)
  ),
  ranked as (
    select e.n, e.whole, row_number() over (order by e.remainder desc, e.n) as place
    from exact e
  )
  select array_agg(
    ((r.whole + case when r.place <= p_total / v_unit - t.whole then 1 else 0 end) * v_unit)::bigint
    order by r.n
  )
  into v_parts
  from ranked r
  cross join (select sum(e.whole) as whole from exact e) as t;
  return v_parts;
end;
$$;

-- What was received on a bill: its payments that aren't void.
create function private.bill_received(p_bill public.bills)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(p.amount_paise), 0)::bigint
  from public.bill_payments p
  where p.restaurant_id = p_bill.restaurant_id and p.bill_id = p_bill.id and not p.is_void;
$$;

-- The phones with a dish on a session's bill (as private.bill_lines counts dishes), and the share
-- number each has: its place by its first round on the bill. Worked out whenever it is needed, so no
-- device id is stored with the shares. Never returned to a guest.
create function private.split_phones(p_restaurant_id uuid, p_session_id uuid)
returns table (device text, share_number int)
language sql
stable
set search_path = ''
as $$
  select o.client_device_id, (row_number() over (order by min(o.round_number)))::int
  from public.orders o
  join public.order_items oi
    on oi.restaurant_id = o.restaurant_id and oi.session_id = o.session_id and oi.order_id = o.id
  where o.restaurant_id = p_restaurant_id and o.session_id = p_session_id
    and o.client_device_id is not null
    and o.status = 'accepted'
    and oi.status in ('placed', 'preparing', 'ready', 'served')
  group by o.client_device_id;
$$;

-- Writes a bill's shares: these numbers, with these amounts. A share left out goes, unless it was
-- received; one that stays keeps what its guest said. Returns whether anything changed.
create function private.save_shares(
  p_bill public.bills,
  p_numbers int[],
  p_amounts bigint[],
  p_shared bigint[]
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_before text;
  v_after text;
  v_total bigint;
begin
  select string_agg(
    concat_ws(':', s.share_number, s.amount_paise, s.shared_paise, s.moved_paise), ','
    order by s.share_number
  )
  into v_before
  from public.bill_shares s
  where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id;

  delete from public.bill_shares s
  where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id
    and s.share_number <> all (p_numbers)
    and not exists (
      select 1 from public.bill_payments p where p.share_id = s.id and not p.is_void
    );
  insert into public.bill_shares (restaurant_id, bill_id, share_number, amount_paise, shared_paise)
  select p_bill.restaurant_id, p_bill.id, n.share_number, n.amount_paise, n.shared_paise
  from unnest(p_numbers, p_amounts, p_shared) as n(share_number, amount_paise, shared_paise)
  on conflict (bill_id, share_number) do update
  set amount_paise = excluded.amount_paise, shared_paise = excluded.shared_paise, moved_paise = 0;

  select
    sum(s.amount_paise),
    string_agg(
      concat_ws(':', s.share_number, s.amount_paise, s.shared_paise, s.moved_paise), ','
      order by s.share_number
    )
  into v_total, v_after
  from public.bill_shares s
  where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id;
  if v_total is distinct from p_bill.grand_total_paise then
    raise exception 'the shares of bill % come to %, not %', p_bill.id, v_total, p_bill.grand_total_paise;
  end if;
  return v_after is distinct from v_before;
end;
$$;

-- By dishes: with K shares, each weighs K times its own dishes plus all the shared ones, so it pays
-- for its own and a K-th of what is shared. Discount, charges, tax and round-off follow in
-- proportion. A dish whose share isn't among p_numbers is shared by all from now on. Only while
-- nothing is received.
create function private.split_by_dishes(p_bill public.bills, p_numbers int[])
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_count int := cardinality(p_numbers);
  v_own bigint[];
  v_shared bigint;
begin
  update public.bill_share_items i
  set share_number = null
  where i.restaurant_id = p_bill.restaurant_id and i.bill_id = p_bill.id
    and i.share_number <> all (p_numbers);

  with dishes as (
    select i.share_number, oi.quantity * oi.unit_price_paise as paise
    from public.bill_share_items i
    join public.order_items oi on oi.restaurant_id = i.restaurant_id and oi.id = i.order_item_id
    where i.restaurant_id = p_bill.restaurant_id and i.bill_id = p_bill.id
  )
  select
    (select coalesce(sum(d.paise), 0) from dishes d where d.share_number is null),
    array(
      select coalesce((select sum(d.paise) from dishes d where d.share_number = n.share_number), 0)
      from unnest(p_numbers) with ordinality as n(share_number, place)
      order by n.place
    )
  into v_shared, v_own;

  return private.save_shares(
    p_bill,
    p_numbers,
    private.allocate_paise(
      p_bill.grand_total_paise,
      array(
        select v_count::numeric * o.paise + v_shared
        from unnest(v_own) with ordinality as o(paise, place)
        order by o.place
      )
    ),
    private.allocate_paise(v_shared, array_fill(1::numeric, array[v_count]))
  );
end;
$$;

-- p_total in equal parts, for the whole bill or for the rest once something is received.
create function private.split_equally(p_bill public.bills, p_numbers int[], p_total bigint)
returns boolean
language sql
set search_path = ''
as $$
  select private.save_shares(
    p_bill,
    p_numbers,
    private.allocate_paise(p_total, array_fill(1::numeric, array[cardinality(p_numbers)])),
    array_fill(0::bigint, array[cardinality(p_numbers)])
  );
$$;

-- The shares a split by dishes keeps when a dish changes hands: the phones' and the first two, and
-- any that has a dish. So an extra share goes with its last dish, and one staff moved to the others
-- doesn't come back.
create function private.kept_shares(p_bill public.bills)
returns int[]
language sql
stable
set search_path = ''
as $$
  select array(
    select s.share_number
    from public.bill_shares s
    where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id
      and (
        s.share_number <= greatest(2, (
          select count(*) from private.split_phones(p_bill.restaurant_id, p_bill.session_id)
        ))
        or exists (
          select 1 from public.bill_share_items i
          where i.restaurant_id = s.restaurant_id and i.bill_id = s.bill_id
            and i.share_number = s.share_number
        )
      )
    order by s.share_number
  );
$$;

-- Starts a split, changes how it works, or stops it ('none'), for staff and guests alike; the
-- caller holds the bill's lock. Once something is received only 'equal' is left, for the rest.
-- Returns whether anything changed: a press that changes nothing doesn't touch the bill.
create function private.change_split(
  p_bill public.bills,
  p_mode text,
  p_people int,
  p_by_guest boolean
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_received bigint := private.bill_received(p_bill);
  v_numbers int[];
  v_changed boolean := true;
begin
  if p_mode is null or p_mode not in ('dishes', 'equal', 'none') then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  if p_mode <> 'equal' and v_received > 0 then
    perform private.fail('SPLIT_LOCKED');
  end if;

  if p_mode = 'none' then
    if p_bill.split_mode is null then
      return false;
    end if;
    delete from public.bill_shares s
    where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id;
    update public.bills
    set split_mode = null, split_closed_at = null, split_by_guest = false
    where id = p_bill.id;
    return true;
  end if;

  if p_bill.order_type <> 'dine_in' or p_bill.grand_total_paise = 0 then
    perform private.fail('INVALID_INPUT', 'bill');
  end if;
  if not private.has_feature(p_bill.restaurant_id, 'split_payments') then
    perform private.fail('FEATURE_NOT_IN_PLAN', 'split_payments');
  end if;

  if p_mode = 'dishes' then
    -- Pressed again: what staff moved since stays where it is.
    if p_bill.split_mode = 'dishes' then
      return false;
    end if;
    -- A dish goes to the phone that ordered it; one staff added is shared by all.
    insert into public.bill_share_items (restaurant_id, bill_id, order_item_id, share_number)
    select oi.restaurant_id, p_bill.id, oi.id, case when p.share_number <= 50 then p.share_number end
    from public.orders o
    join public.order_items oi
      on oi.restaurant_id = o.restaurant_id and oi.session_id = o.session_id and oi.order_id = o.id
    left join private.split_phones(p_bill.restaurant_id, p_bill.session_id) as p
      on p.device = o.client_device_id
    where o.restaurant_id = p_bill.restaurant_id and o.session_id = p_bill.session_id
      and o.status = 'accepted'
      and oi.status in ('placed', 'preparing', 'ready', 'served')
    on conflict (bill_id, order_item_id) do nothing;
    v_numbers := array(
      select n
      from generate_series(1, least(50, greatest(2, (
        select count(*) from private.split_phones(p_bill.restaurant_id, p_bill.session_id)
      )))) as n
      union
      select i.share_number
      from public.bill_share_items i
      where i.restaurant_id = p_bill.restaurant_id and i.bill_id = p_bill.id
        and i.share_number is not null
      order by 1
    );
    perform private.split_by_dishes(p_bill, v_numbers);
  else
    if p_people is null or p_people not between 2 and 20 then
      perform private.fail('INVALID_INPUT', 'people');
    end if;
    -- The shares still to pay keep their numbers, so each phone keeps its own and one staff moved to
    -- the others isn't given back to the guest who left. Then the lowest numbers nobody has.
    v_numbers := array(
      select q.n
      from (
        select n
        from generate_series(1, 50) as n
        left join public.bill_shares s
          on s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id and s.share_number = n
        where not exists (
          select 1 from public.bill_payments p where p.share_id = s.id and not p.is_void
        )
        order by s.id is null, n
        limit p_people
      ) as q
      order by q.n
    );
    if cardinality(v_numbers) < p_people then
      perform private.fail('INVALID_INPUT', 'people');
    end if;
    v_changed := private.split_equally(p_bill, v_numbers, p_bill.grand_total_paise - v_received)
      or p_bill.split_mode is distinct from 'equal';
  end if;

  if v_changed then
    update public.bills b
    set split_mode = p_mode,
        split_by_guest = case when p_bill.split_mode is null then p_by_guest else b.split_by_guest end
    where b.id = p_bill.id;
  end if;
  return v_changed;
end;
$$;

-- Tells every screen showing this bill to look again: `bills` is on the Realtime channel, the
-- shares and payments aren't.
create function private.touch_bill(p_bill_id uuid)
returns void
language sql
set search_path = ''
as $$
  update public.bills set updated_at = now() where id = p_bill_id;
$$;

-- ─── Guests ─────────────────────────────────────────────────────────────────
-- The session this phone last ordered in at a table (moved out of customer_get_session, unchanged).
create function private.customer_last_session(p_table_id uuid, p_device text)
returns public.table_sessions
language sql
stable
set search_path = ''
as $$
  select s.*
  from public.orders o
  join public.table_sessions s on s.restaurant_id = o.restaurant_id and s.id = o.session_id
  where o.client_device_id = p_device and s.dining_table_id = p_table_id
  order by s.opened_at desc
  limit 1;
$$;

-- This phone's bill, while its last session at the table is billed within the hour (the same rule as
-- last_session_billed), and only when one of its dishes is on it (as private.bill_lines counts
-- them). A phone that didn't order, or whose order was rejected or removed (say, the next party's,
-- sent into a session that was still open), gets none. Moved out of customer_get_session, so the
-- functions that change a split find the same bill the phone is shown.
create function private.customer_bill(p_last public.table_sessions, p_device text)
returns public.bills
language sql
stable
set search_path = ''
as $$
  select b.*
  from public.bills b
  where p_last.status = 'billed' and p_last.billed_at > now() - interval '60 minutes'
    and b.restaurant_id = p_last.restaurant_id and b.session_id = p_last.id
    and b.status <> 'void'
    and exists (
      select 1
      from public.orders o
      join public.order_items oi
        on oi.restaurant_id = o.restaurant_id and oi.session_id = o.session_id and oi.order_id = o.id
      where o.restaurant_id = p_last.restaurant_id and o.session_id = p_last.id
        and o.client_device_id = p_device
        and o.status = 'accepted'
        and oi.status in ('placed', 'preparing', 'ready', 'served')
    );
$$;

-- May guests still change the split? Not once it is closed for them or something is received.
create function private.guests_may_split(p_bill public.bills)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_bill.payment_status = 'unpaid' and p_bill.split_closed_at is null
    and private.bill_received(p_bill) = 0;
$$;

-- The bill a phone is about to change, locked: every customer function below starts here.
create function private.customer_locked_bill(p_qr_token text, p_device text)
returns public.bills
language plpgsql
set search_path = ''
as $$
declare
  v_table public.dining_tables := private.customer_table(p_qr_token);
  v_bill public.bills;
begin
  v_bill := private.customer_bill(private.customer_last_session(v_table.id, p_device), p_device);
  select * into v_bill from public.bills b where b.id = v_bill.id for update;
  -- None, or voided while this waited.
  if not found or v_bill.status <> 'active' then
    perform private.fail('NOT_FOUND');
  end if;
  if v_bill.payment_status = 'paid' then
    perform private.fail('BILL_ALREADY_PAID');
  end if;
  return v_bill;
end;
$$;

-- The number of this phone's own share, or null when it has none: staff moved it to the others, or
-- the bill is divided between fewer people than there are phones.
create function private.my_share_number(p_bill public.bills, p_device text)
returns int
language sql
stable
set search_path = ''
as $$
  select s.share_number
  from private.split_phones(p_bill.restaurant_id, p_bill.session_id) as p
  join public.bill_shares s on s.bill_id = p_bill.id and s.share_number = p.share_number
  where p.device = p_device;
$$;

-- By dishes, equally between a number of people, or not at all. Guests may stop only a split one of
-- them started, and a table with one phone has nothing to tell apart by dishes.
create function public.customer_split_bill(
  p_qr_token text,
  p_device_id text,
  p_mode text,
  p_people int default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bill public.bills := private.customer_locked_bill(p_qr_token, private.customer_device(p_device_id));
  v_changed boolean;
begin
  if not private.guests_may_split(v_bill) then
    perform private.fail('SPLIT_CLOSED');
  end if;
  if (p_mode = 'none' and v_bill.split_mode is not null and not v_bill.split_by_guest)
    or (p_mode = 'dishes' and (
      select count(*) from private.split_phones(v_bill.restaurant_id, v_bill.session_id)
    ) < 2)
  then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  v_changed := private.change_split(v_bill, p_mode, p_people, true);
  return jsonb_build_object('changed', v_changed);
end;
$$;

-- A dish this phone ordered, shared by all or taken back. Not one staff gave to someone else since.
create function public.customer_share_dish(
  p_qr_token text,
  p_device_id text,
  p_order_item_id uuid,
  p_shared boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_device text := private.customer_device(p_device_id);
  v_bill public.bills := private.customer_locked_bill(p_qr_token, v_device);
  v_mine int;
  v_dish public.bill_share_items;
begin
  if p_shared is null then
    perform private.fail('INVALID_INPUT', 'shared');
  end if;
  if not private.guests_may_split(v_bill) then
    perform private.fail('SPLIT_CLOSED');
  end if;
  v_mine := private.my_share_number(v_bill, v_device);
  if v_bill.split_mode is distinct from 'dishes' or v_mine is null then
    perform private.fail('SPLIT_CHANGED');
  end if;
  select i.* into v_dish
  from public.bill_share_items i
  join public.order_items oi on oi.restaurant_id = i.restaurant_id and oi.id = i.order_item_id
  join public.orders o on o.restaurant_id = oi.restaurant_id and o.id = oi.order_id
  where i.restaurant_id = v_bill.restaurant_id and i.bill_id = v_bill.id
    and i.order_item_id = p_order_item_id and o.client_device_id = v_device;
  if not found then
    perform private.fail('NOT_YOUR_ITEM');
  end if;
  if v_dish.share_number <> v_mine then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if (v_dish.share_number is null) = p_shared then
    return jsonb_build_object('changed', false);
  end if;

  update public.bill_share_items
  set share_number = case when p_shared then null else v_mine end
  where id = v_dish.id;
  perform private.split_by_dishes(v_bill, private.kept_shares(v_bill));
  perform private.touch_bill(v_bill.id);
  return jsonb_build_object('changed', true);
end;
$$;

-- "I've paid": a note for staff with the amount the phone showed, which has to be the share's still.
-- It closes the split for guests, as that money was worked out from it. Never a payment.
create function public.customer_claim_share(
  p_qr_token text,
  p_device_id text,
  p_amount_paise bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_device text := private.customer_device(p_device_id);
  v_bill public.bills := private.customer_locked_bill(p_qr_token, v_device);
  v_share public.bill_shares;
begin
  select * into v_share
  from public.bill_shares s
  where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
    and s.share_number = private.my_share_number(v_bill, v_device);
  if not found or v_share.amount_paise is distinct from p_amount_paise then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if v_share.amount_paise = 0 then
    perform private.fail('INVALID_INPUT', 'amount_paise');
  end if;
  if exists (select 1 from public.bill_payments p where p.share_id = v_share.id and not p.is_void) then
    perform private.fail('SHARE_RECEIVED');
  end if;
  -- Pressed twice.
  if v_share.claimed_paise = p_amount_paise then
    return jsonb_build_object('changed', false);
  end if;

  update public.bill_shares
  set claimed_at = now(), claimed_paise = p_amount_paise
  where id = v_share.id;
  update public.bills
  set split_closed_at = coalesce(split_closed_at, now())
  where id = v_bill.id;
  perform private.write_audit(
    v_bill.restaurant_id, 'customer', null, null, private.device_label(v_device),
    'bill.share_claimed', 'bill', v_bill.id, null,
    jsonb_build_object('share_number', v_share.share_number, 'amount_paise', p_amount_paise)
  );
  return jsonb_build_object('changed', true);
end;
$$;

-- The shares as a guest may see them: number, amount and how far each is. Nothing says whose they are.
create function private.guest_shares(p_bill public.bills)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'number', s.share_number,
        'amount_paise', s.amount_paise,
        'state', case
          when p.id is not null then 'received'
          when s.claimed_at is not null then 'claimed'
          else 'unpaid'
        end
      )
      order by s.share_number
    ),
    '[]'::jsonb
  )
  from public.bill_shares s
  left join public.bill_payments p on p.share_id = s.id and not p.is_void
  where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id;
$$;

-- The split as this phone sees it, for the card above its bill. Null when there is none and none can
-- be started: takeaway, nothing to pay, paid already, or a plan without split payments. A phone with
-- no share of its own gets the list of shares instead. Its UPI ID is the one printed on bills.
create function private.customer_split_json(
  p_bill public.bills,
  p_restaurant public.restaurants,
  p_device text
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_open boolean;
  v_by_dishes boolean;
  v_share public.bill_shares;
begin
  if p_bill.id is null or p_bill.order_type <> 'dine_in' or p_bill.grand_total_paise = 0
    or (p_bill.split_mode is null and (
      p_bill.payment_status = 'paid' or not private.has_feature(p_bill.restaurant_id, 'split_payments')
    ))
  then
    return null;
  end if;
  v_open := private.guests_may_split(p_bill);
  v_by_dishes := (
    select count(*) from private.split_phones(p_bill.restaurant_id, p_bill.session_id)
  ) >= 2;
  select * into v_share
  from public.bill_shares s
  where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id
    and s.share_number = private.my_share_number(p_bill, p_device);

  return jsonb_build_object(
    'mode', p_bill.split_mode,
    'can_change', v_open,
    'can_stop', v_open and p_bill.split_by_guest,
    'by_dishes', v_by_dishes,
    'people', (
      select count(*)::int from public.bill_shares s
      where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id
    ),
    'mine', case when v_share.id is not null then jsonb_build_object(
      'number', v_share.share_number,
      'amount_paise', v_share.amount_paise,
      'state', case
        when exists (
          select 1 from public.bill_payments p where p.share_id = v_share.id and not p.is_void
        ) then 'received'
        when v_share.claimed_at is not null then 'claimed'
        else 'unpaid'
      end,
      'claimed_paise', v_share.claimed_paise,
      'shared_paise', v_share.shared_paise,
      'moved_paise', v_share.moved_paise,
      -- Its own dishes and the shared ones; only those this phone ordered can change hands here.
      'dishes', case when p_bill.split_mode = 'dishes' then coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', oi.id,
            'name', oi.item_name_snapshot,
            'name_hi', coalesce(mi.name_hi, mi.name_hi_auto),
            'variant', oi.variant_name_snapshot,
            'addons', private.addon_names(oi.addons_snapshot),
            'quantity', oi.quantity,
            'total_paise', oi.quantity * oi.unit_price_paise,
            'shared', i.share_number is null,
            'ordered_here', coalesce(o.client_device_id = p_device, false)
          )
          order by o.round_number, oi.created_at, oi.item_name_snapshot, oi.id
        )
        from public.bill_share_items i
        join public.order_items oi on oi.restaurant_id = i.restaurant_id and oi.id = i.order_item_id
        join public.orders o on o.restaurant_id = oi.restaurant_id and o.id = oi.order_id
        left join public.menu_items mi
          on mi.restaurant_id = oi.restaurant_id and mi.id = oi.menu_item_id
        where i.restaurant_id = p_bill.restaurant_id and i.bill_id = p_bill.id
          and (i.share_number is null or i.share_number = v_share.share_number)
      ), '[]'::jsonb) else '[]'::jsonb end
    ) end,
    'shares', case when p_bill.split_mode is not null and v_share.id is null
      then private.guest_shares(p_bill) end,
    'upi_id', case
      when p_bill.payment_status = 'unpaid'
        then private.bill_print_settings(p_restaurant) -> 'upi' ->> 'vpa'
    end
  );
end;
$$;

-- As in 20261013100000_customer_bill, with the phone's bill found by the helpers above, plus the split.
create or replace function public.customer_get_session(p_qr_token text, p_device_id text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_table public.dining_tables := private.customer_table(p_qr_token);
  v_device text := case when p_device_id is null then null else private.customer_device(p_device_id) end;
  v_restaurant public.restaurants;
  v_window interval;
  v_session public.table_sessions;
  v_rounds jsonb;
  v_last public.table_sessions;
  v_bill public.bills;
begin
  select * into v_restaurant from public.restaurants r where r.id = v_table.restaurant_id;
  v_window := make_interval(secs => v_restaurant.customer_cancel_window_seconds);

  select * into v_session
  from public.table_sessions s
  where s.dining_table_id = v_table.id and s.status = 'open';

  if v_session.id is not null then
    select coalesce(jsonb_agg(
             jsonb_build_object(
               'id', o.id,
               'round_number', o.round_number,
               'status', o.status,
               'placed_at', o.created_at,
               'is_mine', coalesce(o.client_device_id = v_device, false),
               'customer_note', o.customer_note,
               'reject_reason', o.reject_reason,
               'removed_reason', o.removed_reason,
               'items', coalesce((
                 select jsonb_agg(
                          jsonb_build_object(
                            'id', oi.id,
                            'name', oi.item_name_snapshot,
                            -- ponytail: the dish's current Hindi name, not a snapshot;
                            -- add order_items.item_name_hi_snapshot if renames mid-meal matter.
                            'name_hi', coalesce(mi.name_hi, mi.name_hi_auto),
                            'variant', oi.variant_name_snapshot,
                            'addons', private.addon_names(oi.addons_snapshot),
                            'food_type', oi.food_type_snapshot,
                            'quantity', oi.quantity,
                            'unit_price_paise', oi.unit_price_paise,
                            'note', oi.note,
                            'status', oi.status,
                            'removed_reason', oi.removed_reason,
                            -- Set only while this device may still cancel it.
                            'cancellable_until', case
                              when o.client_device_id = v_device
                                and oi.status = 'placed'
                                and o.status in ('pending_approval', 'accepted')
                                and v_restaurant.customer_cancel_window_seconds > 0
                                and now() <= o.created_at + v_window
                                then o.created_at + v_window
                            end
                          )
                          order by oi.created_at, oi.item_name_snapshot, oi.id
                        )
                 from public.order_items oi
                 left join public.menu_items mi
                   on mi.restaurant_id = oi.restaurant_id and mi.id = oi.menu_item_id
                 where oi.restaurant_id = o.restaurant_id
                   and oi.session_id = o.session_id
                   and oi.order_id = o.id
               ), '[]'::jsonb)
             )
             order by o.round_number
           ), '[]'::jsonb)
    into v_rounds
    from public.orders o
    where o.restaurant_id = v_session.restaurant_id and o.session_id = v_session.id;
  end if;

  v_last := private.customer_last_session(v_table.id, v_device);
  v_bill := private.customer_bill(v_last, v_device);

  return jsonb_build_object(
    'now', now(),
    'timezone', v_restaurant.timezone,
    'cancel_window_seconds', v_restaurant.customer_cancel_window_seconds,
    'access_state', (select a.state from public.restaurant_access(v_table.restaurant_id) a),
    'last_session_billed', coalesce(
      v_last.status = 'billed' and v_last.billed_at > now() - interval '60 minutes', false
    ),
    -- The customer copy: no bill id, who generated or voided it, discount reason or print
    -- count (spec §9.2), and no UPI QR, since a phone can't scan its own screen. "Served by"
    -- stays as printed (print_waiter_on_bill).
    'bill', case
      when v_bill.id is null then null
      else jsonb_build_object(
        'bill', (private.bill_document(v_bill) - 'session_id') || jsonb_build_object(
          'id', null, 'generated_by_name', null, 'voided_by_name', null,
          'discount_reason', null, 'void_reason', null, 'print_count', 0
        ),
        'print', private.bill_print_settings(v_restaurant) || jsonb_build_object('upi', null)
      )
    end,
    'split', private.customer_split_json(v_bill, v_restaurant, v_device),
    'session', case
      when v_session.id is null then null
      else jsonb_build_object('opened_at', v_session.opened_at, 'rounds', v_rounds)
    end
  );
end;
$$;

-- As in 20261223120000_bill_links, plus the shares while a split waits for money.
create or replace function public.customer_get_bill(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'restaurant', jsonb_build_object(
      'name', b.restaurant_snapshot -> 'name',
      'logo_path', b.restaurant_snapshot -> 'logo_path',
      'accent_color', r.accent_color
    ),
    'timezone', r.timezone,
    'valid_until', b.generated_at + interval '30 days',
    'cancelled', b.status = 'void',
    'bill', case when b.status <> 'void' then
      (private.bill_document(b) - 'session_id') || jsonb_build_object(
        'id', null, 'generated_by_name', null, 'voided_by_name', null,
        'discount_reason', null, 'void_reason', null, 'print_count', 0
      )
    end,
    'print', case when b.status <> 'void' then
      private.bill_print_settings(r) || jsonb_build_object('upi', null)
    end,
    -- Only while the bill is split and waits for money.
    'split', case when b.status = 'active' and b.payment_status = 'unpaid' and b.split_mode is not null
      then jsonb_build_object(
        'shares', private.guest_shares(b),
        'upi_id', private.bill_print_settings(r) -> 'upi' ->> 'vpa'
      )
    end
  )
  from public.bills b
  join public.restaurants r on r.id = b.restaurant_id
  where b.share_code = p_code
    and b.generated_at + interval '30 days' > now()
    and r.status <> 'closed';
$$;

-- ─── Staff ──────────────────────────────────────────────────────────────────
-- A bill of the caller's restaurant that still has money to come, locked. Every function that
-- touches shares or payments locks the bill first, so two screens take turns.
create function private.locked_unpaid_bill(p_ctx private.member_context, p_bill_id uuid)
returns public.bills
language plpgsql
set search_path = ''
as $$
declare
  v_bill public.bills;
begin
  select * into v_bill
  from public.bills b
  where b.id = p_bill_id and b.restaurant_id = p_ctx.restaurant_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_bill.status = 'void' then
    perform private.fail('BILL_VOID');
  end if;
  if v_bill.payment_status = 'paid' then
    perform private.fail('BILL_ALREADY_PAID');
  end if;
  return v_bill;
end;
$$;

-- Starts, changes or stops a split. Before the first share is received: by dishes, equally between
-- 2 to 20 people, or 'none'. After it: 'equal' divides what is still due.
create function public.admin_split_bill(p_bill_id uuid, p_mode text, p_people int default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_changed boolean;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  v_changed := private.change_split(v_bill, p_mode, p_people, false);
  if v_changed then
    perform private.audit_as(
      v_ctx, 'bill.split', 'bill', v_bill.id,
      jsonb_build_object('mode', coalesce(v_bill.split_mode, 'none')),
      jsonb_build_object(
        'mode', p_mode,
        'people', case when p_mode = 'equal' then p_people end,
        -- What was divided, when a part of the bill was in already.
        'rest_paise', case
          when private.bill_received(v_bill) > 0
            then v_bill.grand_total_paise - private.bill_received(v_bill)
        end
      )
    );
  end if;
  return jsonb_build_object('bill_id', v_bill.id, 'changed', v_changed);
end;
$$;

-- Gives dishes to shares: [{ order_item_id, share_number }], where null is shared by all and a
-- number nobody has yet is a new share. Dishes left out stay where they are, so a guest's change to
-- another dish meanwhile isn't lost.
create function public.admin_move_split_dishes(p_bill_id uuid, p_dishes jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_row jsonb;
  v_dish public.bill_share_items;
  v_number int;
  v_numbers int[];
  v_seen uuid[] := '{}';
  v_moved jsonb := '[]'::jsonb;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  if v_bill.split_mode is distinct from 'dishes' then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if private.bill_received(v_bill) > 0 then
    perform private.fail('SPLIT_LOCKED');
  end if;
  if jsonb_typeof(p_dishes) is distinct from 'array'
    or jsonb_array_length(p_dishes) not between 1 and 500
  then
    perform private.fail('INVALID_INPUT', 'dishes');
  end if;

  -- A share that went to the others after a receipt, undone since, left its number on its dishes:
  -- they are everyone's, as the box shows them, until one is given to a share here.
  update public.bill_share_items i
  set share_number = null
  where i.restaurant_id = v_bill.restaurant_id and i.bill_id = v_bill.id
    and i.share_number <> all (array(
      select s.share_number from public.bill_shares s
      where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
    ));

  v_numbers := private.kept_shares(v_bill);
  for v_row in select value from jsonb_array_elements(p_dishes) loop
    perform private.assert_keys(v_row, array['order_item_id', 'share_number']);
    select * into v_dish
    from public.bill_share_items i
    where i.restaurant_id = v_bill.restaurant_id and i.bill_id = v_bill.id
      and i.order_item_id = private.json_uuid(v_row, 'order_item_id');
    if not found or v_dish.id = any (v_seen) then
      perform private.fail('INVALID_INPUT', 'order_item_id');
    end if;
    v_seen := v_seen || v_dish.id;
    v_number := null;
    if coalesce(jsonb_typeof(v_row -> 'share_number'), 'null') <> 'null' then
      if private.json_int(v_row, 'share_number') not between 1 and 50 then
        perform private.fail('INVALID_INPUT', 'share_number');
      end if;
      v_number := private.json_int(v_row, 'share_number');
      v_numbers := v_numbers || v_number;
    end if;
    if v_dish.share_number is distinct from v_number then
      update public.bill_share_items set share_number = v_number where id = v_dish.id;
      v_moved := v_moved || (
        select jsonb_build_object(
          'name', oi.item_name_snapshot, 'variant', oi.variant_name_snapshot,
          'quantity', oi.quantity, 'from', v_dish.share_number, 'to', v_number
        )
        from public.order_items oi
        where oi.restaurant_id = v_dish.restaurant_id and oi.id = v_dish.order_item_id
      );
    end if;
  end loop;
  if v_moved = '[]'::jsonb then
    return jsonb_build_object('bill_id', v_bill.id, 'changed', false);
  end if;

  -- Again: an extra share whose last dish just left goes.
  v_numbers := array(
    select n from unnest(v_numbers) as n
    where n = any (private.kept_shares(v_bill))
      or exists (
        select 1 from public.bill_share_items i
        where i.restaurant_id = v_bill.restaurant_id and i.bill_id = v_bill.id and i.share_number = n
      )
    group by n
    order by n
  );
  -- Only extra shares were left and the last dish is everyone's now: they pay the bill together.
  if cardinality(v_numbers) = 0 then
    v_numbers := array(
      select s.share_number from public.bill_shares s
      where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
      order by s.share_number
    );
  end if;
  perform private.split_by_dishes(v_bill, v_numbers);
  perform private.touch_bill(v_bill.id);
  perform private.audit_as(
    v_ctx, 'bill.dishes_moved', 'bill', v_bill.id, null, jsonb_build_object('dishes', v_moved)
  );
  return jsonb_build_object('bill_id', v_bill.id, 'changed', true);
end;
$$;

-- "Move to the others", for a guest who left: the share goes, and the others cover it. While nothing
-- is received its dishes become shared by all (or the bill is divided equally again between those
-- who are left). Afterwards no dish moves: its amount goes in equal parts to the shares still to pay.
create function public.admin_move_split_share(p_bill_id uuid, p_share_number int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_share public.bill_shares;
  v_numbers int[];
  v_parts bigint[];
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  select * into v_share
  from public.bill_shares s
  where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
    and s.share_number = p_share_number;
  if not found then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if exists (select 1 from public.bill_payments p where p.share_id = v_share.id and not p.is_void) then
    perform private.fail('SHARE_RECEIVED');
  end if;

  if private.bill_received(v_bill) = 0 then
    v_numbers := array(
      select s.share_number from public.bill_shares s
      where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id and s.id <> v_share.id
      order by s.share_number
    );
    if cardinality(v_numbers) = 0 then
      perform private.fail('NO_OTHER_SHARE');
    end if;
    if v_bill.split_mode = 'dishes' then
      perform private.split_by_dishes(v_bill, v_numbers);
    else
      perform private.split_equally(v_bill, v_numbers, v_bill.grand_total_paise);
    end if;
  else
    -- Only a share with something left to pay can take a part of it.
    v_numbers := array(
      select s.share_number from public.bill_shares s
      where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id and s.id <> v_share.id
        and s.amount_paise > 0
        and not exists (
          select 1 from public.bill_payments p where p.share_id = s.id and not p.is_void
        )
      order by s.share_number
    );
    if cardinality(v_numbers) = 0 then
      perform private.fail('NO_OTHER_SHARE');
    end if;
    v_parts := private.allocate_paise(
      v_share.amount_paise, array_fill(1::numeric, array[cardinality(v_numbers)])
    );
    delete from public.bill_shares where id = v_share.id;
    update public.bill_shares s
    set amount_paise = s.amount_paise + m.paise, moved_paise = s.moved_paise + m.paise
    from unnest(v_numbers, v_parts) as m(share_number, paise)
    where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
      and s.share_number = m.share_number;
    if (
      select sum(s.amount_paise) from public.bill_shares s
      where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
    ) is distinct from v_bill.grand_total_paise then
      raise exception 'the shares of bill % no longer come to its total', v_bill.id;
    end if;
  end if;
  perform private.touch_bill(v_bill.id);

  perform private.audit_as(
    v_ctx, 'bill.share_moved', 'bill', v_bill.id,
    jsonb_build_object(
      'share_number', v_share.share_number,
      'amount_paise', v_share.amount_paise,
      'claimed_paise', v_share.claimed_paise
    ),
    jsonb_build_object('to', to_jsonb(v_numbers))
  );
  return jsonb_build_object('bill_id', v_bill.id, 'changed', true);
end;
$$;

-- Printed shares carry their amounts on paper, so from then on only staff change the split.
create function public.admin_close_split(p_bill_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  if v_bill.split_mode is null then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if v_bill.split_closed_at is null then
    update public.bills set split_closed_at = now() where id = v_bill.id;
  end if;
  return jsonb_build_object('bill_id', v_bill.id);
end;
$$;

-- One payment for a share's full amount, which has to be the one the screen showed. Nobody else's
-- amount changes. When the last share is in, the bill is Paid. Works in read-only mode, like every
-- payment (spec §10.6).
create function public.admin_receive_share(
  p_bill_id uuid,
  p_share_number int,
  p_amount_paise bigint,
  p_mode text,
  p_reference text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_share public.bill_shares;
  v_reference text := private.tidy_text(p_reference);
  v_due bigint;
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  if p_mode is null or p_mode not in ('cash', 'upi', 'card', 'other') then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  if length(v_reference) > 100 then
    perform private.fail('INVALID_INPUT', 'reference');
  end if;
  select * into v_share
  from public.bill_shares s
  where s.restaurant_id = v_bill.restaurant_id and s.bill_id = v_bill.id
    and s.share_number = p_share_number;
  if not found then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if exists (select 1 from public.bill_payments p where p.share_id = v_share.id and not p.is_void) then
    perform private.fail('SHARE_RECEIVED');
  end if;
  if v_share.amount_paise is distinct from p_amount_paise then
    perform private.fail('SPLIT_CHANGED');
  end if;
  if v_share.amount_paise = 0 then
    perform private.fail('INVALID_INPUT', 'amount_paise');
  end if;

  insert into public.bill_payments (
    restaurant_id, bill_id, share_id, mode, amount_paise, reference, recorded_by
  )
  values (
    v_bill.restaurant_id, v_bill.id, v_share.id, p_mode::public.payment_mode, v_share.amount_paise,
    v_reference, v_ctx.user_id
  );
  v_due := v_bill.grand_total_paise - private.bill_received(v_bill);
  if v_due < 0 then
    raise exception 'bill % would be paid twice over', v_bill.id;
  end if;
  update public.bills
  set payment_status = case when v_due = 0 then 'paid' else 'unpaid' end::public.payment_status,
      paid_at = case when v_due = 0 then now() end
  where id = v_bill.id;

  perform private.audit_as(
    v_ctx, 'payment.recorded', 'bill', v_bill.id,
    jsonb_build_object('payment_status', 'unpaid'),
    jsonb_build_object(
      'payment_status', case when v_due = 0 then 'paid' else 'unpaid' end,
      'invoice_number', v_bill.invoice_number,
      'grand_total_paise', v_bill.grand_total_paise,
      'share_number', v_share.share_number,
      'due_paise', v_due,
      'payments', jsonb_build_array(jsonb_build_object(
        'mode', p_mode, 'amount_paise', v_share.amount_paise, 'reference', v_reference
      ))
    )
  );
  return jsonb_build_object(
    'bill_id', v_bill.id,
    'payment_status', case when v_due = 0 then 'paid' else 'unpaid' end,
    'due_paise', v_due
  );
end;
$$;

-- Takes back a share's payment: a wrong tap, or a UPI payment that failed after all. The payment
-- stays, marked void. Only while the bill is part paid: a paid one is corrected by voiding it.
create function public.admin_undo_share_payment(p_bill_id uuid, p_payment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_payment public.bill_payments;
  v_share_number int;
begin
  perform private.refuse_in_support_session(v_ctx);
  select * into v_bill
  from public.bills b
  where b.id = p_bill_id and b.restaurant_id = v_ctx.restaurant_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_bill.status = 'void' then
    perform private.fail('BILL_VOID');
  end if;
  select * into v_payment
  from public.bill_payments p
  where p.restaurant_id = v_bill.restaurant_id and p.bill_id = v_bill.id and p.id = p_payment_id;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_bill.payment_status = 'paid' then
    perform private.fail('SPLIT_PAID');
  end if;
  if v_payment.is_void then
    perform private.fail('PAYMENT_UNDONE');
  end if;
  select s.share_number into v_share_number
  from public.bill_shares s where s.id = v_payment.share_id;

  update public.bill_payments set is_void = true where id = v_payment.id;
  perform private.touch_bill(v_bill.id);

  perform private.audit_as(
    v_ctx, 'payment.undone', 'bill', v_bill.id,
    jsonb_build_object(
      'payment_id', v_payment.id,
      'share_number', v_share_number,
      'mode', v_payment.mode,
      'amount_paise', v_payment.amount_paise,
      'reference', v_payment.reference
    ),
    jsonb_build_object(
      'share_number', v_share_number,
      'due_paise', v_bill.grand_total_paise - private.bill_received(v_bill)
    )
  );
  return jsonb_build_object(
    'bill_id', v_bill.id,
    'due_paise', v_bill.grand_total_paise - private.bill_received(v_bill)
  );
end;
$$;

-- The split as the bill page shows it: each share with what its guest said and its payment, and
-- whose each dish is. Null while the bill isn't split.
create function private.staff_split_json(p_bill public.bills)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when p_bill.split_mode is not null then jsonb_build_object(
    'mode', p_bill.split_mode,
    'closed_at', p_bill.split_closed_at,
    'shares', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'number', s.share_number,
          'amount_paise', s.amount_paise,
          'moved_paise', s.moved_paise,
          'claimed_at', s.claimed_at,
          'claimed_paise', s.claimed_paise,
          'payment', case when p.id is not null then jsonb_build_object(
            'id', p.id, 'mode', p.mode, 'created_at', p.created_at
          ) end
        )
        order by s.share_number
      )
      from public.bill_shares s
      left join public.bill_payments p on p.share_id = s.id and not p.is_void
      where s.restaurant_id = p_bill.restaurant_id and s.bill_id = p_bill.id
    ), '[]'::jsonb),
    'dishes', case when p_bill.split_mode = 'dishes' then coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', oi.id,
          'name', oi.item_name_snapshot,
          'variant', oi.variant_name_snapshot,
          'addons', private.addon_names(oi.addons_snapshot),
          'quantity', oi.quantity,
          'total_paise', oi.quantity * oi.unit_price_paise,
          'share_number', i.share_number
        )
        order by o.round_number, oi.created_at, oi.item_name_snapshot, oi.id
      )
      from public.bill_share_items i
      join public.order_items oi on oi.restaurant_id = i.restaurant_id and oi.id = i.order_item_id
      join public.orders o on o.restaurant_id = oi.restaurant_id and o.id = oi.order_id
      where i.restaurant_id = p_bill.restaurant_id and i.bill_id = p_bill.id
    ), '[]'::jsonb) else '[]'::jsonb end
  ) end;
$$;

-- ─── Billing ────────────────────────────────────────────────────────────────
-- A new bill splits itself by dishes when guests ordered from 2 to 50 phones, at a table, with
-- something to pay, on a plan with split payments. admin_generate_bill calls this last, wrapped.
create function private.split_new_bill(p_bill_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_bill public.bills;
begin
  select * into v_bill from public.bills b where b.id = p_bill_id;
  if v_bill.order_type = 'dine_in' and v_bill.grand_total_paise > 0
    and private.has_feature(v_bill.restaurant_id, 'split_payments')
    and (
      select count(*) from private.split_phones(v_bill.restaurant_id, v_bill.session_id)
    ) between 2 and 50
  then
    perform private.change_split(v_bill, 'dishes', null, false);
  end if;
end;
$$;

-- As in 20261223150000_takeaway, plus the split.
create or replace function public.admin_generate_bill(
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

  -- A bill is never held up by its split: should that fail, there is none, and the log says why.
  begin
    perform private.split_new_bill(v_bill_id);
  exception when others then
    raise warning 'bill % was made without a split: % %', v_bill_id, sqlstate, sqlerrm;
  end;

  return jsonb_build_object(
    'bill_id', v_bill_id,
    'invoice_number', v_invoice_number,
    'grand_total_paise', (v_totals ->> 'grand_total_paise')::bigint
  );
end;
$$;

-- As in 20261021100000_support_sessions, but for what is still due: the whole bill, or the rest of a
-- part-paid one.
create or replace function public.admin_record_payment(p_bill_id uuid, p_payments jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_bill public.bills;
  v_received bigint;
  v_due bigint;
  v_row jsonb;
  v_mode text;
  v_amount bigint;
  v_reference text;
  v_rows jsonb := '[]'::jsonb;
  v_sum bigint := 0;
  v_count int;
  v_paid_at timestamptz := now();
begin
  perform private.refuse_in_support_session(v_ctx);
  v_bill := private.locked_unpaid_bill(v_ctx, p_bill_id);
  v_received := private.bill_received(v_bill);
  v_due := v_bill.grand_total_paise - v_received;

  if jsonb_typeof(p_payments) is distinct from 'array' then
    perform private.fail('INVALID_INPUT', 'payments');
  end if;
  v_count := jsonb_array_length(p_payments);
  if v_count not between 1 and 10 then
    perform private.fail('INVALID_INPUT', 'payments');
  end if;
  if v_count > 1 and not private.has_feature(v_bill.restaurant_id, 'split_payments') then
    perform private.fail('FEATURE_NOT_IN_PLAN', 'split_payments');
  end if;

  for v_row in select value from jsonb_array_elements(p_payments) loop
    perform private.assert_keys(v_row, array['mode', 'amount_paise', 'reference']);
    v_mode := private.json_text(v_row, 'mode');
    if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'other') then
      perform private.fail('INVALID_INPUT', 'mode');
    end if;
    v_amount := private.json_int(v_row, 'amount_paise');
    if v_amount < 0 or (v_amount = 0 and (v_due > 0 or v_count > 1)) then
      perform private.fail('INVALID_INPUT', 'amount_paise');
    end if;
    v_reference := private.tidy_text(private.json_text(v_row, 'reference'));
    if length(v_reference) > 100 then
      perform private.fail('INVALID_INPUT', 'reference');
    end if;
    v_sum := v_sum + v_amount;
    v_rows := v_rows || jsonb_build_object(
      'mode', v_mode, 'amount_paise', v_amount, 'reference', v_reference
    );
  end loop;

  if v_sum <> v_due then
    perform private.fail('PAYMENT_MISMATCH', v_due::text);
  end if;

  insert into public.bill_payments (restaurant_id, bill_id, mode, amount_paise, reference, recorded_by, created_at)
  select v_bill.restaurant_id, v_bill.id, r.mode::public.payment_mode, r.amount_paise, r.reference,
         v_ctx.user_id, v_paid_at
  from jsonb_to_recordset(v_rows) as r(mode text, amount_paise bigint, reference text);

  update public.bills set payment_status = 'paid', paid_at = v_paid_at where id = v_bill.id;

  perform private.audit_as(
    v_ctx, 'payment.recorded', 'bill', v_bill.id,
    jsonb_build_object('payment_status', 'unpaid'),
    jsonb_build_object(
      'payment_status', 'paid',
      'invoice_number', v_bill.invoice_number,
      'grand_total_paise', v_bill.grand_total_paise,
      'payments', v_rows
    ) || case
      when v_received > 0 then jsonb_build_object('rest_paise', v_due)
      else '{}'::jsonb
    end
  );

  return jsonb_build_object('bill_id', v_bill.id, 'payment_status', 'paid', 'paid_at', v_paid_at);
end;
$$;

-- As in 20261223150000_takeaway, plus the split, what was received, the share of each payment and
-- when the bill last changed.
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
    -- The page looks again once this moves.
    'updated_at', v_bill.updated_at,
    'received_paise', private.bill_received(v_bill),
    'split', private.staff_split_json(v_bill),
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
          'share_number', (select s.share_number from public.bill_shares s where s.id = p.share_id),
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

-- As in 20261223150000_takeaway, plus the bills still waiting for money.
create or replace function public.admin_billing_sessions()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner,manager}');
  v_day_start timestamptz;
begin
  select private.business_day_start(now(), r.timezone, r.business_day_start_hour)
  into v_day_start
  from public.restaurants r
  where r.id = v_ctx.restaurant_id;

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
    ), '[]'::jsonb),
    -- Today's bills with money to come: first those where a guest says they paid, then the newest.
    'unpaid', coalesce((
      select jsonb_agg(u.row order by u.claimed desc, u.generated_at desc, u.invoice_seq desc)
      from (
        select b.generated_at, b.invoice_seq, c.numbers <> '{}' as claimed, jsonb_build_object(
          'id', b.id,
          'invoice_number', b.invoice_number,
          'table_label', b.table_label_snapshot,
          'order_type', b.order_type,
          'generated_at', b.generated_at,
          'grand_total_paise', b.grand_total_paise,
          'received_paise', private.bill_received(b),
          -- Shares with something to pay, those received, and whose guests say they paid.
          'shares', c.shares,
          'shares_received', c.received,
          'claimed', to_jsonb(c.numbers)
        ) as row
        from public.bills b
        cross join lateral (
          select
            count(*)::int as shares,
            count(p.id)::int as received,
            coalesce(array_agg(s.share_number order by s.share_number)
              filter (where p.id is null and s.claimed_at is not null), '{}') as numbers
          from public.bill_shares s
          left join public.bill_payments p on p.share_id = s.id and not p.is_void
          where s.restaurant_id = b.restaurant_id and s.bill_id = b.id and s.amount_paise > 0
        ) as c
        where b.restaurant_id = v_ctx.restaurant_id and b.generated_at >= v_day_start
          and b.status = 'active' and b.payment_status = 'unpaid'
        order by (c.numbers <> '{}') desc, b.generated_at desc, b.invoice_seq desc
        limit 30
      ) as u
    ), '[]'::jsonb),
    'unpaid_total', (
      select count(*)::int from public.bills b
      where b.restaurant_id = v_ctx.restaurant_id and b.generated_at >= v_day_start
        and b.status = 'active' and b.payment_status = 'unpaid'
    )
  );
end;
$$;

-- ─── Total orders and reports ───────────────────────────────────────────────
-- As in 20261223150000_takeaway, plus what was received on each bill. An undone payment is no longer
-- a way an active bill was paid, in its row or in the filter; a void bill still shows its own.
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
          and (not p.is_void or b.status = 'void')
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
            and (not p.is_void or b.status = 'void')
        ), '[]'::jsonb),
        'received_paise', private.bill_received(b),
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

-- As in 20261223150000_takeaway, but a part-paid bill is unpaid only for what is still due, so
-- collected and unpaid come to the total.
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
    'unpaid_paise', coalesce(
      sum(b.grand_total_paise - coalesce(r.paise, 0)) filter (where b.payment_status = 'unpaid'), 0
    ),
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
  left join (
    select p.bill_id, sum(p.amount_paise) as paise
    from public.bill_payments p
    where p.restaurant_id = p_restaurant_id and p.bill_id = any (p_bill_ids) and not p.is_void
    group by p.bill_id
  ) as r on r.bill_id = b.id
  where b.restaurant_id = p_restaurant_id and b.id = any (p_bill_ids);
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- New functions only; the replaced ones keep theirs.
revoke execute on function
  private.allocate_paise(bigint, numeric[]),
  private.bill_received(public.bills),
  private.split_phones(uuid, uuid),
  private.save_shares(public.bills, int[], bigint[], bigint[]),
  private.split_by_dishes(public.bills, int[]),
  private.split_equally(public.bills, int[], bigint),
  private.kept_shares(public.bills),
  private.change_split(public.bills, text, int, boolean),
  private.touch_bill(uuid),
  private.customer_last_session(uuid, text),
  private.customer_bill(public.table_sessions, text),
  private.guests_may_split(public.bills),
  private.customer_locked_bill(text, text),
  private.my_share_number(public.bills, text),
  private.guest_shares(public.bills),
  private.customer_split_json(public.bills, public.restaurants, text),
  private.locked_unpaid_bill(private.member_context, uuid),
  private.staff_split_json(public.bills),
  private.split_new_bill(uuid)
from public, anon, authenticated;

revoke execute on function
  public.customer_split_bill(text, text, text, int),
  public.customer_share_dish(text, text, uuid, boolean),
  public.customer_claim_share(text, text, bigint)
from public, anon, authenticated;
grant execute on function
  public.customer_split_bill(text, text, text, int),
  public.customer_share_dish(text, text, uuid, boolean),
  public.customer_claim_share(text, text, bigint)
to service_role;

revoke execute on function
  public.admin_split_bill(uuid, text, int),
  public.admin_move_split_dishes(uuid, jsonb),
  public.admin_move_split_share(uuid, int),
  public.admin_close_split(uuid),
  public.admin_receive_share(uuid, int, bigint, text, text),
  public.admin_undo_share_payment(uuid, uuid)
from public, anon;
grant execute on function
  public.admin_split_bill(uuid, text, int),
  public.admin_move_split_dishes(uuid, jsonb),
  public.admin_move_split_share(uuid, int),
  public.admin_close_split(uuid),
  public.admin_receive_share(uuid, int, bigint, text, text),
  public.admin_undo_share_payment(uuid, uuid)
to authenticated;
