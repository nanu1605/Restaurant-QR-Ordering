-- GST tax invoices, part 4 (docs/DECISIONS.md SA-110; the plan's issues 3, 10 and 18): refunds and
-- credit notes. Every refund of a payment to MenuMesh is kept, one row each, whether Razorpay made
-- it (the refund.processed webhook) or the team gave the money back by hand. Each gets a credit
-- note against the payment's tax invoice, numbered CN/2026-27/00001 upward without gaps, issued in
-- a block of its own: if it can't be issued, the refund stays recorded and a pending row says why.
-- A Razorpay refund that arrives before its payment is recorded waits, unmatched, and is linked
-- and credited when the payment is. The team can also correct an invoice and reissue it, or credit
-- in full one issued in error. No credit note is issued once 30 November after the end of the
-- invoice's financial year has passed (CGST Act s.34(2)): a refund is still recorded, and held
-- for the CA.

-- ─── Refunds ────────────────────────────────────────────────────────────────
-- Money MenuMesh gave back, one row a refund: by Razorpay (unique on its refund id) or by hand
-- (bank transfer, UPI, cash or cheque, for a payment recorded by hand; unique on the form's
-- request id). A Razorpay refund names its payment by Razorpay's payment id; payment_id, and the
-- restaurant with it, are filled once a payment matches, which may be later, as Razorpay doesn't
-- promise the order of its events (the plan's issue 3). A refund of the small charge Razorpay
-- takes to set up autopay never matches and stays unmatched, harmless. A row is never changed
-- but for that link, nor deleted, and a payment's refunds never come to more than it
-- (private.guard_subscription_refund and private.check_refund_total below). recorded_by: who
-- recorded one by hand, with no foreign key, as a closed account's logins go.
create table public.subscription_refunds (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('razorpay', 'manual')),
  razorpay_refund_id text unique check (razorpay_refund_id ~ '^rfnd_[A-Za-z0-9]{1,40}$'),
  razorpay_payment_id text check (razorpay_payment_id ~ '^pay_[A-Za-z0-9]{1,40}$'),
  payment_id uuid references public.subscription_payments (id) on delete restrict,
  restaurant_id uuid references public.restaurants (id) on delete restrict,
  amount_paise bigint not null check (amount_paise between 1 and 100000000),
  -- When the money went back: Razorpay's event, or the day given for one made by hand (India).
  refunded_at timestamptz not null,
  -- How the money went back, and why, for a refund made by hand.
  manual_mode public.manual_payment_mode,
  reason text check (char_length(reason) between 1 and 500),
  client_request_id uuid unique,
  recorded_by uuid,
  created_at timestamptz not null default now(),
  constraint subscription_refunds_source check (
    case source
      when 'razorpay' then razorpay_refund_id is not null and razorpay_payment_id is not null
        and manual_mode is null and client_request_id is null and recorded_by is null
      else razorpay_refund_id is null and razorpay_payment_id is null and payment_id is not null
        and manual_mode is not null and reason is not null and client_request_id is not null
    end),
  constraint subscription_refunds_restaurant check ((payment_id is null) = (restaurant_id is null))
);

create index subscription_refunds_restaurant_idx
  on public.subscription_refunds (restaurant_id, refunded_at desc);
create index subscription_refunds_payment_idx
  on public.subscription_refunds (payment_id, refunded_at) where payment_id is not null;
-- Razorpay refunds still waiting for their payment.
create index subscription_refunds_unmatched_idx
  on public.subscription_refunds (razorpay_payment_id) where payment_id is null;

-- The restaurant's owners and the team members who see money (the plan's issue 1); one not yet
-- matched, the team only.
alter table public.subscription_refunds enable row level security;
create policy "owners and platform money read refunds" on public.subscription_refunds
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.subscription_refunds from anon, authenticated, service_role;
grant select on public.subscription_refunds to authenticated, service_role;

-- A refund is never changed or deleted, but one waiting for its payment is linked to it once:
-- payment_id from nothing to the payment, the restaurant with it, and nothing else. A Razorpay
-- refund is of the payment Razorpay names; one made by hand, of a payment recorded by hand (money
-- paid through Razorpay is refunded there). The payment's row is locked here, before the refund
-- row's own foreign key takes its share of it, so refunds of one payment are counted one
-- transaction at a time (private.check_refund_total).
create function private.guard_subscription_refund()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.subscription_payments;
begin
  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and not (
    old.payment_id is null and new.payment_id is not null
    and (to_jsonb(new) - array['payment_id', 'restaurant_id'])
      = (to_jsonb(old) - array['payment_id', 'restaurant_id'])
  )) then
    perform private.fail('TAX_DOCUMENT_IMMUTABLE', tg_table_name);
  end if;

  new.restaurant_id := null;
  if new.payment_id is not null then
    select * into v_payment from public.subscription_payments p where p.id = new.payment_id for update;
    if (new.source = 'razorpay'
        and v_payment.razorpay_payment_id is distinct from new.razorpay_payment_id)
       or (new.source = 'manual' and v_payment.source is distinct from 'manual') then
      perform private.fail('INVALID_INPUT', 'payment_id');
    end if;
    new.restaurant_id := v_payment.restaurant_id;
  end if;
  return new;
end;
$$;

create trigger guard_subscription_refund
  before insert or update or delete on public.subscription_refunds
  for each row execute function private.guard_subscription_refund();
create trigger subscription_refunds_no_truncate
  before truncate on public.subscription_refunds
  for each statement execute function private.refuse_tax_document_change();

-- A payment's refunds never come to more than it. After the row, so a refund Razorpay sends twice
-- (inserted on conflict, do nothing) is never counted; DETAIL is what was left, in paise.
create function private.check_refund_total()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_amount bigint;
  v_refunded bigint;
begin
  select p.amount_paise into v_amount from public.subscription_payments p where p.id = new.payment_id;
  select coalesce(sum(r.amount_paise), 0)::bigint into v_refunded
  from public.subscription_refunds r
  where r.payment_id = new.payment_id;
  if v_refunded > v_amount then
    perform private.fail(
      'REFUND_EXCEEDS_PAYMENT', greatest(v_amount - (v_refunded - new.amount_paise), 0)::text);
  end if;
  return null;
end;
$$;

create trigger check_refund_total
  after insert or update of payment_id on public.subscription_refunds
  for each row when (new.payment_id is not null)
  execute function private.check_refund_total();

-- ─── Credit notes ───────────────────────────────────────────────────────────
-- Against one tax invoice (Rule 53(1A); SA-110): for a refund, one a refund; for an invoice
-- corrected and reissued, or issued in error, in full. Like an invoice, a copy of everything it
-- prints, never changed or deleted: the supplier, the recipient, the place of supply and the line
-- are the invoice's, with its number and date (53(1A)(g)); the amounts are what it credits. Its
-- date is never before the invoice's, nor after 30 November following the end of the invoice's
-- financial year (CGST Act s.34(2)). Numbered CN/<year>/<five digits>, as invoices are
-- (private.next_tax_document_number), sharing their lock. created_by: who issued it by hand, or
-- recorded the refund it credits; no foreign key, as for invoices.
create table public.tax_credit_notes (
  id uuid primary key default gen_random_uuid(),
  number text not null unique check (number ~ '^CN/[0-9]{4}-[0-9]{2}/[0-9]{5}$'),
  financial_year text not null check (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
  seq int not null check (seq between 1 and 99999),
  issued_at timestamptz not null,
  issue_date date not null,
  restaurant_id uuid not null references public.restaurants (id) on delete restrict,
  payment_id uuid not null references public.subscription_payments (id) on delete restrict,
  invoice_id uuid not null references public.tax_invoices (id) on delete restrict,
  invoice_number text not null check (invoice_number ~ '^MM/[0-9]{4}-[0-9]{2}/[0-9]{5}$'),
  invoice_financial_year text not null,
  invoice_issue_date date not null,
  -- refund: money given back (refund_id); reissue: the invoice corrected and issued again;
  -- invoice_error: an invoice that shouldn't have been issued.
  reason text not null check (reason in ('refund', 'reissue', 'invoice_error')),
  refund_id uuid unique references public.subscription_refunds (id) on delete restrict,

  -- The supplier, as on the invoice.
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

  -- The recipient, as on the invoice.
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

  -- The place of supply and the tax, as on the invoice.
  place_of_supply_code text not null references public.gst_states (code),
  place_of_supply_name text not null,
  supply_type text not null check (supply_type in ('intra', 'inter')),
  reverse_charge boolean not null default false check (not reverse_charge),

  -- The line credited: the invoice's.
  purpose text not null check (purpose in ('subscription', 'setup_fee')),
  description text not null check (char_length(description) between 1 and 300),
  sac text not null check (sac ~ '^99[0-9]{4}$'),

  -- What it credits, in paise.
  taxable_paise bigint not null check (taxable_paise >= 0),
  rate_bps int not null check (rate_bps between 0 and 10000),
  cgst_paise bigint not null check (cgst_paise >= 0),
  sgst_paise bigint not null check (sgst_paise >= 0),
  igst_paise bigint not null check (igst_paise >= 0),
  total_paise bigint not null check (total_paise > 0),

  -- How it is signed (Platform settings when it was issued; SA-108), why the team should look at
  -- it (the invoice's reasons), which PDF layout prints it.
  signing_mode text not null check (signing_mode in ('pc_batch', 'remote', 'none')),
  review_reasons text[] not null default '{}'
    check (review_reasons <@ array['no_billing_details', 'text_replaced']::text[]),
  needs_review boolean not null,
  layout_version int not null default 1 check (layout_version >= 1),
  created_by uuid,
  -- One a form sent, for those issued by hand (a reissue, an invoice issued in error).
  client_request_id uuid unique,

  unique (financial_year, seq),
  constraint tax_credit_notes_number_parts check (
    number = 'CN/' || financial_year || '/' || lpad(seq::text, 5, '0')),
  constraint tax_credit_notes_issue_date check (issue_date = (issued_at at time zone 'Asia/Kolkata')::date),
  constraint tax_credit_notes_financial_year check (
    left(financial_year, 4)::int
      = extract(year from issue_date)::int - case when extract(month from issue_date) < 4 then 1 else 0 end
    and right(financial_year, 2)::int = (left(financial_year, 4)::int + 1) % 100),
  constraint tax_credit_notes_invoice_number check (
    invoice_number like 'MM/' || invoice_financial_year || '/%'),
  constraint tax_credit_notes_dates check (
    issue_date >= invoice_issue_date
    and issue_date <= make_date(left(invoice_financial_year, 4)::int + 1, 11, 30)),
  constraint tax_credit_notes_printable check (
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
    and private.printable_line(description)),
  constraint tax_credit_notes_recipient_details check (
    recipient_source <> 'billing_details'
    or (recipient_address_line1 is not null and recipient_city is not null
      and recipient_pincode is not null)),
  constraint tax_credit_notes_recipient_gstin_state check (
    recipient_gstin is null or left(recipient_gstin, 2) = recipient_state_code),
  constraint tax_credit_notes_place_of_supply check (
    place_of_supply_code = coalesce(left(recipient_gstin, 2), recipient_state_code)),
  constraint tax_credit_notes_supply_type check (
    (supply_type = 'intra') = (place_of_supply_code = supplier_state_code and not recipient_is_sez)),
  constraint tax_credit_notes_total check (
    taxable_paise + cgst_paise + sgst_paise + igst_paise = total_paise),
  -- Within the state, CGST and SGST at most a paisa apart (a part of a split: the plan's issue 10);
  -- otherwise IGST only.
  constraint tax_credit_notes_split check (
    case supply_type
      when 'intra' then igst_paise = 0 and abs(cgst_paise - sgst_paise) <= 1
      else cgst_paise = 0 and sgst_paise = 0
    end),
  constraint tax_credit_notes_reason check (
    (reason = 'refund') = (refund_id is not null)
    and (reason = 'refund') = (client_request_id is null)),
  constraint tax_credit_notes_review check (needs_review = (cardinality(review_reasons) > 0))
);

create index tax_credit_notes_restaurant_idx on public.tax_credit_notes (restaurant_id, issued_at desc);
create index tax_credit_notes_invoice_idx on public.tax_credit_notes (invoice_id);

alter table public.tax_credit_notes enable row level security;
create policy "owners and platform money read credit notes" on public.tax_credit_notes
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.tax_credit_notes from anon, authenticated, service_role;
grant select on public.tax_credit_notes to authenticated, service_role;

create trigger tax_credit_notes_insert_only
  before update or delete or truncate on public.tax_credit_notes
  for each statement execute function private.refuse_tax_document_change();

-- ─── Credit notes waiting ───────────────────────────────────────────────────
-- A refund's credit note that wasn't issued as the refund was recorded waits here as invoices do:
-- an error, or its invoice not issued yet, retried (and resolved once issued); or held on purpose
-- for the team and the CA, and never retried: no_tax_invoice (the payment had no MM invoice),
-- fully_credited (its invoice has nothing left to credit), time_limit (30 November after the
-- invoice's year has passed). Rows already here are invoices, which none of this touches.
alter table public.tax_document_pending
  add column refund_id uuid references public.subscription_refunds (id) on delete restrict,
  add column credit_note_id uuid references public.tax_credit_notes (id) on delete restrict,
  add column hold text check (hold in ('no_tax_invoice', 'fully_credited', 'time_limit')),
  add constraint tax_document_pending_credit_note_refund check (
    kind <> 'credit_note' or (refund_id is not null and payment_id is not null)),
  add constraint tax_document_pending_kind_links check (
    (kind = 'invoice' or invoice_id is null)
    and (kind = 'credit_note' or (refund_id is null and credit_note_id is null and hold is null))),
  add constraint tax_document_pending_credit_note_resolved check (
    credit_note_id is null or resolved_at is not null);

create unique index tax_document_pending_open_refund on public.tax_document_pending (refund_id)
  where kind = 'credit_note' and resolved_at is null;

-- ─── The time limit ─────────────────────────────────────────────────────────
-- The last day a credit note may be issued against an invoice of a financial year: 30 November
-- after the year ends (CGST Act s.34(2); the annual return, if filed earlier, is the CA's to
-- watch). '2026-27' ends 31 March 2027, so 30 November 2027. A day in India; compare an instant
-- as (at at time zone 'Asia/Kolkata')::date. src/features/invoices/credit-notes.ts is the same.
create function private.credit_note_last_day(p_financial_year text)
returns date
language sql
immutable
parallel safe
set search_path = ''
as $$
  select make_date(left(p_financial_year, 4)::int + 1, 11, 30);
$$;

-- ─── Issuing invoices ───────────────────────────────────────────────────────
-- Builds and inserts a payment's tax invoice: the part of private.issue_tax_invoice
-- (20261205100200_tax_invoices.sql) that made it, moved here unchanged, so that a corrected one
-- (the reissue below) is made the same way, from the settings and billing details of now.
-- p_replaces: the invoice a corrected one replaces. The caller holds the payment's row.
create function private.insert_tax_invoice(
  p_payment public.subscription_payments,
  p_actor uuid,
  p_replaces uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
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
  if p_payment.before_tax_invoices then
    perform private.fail('INVALID_INPUT', 'before_tax_invoices');
  end if;
  if p_payment.gst_bps <> private.fee_gst_bps() then
    perform private.fail('INVALID_INPUT', 'gst_bps');
  end if;
  select * into v_settings from public.platform_settings s where s.id = 1;

  -- The recipient.
  select * into v_details
  from public.restaurant_billing_details d
  where d.restaurant_id = p_payment.restaurant_id;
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
    select * into v_restaurant from public.restaurants r where r.id = p_payment.restaurant_id;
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
  select * into v_split from private.tax_split(p_payment.amount_paise, v_intra);
  if v_split.taxable_paise <> p_payment.base_paise then
    perform private.fail('INVALID_INPUT', 'base_paise');
  end if;
  -- The list price and its discount only when they come to the taxable value.
  if p_payment.list_price_paise is not null
     and p_payment.list_price_paise - coalesce(p_payment.discount_paise, 0) = v_split.taxable_paise then
    v_gross := p_payment.list_price_paise;
    v_discount := coalesce(p_payment.discount_paise, 0);
  else
    v_gross := v_split.taxable_paise;
    v_discount := 0;
  end if;

  -- The line: the period's first and last days in India, its end being the next day's start. The
  -- cycle only for an autopay charge, which pays for exactly one: a link or a payment recorded
  -- by hand may pay for several months, which its days say.
  if p_payment.purpose = 'setup_fee' then
    v_description := v_settings.supplier_trade_name || ' setup fee (onboarding and printed QR codes)';
  else
    select private.printable_fold(p.name) into v_plan_name
    from public.plans p where p.id = p_payment.plan_id;
    v_cycle := case when p_payment.source = 'razorpay' then p_payment.billing_cycle end;
    if p_payment.period_start is not null and p_payment.period_end is not null then
      v_first := (p_payment.period_start at time zone 'Asia/Kolkata')::date;
      v_last := greatest(
        v_first, ((p_payment.period_end - interval '1 day') at time zone 'Asia/Kolkata')::date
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
    replaces_invoice_id,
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
    (v_number.o_issued_at at time zone 'Asia/Kolkata')::date, p_payment.restaurant_id, p_payment.id,
    p_replaces,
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
    p_payment.purpose, v_description, v_plan_name, v_cycle, v_first, v_last,
    case when p_payment.purpose = 'setup_fee' then v_settings.invoice_sac_setup_fee
      else v_settings.invoice_sac_subscription end,
    v_gross, v_discount, v_split.taxable_paise, p_payment.gst_bps, v_split.cgst_paise,
    v_split.sgst_paise, v_split.igst_paise, p_payment.amount_paise,
    p_payment.source, p_payment.manual_mode, p_payment.razorpay_payment_id,
    v_settings.invoice_signing, v_reasons, cardinality(v_reasons) > 0, p_actor
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- ─── Issuing credit notes ───────────────────────────────────────────────────
-- Inserts a credit note against an invoice for the amounts given, with the invoice's particulars
-- and the signing mode of now. The caller holds the payment's row and has checked the amounts.
create function private.insert_credit_note(
  p_invoice public.tax_invoices,
  p_reason text,
  p_refund_id uuid,
  p_taxable_paise bigint,
  p_cgst_paise bigint,
  p_sgst_paise bigint,
  p_igst_paise bigint,
  p_actor uuid,
  p_request_id uuid,
  p_at timestamptz default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_signing text;
  v_number record;
  v_id uuid;
begin
  select s.invoice_signing into v_signing from public.platform_settings s where s.id = 1;
  -- Last, the number: it holds the series until this transaction ends.
  select * into v_number from private.next_tax_document_number('credit_note', p_at);
  insert into public.tax_credit_notes (
    number, financial_year, seq, issued_at, issue_date, restaurant_id, payment_id, invoice_id,
    invoice_number, invoice_financial_year, invoice_issue_date, reason, refund_id,
    supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
    supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin,
    supplier_cin, supplier_phone, supplier_email, supplier_website,
    recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
    recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code,
    recipient_state_name, recipient_is_sez, recipient_source,
    place_of_supply_code, place_of_supply_name, supply_type,
    purpose, description, sac,
    taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise, total_paise,
    signing_mode, review_reasons, needs_review, created_by, client_request_id
  )
  values (
    v_number.o_number, v_number.o_financial_year, v_number.o_seq, v_number.o_issued_at,
    (v_number.o_issued_at at time zone 'Asia/Kolkata')::date, p_invoice.restaurant_id,
    p_invoice.payment_id, p_invoice.id,
    p_invoice.number, p_invoice.financial_year, p_invoice.issue_date, p_reason, p_refund_id,
    p_invoice.supplier_legal_name, p_invoice.supplier_trade_name,
    p_invoice.supplier_address_line1, p_invoice.supplier_address_line2, p_invoice.supplier_city,
    p_invoice.supplier_pincode, p_invoice.supplier_state_code, p_invoice.supplier_state_name,
    p_invoice.supplier_gstin, p_invoice.supplier_cin, p_invoice.supplier_phone,
    p_invoice.supplier_email, p_invoice.supplier_website,
    p_invoice.recipient_legal_name, p_invoice.recipient_trade_name, p_invoice.recipient_gstin,
    p_invoice.recipient_address_line1, p_invoice.recipient_address_line2, p_invoice.recipient_city,
    p_invoice.recipient_pincode, p_invoice.recipient_state_code, p_invoice.recipient_state_name,
    p_invoice.recipient_is_sez, p_invoice.recipient_source,
    p_invoice.place_of_supply_code, p_invoice.place_of_supply_name, p_invoice.supply_type,
    p_invoice.purpose, p_invoice.description, p_invoice.sac,
    p_taxable_paise, p_invoice.rate_bps, p_cgst_paise, p_sgst_paise, p_igst_paise,
    p_taxable_paise + p_cgst_paise + p_sgst_paise + p_igst_paise,
    v_signing, p_invoice.review_reasons, p_invoice.needs_review, p_actor, p_request_id
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- Issues the credit note for a refund and returns it; a refund that has one returns that one. It
-- is against the payment's invoice now (the last of any corrected ones). The refunds credited so
-- far and this one are split as one amount, less what the notes before it credited (the plan's
-- issue 10): each part only grows with the amount, so no part is ever below nothing, each note
-- totals its refund, and refunds of the whole payment credit exactly its invoice. Refused, with
-- the reason as the error's code: REFUND_NOT_MATCHED (no payment yet), NO_TAX_INVOICE (a payment
-- from before tax invoices), INVOICE_PENDING (its invoice isn't issued yet), CREDIT_NOTE_TIME_LIMIT
-- (DETAIL the last day), INVOICE_FULLY_CREDITED. Any open pending row for the refund is resolved.
-- p_at stands in for the clock in tests only.
create function private.issue_credit_note(p_refund_id uuid, p_at timestamptz default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund public.subscription_refunds;
  v_payment public.subscription_payments;
  v_invoice public.tax_invoices;
  v_last_day date;
  v_credited record;
  v_after record;
  v_id uuid;
begin
  select * into v_refund from public.subscription_refunds r where r.id = p_refund_id;
  if not found then
    perform private.fail('NOT_FOUND', 'refund');
  end if;
  if v_refund.payment_id is null then
    perform private.fail('REFUND_NOT_MATCHED');
  end if;
  -- The payment first, as every issuer takes it: its documents are issued one at a time.
  select * into v_payment
  from public.subscription_payments p
  where p.id = v_refund.payment_id
  for update;

  select c.id into v_id from public.tax_credit_notes c where c.refund_id = p_refund_id;
  if v_id is null then
    if v_payment.before_tax_invoices then
      perform private.fail('NO_TAX_INVOICE');
    end if;
    select * into v_invoice
    from public.tax_invoices i
    where i.payment_id = v_payment.id
      and not exists (select 1 from public.tax_invoices n where n.replaces_invoice_id = i.id);
    if not found then
      perform private.fail('INVOICE_PENDING');
    end if;
    v_last_day := private.credit_note_last_day(v_invoice.financial_year);
    if (coalesce(p_at, clock_timestamp()) at time zone 'Asia/Kolkata')::date > v_last_day then
      perform private.fail('CREDIT_NOTE_TIME_LIMIT', v_last_day::text);
    end if;

    select coalesce(sum(c.total_paise), 0)::bigint as total,
      coalesce(sum(c.taxable_paise), 0)::bigint as taxable,
      coalesce(sum(c.cgst_paise), 0)::bigint as cgst,
      coalesce(sum(c.sgst_paise), 0)::bigint as sgst,
      coalesce(sum(c.igst_paise), 0)::bigint as igst
    into v_credited
    from public.tax_credit_notes c
    where c.invoice_id = v_invoice.id;
    if v_credited.total + v_refund.amount_paise > v_invoice.total_paise then
      perform private.fail('INVOICE_FULLY_CREDITED');
    end if;
    select * into v_after
    from private.tax_split(v_credited.total + v_refund.amount_paise, v_invoice.supply_type = 'intra');
    v_id := private.insert_credit_note(
      v_invoice, 'refund', p_refund_id,
      v_after.taxable_paise - v_credited.taxable, v_after.cgst_paise - v_credited.cgst,
      v_after.sgst_paise - v_credited.sgst, v_after.igst_paise - v_credited.igst,
      v_refund.recorded_by, null, p_at
    );
  end if;

  update public.tax_document_pending d
    set resolved_at = now(), credit_note_id = v_id
    where d.refund_id = p_refund_id and d.kind = 'credit_note' and d.resolved_at is null;
  return v_id;
end;
$$;

-- Tries to issue a refund's credit note in a block of its own, like an invoice: if it can't be
-- issued, the refund (and the payment, or the invoice issuing it) stays, and a pending row says
-- why, through private.tax_document_error; a later try updates the same row. No credit note on
-- purpose (no MM invoice, its invoice fully credited, past the time limit): the row is held, for
-- the team and the CA. Returns 'issued', 'pending', 'held', or 'unmatched' (no payment yet: it
-- waits for one, private.link_waiting_refunds). An unexpected error is logged once, without its
-- DETAIL, which can quote the whole row.
create function private.try_issue_credit_note(p_refund_id uuid, p_at timestamptz default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund public.subscription_refunds;
  v_sqlstate text;
  v_message text;
  v_detail text;
  v_constraint text;
  v_column text;
  v_error text;
  v_hold text;
begin
  select * into v_refund from public.subscription_refunds r where r.id = p_refund_id;
  if v_refund.payment_id is null then
    return 'unmatched';
  end if;
  begin
    perform private.issue_credit_note(p_refund_id, p_at);
    return 'issued';
  exception when others then
    get stacked diagnostics v_sqlstate = returned_sqlstate, v_message = message_text,
      v_detail = pg_exception_detail, v_constraint = constraint_name, v_column = column_name;
  end;

  v_error := private.tax_document_error(
    v_sqlstate, v_message, v_detail, coalesce(nullif(v_constraint, ''), v_column));
  v_hold := case when v_sqlstate = 'P0001' then case v_message
    when 'NO_TAX_INVOICE' then 'no_tax_invoice'
    when 'INVOICE_FULLY_CREDITED' then 'fully_credited'
    when 'CREDIT_NOTE_TIME_LIMIT' then 'time_limit'
  end end;
  if v_hold is null and not (v_sqlstate = 'P0001' and v_message = 'INVOICE_PENDING') then
    raise warning 'Credit note for refund % not issued: %', p_refund_id,
      case when v_sqlstate = 'P0001' then v_error else v_message || ' [' || v_error || ']' end;
  end if;
  begin
    insert into public.tax_document_pending as d (kind, restaurant_id, payment_id, refund_id, error, hold)
    values (
      'credit_note', v_refund.restaurant_id, v_refund.payment_id, p_refund_id, v_error, v_hold
    )
    on conflict (refund_id) where kind = 'credit_note' and resolved_at is null
    do update set error = excluded.error, hold = excluded.hold, attempts = d.attempts + 1,
      last_attempt_at = now();
  exception when others then
    -- Still not the refund: the health check finds one with neither.
    raise warning 'No credit note or pending row for refund %: %', p_refund_id, sqlerrm;
  end;
  return case when v_hold is null then 'pending' else 'held' end;
end;
$$;

-- The credit notes of a payment's refunds that have none yet, oldest refund first, each tried on
-- its own; those held on purpose are left alone.
create function private.issue_waiting_credit_notes(p_payment_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund_id uuid;
begin
  for v_refund_id in
    select r.id
    from public.subscription_refunds r
    where r.payment_id = p_payment_id
      and not exists (select 1 from public.tax_credit_notes c where c.refund_id = r.id)
      and not exists (
        select 1 from public.tax_document_pending d
        where d.refund_id = r.id and d.kind = 'credit_note' and d.resolved_at is null
          and d.hold is not null)
    order by r.refunded_at, r.created_at, r.id
  loop
    perform private.try_issue_credit_note(v_refund_id);
  end loop;
end;
$$;

-- Every refund with its payment, as it is recorded or once it is linked: its credit note is tried
-- at once (private.try_issue_credit_note), whoever wrote it.
create function private.issue_credit_note_on_refund()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.try_issue_credit_note(new.id);
  return null;
end;
$$;

create trigger issue_credit_note
  after insert or update of payment_id on public.subscription_refunds
  for each row when (new.payment_id is not null)
  execute function private.issue_credit_note_on_refund();

-- private.issue_tax_invoice (20261205100200_tax_invoices.sql): the invoice is made by
-- private.insert_tax_invoice, and then each refund of the payment that waited for its invoice
-- gets its credit note, each in a block of its own, so none costs the invoice. This is still the
-- retry primitive for the later job. The rest is unchanged.
create or replace function private.issue_tax_invoice(p_payment_id uuid, p_actor uuid default null)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_payment public.subscription_payments;
  v_id uuid;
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
    v_id := private.insert_tax_invoice(v_payment, p_actor);
  end if;

  update public.tax_document_pending d
    set resolved_at = now(), invoice_id = v_id
    where d.payment_id = p_payment_id and d.kind = 'invoice' and d.resolved_at is null;
  perform private.issue_waiting_credit_notes(p_payment_id);
  return v_id;
end;
$$;

-- ─── Refunds that came first ────────────────────────────────────────────────
-- A Razorpay payment as it is recorded, whichever way (with an invoice or before tax invoices):
-- refunds Razorpay reported before it are linked to it, oldest first, each in a block of its own
-- (one that would come to more than the payment stays unmatched, for the team), and each gets
-- its credit note as it is linked. A refund event for the same payment waits for this, or this
-- for it (private.apply_razorpay_refund takes the same lock), so whichever comes second finds
-- the other. Fires after the invoice's trigger (names in order), so the invoice is there first.
create function private.link_waiting_refunds()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_refund public.subscription_refunds;
begin
  perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || new.razorpay_payment_id, 0));
  for v_refund in
    select *
    from public.subscription_refunds r
    where r.razorpay_payment_id = new.razorpay_payment_id and r.payment_id is null
    order by r.refunded_at, r.created_at, r.id
  loop
    begin
      update public.subscription_refunds r set payment_id = new.id where r.id = v_refund.id;
      perform private.write_audit(
        new.restaurant_id, 'system', null, null, 'Razorpay', 'subscription.refund_received',
        'subscription_refund', v_refund.id, null,
        jsonb_build_object(
          'amount_paise', v_refund.amount_paise, 'razorpay_refund_id', v_refund.razorpay_refund_id,
          'razorpay_payment_id', v_refund.razorpay_payment_id, 'payment_id', new.id
        )
      );
    exception when others then
      raise warning 'Refund % not linked to payment %: %', v_refund.id, new.id, sqlerrm;
    end;
  end loop;
  return null;
end;
$$;

create trigger link_waiting_refunds
  after insert on public.subscription_payments
  for each row when (new.razorpay_payment_id is not null)
  execute function private.link_waiting_refunds();

-- ─── Razorpay's refund events ───────────────────────────────────────────────
-- refund.processed (Razorpay's final word on a refund): the refund is kept, once, whether or not
-- its payment is recorded yet; with its payment it is credited at once (the trigger), else it
-- waits for it. 'applied', 'unmatched' (waiting; the authentication charge's refund always is),
-- or 'duplicate_refund'. Its time is the event's.
create function private.apply_razorpay_refund(p_refund jsonb, p_payment jsonb, p_event_at timestamptz)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund_id text;
  v_payment_ref text;
  v_amount bigint;
  v_payment public.subscription_payments;
  v_id uuid;
begin
  if jsonb_typeof(p_refund) is distinct from 'object' then
    perform private.fail('INVALID_INPUT', 'payload.refund');
  end if;
  v_refund_id := private.json_text(p_refund, 'id');
  if v_refund_id is null or v_refund_id !~ '^rfnd_[A-Za-z0-9]{1,40}$' then
    perform private.fail('INVALID_INPUT', 'refund.id');
  end if;
  v_payment_ref := coalesce(private.json_text(p_refund, 'payment_id'), p_payment ->> 'id');
  if v_payment_ref is null or v_payment_ref !~ '^pay_[A-Za-z0-9]{1,40}$' then
    perform private.fail('INVALID_INPUT', 'refund.payment_id');
  end if;
  v_amount := private.json_int(p_refund, 'amount');
  if v_amount < 1 or v_amount > 100000000 then
    perform private.fail('INVALID_INPUT', 'refund.amount');
  end if;
  if coalesce(private.json_text(p_refund, 'currency'), 'INR') <> 'INR' then
    perform private.fail('INVALID_INPUT', 'refund.currency');
  end if;

  -- One at a time with the payment's own recording (private.link_waiting_refunds).
  perform pg_advisory_xact_lock(hashtextextended('razorpay_payment:' || v_payment_ref, 0));
  if exists (select 1 from public.subscription_refunds r where r.razorpay_refund_id = v_refund_id) then
    return 'duplicate_refund';
  end if;
  select * into v_payment from public.subscription_payments p where p.razorpay_payment_id = v_payment_ref;

  insert into public.subscription_refunds (
    source, razorpay_refund_id, razorpay_payment_id, payment_id, amount_paise, refunded_at
  )
  values ('razorpay', v_refund_id, v_payment_ref, v_payment.id, v_amount, p_event_at)
  on conflict (razorpay_refund_id) do nothing
  returning id into v_id;
  if v_id is null then
    return 'duplicate_refund';
  end if;
  if v_payment.id is null then
    return 'unmatched';
  end if;
  perform private.write_audit(
    v_payment.restaurant_id, 'system', null, null, 'Razorpay', 'subscription.refund_received',
    'subscription_refund', v_id, null,
    jsonb_build_object(
      'amount_paise', v_amount, 'razorpay_refund_id', v_refund_id,
      'razorpay_payment_id', v_payment_ref, 'payment_id', v_payment.id
    )
  );
  return 'applied';
end;
$$;

-- refund.failed: nothing went back, so nothing is recorded but this audit row, with what of the
-- event has the expected shape; it never fails the event.
create function private.note_razorpay_refund_failed(p_refund jsonb, p_payment jsonb)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund_id text := case
    when (p_refund ->> 'id') ~ '^rfnd_[A-Za-z0-9]{1,40}$' then p_refund ->> 'id' end;
  v_payment_ref text := case
    when coalesce(p_refund ->> 'payment_id', p_payment ->> 'id') ~ '^pay_[A-Za-z0-9]{1,40}$'
      then coalesce(p_refund ->> 'payment_id', p_payment ->> 'id') end;
  v_amount bigint := case
    when jsonb_typeof(p_refund -> 'amount') = 'number' and (p_refund ->> 'amount') ~ '^[0-9]{1,12}$'
      then (p_refund ->> 'amount')::bigint end;
  v_payment public.subscription_payments;
begin
  select * into v_payment from public.subscription_payments p where p.razorpay_payment_id = v_payment_ref;
  perform private.write_audit(
    v_payment.restaurant_id, 'system', null, null, 'Razorpay', 'subscription.refund_failed',
    'subscription_refund', null, null,
    jsonb_build_object(
      'amount_paise', v_amount, 'razorpay_refund_id', v_refund_id,
      'razorpay_payment_id', v_payment_ref, 'payment_id', v_payment.id
    )
  );
end;
$$;

-- private.apply_razorpay_event (20261205100200_tax_invoices.sql): refund.processed goes to
-- private.apply_razorpay_refund; refund.failed is audited only and ignored. The rest is unchanged.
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
  elsif v_type = 'refund.processed' then
    return private.apply_razorpay_refund(
      p_payload #> '{payload,refund,entity}', p_payload #> '{payload,payment,entity}', p_event_at
    );
  elsif v_type = 'refund.failed' then
    perform private.note_razorpay_refund_failed(
      p_payload #> '{payload,refund,entity}', p_payload #> '{payload,payment,entity}'
    );
    return 'ignored';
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

-- private.webhook_restaurant_ids (20261101100100_close_account.sql): a refund event carries no
-- notes of ours, so its restaurant is also found through the payment it refunds (the plan's issue
-- 18): a refund of a removed account's payment then keeps no payer either. Stable now, as it
-- reads a table; no index or generated column uses it.
create or replace function private.webhook_restaurant_ids(p_payload jsonb)
returns text[]
language sql
stable
set search_path = ''
as $$
  select array[
    p_payload #>> '{payload,payment,entity,notes,restaurant_id}',
    p_payload #>> '{payload,subscription,entity,notes,restaurant_id}',
    p_payload #>> '{payload,payment_link,entity,notes,restaurant_id}',
    (select p.restaurant_id::text
     from public.subscription_payments p
     where p.razorpay_payment_id = p_payload #>> '{payload,refund,entity,payment_id}')
  ];
$$;

-- ─── Refunds and corrections by the team (money.record) ─────────────────────
-- What a refund recorded by hand comes to: its credit note issued, waiting ('pending') or held on
-- purpose ('held', with why).
create function private.refund_result(p_refund_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'refund_id', r.id,
    'credit_note_id', c.id,
    'credit_note_number', c.number,
    'credit_note', case when c.id is not null then 'issued' when d.hold is not null then 'held'
      else 'pending' end,
    'hold', d.hold
  )
  from public.subscription_refunds r
  left join public.tax_credit_notes c on c.refund_id = r.id
  left join public.tax_document_pending d
    on d.refund_id = r.id and d.kind = 'credit_note' and d.resolved_at is null
  where r.id = p_refund_id;
$$;

-- Money given back by hand for a payment recorded by hand: how much ('amount_paise', at most what
-- is left of the payment, REFUND_EXCEEDS_PAYMENT with that in DETAIL otherwise), how ('mode'),
-- the day ('refunded_on', India; today when not given; not before the day the money came in,
-- never later than today, at most a year back), why ('reason') and the form's request id
-- ('client_request_id', required: the same request again returns what it recorded). A payment
-- made through Razorpay is refunded there (REFUND_IN_RAZORPAY): its refund then comes as an
-- event. The refund's credit note is issued as it is recorded, or waits, or is held (the result
-- says which). Closed accounts too: money can be given back after closing.
create function public.platform_record_refund(p_payment_id uuid, p_refund jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_refund jsonb := coalesce(p_refund, '{}'::jsonb);
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_amount bigint;
  v_mode text;
  v_reason text;
  v_refunded_on date;
  v_request_id uuid;
  v_payment public.subscription_payments;
  v_existing public.subscription_refunds;
  v_left bigint;
  v_id uuid;
  v_result jsonb;
begin
  perform private.assert_keys(
    v_refund, array['amount_paise', 'mode', 'refunded_on', 'reason', 'client_request_id']
  );
  v_amount := private.json_int(v_refund, 'amount_paise');
  if v_amount < 1 or v_amount > 100000000 then
    perform private.fail('INVALID_INPUT', 'amount_paise');
  end if;
  v_mode := private.json_text(v_refund, 'mode');
  if v_mode is null or v_mode not in ('bank_transfer', 'cash', 'upi', 'cheque') then
    perform private.fail('INVALID_INPUT', 'mode');
  end if;
  v_reason := private.tidy_text(private.json_text(v_refund, 'reason'));
  if v_reason is null then
    perform private.fail('REASON_REQUIRED');
  end if;
  if length(v_reason) > 500 then
    perform private.fail('INVALID_INPUT', 'reason');
  end if;
  v_refunded_on := coalesce(private.json_date(v_refund, 'refunded_on'), v_today);
  if v_refunded_on > v_today or v_refunded_on < v_today - 365 then
    perform private.fail('INVALID_INPUT', 'refunded_on');
  end if;
  v_request_id := private.json_uuid(v_refund, 'client_request_id');

  -- The payment first: its refunds are recorded one at a time.
  select * into v_payment
  from public.subscription_payments p
  where p.id = p_payment_id
  for update;
  if not found then
    perform private.fail('NOT_FOUND', 'payment');
  end if;

  -- The same request again: what it recorded.
  select * into v_existing from public.subscription_refunds r where r.client_request_id = v_request_id;
  if found then
    if v_existing.payment_id is distinct from p_payment_id then
      perform private.fail('INVALID_INPUT', 'client_request_id');
    end if;
    return private.refund_result(v_existing.id);
  end if;

  if v_payment.source <> 'manual' then
    perform private.fail('REFUND_IN_RAZORPAY');
  end if;
  if v_refunded_on < (coalesce(v_payment.paid_at, v_payment.created_at) at time zone 'Asia/Kolkata')::date then
    perform private.fail('INVALID_INPUT', 'refunded_on');
  end if;
  select v_payment.amount_paise - coalesce(sum(r.amount_paise), 0)::bigint into v_left
  from public.subscription_refunds r
  where r.payment_id = p_payment_id;
  if v_amount > v_left then
    perform private.fail('REFUND_EXCEEDS_PAYMENT', v_left::text);
  end if;

  insert into public.subscription_refunds (
    source, payment_id, amount_paise, refunded_at, manual_mode, reason, client_request_id,
    recorded_by
  )
  values (
    'manual', p_payment_id, v_amount, v_refunded_on::timestamp at time zone 'Asia/Kolkata',
    v_mode::public.manual_payment_mode, v_reason, v_request_id, v_admin.user_id
  )
  returning id into v_id;

  v_result := private.refund_result(v_id);
  perform private.audit_platform(
    v_admin, v_payment.restaurant_id, 'subscription.refund_recorded', 'subscription_refund', v_id,
    null,
    jsonb_build_object(
      'payment_id', p_payment_id, 'amount_paise', v_amount, 'mode', v_mode,
      'refunded_on', v_refunded_on, 'credit_note', v_result ->> 'credit_note',
      'credit_note_number', v_result ->> 'credit_note_number'
    ),
    v_reason
  );
  return v_result;
end;
$$;

-- Corrects an invoice and issues it again (14a; Terms 6.4: at MenuMesh's discretion): a credit note
-- for all of it (reason 'reissue') and a new invoice for the same payment, made out from the
-- billing details and settings of now, naming the invoice it replaces. All or nothing, in one
-- transaction, so numbers are used only when both are issued. Refused for an invoice already
-- replaced (INVOICE_REPLACED) or with any credit note (INVOICE_ALREADY_CREDITED), past the time
-- limit (CREDIT_NOTE_TIME_LIMIT), or without billing details (BILLING_DETAILS_REQUIRED). 'reason'
-- goes to the audit log; the same 'client_request_id' again returns what it issued.
create function public.platform_reissue_tax_invoice(p_invoice_id uuid, p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_request jsonb := coalesce(p_request, '{}'::jsonb);
  v_request_id uuid;
  v_reason text;
  v_invoice public.tax_invoices;
  v_payment public.subscription_payments;
  v_note public.tax_credit_notes;
  v_new public.tax_invoices;
  v_last_day date;
  v_id uuid;
begin
  perform private.assert_keys(v_request, array['client_request_id', 'reason']);
  v_request_id := private.json_uuid(v_request, 'client_request_id');
  v_reason := private.tidy_text(private.json_text(v_request, 'reason'));
  if v_reason is null then
    perform private.fail('REASON_REQUIRED');
  end if;
  if length(v_reason) > 500 then
    perform private.fail('INVALID_INPUT', 'reason');
  end if;

  select * into v_invoice from public.tax_invoices i where i.id = p_invoice_id;
  if not found then
    perform private.fail('NOT_FOUND', 'invoice');
  end if;
  -- The payment first, as every issuer takes it.
  select * into v_payment
  from public.subscription_payments p
  where p.id = v_invoice.payment_id
  for update;

  -- The same request again: what it issued.
  select * into v_note from public.tax_credit_notes c where c.client_request_id = v_request_id;
  if found then
    if v_note.invoice_id <> p_invoice_id or v_note.reason <> 'reissue' then
      perform private.fail('INVALID_INPUT', 'client_request_id');
    end if;
    select * into v_new from public.tax_invoices i where i.replaces_invoice_id = p_invoice_id;
  else
    if exists (select 1 from public.tax_invoices n where n.replaces_invoice_id = p_invoice_id) then
      perform private.fail('INVOICE_REPLACED');
    end if;
    if exists (select 1 from public.tax_credit_notes c where c.invoice_id = p_invoice_id) then
      perform private.fail('INVOICE_ALREADY_CREDITED');
    end if;
    v_last_day := private.credit_note_last_day(v_invoice.financial_year);
    if (clock_timestamp() at time zone 'Asia/Kolkata')::date > v_last_day then
      perform private.fail('CREDIT_NOTE_TIME_LIMIT', v_last_day::text);
    end if;
    if not exists (
      select 1 from public.restaurant_billing_details d where d.restaurant_id = v_invoice.restaurant_id
    ) then
      perform private.fail('BILLING_DETAILS_REQUIRED');
    end if;

    v_id := private.insert_credit_note(
      v_invoice, 'reissue', null, v_invoice.taxable_paise, v_invoice.cgst_paise,
      v_invoice.sgst_paise, v_invoice.igst_paise, v_admin.user_id, v_request_id
    );
    select * into v_note from public.tax_credit_notes c where c.id = v_id;
    v_id := private.insert_tax_invoice(v_payment, v_admin.user_id, p_invoice_id);
    select * into v_new from public.tax_invoices i where i.id = v_id;

    perform private.audit_platform(
      v_admin, v_invoice.restaurant_id, 'tax_invoice.reissued', 'tax_invoice', p_invoice_id, null,
      jsonb_build_object(
        'invoice_number', v_invoice.number, 'credit_note_number', v_note.number,
        'new_invoice_number', v_new.number
      ),
      v_reason
    );
  end if;
  return jsonb_build_object(
    'credit_note_id', v_note.id, 'credit_note_number', v_note.number,
    'invoice_id', v_new.id, 'invoice_number', v_new.number
  );
end;
$$;

-- Credits in full an invoice that shouldn't have been issued (a payment recorded by mistake): a
-- credit note (reason 'invoice_error') for all its refunds haven't credited yet. Refused for an
-- invoice replaced (INVOICE_REPLACED: credit the newer one) or with nothing left to credit
-- (INVOICE_FULLY_CREDITED), or past the time limit (CREDIT_NOTE_TIME_LIMIT). The payment itself
-- stays (no payment can be voided yet). 'reason' goes to the audit log; the same
-- 'client_request_id' again returns what it issued.
create function public.platform_credit_tax_invoice_in_error(p_invoice_id uuid, p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_request jsonb := coalesce(p_request, '{}'::jsonb);
  v_request_id uuid;
  v_reason text;
  v_invoice public.tax_invoices;
  v_note public.tax_credit_notes;
  v_credited record;
  v_last_day date;
  v_id uuid;
begin
  perform private.assert_keys(v_request, array['client_request_id', 'reason']);
  v_request_id := private.json_uuid(v_request, 'client_request_id');
  v_reason := private.tidy_text(private.json_text(v_request, 'reason'));
  if v_reason is null then
    perform private.fail('REASON_REQUIRED');
  end if;
  if length(v_reason) > 500 then
    perform private.fail('INVALID_INPUT', 'reason');
  end if;

  select * into v_invoice from public.tax_invoices i where i.id = p_invoice_id;
  if not found then
    perform private.fail('NOT_FOUND', 'invoice');
  end if;
  -- The payment first, as every issuer takes it.
  perform 1 from public.subscription_payments p where p.id = v_invoice.payment_id for update;

  -- The same request again: what it issued.
  select * into v_note from public.tax_credit_notes c where c.client_request_id = v_request_id;
  if found then
    if v_note.invoice_id <> p_invoice_id or v_note.reason <> 'invoice_error' then
      perform private.fail('INVALID_INPUT', 'client_request_id');
    end if;
  else
    if exists (select 1 from public.tax_invoices n where n.replaces_invoice_id = p_invoice_id) then
      perform private.fail('INVOICE_REPLACED');
    end if;
    v_last_day := private.credit_note_last_day(v_invoice.financial_year);
    if (clock_timestamp() at time zone 'Asia/Kolkata')::date > v_last_day then
      perform private.fail('CREDIT_NOTE_TIME_LIMIT', v_last_day::text);
    end if;
    select coalesce(sum(c.total_paise), 0)::bigint as total,
      coalesce(sum(c.taxable_paise), 0)::bigint as taxable,
      coalesce(sum(c.cgst_paise), 0)::bigint as cgst,
      coalesce(sum(c.sgst_paise), 0)::bigint as sgst,
      coalesce(sum(c.igst_paise), 0)::bigint as igst
    into v_credited
    from public.tax_credit_notes c
    where c.invoice_id = p_invoice_id;
    if v_credited.total >= v_invoice.total_paise then
      perform private.fail('INVOICE_FULLY_CREDITED');
    end if;

    v_id := private.insert_credit_note(
      v_invoice, 'invoice_error', null, v_invoice.taxable_paise - v_credited.taxable,
      v_invoice.cgst_paise - v_credited.cgst, v_invoice.sgst_paise - v_credited.sgst,
      v_invoice.igst_paise - v_credited.igst, v_admin.user_id, v_request_id
    );
    select * into v_note from public.tax_credit_notes c where c.id = v_id;

    perform private.audit_platform(
      v_admin, v_invoice.restaurant_id, 'tax_invoice.credited_in_error', 'tax_invoice',
      p_invoice_id, null,
      jsonb_build_object(
        'invoice_number', v_invoice.number, 'credit_note_number', v_note.number,
        'total_paise', v_note.total_paise
      ),
      v_reason
    );
  end if;
  return jsonb_build_object('credit_note_id', v_note.id, 'credit_note_number', v_note.number);
end;
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205100200_tax_invoices.sql): 'pending' and 'oldest_pending_at'
-- now count invoices only, as before credit notes. New: credit notes waiting (an error, or the
-- invoice not issued yet); refunds held with no credit note (no MM invoice, the invoice fully
-- credited) and those held past the time limit, for the CA; refunds matched to a payment with
-- neither a credit note nor a pending row (none, unless both failed); and Razorpay refunds over
-- Rs 10 still not matched to a payment a day after they came (the plan's issue 3; the
-- authentication charge's refund, a rupee or a few, never counts).
create or replace function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'oldest_pending_at', (
      select min(d.created_at) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'unissued', (
      select count(*) from public.subscription_payments p
      where not p.before_tax_invoices
        and not exists (select 1 from public.tax_invoices i where i.payment_id = p.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.payment_id = p.id and d.kind = 'invoice')),
    'credit_notes_pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold is null),
    'refunds_held', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null
        and d.hold in ('no_tax_invoice', 'fully_credited')),
    'refunds_withheld', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold = 'time_limit'),
    'refunds_unissued', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is not null
        and not exists (select 1 from public.tax_credit_notes c where c.refund_id = r.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.refund_id = r.id and d.kind = 'credit_note')),
    'unmatched_refunds', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is null and r.amount_paise > 1000
        and r.created_at < now() - interval '1 day'),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Audit: refunds and invoice corrections are the owner's ─────────────────
-- Like billing details (20261205100000_gst_billing_details.sql), their rows stay in the
-- restaurant's log for its owners, not its managers or a support session (the plan's issue 1).
alter policy "managers and platform admins read audit logs" on public.audit_logs
  using (
    (restaurant_id in (select private.my_restaurant_ids('{owner,manager}'::public.member_role[]))
      and coalesce(entity_type, '') <> all (
        array['restaurant_note', 'restaurant_tags', 'account_manager', 'subscription_deal',
          'restaurant_override', 'standee'])
      and (coalesce(entity_type, '') <> all (
          array['restaurant_billing_details', 'subscription_refund', 'tax_invoice'])
        or restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))))
    or (select public.platform_can('audit.view'))
  );

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- Everything but the three team functions runs inside the database's own functions and triggers.
revoke execute on function private.guard_subscription_refund() from public, anon, authenticated;
revoke execute on function private.check_refund_total() from public, anon, authenticated;
revoke execute on function private.credit_note_last_day(text) from public, anon, authenticated;
revoke execute on function private.insert_tax_invoice(public.subscription_payments, uuid, uuid)
  from public, anon, authenticated;
revoke execute on function private.insert_credit_note(
  public.tax_invoices, text, uuid, bigint, bigint, bigint, bigint, uuid, uuid, timestamptz
) from public, anon, authenticated;
revoke execute on function private.issue_credit_note(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function private.try_issue_credit_note(uuid, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.issue_waiting_credit_notes(uuid) from public, anon, authenticated;
revoke execute on function private.issue_credit_note_on_refund() from public, anon, authenticated;
revoke execute on function private.link_waiting_refunds() from public, anon, authenticated;
revoke execute on function private.apply_razorpay_refund(jsonb, jsonb, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.note_razorpay_refund_failed(jsonb, jsonb)
  from public, anon, authenticated;
revoke execute on function private.refund_result(uuid) from public, anon, authenticated;
revoke execute on function public.platform_record_refund(uuid, jsonb) from public, anon;
grant execute on function public.platform_record_refund(uuid, jsonb) to authenticated;
revoke execute on function public.platform_reissue_tax_invoice(uuid, jsonb) from public, anon;
grant execute on function public.platform_reissue_tax_invoice(uuid, jsonb) to authenticated;
revoke execute on function public.platform_credit_tax_invoice_in_error(uuid, jsonb) from public, anon;
grant execute on function public.platform_credit_tax_invoice_in_error(uuid, jsonb) to authenticated;
