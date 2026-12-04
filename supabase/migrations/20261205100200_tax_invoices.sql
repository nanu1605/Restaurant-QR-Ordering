-- GST tax invoices, part 3 (docs/DECISIONS.md SA-101 to SA-105): every payment to MenuMesh
-- recorded from this release on gets its own tax invoice, issued in the transaction that records
-- it, whichever of the four ways it arrives (autopay charge, payment link, payment or setup fee
-- recorded by hand). Numbers run MM/2026-27/00001 upward, a series a financial year in India
-- time, without gaps. Each invoice keeps a copy of everything it prints and is never changed or
-- deleted. A payment whose invoice can't be issued is still recorded, with the access it pays
-- for: a pending row takes the invoice's place until it is issued (the plan's issue 2). Payments
-- recorded before this release get no invoice from here, nor does money received before it and
-- recorded later, whose invoice was made by hand.

-- ─── Numbers ────────────────────────────────────────────────────────────────
-- The last serial of each series in each financial year: MM for tax invoices, CN for credit
-- notes. Not the restaurants' own bill counters (invoice_counters), which are theirs. Read by no
-- one directly; private.tax_document_health says how full the year's series are.
create table public.tax_document_counters (
  kind text not null check (kind in ('invoice', 'credit_note')),
  financial_year text not null check (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
  last_seq int not null check (last_seq between 1 and 99999),
  primary key (kind, financial_year)
);

alter table public.tax_document_counters enable row level security;
revoke all on public.tax_document_counters from anon, authenticated, service_role;

-- The next number of a series (Rule 46(b): consecutive, unique in its financial year, at most 16
-- characters, so 99,999 a year). One issuer at a time until its transaction ends, and the time is
-- read once the lock is held, so a later number never carries an earlier time, also across
-- midnight on 31 March (the plan's issue 8). Both series share the one lock, so a transaction
-- that issues an invoice and a credit note can't deadlock with one that takes them the other way
-- round; each keeps its own count. A rollback takes its number back with it: the series has no
-- gaps. p_at stands in for the clock in tests only.
create function private.next_tax_document_number(
  p_kind text,
  p_at timestamptz default null,
  out o_number text,
  out o_financial_year text,
  out o_seq int,
  out o_issued_at timestamptz
)
returns record
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_prefix constant text := case p_kind when 'invoice' then 'MM' when 'credit_note' then 'CN' end;
  v_last int;
begin
  if v_prefix is null then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('tax_document_number', 0));
  o_issued_at := coalesce(p_at, clock_timestamp());
  o_financial_year := private.financial_year(o_issued_at, 'Asia/Kolkata');

  select c.last_seq into v_last
  from public.tax_document_counters c
  where c.kind = p_kind and c.financial_year = o_financial_year;
  if v_last >= 99999 then
    perform private.fail('SERIES_FULL', v_prefix || '/' || o_financial_year);
  end if;

  insert into public.tax_document_counters as c (kind, financial_year, last_seq)
  values (p_kind, o_financial_year, 1)
  on conflict (kind, financial_year) do update set last_seq = c.last_seq + 1
  returning c.last_seq into o_seq;
  o_number := v_prefix || '/' || o_financial_year || '/' || lpad(o_seq::text, 5, '0');
end;
$$;

-- ─── Tax ────────────────────────────────────────────────────────────────────
-- An amount paid, GST included, as its document splits it (SA-104; the plan's section B): the
-- taxable value rounds T x 10000 / 11800 half up, which is the payment's own base_paise; the GST
-- is the rest. Within the supplier's state (never for an SEZ) CGST is half the GST rounded down
-- and SGST the remainder; otherwise all of it is IGST. The parts always add up to what was paid,
-- and each part only grows with the amount, so a credit note can take split(refunds so far) less
-- split(refunds before it). src/features/invoices/tax.ts is the same, for previews.
create function private.tax_split(
  p_total_paise bigint,
  p_intra boolean,
  out taxable_paise bigint,
  out cgst_paise bigint,
  out sgst_paise bigint,
  out igst_paise bigint
)
returns record
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  v_gst bigint;
begin
  if p_total_paise is null or p_total_paise < 0 or p_intra is null then
    perform private.fail('INVALID_INPUT', 'total_paise');
  end if;
  taxable_paise := round(p_total_paise * 10000.0 / (10000 + private.fee_gst_bps()))::bigint;
  v_gst := p_total_paise - taxable_paise;
  cgst_paise := case when p_intra then v_gst / 2 else 0 end;
  sgst_paise := case when p_intra then v_gst - v_gst / 2 else 0 end;
  igst_paise := case when p_intra then 0 else v_gst end;
end;
$$;

-- Text printed on a document from a restaurant's own profile, which may hold any script (the
-- plan's issue 4): common accented letters, typographic quotes and dashes, and the no-break space
-- (the last in the list) become plain ones, any other character outside printable ASCII becomes
-- '?', and white space is tidied to one line. Billing details are printable ASCII already.
create function private.printable_fold(p_text text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select regexp_replace(
    private.tidy_line(translate(
      p_text,
      E'ÀÁÂÃÄÅàáâãäå'
        || E'ÇçÈÉÊËèéêë'
        || E'ÌÍÎÏìíîïÑñ'
        || E'ÒÓÔÕÖØòóôõöø'
        || E'ÙÚÛÜùúûüÝýÿ'
        || E'‘’‚“”„–— ',
      'AAAAAAaaaaaa' || 'CcEEEEeeee' || 'IIIIiiiiNn' || 'OOOOOOoooooo' || 'UUUUuuuuYyy'
        || E'\'\'\'"""-- '
    )),
    '[^\x20-\x7E]', '?', 'g'
  );
$$;

-- ─── Payments: the rest of what Razorpay says ───────────────────────────────
-- Filled once a webhook has recorded the payment (private.apply_razorpay_event): the Razorpay
-- subscription, invoice and order it belongs to, how it was paid, and when (the payment's own
-- time). paid_at is the day received for a payment recorded by hand. client_request_id: one per
-- form opened, so a payment recorded twice is recorded once (the plan's issue 22).
-- before_tax_invoices: money received before MenuMesh issued GST invoices, invoiced by hand (the
-- MMH series, the plan's issue 7), so no MM invoice is due. True for every payment already here
-- (the column's default when it is added), false from now on unless the transaction recording it
-- says so (private.guard_before_tax_invoices below).
alter table public.subscription_payments
  add column razorpay_subscription_id text
    check (razorpay_subscription_id ~ '^sub_[A-Za-z0-9]{1,40}$'),
  add column razorpay_invoice_id text check (razorpay_invoice_id ~ '^inv_[A-Za-z0-9]{1,40}$'),
  add column razorpay_order_id text check (razorpay_order_id ~ '^order_[A-Za-z0-9]{1,40}$'),
  add column method text check (method ~ '^[a-z_]{1,30}$'),
  add column paid_at timestamptz,
  add column client_request_id uuid unique,
  add column before_tax_invoices boolean not null default true;
alter table public.subscription_payments alter column before_tax_invoices set default false;

-- When MenuMesh began issuing tax invoices: this release, set once here. Money received before it
-- has its invoice made by hand, so a payment from then recorded later gets no MM invoice: one
-- recorded by hand as received before this day (India), or a failed Razorpay event received
-- before it and run again.
alter table public.platform_settings add column tax_invoices_from timestamptz not null default now();
alter table public.platform_settings alter column tax_invoices_from drop default;

-- A payment is marked as before tax invoices as it is recorded, and only in a transaction that
-- says so: tableorder.before_tax_invoices set to 'on' for the transaction, by the functions below
-- for money received before tax_invoices_from and by the local load script. Every payment such a
-- transaction records is marked, whatever it says. Any other mark, and any later change to it, is
-- refused: a payment never slips past both its invoice and the health check.
create function private.guard_before_tax_invoices()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if current_setting('tableorder.before_tax_invoices', true) = 'on' then
      new.before_tax_invoices := true;
    elsif new.before_tax_invoices then
      perform private.fail('INVALID_INPUT', 'before_tax_invoices');
    end if;
  elsif new.before_tax_invoices is distinct from old.before_tax_invoices then
    perform private.fail('INVALID_INPUT', 'before_tax_invoices');
  end if;
  return new;
end;
$$;

create trigger guard_before_tax_invoices
  before insert or update of before_tax_invoices on public.subscription_payments
  for each row execute function private.guard_before_tax_invoices();

-- ─── Tax invoices ───────────────────────────────────────────────────────────
-- One a payment, issued when it is recorded (SA-101), with a copy of everything it prints
-- (Rule 46; SA-103): the supplier from Platform settings, the recipient from the restaurant's
-- billing details, the place of supply, the line, the tax. All of it printable ASCII, the
-- invoice font's letters. Rows are only ever added: nothing changes or deletes one (a credit note
-- corrects it), and the restaurant and payment it names stay. created_by is who recorded the
-- payment by hand, null for Razorpay's: no foreign key, as a closed account's logins go.
create table public.tax_invoices (
  id uuid primary key default gen_random_uuid(),
  number text not null unique check (number ~ '^MM/[0-9]{4}-[0-9]{2}/[0-9]{5}$'),
  financial_year text not null check (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
  seq int not null check (seq between 1 and 99999),
  issued_at timestamptz not null,
  issue_date date not null,
  restaurant_id uuid not null references public.restaurants (id) on delete restrict,
  payment_id uuid not null references public.subscription_payments (id) on delete restrict,
  -- A corrected invoice for the same payment, once the first is fully credited (14a, later).
  replaces_invoice_id uuid unique references public.tax_invoices (id) on delete restrict,

  -- The supplier (Rule 46(a), the Companies Act's billhead line).
  supplier_legal_name text not null,
  supplier_trade_name text not null,
  supplier_address_line1 text not null,
  supplier_address_line2 text,
  supplier_city text not null,
  supplier_pincode text not null check (supplier_pincode ~ '^[1-9][0-9]{5}$'),
  supplier_state_code text not null references public.gst_states (code),
  supplier_state_name text not null,
  supplier_gstin text not null check (private.gstin_valid(supplier_gstin)),
  supplier_cin text not null,
  supplier_phone text not null,
  supplier_email text not null,
  supplier_website text not null,

  -- The recipient (Rule 46(d)-(f)): from billing details, else from the restaurant's profile,
  -- then marked for review (the address may be missing).
  recipient_legal_name text not null check (char_length(recipient_legal_name) between 1 and 160),
  recipient_trade_name text,
  recipient_gstin text check (recipient_gstin is null or private.gstin_valid(recipient_gstin)),
  recipient_address_line1 text,
  recipient_address_line2 text,
  recipient_city text,
  recipient_pincode text check (recipient_pincode ~ '^[1-9][0-9]{5}$'),
  recipient_state_code text not null references public.gst_states (code),
  recipient_state_name text not null,
  recipient_is_sez boolean not null,
  recipient_source text not null check (recipient_source in ('billing_details', 'restaurant_profile')),

  -- Place of supply (Rule 46(n); IGST Act s.12(2)): the GSTIN's state, else the billing state,
  -- else the supplier's. Within the supplier's state, CGST and SGST; else, or for an SEZ, IGST.
  place_of_supply_code text not null references public.gst_states (code),
  place_of_supply_name text not null,
  supply_type text not null check (supply_type in ('intra', 'inter')),
  reverse_charge boolean not null default false check (not reverse_charge),

  -- The line (Rule 46(g)-(k)): what was paid for, the period's first and last days in India. The
  -- billing cycle only for an autopay charge, which pays for exactly one; a payment link or a
  -- payment recorded by hand may pay for any stretch, which its days say.
  purpose text not null check (purpose in ('subscription', 'setup_fee')),
  description text not null check (char_length(description) between 1 and 300),
  plan_name text,
  billing_cycle public.billing_cycle,
  period_first_day date,
  period_last_day date,
  sac text not null check (sac ~ '^99[0-9]{4}$'),

  -- Amounts in paise (Rule 46(j)-(m)). The gross and discount differ only when the payment's list
  -- price less its discount is the taxable value (a deal, a discounted setup fee); the total is
  -- what was paid.
  gross_paise bigint not null,
  discount_paise bigint not null check (discount_paise >= 0),
  taxable_paise bigint not null check (taxable_paise >= 0),
  rate_bps int not null check (rate_bps between 0 and 10000),
  cgst_paise bigint not null check (cgst_paise >= 0),
  sgst_paise bigint not null check (sgst_paise >= 0),
  igst_paise bigint not null check (igst_paise >= 0),
  total_paise bigint not null check (total_paise > 0),

  -- How it was paid: Razorpay autopay, a payment link, or by hand in some mode.
  payment_source public.subscription_payment_source not null,
  payment_mode public.manual_payment_mode,
  razorpay_payment_id text,

  -- How it is signed, as Platform settings said when it was issued (SA-108); why the team should
  -- look at it (no_billing_details: the recipient came from the profile; text_replaced: some of
  -- that text wasn't printable); which PDF layout prints it.
  signing_mode text not null check (signing_mode in ('pc_batch', 'remote', 'none')),
  review_reasons text[] not null default '{}'
    check (review_reasons <@ array['no_billing_details', 'text_replaced']::text[]),
  needs_review boolean not null,
  layout_version int not null default 1 check (layout_version >= 1),
  created_by uuid,

  unique (financial_year, seq),
  constraint tax_invoices_number_parts check (
    number = 'MM/' || financial_year || '/' || lpad(seq::text, 5, '0')),
  constraint tax_invoices_issue_date check (issue_date = (issued_at at time zone 'Asia/Kolkata')::date),
  -- The financial year runs 1 April to 31 March: 2026-27 holds 1 Apr 2026 to 31 Mar 2027.
  constraint tax_invoices_financial_year check (
    left(financial_year, 4)::int
      = extract(year from issue_date)::int - case when extract(month from issue_date) < 4 then 1 else 0 end
    and right(financial_year, 2)::int = (left(financial_year, 4)::int + 1) % 100),
  -- Every printed text is one line of printable ASCII, never blank, with no space at either end
  -- (an empty optional one is null).
  constraint tax_invoices_printable check (
    private.printable_line(supplier_legal_name) and private.printable_line(supplier_trade_name)
    and private.printable_line(supplier_address_line1)
    and private.printable_line(supplier_address_line2) and private.printable_line(supplier_city)
    and private.printable_line(supplier_state_name) and private.printable_line(supplier_cin)
    and private.printable_line(supplier_phone) and private.printable_line(supplier_email)
    and private.printable_line(supplier_website) and private.printable_line(recipient_legal_name)
    and private.printable_line(recipient_trade_name)
    and private.printable_line(recipient_address_line1)
    and private.printable_line(recipient_address_line2) and private.printable_line(recipient_city)
    and private.printable_line(recipient_state_name) and private.printable_line(place_of_supply_name)
    and private.printable_line(description) and private.printable_line(plan_name)
    and private.printable_line(razorpay_payment_id)),
  constraint tax_invoices_recipient_details check (
    recipient_source <> 'billing_details'
    or (recipient_address_line1 is not null and recipient_city is not null
      and recipient_pincode is not null)),
  constraint tax_invoices_recipient_gstin_state check (
    recipient_gstin is null or left(recipient_gstin, 2) = recipient_state_code),
  constraint tax_invoices_place_of_supply check (
    place_of_supply_code = coalesce(left(recipient_gstin, 2), recipient_state_code)),
  -- Never within the state for an SEZ unit or developer (IGST Act s.7(5)(b)).
  constraint tax_invoices_supply_type check (
    (supply_type = 'intra') = (place_of_supply_code = supplier_state_code and not recipient_is_sez)),
  constraint tax_invoices_period check (
    (period_first_day is null) = (period_last_day is null) and period_last_day >= period_first_day),
  constraint tax_invoices_discount check (gross_paise - discount_paise = taxable_paise),
  constraint tax_invoices_total check (
    taxable_paise + cgst_paise + sgst_paise + igst_paise = total_paise),
  constraint tax_invoices_split check (
    case supply_type
      when 'intra' then igst_paise = 0
        and cgst_paise = (total_paise - taxable_paise) / 2
        and sgst_paise = total_paise - taxable_paise - cgst_paise
      else cgst_paise = 0 and sgst_paise = 0
    end),
  constraint tax_invoices_review check (needs_review = (cardinality(review_reasons) > 0))
);

-- One invoice a payment; a corrected one names the invoice it replaces.
create unique index tax_invoices_payment_key on public.tax_invoices (payment_id)
  where replaces_invoice_id is null;
create index tax_invoices_restaurant_idx on public.tax_invoices (restaurant_id, issued_at desc);

-- The restaurant's owners and the team members who see money (the plan's issue 1). Not managers,
-- so not a support session (it acts as one), nor Sales or Support.
alter table public.tax_invoices enable row level security;
create policy "owners and platform money read tax invoices" on public.tax_invoices
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.tax_invoices from anon, authenticated, service_role;
grant select on public.tax_invoices to authenticated, service_role;

-- ─── Invoices waiting to be issued ──────────────────────────────────────────
-- A payment whose invoice failed when it was recorded (an error in the issuing, a full series):
-- the payment stays, and this row waits until the invoice is issued, for Home, the digest and the
-- job that tries again. Resolved, not deleted, once it is. Credit notes join it with refunds.
create table public.tax_document_pending (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('invoice', 'credit_note')),
  restaurant_id uuid not null references public.restaurants (id) on delete restrict,
  payment_id uuid references public.subscription_payments (id) on delete restrict,
  error text not null check (char_length(error) between 1 and 500),
  attempts int not null default 1 check (attempts >= 1),
  created_at timestamptz not null default now(),
  last_attempt_at timestamptz not null default now(),
  resolved_at timestamptz,
  invoice_id uuid references public.tax_invoices (id) on delete restrict,
  constraint tax_document_pending_invoice_payment check (kind <> 'invoice' or payment_id is not null),
  constraint tax_document_pending_resolved check (invoice_id is null or resolved_at is not null)
);

create unique index tax_document_pending_open_payment on public.tax_document_pending (payment_id)
  where kind = 'invoice' and resolved_at is null;
create index tax_document_pending_restaurant_idx
  on public.tax_document_pending (restaurant_id, created_at);

alter table public.tax_document_pending enable row level security;
create policy "owners and platform money read pending tax documents" on public.tax_document_pending
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.tax_document_pending from anon, authenticated, service_role;
grant select on public.tax_document_pending to authenticated, service_role;

-- ─── Issued is final ────────────────────────────────────────────────────────
-- An issued document is never changed, deleted or truncated (Rule 46; GSTR-1 Table 13 counts
-- every number), by anyone: the API roles have no such grant, and this stops the database's own
-- roles too. Local clean-ups that must (scripts/platform-load-remove.sql, pgTAP 696) turn it off
-- as the table's owner. The later retention job needs its own way past it (SA-103).
create function private.refuse_tax_document_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform private.fail('TAX_DOCUMENT_IMMUTABLE', tg_table_name);
  return null;
end;
$$;

create trigger tax_invoices_insert_only
  before update or delete or truncate on public.tax_invoices
  for each statement execute function private.refuse_tax_document_change();

-- ─── Issuing ────────────────────────────────────────────────────────────────
-- Issues the tax invoice for a payment and returns it; a payment that has one returns that one.
-- The recipient is the restaurant's billing details. Checkout, payment links and payments recorded
-- by hand need them first (the app's actions); one that arrives without them anyway (an autopay
-- set up earlier) is made out from the restaurant's profile and marked for review: its GSTIN only
-- if valid, its name as the trade name only if it prints as it is, the text made printable, and
-- the place of supply the GSTIN's state, else the state its address names (the address on record,
-- IGST Act s.12(2)(b)(i)), else the supplier's. Any open pending row for the payment is resolved.
create function private.issue_tax_invoice(p_payment_id uuid, p_actor uuid default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_payment public.subscription_payments;
  v_settings public.platform_settings;
  v_details public.restaurant_billing_details;
  v_restaurant public.restaurants;
  v_id uuid;
  v_legal_name text;
  v_trade_name text;
  v_gstin text;
  v_address_line1 text;
  v_address_line2 text;
  v_city text;
  v_pincode text;
  v_state_code text;
  v_is_sez boolean;
  v_source text;
  v_reasons text[] := '{}';
  v_place text;
  v_intra boolean;
  v_split record;
  v_gross bigint;
  v_discount bigint;
  v_plan_name text;
  v_cycle public.billing_cycle;
  v_first date;
  v_last date;
  v_description text;
  v_number record;
begin
  select * into v_payment
  from public.subscription_payments p
  where p.id = p_payment_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND', 'payment');
  end if;

  select i.id into v_id
  from public.tax_invoices i
  where i.payment_id = p_payment_id and i.replaces_invoice_id is null;
  if v_id is null then
    if v_payment.before_tax_invoices then
      perform private.fail('INVALID_INPUT', 'before_tax_invoices');
    end if;
    if v_payment.gst_bps <> private.fee_gst_bps() then
      perform private.fail('INVALID_INPUT', 'gst_bps');
    end if;
    select * into v_settings from public.platform_settings s where s.id = 1;

    -- The recipient.
    select * into v_details
    from public.restaurant_billing_details d
    where d.restaurant_id = v_payment.restaurant_id;
    if found then
      v_source := 'billing_details';
      v_legal_name := v_details.legal_name;
      v_trade_name := v_details.trade_name;
      v_gstin := v_details.gstin;
      v_address_line1 := v_details.address_line1;
      v_address_line2 := v_details.address_line2;
      v_city := v_details.city;
      v_pincode := v_details.pincode;
      v_state_code := coalesce(left(v_details.gstin, 2), v_details.state_code);
      v_is_sez := v_details.is_sez;
    else
      select * into v_restaurant from public.restaurants r where r.id = v_payment.restaurant_id;
      v_source := 'restaurant_profile';
      v_reasons := array['no_billing_details'];
      -- The legal name, else the name; either may need letters replaced to print.
      v_legal_name := coalesce(
        private.tidy_line(v_restaurant.legal_name), private.tidy_line(v_restaurant.name));
      if not private.printable_ascii(concat_ws(' ', v_legal_name,
        private.tidy_line(v_restaurant.address_line), private.tidy_line(v_restaurant.city)
      )) then
        v_reasons := array_append(v_reasons, 'text_replaced');
      end if;
      v_legal_name := btrim(left(private.printable_fold(v_legal_name), 160));
      -- The name as the trade name only as it is (the plan's issue 4), never with letters replaced.
      v_trade_name := case when private.printable_ascii(v_restaurant.name) then
        nullif(btrim(left(private.tidy_line(v_restaurant.name), 160)), v_legal_name) end;
      v_gstin := case when private.gstin_valid(v_restaurant.gstin) then v_restaurant.gstin end;
      v_address_line1 := private.printable_fold(v_restaurant.address_line);
      v_city := private.printable_fold(v_restaurant.city);
      v_pincode := v_restaurant.pincode;
      v_state_code := coalesce(
        left(v_gstin, 2), private.gst_state_code_from_name(v_restaurant.state),
        v_settings.supplier_state_code);
      v_is_sez := false;
    end if;

    -- The place of supply and the tax (SA-104).
    v_place := coalesce(left(v_gstin, 2), v_state_code, v_settings.supplier_state_code);
    v_intra := v_place = v_settings.supplier_state_code and not v_is_sez;
    select * into v_split from private.tax_split(v_payment.amount_paise, v_intra);
    if v_split.taxable_paise <> v_payment.base_paise then
      perform private.fail('INVALID_INPUT', 'base_paise');
    end if;
    -- The list price and its discount only when they come to the taxable value.
    if v_payment.list_price_paise is not null
       and v_payment.list_price_paise - coalesce(v_payment.discount_paise, 0) = v_split.taxable_paise then
      v_gross := v_payment.list_price_paise;
      v_discount := coalesce(v_payment.discount_paise, 0);
    else
      v_gross := v_split.taxable_paise;
      v_discount := 0;
    end if;

    -- The line: the period's first and last days in India, its end being the next day's start. The
    -- cycle only for an autopay charge, which pays for exactly one: a link or a payment recorded
    -- by hand may pay for several months, which its days say.
    if v_payment.purpose = 'setup_fee' then
      v_description := v_settings.supplier_trade_name || ' setup fee (onboarding and printed QR codes)';
    else
      select private.printable_fold(p.name) into v_plan_name
      from public.plans p where p.id = v_payment.plan_id;
      v_cycle := case when v_payment.source = 'razorpay' then v_payment.billing_cycle end;
      if v_payment.period_start is not null and v_payment.period_end is not null then
        v_first := (v_payment.period_start at time zone 'Asia/Kolkata')::date;
        v_last := greatest(
          v_first, ((v_payment.period_end - interval '1 day') at time zone 'Asia/Kolkata')::date
        );
      end if;
      v_description := v_settings.supplier_trade_name
        || coalesce(' ' || v_plan_name || ' plan', '') || ' subscription'
        || coalesce(' (' || v_cycle::text || ')', '')
        || coalesce(', ' || to_char(v_first, 'FMDD Mon YYYY') || ' to ' || to_char(v_last, 'FMDD Mon YYYY'), '');
    end if;

    -- Last, the number: it holds the series until this transaction ends.
    select * into v_number from private.next_tax_document_number('invoice');
    insert into public.tax_invoices (
      number, financial_year, seq, issued_at, issue_date, restaurant_id, payment_id,
      supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
      supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin,
      supplier_cin, supplier_phone, supplier_email, supplier_website,
      recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
      recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code,
      recipient_state_name, recipient_is_sez, recipient_source,
      place_of_supply_code, place_of_supply_name, supply_type,
      purpose, description, plan_name, billing_cycle, period_first_day, period_last_day, sac,
      gross_paise, discount_paise, taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise,
      total_paise, payment_source, payment_mode, razorpay_payment_id,
      signing_mode, review_reasons, needs_review, created_by
    )
    values (
      v_number.o_number, v_number.o_financial_year, v_number.o_seq, v_number.o_issued_at,
      (v_number.o_issued_at at time zone 'Asia/Kolkata')::date, v_payment.restaurant_id, v_payment.id,
      v_settings.supplier_legal_name, v_settings.supplier_trade_name,
      v_settings.supplier_address_line1, v_settings.supplier_address_line2,
      v_settings.supplier_city, v_settings.supplier_pincode, v_settings.supplier_state_code,
      (select s.name from public.gst_states s where s.code = v_settings.supplier_state_code),
      v_settings.supplier_gstin, v_settings.supplier_cin, v_settings.supplier_phone,
      v_settings.supplier_email, v_settings.supplier_website,
      v_legal_name, v_trade_name, v_gstin, v_address_line1, v_address_line2, v_city, v_pincode,
      v_state_code, (select s.name from public.gst_states s where s.code = v_state_code),
      v_is_sez, v_source,
      v_place, (select s.name from public.gst_states s where s.code = v_place),
      case when v_intra then 'intra' else 'inter' end,
      v_payment.purpose, v_description, v_plan_name, v_cycle, v_first, v_last,
      case when v_payment.purpose = 'setup_fee' then v_settings.invoice_sac_setup_fee
        else v_settings.invoice_sac_subscription end,
      v_gross, v_discount, v_split.taxable_paise, v_payment.gst_bps, v_split.cgst_paise,
      v_split.sgst_paise, v_split.igst_paise, v_payment.amount_paise,
      v_payment.source, v_payment.manual_mode, v_payment.razorpay_payment_id,
      v_settings.invoice_signing, v_reasons, cardinality(v_reasons) > 0, p_actor
    )
    returning id into v_id;
  end if;

  update public.tax_document_pending d
    set resolved_at = now(), invoice_id = v_id
    where d.payment_id = p_payment_id and d.kind = 'invoice' and d.resolved_at is null;
  return v_id;
end;
$$;

-- Why a document wasn't issued, as a pending row keeps it for the team and the restaurant's
-- owners: one of the database's own codes (private.fail) with its detail, as
-- 'SERIES_FULL (MM/2026-27)', else the SQLSTATE and the constraint or column it names, as
-- 'SQLSTATE 23514 (tax_invoices_printable)'. Never another error's message or detail, which can
-- quote the whole row; the issuer logs those for the server.
create function private.tax_document_error(
  p_sqlstate text, p_message text, p_detail text, p_object text
)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select left(case
    when p_sqlstate = 'P0001' and p_message ~ '^[A-Z][A-Z0-9_]{1,63}$'
      then p_message || coalesce(' (' || nullif(left(p_detail, 200), '') || ')', '')
    else 'SQLSTATE ' || coalesce(p_sqlstate, 'unknown')
      || coalesce(' (' || nullif(p_object, '') || ')', '')
  end, 500);
$$;

-- Every new payment, whichever way it was recorded: the invoice is issued in a block of its own,
-- so if issuing fails the payment and the access it pays for stay, and a pending row takes the
-- invoice's place (the plan's issue 2). The series rolls back with the block, so no number is
-- lost. A payment already marked as before tax invoices gets none.
create function private.issue_tax_invoice_on_payment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sqlstate text;
  v_message text;
  v_detail text;
  v_constraint text;
  v_column text;
begin
  begin
    perform private.issue_tax_invoice(new.id, new.recorded_by);
  exception when others then
    get stacked diagnostics v_sqlstate = returned_sqlstate, v_message = message_text,
      v_detail = pg_exception_detail, v_constraint = constraint_name, v_column = column_name;
    raise warning 'Tax invoice for payment % not issued: % (%)', new.id, v_message, v_detail;
    begin
      insert into public.tax_document_pending (kind, restaurant_id, payment_id, error)
      values (
        'invoice', new.restaurant_id, new.id,
        private.tax_document_error(
          v_sqlstate, v_message, v_detail, coalesce(nullif(v_constraint, ''), v_column))
      );
    exception when others then
      -- Still not the payment: the health check finds one with neither.
      raise warning 'No tax invoice or pending row for payment %: %', new.id, sqlerrm;
    end;
  end;
  return null;
end;
$$;

create trigger issue_tax_invoice
  after insert on public.subscription_payments
  for each row when (not new.before_tax_invoices)
  execute function private.issue_tax_invoice_on_payment();

-- ─── Health ─────────────────────────────────────────────────────────────────
-- For Home, Health and the digest (later): invoices waiting to be issued and the oldest of them,
-- payments since invoices began with neither an invoice nor a pending row (none, unless both
-- failed), and this financial year's series, full at 99,999 and worth a warning from 90,000.
create function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'pending', (
      select count(*) from public.tax_document_pending d where d.resolved_at is null),
    'oldest_pending_at', (
      select min(d.created_at) from public.tax_document_pending d where d.resolved_at is null),
    'unissued', (
      select count(*) from public.subscription_payments p
      where not p.before_tax_invoices
        and not exists (select 1 from public.tax_invoices i where i.payment_id = p.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.payment_id = p.id and d.kind = 'invoice')),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Redefined from their live definitions ──────────────────────────────────
-- private.apply_razorpay_event (20260926100000_razorpay_subscriptions.sql): after a charge or a
-- paid link is applied, one update completes the payment's record (the plan's issue 14). Its
-- invoice, issued as the payment was recorded, already has the payment id. Only values of the
-- expected shape are kept, so an odd one never fails the payment. Each is set once: a later event
-- for the same payment fills in what an earlier one lacked and changes nothing it gave.
CREATE OR REPLACE FUNCTION private.apply_razorpay_event(p_payload jsonb, p_event_at timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_type text := p_payload ->> 'event';
  v_entity jsonb;
  v_restaurant_id uuid;
  v_note text;
  v_result text;
  v_payment jsonb;
  v_subscription_id text;
  v_invoice_id text;
  v_order_id text;
  v_method text;
  v_paid_at timestamptz;
begin
  if v_type in (
    'subscription.authenticated', 'subscription.activated', 'subscription.charged',
    'subscription.completed', 'subscription.updated', 'subscription.pending',
    'subscription.halted', 'subscription.cancelled', 'subscription.paused',
    'subscription.resumed'
  ) then
    v_entity := p_payload #> '{payload,subscription,entity}';
    if jsonb_typeof(v_entity) is distinct from 'object' then
      perform private.fail('INVALID_INPUT', 'payload.subscription');
    end if;
    select s.restaurant_id into v_restaurant_id
    from public.restaurant_subscriptions s
    where s.razorpay_subscription_id = v_entity ->> 'id';
    if v_restaurant_id is null then
      v_note := v_entity #>> '{notes,restaurant_id}';
      if v_note ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        select r.id into v_restaurant_id from public.restaurants r where r.id = v_note::uuid;
      end if;
    end if;
    if v_restaurant_id is null then
      perform private.fail('RESTAURANT_NOT_FOUND');
    end if;
    -- Only a charge pays for a period; the authentication payment is refunded.
    v_payment := case when v_type = 'subscription.charged' then p_payload #> '{payload,payment,entity}' end;
    v_result := private.apply_razorpay_subscription(v_restaurant_id, v_entity, v_payment, p_event_at);
  elsif v_type = 'payment_link.paid' then
    v_payment := p_payload #> '{payload,payment,entity}';
    v_result := private.apply_razorpay_payment_link(
      p_payload #> '{payload,payment_link,entity}',
      v_payment,
      p_event_at
    );
  else
    return 'ignored';
  end if;
  if v_payment ->> 'id' is null then
    return v_result;
  end if;

  v_subscription_id := case
    when v_type = 'subscription.charged' and (v_entity ->> 'id') ~ '^sub_[A-Za-z0-9]{1,40}$'
      then v_entity ->> 'id'
  end;
  v_invoice_id := case
    when (v_payment ->> 'invoice_id') ~ '^inv_[A-Za-z0-9]{1,40}$' then v_payment ->> 'invoice_id'
  end;
  v_order_id := case
    when (v_payment ->> 'order_id') ~ '^order_[A-Za-z0-9]{1,40}$' then v_payment ->> 'order_id'
  end;
  v_method := case when (v_payment ->> 'method') ~ '^[a-z_]{1,30}$' then v_payment ->> 'method' end;
  v_paid_at := coalesce(
    case
      when jsonb_typeof(v_payment -> 'created_at') = 'number'
        and (v_payment ->> 'created_at') ~ '^[0-9]{1,12}$'
        then to_timestamp((v_payment ->> 'created_at')::bigint)
    end,
    p_event_at,
    now()
  );
  update public.subscription_payments p
    set razorpay_subscription_id = coalesce(p.razorpay_subscription_id, v_subscription_id),
        razorpay_invoice_id = coalesce(p.razorpay_invoice_id, v_invoice_id),
        razorpay_order_id = coalesce(p.razorpay_order_id, v_order_id),
        method = coalesce(p.method, v_method),
        paid_at = coalesce(p.paid_at, v_paid_at)
    where p.razorpay_payment_id = v_payment ->> 'id'
      and (p.paid_at is null
        or (p.razorpay_subscription_id is null and v_subscription_id is not null)
        or (p.razorpay_invoice_id is null and v_invoice_id is not null)
        or (p.razorpay_order_id is null and v_order_id is not null)
        or (p.method is null and v_method is not null));
  return v_result;
end;
$function$;

-- public.platform_record_manual_payment (20261025100000_team.sql): the day the money was received
-- ('received_on', India; today when not given, never later, at most a year back) is kept as
-- paid_at for the invoice and the register, and a client_request_id records a payment sent twice
-- once (PAYMENT_ALREADY_RECORDED). Money received before tax invoices began (the India day of
-- platform_settings.tax_invoices_from) had its invoice made by hand: it is recorded only when
-- 'invoiced_by_hand' says so (RECEIVED_BEFORE_TAX_INVOICES otherwise, its DETAIL that first day),
-- then as before tax invoices, with no MM invoice. invoiced_by_hand is refused for a later day; on
-- that first day either is allowed. The rest is unchanged.
CREATE OR REPLACE FUNCTION public.platform_record_manual_payment(p_restaurant_id uuid, p_payment jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_payment jsonb := coalesce(p_payment, '{}'::jsonb);
  v_restaurant public.restaurants;
  v_subscription public.restaurant_subscriptions;
  v_amount bigint;
  v_mode text;
  v_cycle text;
  v_from date;
  v_to date;
  v_notes text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_lapse timestamptz;
  v_extended boolean;
  v_payment_id uuid;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_received_on date;
  v_request_id uuid;
  v_by_hand boolean := false;
  v_invoices_from date;
begin
  perform private.assert_keys(
    v_payment, array['amount_paise', 'mode', 'billing_cycle', 'period_start', 'period_end', 'notes',
      'received_on', 'client_request_id', 'invoiced_by_hand']
  );
  v_amount := private.json_int(v_payment, 'amount_paise');
  if v_amount < 1 or v_amount > 100000000 then
    perform private.fail('INVALID_INPUT', 'amount_paise');
  end if;
  v_mode := private.json_text(v_payment, 'mode');
  if v_mode is null or v_mode not in ('bank_transfer', 'cash', 'upi', 'cheque') then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  v_cycle := private.json_text(v_payment, 'billing_cycle');
  if v_cycle is null or v_cycle not in ('monthly', 'yearly') then
    perform private.fail('INVALID_INPUT', 'billing_cycle');
  end if;
  v_from := private.json_date(v_payment, 'period_start');
  v_to := private.json_date(v_payment, 'period_end');
  if v_from is null or v_to is null or v_to < v_from or v_to - v_from > 1096 then
    perform private.fail('INVALID_PERIOD');
  end if;
  v_notes := private.tidy_text(private.json_text(v_payment, 'notes'));
  if v_notes is not null and length(v_notes) > 500 then
    perform private.fail('INVALID_INPUT', 'notes');
  end if;
  v_received_on := coalesce(private.json_date(v_payment, 'received_on'), v_today);
  if v_received_on > v_today or v_received_on < v_today - 365 then
    perform private.fail('INVALID_INPUT', 'received_on');
  end if;
  if coalesce(jsonb_typeof(v_payment -> 'client_request_id'), 'null') <> 'null' then
    v_request_id := private.json_uuid(v_payment, 'client_request_id');
  end if;
  if coalesce(jsonb_typeof(v_payment -> 'invoiced_by_hand'), 'null') <> 'null' then
    v_by_hand := private.json_bool(v_payment, 'invoiced_by_hand');
  end if;
  select (s.tax_invoices_from at time zone 'Asia/Kolkata')::date into v_invoices_from
  from public.platform_settings s where s.id = 1;
  if v_received_on < v_invoices_from and not v_by_hand then
    perform private.fail('RECEIVED_BEFORE_TAX_INVOICES', v_invoices_from::text);
  end if;
  if v_by_hand and v_received_on > v_invoices_from then
    perform private.fail('INVALID_INPUT', 'invoiced_by_hand');
  end if;

  select * into v_restaurant from public.restaurants r where r.id = p_restaurant_id;
  if not found then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;
  select * into v_subscription
  from public.restaurant_subscriptions s
  where s.restaurant_id = p_restaurant_id
  for update;
  if not found then
    perform private.fail('SUBSCRIPTION_NOT_FOUND');
  end if;

  select b.starts_at, b.ends_at
  into v_starts_at, v_ends_at
  from private.business_day_bounds(
    v_from, v_to, v_restaurant.timezone, v_restaurant.business_day_start_hour
  ) as b;

  -- Invoiced by hand: recorded as before tax invoices (private.guard_before_tax_invoices).
  if v_by_hand then
    perform set_config('tableorder.before_tax_invoices', 'on', true);
  end if;
  insert into public.subscription_payments (
    restaurant_id, source, amount_paise, manual_mode, period_start, period_end, notes, recorded_by,
    paid_at, client_request_id
  )
  values (
    p_restaurant_id, 'manual', v_amount, v_mode::public.manual_payment_mode,
    v_starts_at, v_ends_at, v_notes, v_admin.user_id,
    v_received_on::timestamp at time zone 'Asia/Kolkata', v_request_id
  )
  on conflict (client_request_id) do nothing
  returning id into v_payment_id;
  if v_by_hand then
    perform set_config('tableorder.before_tax_invoices', '', true);
  end if;
  if v_payment_id is null then
    perform private.fail('PAYMENT_ALREADY_RECORDED');
  end if;

  -- When access lapses now, as restaurant_access works it out. The payment
  -- changes the subscription only if it keeps the restaurant going for
  -- longer (as an active subscription, lapse = period end + 2 days): a
  -- payment for a period already covered, say arrears during grace or a
  -- month inside a long trial, is recorded and nothing else changes.
  v_lapse := case v_subscription.status
    when 'trialing' then v_subscription.trial_ends_at
    when 'active' then v_subscription.current_period_end + interval '2 days'
    when 'past_due' then coalesce(
      v_subscription.grace_until, v_subscription.current_period_end + interval '2 days'
    )
    when 'halted' then coalesce(
      v_subscription.grace_until, v_subscription.current_period_end + interval '2 days'
    )
    else coalesce(v_subscription.current_period_end, v_subscription.trial_ends_at)
  end;
  v_extended := v_ends_at + interval '2 days' > coalesce(v_lapse, '-infinity'::timestamptz);

  if v_extended then
    update public.restaurant_subscriptions s
      set status = 'active',
          source = 'manual',
          billing_cycle = v_cycle::public.billing_cycle,
          current_period_start = case
            when s.current_period_end is null or v_ends_at > s.current_period_end then v_starts_at
            else s.current_period_start
          end,
          current_period_end = greatest(s.current_period_end, v_ends_at),
          grace_until = null,
          -- A Razorpay mandate set to end still ends (P8-9).
          cancel_at_period_end = s.cancel_at_period_end
            and s.razorpay_status in ('authenticated', 'active')
      where s.id = v_subscription.id
      returning * into v_subscription;
  end if;

  perform private.audit_platform(
    v_admin, p_restaurant_id, 'subscription.payment_recorded', 'subscription_payment', v_payment_id,
    null,
    jsonb_build_object(
      'amount_paise', v_amount,
      'mode', v_mode,
      'billing_cycle', v_cycle,
      'period_start', v_starts_at,
      'period_end', v_ends_at,
      'received_on', v_received_on,
      'invoiced_by_hand', v_by_hand,
      'extended', v_extended,
      'current_period_end', v_subscription.current_period_end
    ),
    v_notes
  );

  return jsonb_build_object(
    'payment_id', v_payment_id,
    'extended', v_extended,
    'status', v_subscription.status,
    'current_period_end', v_subscription.current_period_end
  );
end;
$function$;

-- public.platform_record_setup_fee (20261025100000_team.sql): 'received_on', 'client_request_id'
-- and 'invoiced_by_hand' as for a subscription payment above; the rest is unchanged.
CREATE OR REPLACE FUNCTION public.platform_record_setup_fee(p_restaurant_id uuid, p_payment jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_payment jsonb := coalesce(p_payment, '{}'::jsonb);
  v_amount bigint;
  v_mode text;
  v_notes text;
  v_list_price bigint;
  v_discount bigint;
  v_payment_id uuid;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_received_on date;
  v_request_id uuid;
  v_by_hand boolean := false;
  v_invoices_from date;
begin
  perform private.assert_keys(
    v_payment, array['amount_paise', 'mode', 'notes', 'list_price_paise', 'discount_paise',
      'received_on', 'client_request_id', 'invoiced_by_hand']
  );
  v_amount := private.json_int(v_payment, 'amount_paise');
  if v_amount < 1 or v_amount > 100000000 then
    perform private.fail('INVALID_INPUT', 'amount_paise');
  end if;
  v_mode := private.json_text(v_payment, 'mode');
  if v_mode is null or v_mode not in ('bank_transfer', 'cash', 'upi', 'cheque') then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  v_notes := private.tidy_text(private.json_text(v_payment, 'notes'));
  if v_notes is not null and length(v_notes) > 500 then
    perform private.fail('INVALID_INPUT', 'notes');
  end if;
  if coalesce(jsonb_typeof(v_payment -> 'list_price_paise'), 'null') <> 'null' then
    v_list_price := private.json_int(v_payment, 'list_price_paise');
    v_discount := coalesce(private.json_int(v_payment, 'discount_paise'), 0);
    if v_list_price not between 1 and 100000000 or v_discount not between 0 and v_list_price then
      perform private.fail('INVALID_INPUT', 'list_price_paise');
    end if;
  end if;
  v_received_on := coalesce(private.json_date(v_payment, 'received_on'), v_today);
  if v_received_on > v_today or v_received_on < v_today - 365 then
    perform private.fail('INVALID_INPUT', 'received_on');
  end if;
  if coalesce(jsonb_typeof(v_payment -> 'client_request_id'), 'null') <> 'null' then
    v_request_id := private.json_uuid(v_payment, 'client_request_id');
  end if;
  if coalesce(jsonb_typeof(v_payment -> 'invoiced_by_hand'), 'null') <> 'null' then
    v_by_hand := private.json_bool(v_payment, 'invoiced_by_hand');
  end if;
  select (s.tax_invoices_from at time zone 'Asia/Kolkata')::date into v_invoices_from
  from public.platform_settings s where s.id = 1;
  if v_received_on < v_invoices_from and not v_by_hand then
    perform private.fail('RECEIVED_BEFORE_TAX_INVOICES', v_invoices_from::text);
  end if;
  if v_by_hand and v_received_on > v_invoices_from then
    perform private.fail('INVALID_INPUT', 'invoiced_by_hand');
  end if;
  if not exists (select 1 from public.restaurants r where r.id = p_restaurant_id) then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;

  -- Invoiced by hand: recorded as before tax invoices (private.guard_before_tax_invoices).
  if v_by_hand then
    perform set_config('tableorder.before_tax_invoices', 'on', true);
  end if;
  insert into public.subscription_payments (
    restaurant_id, source, purpose, amount_paise, manual_mode, list_price_paise, discount_paise,
    notes, recorded_by, paid_at, client_request_id
  )
  values (
    p_restaurant_id, 'manual', 'setup_fee', v_amount, v_mode::public.manual_payment_mode,
    v_list_price, v_discount, v_notes, v_admin.user_id,
    v_received_on::timestamp at time zone 'Asia/Kolkata', v_request_id
  )
  on conflict (client_request_id) do nothing
  returning id into v_payment_id;
  if v_by_hand then
    perform set_config('tableorder.before_tax_invoices', '', true);
  end if;
  if v_payment_id is null then
    perform private.fail('PAYMENT_ALREADY_RECORDED');
  end if;

  perform private.audit_platform(
    v_admin, p_restaurant_id, 'subscription.payment_recorded', 'subscription_payment', v_payment_id,
    null,
    jsonb_build_object(
      'purpose', 'setup_fee', 'amount_paise', v_amount, 'mode', v_mode,
      'list_price_paise', v_list_price, 'discount_paise', v_discount, 'received_on', v_received_on,
      'invoiced_by_hand', v_by_hand
    ),
    v_notes
  );
  return jsonb_build_object('payment_id', v_payment_id);
end;
$function$;

-- public.platform_reprocess_webhook (20261025100000_team.sql): an event received before tax
-- invoices began (platform_settings.tax_invoices_from) is for money received then, whose invoice
-- was made by hand: its payment is recorded as before tax invoices, with no MM invoice, and the
-- audit row says so. The rest is unchanged.
CREATE OR REPLACE FUNCTION public.platform_reprocess_webhook(p_event_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('settings.manage');
  v_event public.webhook_events;
  v_restaurant_id uuid;
  v_result text;
  v_error text;
  v_message text;
  v_detail text;
  v_before boolean;
begin
  select * into v_event from public.webhook_events e where e.id = p_event_id for update;
  if not found then
    perform private.fail('NOT_FOUND');
  end if;
  if v_event.processing_error is null then
    perform private.fail('WEBHOOK_NOT_FAILED');
  end if;
  v_before := v_event.received_at < (
    select s.tax_invoices_from from public.platform_settings s where s.id = 1);

  begin
    -- Undone with this block if the event fails again.
    if v_before then
      perform set_config('tableorder.before_tax_invoices', 'on', true);
    end if;
    v_result := private.apply_razorpay_event(
      v_event.payload,
      coalesce(private.json_unix(v_event.payload, 'created_at'), v_event.received_at)
    );
    if v_before then
      perform set_config('tableorder.before_tax_invoices', '', true);
    end if;
    update public.webhook_events
      set processed_at = now(), processing_error = null
      where id = v_event.id;
  exception when others then
    get stacked diagnostics v_message = message_text, v_detail = pg_exception_detail;
    v_error := left(v_message || coalesce(nullif(' (' || v_detail || ')', ' ()'), ''), 500);
    update public.webhook_events set processing_error = v_error where id = v_event.id;
    v_result := 'failed';
  end;

  -- The restaurant it was about, when that is known now.
  select s.restaurant_id into v_restaurant_id
  from public.restaurant_subscriptions s
  where s.razorpay_subscription_id = v_event.payload #>> '{payload,subscription,entity,id}';
  if v_restaurant_id is null then
    select r.id into v_restaurant_id
    from public.restaurants r
    where r.id::text in (
      v_event.payload #>> '{payload,subscription,entity,notes,restaurant_id}',
      v_event.payload #>> '{payload,payment_link,entity,notes,restaurant_id}'
    )
    limit 1;
  end if;

  perform private.audit_platform(
    v_admin, v_restaurant_id, 'webhook.reprocessed', 'webhook_event', v_event.id,
    jsonb_build_object('event_type', v_event.event_type, 'processing_error', v_event.processing_error),
    jsonb_build_object('result', v_result, 'processing_error', v_error,
      'before_tax_invoices', v_before)
  );
  return jsonb_build_object('result', v_result, 'error', v_error);
end;
$function$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- Everything here runs inside the database's own functions and triggers.
revoke execute on function private.next_tax_document_number(text, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.tax_split(bigint, boolean) from public, anon, authenticated;
revoke execute on function private.printable_fold(text) from public, anon, authenticated;
revoke execute on function private.guard_before_tax_invoices() from public, anon, authenticated;
revoke execute on function private.refuse_tax_document_change() from public, anon, authenticated;
revoke execute on function private.issue_tax_invoice(uuid, uuid) from public, anon, authenticated;
revoke execute on function private.tax_document_error(text, text, text, text)
  from public, anon, authenticated;
revoke execute on function private.issue_tax_invoice_on_payment() from public, anon, authenticated;
revoke execute on function private.tax_document_health() from public, anon, authenticated;
