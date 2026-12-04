-- GST tax invoices, part 1 (docs/DECISIONS.md SA-105): the GST state codes, a GSTIN check with
-- its check character, and each restaurant's billing details, the recipient MenuMesh's own tax
-- invoices will name. A table of its own, not the restaurant's settings: those are the diner
-- bill's identity, open to managers, with a free-text state; billing details are the owner's,
-- carry a GST state code (the place of supply), and are needed before paying. Every printed field
-- is printable ASCII: the invoice's font has Latin letters only, and an issued invoice can't be
-- printed again (the plan's issue 4).

-- ─── GST state codes ────────────────────────────────────────────────────────
-- The first two digits of a GSTIN, and the place of supply. 25 (Daman and Diu before the merger)
-- and 28 (Andhra Pradesh before the split) are still accepted in a GSTIN but never offered for an
-- address without one. Their names are the plain ones a document prints: the code printed beside
-- the name tells 28 from 37, so only the names offered are unique. src/features/invoices/
-- gst-states.ts is the app's copy, held to this one by tests/unit/billing-details.test.ts;
-- private.gstin_valid below holds the same codes.
create table public.gst_states (
  code text primary key check (code ~ '^[0-9]{2}$'),
  name text not null check (name ~ '^[\x20-\x7E]{1,60}$'),
  kind text not null check (kind in ('state', 'ut', 'other')),
  selectable boolean not null
);
create unique index gst_states_selectable_name_key on public.gst_states (name) where selectable;

insert into public.gst_states (code, name, kind, selectable) values
  ('01', 'Jammu and Kashmir', 'ut', true),
  ('02', 'Himachal Pradesh', 'state', true),
  ('03', 'Punjab', 'state', true),
  ('04', 'Chandigarh', 'ut', true),
  ('05', 'Uttarakhand', 'state', true),
  ('06', 'Haryana', 'state', true),
  ('07', 'Delhi', 'ut', true),
  ('08', 'Rajasthan', 'state', true),
  ('09', 'Uttar Pradesh', 'state', true),
  ('10', 'Bihar', 'state', true),
  ('11', 'Sikkim', 'state', true),
  ('12', 'Arunachal Pradesh', 'state', true),
  ('13', 'Nagaland', 'state', true),
  ('14', 'Manipur', 'state', true),
  ('15', 'Mizoram', 'state', true),
  ('16', 'Tripura', 'state', true),
  ('17', 'Meghalaya', 'state', true),
  ('18', 'Assam', 'state', true),
  ('19', 'West Bengal', 'state', true),
  ('20', 'Jharkhand', 'state', true),
  ('21', 'Odisha', 'state', true),
  ('22', 'Chhattisgarh', 'state', true),
  ('23', 'Madhya Pradesh', 'state', true),
  ('24', 'Gujarat', 'state', true),
  ('25', 'Daman and Diu', 'ut', false),
  ('26', 'Dadra and Nagar Haveli and Daman and Diu', 'ut', true),
  ('27', 'Maharashtra', 'state', true),
  ('28', 'Andhra Pradesh', 'state', false),
  ('29', 'Karnataka', 'state', true),
  ('30', 'Goa', 'state', true),
  ('31', 'Lakshadweep', 'ut', true),
  ('32', 'Kerala', 'state', true),
  ('33', 'Tamil Nadu', 'state', true),
  ('34', 'Puducherry', 'ut', true),
  ('35', 'Andaman and Nicobar Islands', 'ut', true),
  ('36', 'Telangana', 'state', true),
  ('37', 'Andhra Pradesh', 'state', true),
  ('38', 'Ladakh', 'ut', true),
  ('97', 'Other Territory', 'other', true);

alter table public.gst_states enable row level security;
create policy "authenticated users read gst states" on public.gst_states
  for select to authenticated using (true);
revoke all on public.gst_states from anon, authenticated;
grant select on public.gst_states to authenticated;

-- ─── Checks ─────────────────────────────────────────────────────────────────
-- Space to tilde only (src/features/invoices/billing-details.ts has the same rule).
create function private.printable_ascii(p_text text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_text ~ '^[\x20-\x7E]*$';
$$;

-- One printed line: printable ASCII with something on it and no space at either end. Null for
-- null, so a check lets an empty optional field through.
create function private.printable_line(p_text text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_text ~ '^[\x21-\x7E]([\x20-\x7E]*[\x21-\x7E])?$';
$$;

-- Text tidied to one line: every run of white space, tabs and line breaks too, becomes one space,
-- none is left at either end, and nothing left is null. private.tidy_text trims spaces before it
-- folds the rest, so a tab or line break at an end stays as a space; printed fields use this.
create function private.tidy_line(p_text text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select nullif(btrim(regexp_replace(p_text, '\s+', ' ', 'g')), '');
$$;

-- The code of the state a free-text address names, as people write it: case, spacing, "&" and
-- punctuation don't matter, and the usual short forms are known. Null when it names none of the
-- states offered. src/features/invoices/gst-states.ts (gstStateCodeFromName) is the same, held to
-- this one by tests/unit/billing-details.test.ts.
create function private.gst_state_code_from_name(p_name text)
returns text
language sql
stable
parallel safe
set search_path = ''
as $$
  with wanted as (
    select btrim(regexp_replace(replace(lower(p_name), '&', ' and '), '[^a-z]+', ' ', 'g')) as name
  )
  select coalesce(
    (select a.code
     from wanted w
     join (values
       ('andaman and nicobar', '35'),
       ('dadra and nagar haveli', '26'),
       ('daman and diu', '26'),
       ('jammu kashmir', '01'),
       ('mp', '23'),
       ('new delhi', '07'),
       ('nct of delhi', '07'),
       ('orissa', '21'),
       ('pondicherry', '34'),
       ('uttaranchal', '05'),
       ('up', '09')
     ) as a (name, code) on a.name = w.name),
    (select s.code
     from wanted w
     join public.gst_states s
       on s.selectable
      and btrim(regexp_replace(replace(lower(s.name), '&', ' and '), '[^a-z]+', ' ', 'g')) = w.name)
  );
$$;

-- A GSTIN's 15th character from its first 14: Luhn mod 36 over 0-9 and A-Z, weights 1 and 2 from
-- the left (src/features/invoices/gstin.ts is the same).
create function private.gstin_check_character(p_first14 text)
returns text
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  v_chars constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  v_sum int := 0;
  v_product int;
begin
  if p_first14 is null or p_first14 !~ '^[0-9A-Z]{14}$' then
    return null;
  end if;
  for i in 1..14 loop
    v_product := (strpos(v_chars, substr(p_first14, i, 1)) - 1) * (2 - i % 2);
    v_sum := v_sum + v_product / 36 + v_product % 36;
  end loop;
  return substr(v_chars, (36 - v_sum % 36) % 36 + 1, 1);
end;
$$;

-- A normal taxpayer's GSTIN: the pattern, a state code of public.gst_states (written out, so the
-- check is immutable and a dump restores in any order) and the check character. False for null.
create function private.gstin_valid(p_gstin text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select coalesce(
    p_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
      and left(p_gstin, 2) = any (array[
        '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15',
        '16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30',
        '31', '32', '33', '34', '35', '36', '37', '38', '97'])
      and right(p_gstin, 1) = private.gstin_check_character(left(p_gstin, 14)),
    false
  );
$$;

-- ─── Billing details ────────────────────────────────────────────────────────
-- One row a restaurant, saved by its owner or by the team (money.record), each change audited. It
-- stays when a closed account's personal data goes, as the legal name, GSTIN and address do
-- (W-21.4), so it has no foreign key to a login.
-- Every printed field is one printed line: never blank, no space at either end.
create table public.restaurant_billing_details (
  restaurant_id uuid primary key references public.restaurants (id),
  legal_name text not null
    check (char_length(legal_name) between 1 and 160 and private.printable_line(legal_name)),
  -- The name the restaurant trades under, when it isn't the legal name.
  trade_name text
    check (char_length(trade_name) between 1 and 160 and private.printable_line(trade_name)),
  -- Empty for an unregistered restaurant (a B2C invoice).
  gstin text check (gstin is null or private.gstin_valid(gstin)),
  address_line1 text not null
    check (char_length(address_line1) between 1 and 200 and private.printable_line(address_line1)),
  address_line2 text
    check (char_length(address_line2) between 1 and 200 and private.printable_line(address_line2)),
  city text not null check (char_length(city) between 1 and 80 and private.printable_line(city)),
  state_code text not null references public.gst_states (code),
  pincode text not null check (pincode ~ '^[1-9][0-9]{5}$'),
  -- An SEZ unit or developer: always IGST, even in Madhya Pradesh (IGST Act s.7(5)(b)).
  is_sez boolean not null default false,
  -- Who saved last, an owner or a team member: no foreign key, as above.
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint restaurant_billing_details_gstin_state check (gstin is null or left(gstin, 2) = state_code),
  -- SEZ units and developers register separately, so each has a GSTIN.
  constraint restaurant_billing_details_sez_gstin check (not is_sez or gstin is not null)
);

create trigger set_updated_at
  before update on public.restaurant_billing_details
  for each row execute function private.set_updated_at();

-- Owners of the restaurant and the team members who see money (the plan's issue 1). Not managers,
-- so not a support session either (it acts as a manager).
alter table public.restaurant_billing_details enable row level security;
create policy "owners and platform money read billing details" on public.restaurant_billing_details
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.restaurant_billing_details from anon, authenticated;
grant select on public.restaurant_billing_details to authenticated;

-- ─── Audit: billing details are the owner's ─────────────────────────────────
-- Their changes stay in the restaurant's log for its owners, not its managers.
alter policy "managers and platform admins read audit logs" on public.audit_logs
  using (
    (restaurant_id in (select private.my_restaurant_ids('{owner,manager}'::public.member_role[]))
      and coalesce(entity_type, '') <> all (
        array['restaurant_note', 'restaurant_tags', 'account_manager', 'subscription_deal',
          'restaurant_override', 'standee'])
      and (coalesce(entity_type, '') <> 'restaurant_billing_details'
        or restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))))
    or (select public.platform_can('audit.view'))
  );

-- ─── Saving ─────────────────────────────────────────────────────────────────
-- Checks and saves one restaurant's details for the two functions below, which lock the
-- restaurant and refuse a closed one first. Every key is optional; a missing one is empty, and
-- is_sez false. Text is tidied to one line (private.tidy_line: tabs and line breaks too), the
-- GSTIN upper-cased without spaces. The state is the GSTIN's own; without a GSTIN it is one the
-- form offers. Nothing changed: nothing is written. Returns the details and, when something
-- changed, the changed fields before (null the first time) and after, for the caller's audit row.
create function private.save_billing_details(
  p_restaurant_id uuid,
  p_details jsonb,
  p_actor uuid,
  out o_details jsonb,
  out o_before jsonb,
  out o_after jsonb
)
returns record
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_meta constant text[] := array['restaurant_id', 'updated_by', 'created_at', 'updated_at'];
  v_old public.restaurant_billing_details;
  v_new public.restaurant_billing_details;
  v_state public.gst_states;
begin
  perform private.assert_keys(p_details, array[
    'legal_name', 'trade_name', 'gstin', 'address_line1', 'address_line2', 'city', 'state_code',
    'pincode', 'is_sez'
  ]);

  v_new.restaurant_id := p_restaurant_id;
  v_new.legal_name := private.tidy_line(private.json_text(p_details, 'legal_name'));
  v_new.trade_name := private.tidy_line(private.json_text(p_details, 'trade_name'));
  v_new.gstin := nullif(upper(regexp_replace(
    coalesce(private.json_text(p_details, 'gstin'), ''), '\s', '', 'g')), '');
  v_new.address_line1 := private.tidy_line(private.json_text(p_details, 'address_line1'));
  v_new.address_line2 := private.tidy_line(private.json_text(p_details, 'address_line2'));
  v_new.city := private.tidy_line(private.json_text(p_details, 'city'));
  v_new.state_code := btrim(private.json_text(p_details, 'state_code'));
  v_new.pincode := regexp_replace(coalesce(private.json_text(p_details, 'pincode'), ''), '\s', '', 'g');
  v_new.is_sez := case when p_details ? 'is_sez' then private.json_bool(p_details, 'is_sez') else false end;
  v_new.updated_by := p_actor;

  if v_new.legal_name is null or char_length(v_new.legal_name) > 160
     or not private.printable_ascii(v_new.legal_name) then
    perform private.fail('INVALID_INPUT', 'legal_name');
  end if;
  if char_length(v_new.trade_name) > 160 or not private.printable_ascii(v_new.trade_name) then
    perform private.fail('INVALID_INPUT', 'trade_name');
  end if;
  if v_new.address_line1 is null or char_length(v_new.address_line1) > 200
     or not private.printable_ascii(v_new.address_line1) then
    perform private.fail('INVALID_INPUT', 'address_line1');
  end if;
  if char_length(v_new.address_line2) > 200 or not private.printable_ascii(v_new.address_line2) then
    perform private.fail('INVALID_INPUT', 'address_line2');
  end if;
  if v_new.city is null or char_length(v_new.city) > 80 or not private.printable_ascii(v_new.city) then
    perform private.fail('INVALID_INPUT', 'city');
  end if;
  if v_new.gstin is not null and not private.gstin_valid(v_new.gstin) then
    perform private.fail('GSTIN_INVALID', 'gstin');
  end if;
  select * into v_state from public.gst_states s where s.code = v_new.state_code;
  if not found then
    perform private.fail('INVALID_INPUT', 'state_code');
  end if;
  if v_new.gstin is not null and left(v_new.gstin, 2) <> v_new.state_code then
    perform private.fail('GSTIN_STATE_MISMATCH', 'state_code');
  end if;
  if v_new.gstin is null and not v_state.selectable then
    perform private.fail('INVALID_INPUT', 'state_code');
  end if;
  if v_new.pincode !~ '^[1-9][0-9]{5}$' then
    perform private.fail('INVALID_INPUT', 'pincode');
  end if;
  if v_new.is_sez and v_new.gstin is null then
    perform private.fail('SEZ_NEEDS_GSTIN', 'gstin');
  end if;

  select * into v_old from public.restaurant_billing_details d
  where d.restaurant_id = p_restaurant_id
  for update;

  if v_old.restaurant_id is null then
    insert into public.restaurant_billing_details (
      restaurant_id, legal_name, trade_name, gstin, address_line1, address_line2, city,
      state_code, pincode, is_sez, updated_by
    ) values (
      p_restaurant_id, v_new.legal_name, v_new.trade_name, v_new.gstin, v_new.address_line1,
      v_new.address_line2, v_new.city, v_new.state_code, v_new.pincode, v_new.is_sez, p_actor
    )
    returning * into v_new;
    o_after := to_jsonb(v_new) - v_meta;
  elsif (to_jsonb(v_old) - v_meta) is distinct from (to_jsonb(v_new) - v_meta) then
    update public.restaurant_billing_details d
      set legal_name = v_new.legal_name,
          trade_name = v_new.trade_name,
          gstin = v_new.gstin,
          address_line1 = v_new.address_line1,
          address_line2 = v_new.address_line2,
          city = v_new.city,
          state_code = v_new.state_code,
          pincode = v_new.pincode,
          is_sez = v_new.is_sez,
          updated_by = p_actor
      where d.restaurant_id = p_restaurant_id
      returning * into v_new;
    select jsonb_object_agg(k, to_jsonb(v_old) -> k), jsonb_object_agg(k, to_jsonb(v_new) -> k)
      into o_before, o_after
      from jsonb_object_keys(to_jsonb(v_new) - v_meta) as k
      where (to_jsonb(v_old) -> k) is distinct from (to_jsonb(v_new) -> k);
  else
    v_new := v_old;
  end if;

  o_details := to_jsonb(v_new) - 'updated_by';
end;
$$;

-- The owner saves their restaurant's details: also while it is read-only, so that it can pay.
create function public.admin_save_billing_details(p_details jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx private.member_context := private.current_member('{owner}');
  v_saved record;
begin
  -- One save at a time, and none once a close has gone through (SA-94).
  perform 1 from public.restaurants r where r.id = v_ctx.restaurant_id for no key update;
  perform private.refuse_closed(v_ctx.restaurant_id);

  select * into v_saved
  from private.save_billing_details(v_ctx.restaurant_id, p_details, v_ctx.user_id);
  if v_saved.o_after is not null then
    perform private.audit_as(
      v_ctx, 'billing_details.updated', 'restaurant_billing_details', v_ctx.restaurant_id,
      v_saved.o_before, v_saved.o_after
    );
  end if;
  return v_saved.o_details;
end;
$$;

-- The team saves a restaurant's details, as the owner gave them (money.record).
create function public.platform_save_billing_details(p_restaurant_id uuid, p_details jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_saved record;
begin
  perform 1 from public.restaurants r where r.id = p_restaurant_id for no key update;
  if not found then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;
  perform private.refuse_closed(p_restaurant_id);

  select * into v_saved
  from private.save_billing_details(p_restaurant_id, p_details, v_admin.user_id);
  if v_saved.o_after is not null then
    perform private.audit_platform(
      v_admin, p_restaurant_id, 'billing_details.updated', 'restaurant_billing_details',
      p_restaurant_id, v_saved.o_before, v_saved.o_after
    );
  end if;
  return v_saved.o_details;
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- The checks run as the writer: a function's owner, or the service role writing a table itself.
revoke execute on function private.printable_ascii(text) from public, anon, authenticated;
grant execute on function private.printable_ascii(text) to service_role;
revoke execute on function private.printable_line(text) from public, anon, authenticated;
grant execute on function private.printable_line(text) to service_role;
revoke execute on function private.tidy_line(text) from public, anon, authenticated;
revoke execute on function private.gst_state_code_from_name(text) from public, anon, authenticated;
revoke execute on function private.gstin_check_character(text) from public, anon, authenticated;
grant execute on function private.gstin_check_character(text) to service_role;
revoke execute on function private.gstin_valid(text) from public, anon, authenticated;
grant execute on function private.gstin_valid(text) to service_role;
revoke execute on function private.save_billing_details(uuid, jsonb, uuid)
  from public, anon, authenticated;
revoke execute on function public.admin_save_billing_details(jsonb) from public, anon;
grant execute on function public.admin_save_billing_details(jsonb) to authenticated;
revoke execute on function public.platform_save_billing_details(uuid, jsonb) from public, anon;
grant execute on function public.platform_save_billing_details(uuid, jsonb) to authenticated;
