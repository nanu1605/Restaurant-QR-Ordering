-- GST tax invoices, part 5 (docs/DECISIONS.md SA-103, SA-107, SA-109): the PDFs. Each invoice and
-- credit note is drawn once as a PDF from the copy it keeps (src/features/invoices/pdf), and the
-- file is kept here, in the database, so the nightly dump, the base backup and the WAL carry it
-- with the record it prints (Rule 57). The unsigned copy is stored once; the signed one, for a
-- document signed on the PC or by a service, comes with the signing batches. The copy the
-- restaurant receives (unsigned when its documents aren't signed, else the signed one) puts the
-- document's email in an outbox, in the same transaction. No one reads a file directly: the
-- restaurant's owner gets the copy it receives, and nothing while it is being signed; the team
-- members who see money get either.
--
-- The copies gain what the PDF prints and they lacked: an invoice the time its payment was made
-- ("Paid on"), and a credit note for a refund how and when the money went back. An autopay or
-- link payment now has its Razorpay particulars, its time among them, as it is recorded, so the
-- invoice issued with it can keep that time.

-- ─── A Razorpay payment's particulars, as it is recorded ────────────────────
-- What an event says about its payment, for the payment's row (the plan's issue 14): its id; the
-- autopay, for a charge; the Razorpay invoice and order; the method; each only in the shape
-- Razorpay gives it, else null; and when it was paid: the payment's own time, else the event's,
-- else now. Null when the event carries no payment.
create function private.razorpay_payment_details(
  p_type text,
  p_subscription jsonb,
  p_payment jsonb,
  p_event_at timestamptz
)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when p_payment ->> 'id' is not null then jsonb_build_object(
    'id', p_payment ->> 'id',
    'subscription_id', case
      when p_type = 'subscription.charged' and (p_subscription ->> 'id') ~ '^sub_[A-Za-z0-9]{1,40}$'
        then p_subscription ->> 'id'
    end,
    'invoice_id', case
      when (p_payment ->> 'invoice_id') ~ '^inv_[A-Za-z0-9]{1,40}$' then p_payment ->> 'invoice_id'
    end,
    'order_id', case
      when (p_payment ->> 'order_id') ~ '^order_[A-Za-z0-9]{1,40}$' then p_payment ->> 'order_id'
    end,
    'method', case when (p_payment ->> 'method') ~ '^[a-z_]{1,30}$' then p_payment ->> 'method' end,
    'paid_at', coalesce(
      case
        when jsonb_typeof(p_payment -> 'created_at') = 'number'
          and (p_payment ->> 'created_at') ~ '^[0-9]{1,12}$'
          then to_timestamp((p_payment ->> 'created_at')::bigint)
      end,
      p_event_at,
      now()
    )
  ) end;
$$;

-- A payment an event records takes the event's particulars as it is inserted: the router hands
-- them over in a transaction setting (tableorder.razorpay_payment, set and cleared around its
-- one apply call, as tableorder.razorpay_charge is), so the invoice issued in the same insert
-- knows when the money came. Only for the payment the setting names; what the row has stays.
create function private.fill_razorpay_payment()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_details jsonb := nullif(current_setting('tableorder.razorpay_payment', true), '')::jsonb;
begin
  if v_details is not null and v_details ->> 'id' = new.razorpay_payment_id then
    new.razorpay_subscription_id := coalesce(
      new.razorpay_subscription_id, v_details ->> 'subscription_id');
    new.razorpay_invoice_id := coalesce(new.razorpay_invoice_id, v_details ->> 'invoice_id');
    new.razorpay_order_id := coalesce(new.razorpay_order_id, v_details ->> 'order_id');
    new.method := coalesce(new.method, v_details ->> 'method');
    new.paid_at := coalesce(new.paid_at, (v_details ->> 'paid_at')::timestamptz);
  end if;
  return new;
end;
$$;

create trigger fill_razorpay_payment
  before insert on public.subscription_payments
  for each row when (new.razorpay_payment_id is not null)
  execute function private.fill_razorpay_payment();

-- private.apply_razorpay_event (20261205100700_charge_plan.sql): the payment's particulars are
-- worked out before its apply call (private.razorpay_payment_details) and handed to the insert
-- through tableorder.razorpay_payment; the update after it, for a payment recorded already that
-- lacked some of them, uses the same values. The rest is unchanged.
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
  v_details jsonb;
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
    -- The autopay a charge was made on, and its plan, for the payment's stamp while it is
    -- recorded (private.stamp_payment_plan); cleared right after.
    if v_type = 'subscription.charged' then
      perform set_config('tableorder.razorpay_charge', jsonb_build_object(
          'subscription_id', v_entity ->> 'id', 'plan_id', c.plan_id, 'billing_cycle', c.billing_cycle
        )::text, true)
      from private.razorpay_charged_plan(v_entity) as c;
    end if;
    -- The payment's particulars, for its row as it is inserted (private.fill_razorpay_payment).
    v_details := private.razorpay_payment_details(v_type, v_entity, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', coalesce(v_details::text, ''), true);
    v_result := private.apply_razorpay_subscription(v_restaurant_id, v_entity, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', '', true);
    if v_type = 'subscription.charged' then
      perform set_config('tableorder.razorpay_charge', '', true);
    end if;
  elsif v_type = 'payment_link.paid' then
    v_payment := p_payload #> '{payload,payment,entity}';
    v_details := private.razorpay_payment_details(v_type, null, v_payment, p_event_at);
    perform set_config('tableorder.razorpay_payment', coalesce(v_details::text, ''), true);
    v_result := private.apply_razorpay_payment_link(
      p_payload #> '{payload,payment_link,entity}',
      v_payment,
      p_event_at
    );
    perform set_config('tableorder.razorpay_payment', '', true);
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
  if v_details is null then
    return v_result;
  end if;

  -- A payment recorded already (the same payment in another event) takes what it lacked.
  update public.subscription_payments p
    set razorpay_subscription_id = coalesce(p.razorpay_subscription_id, v_details ->> 'subscription_id'),
        razorpay_invoice_id = coalesce(p.razorpay_invoice_id, v_details ->> 'invoice_id'),
        razorpay_order_id = coalesce(p.razorpay_order_id, v_details ->> 'order_id'),
        method = coalesce(p.method, v_details ->> 'method'),
        paid_at = coalesce(p.paid_at, (v_details ->> 'paid_at')::timestamptz)
    where p.razorpay_payment_id = v_details ->> 'id'
      and (p.paid_at is null
        or (p.razorpay_subscription_id is null and v_details ->> 'subscription_id' is not null)
        or (p.razorpay_invoice_id is null and v_details ->> 'invoice_id' is not null)
        or (p.razorpay_order_id is null and v_details ->> 'order_id' is not null)
        or (p.method is null and v_details ->> 'method' is not null));
  return v_result;
end;
$function$;

-- ─── What the PDF prints that the copies lacked ─────────────────────────────
-- An invoice: when its payment was made (the payment's own time for Razorpay's, the day received
-- for one recorded by hand). A credit note for a refund: how the money went back (Razorpay's
-- refund id, or the mode of one made by hand) and when. Both are copied as the document is
-- inserted, by the triggers below, from rows that never change them, whichever function issues
-- it. Null on documents issued before this release (none in production, where the tables are
-- new) and, for an invoice, for a payment that came without a time (inserted directly, as tests
-- do): the PDF then leaves the line out.
alter table public.tax_invoices add column paid_at timestamptz;

alter table public.tax_credit_notes
  add column refund_source text check (refund_source in ('razorpay', 'manual')),
  add column razorpay_refund_id text check (razorpay_refund_id ~ '^rfnd_[A-Za-z0-9]{1,40}$'),
  add column refund_mode public.manual_payment_mode,
  add column refunded_at timestamptz,
  add constraint tax_credit_notes_refund_details check (
    refund_source is null
    or (refund_id is not null and refunded_at is not null
      and (refund_source = 'razorpay') = (razorpay_refund_id is not null)
      and (refund_source = 'manual') = (refund_mode is not null)));

create function private.snapshot_tax_invoice_payment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.paid_at := (select p.paid_at from public.subscription_payments p where p.id = new.payment_id);
  return new;
end;
$$;

create trigger snapshot_payment
  before insert on public.tax_invoices
  for each row execute function private.snapshot_tax_invoice_payment();

create function private.snapshot_credit_note_refund()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_refund public.subscription_refunds;
begin
  if new.refund_id is not null then
    select * into v_refund from public.subscription_refunds r where r.id = new.refund_id;
  end if;
  new.refund_source := v_refund.source;
  new.razorpay_refund_id := v_refund.razorpay_refund_id;
  new.refund_mode := v_refund.manual_mode;
  new.refunded_at := v_refund.refunded_at;
  return new;
end;
$$;

create trigger snapshot_refund
  before insert on public.tax_credit_notes
  for each row execute function private.snapshot_credit_note_refund();

-- ─── The files ──────────────────────────────────────────────────────────────
-- The PDF of one document (exactly one of the invoice and the credit note), unsigned (as drawn)
-- or signed (the same file with a signature appended). One of each at most; never changed or
-- deleted (refuse_tax_document_change, as for the documents themselves). A PDF of at most 2 MB;
-- its SHA-256 is kept with it. Stored out of line and uncompressed: a PDF's streams are
-- compressed already. No one reads this table: public.tax_document_pdf gives a file to those who
-- may have it. created_by: the team member who stored it, null for the server's own copies.
create table public.tax_document_files (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid references public.tax_invoices (id) on delete restrict,
  credit_note_id uuid references public.tax_credit_notes (id) on delete restrict,
  variant text not null check (variant in ('unsigned', 'signed')),
  bytes bytea not null,
  sha256 text not null generated always as (encode(sha256(bytes), 'hex')) stored,
  created_at timestamptz not null default now(),
  created_by uuid,
  constraint tax_document_files_document check (num_nonnulls(invoice_id, credit_note_id) = 1),
  constraint tax_document_files_pdf check (
    octet_length(bytes) between 6 and 2097152
    and substring(bytes from 1 for 5) = '\x255044462d'::bytea),
  unique (invoice_id, variant),
  unique (credit_note_id, variant)
);
alter table public.tax_document_files alter column bytes set storage external;

alter table public.tax_document_files enable row level security;
revoke all on public.tax_document_files from anon, authenticated, service_role;

create trigger tax_document_files_insert_only
  before update or delete or truncate on public.tax_document_files
  for each statement execute function private.refuse_tax_document_change();

-- ─── The emails waiting ─────────────────────────────────────────────────────
-- One a document, added when the copy its restaurant receives is stored: the invoice job sends
-- it (the next commit) and keeps here how it went: pending until sent, refused by the provider,
-- or no_recipient (no address to send to; the owner still downloads it). No address is kept
-- here: last_error has none (the job scrubs them, private.scrub_email_error), and at most 300
-- characters. Rows change as the email goes, but are never deleted. Read by the restaurant's
-- owners and the team members who see money.
create table public.tax_document_emails (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id) on delete restrict,
  invoice_id uuid unique references public.tax_invoices (id) on delete restrict,
  credit_note_id uuid unique references public.tax_credit_notes (id) on delete restrict,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'refused', 'no_recipient')),
  attempts int not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz,
  last_error text,
  provider_id text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tax_document_emails_document check (num_nonnulls(invoice_id, credit_note_id) = 1),
  constraint tax_document_emails_last_error check (
    last_error is null
    or (char_length(last_error) between 1 and 300 and strpos(last_error, '@') = 0)),
  constraint tax_document_emails_provider_id check (
    provider_id is null
    or (char_length(provider_id) between 1 and 200 and private.printable_line(provider_id))),
  constraint tax_document_emails_sent check ((status = 'sent') = (sent_at is not null)),
  constraint tax_document_emails_due check (status <> 'pending' or next_attempt_at is not null)
);

create index tax_document_emails_restaurant_idx
  on public.tax_document_emails (restaurant_id, created_at desc);
create index tax_document_emails_due_idx
  on public.tax_document_emails (next_attempt_at) where status = 'pending';

create trigger set_updated_at
  before update on public.tax_document_emails
  for each row execute function private.set_updated_at();
create trigger tax_document_emails_kept
  before delete or truncate on public.tax_document_emails
  for each statement execute function private.refuse_tax_document_change();

alter table public.tax_document_emails enable row level security;
create policy "owners and platform money read tax document emails" on public.tax_document_emails
  for select to authenticated using (
    restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))
    or (select public.platform_can('money.view'))
  );
revoke all on public.tax_document_emails from anon, authenticated, service_role;
grant select on public.tax_document_emails to authenticated, service_role;

-- An error from the email provider, fit to keep: every address (anything around an @) becomes
-- [address], any @ left goes, white space is one line, and at most 300 characters. Null for none.
create function private.scrub_email_error(p_error text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select nullif(btrim(left(replace(
    private.tidy_line(regexp_replace(p_error, '[^[:space:]<>(),;:"'']*@[^[:space:]<>(),;:"'']*',
      '[address]', 'g')),
    '@', ''), 300)), '');
$$;

-- ─── Storing the unsigned copy (the server) ────────────────────────────────
-- The copy each document receives: unsigned when it isn't signed (signing none), else the signed
-- one (pc_batch, remote), whatever the settings say now.
create function private.tax_document_deliverable(p_signing_mode text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case p_signing_mode when 'none' then 'unsigned' else 'signed' end;
$$;

-- Stores a document's PDF as drawn (src/features/invoices/pdf, from the copy the document keeps),
-- base64. Once: the same file again changes nothing, another one is refused
-- (TAX_DOCUMENT_PDF_MISMATCH, DETAIL the number: the drawing must not change for an issued
-- document). For a document that isn't signed this is the copy its restaurant receives, so its
-- email waits from now, in this transaction. The server's (service role) only: it draws the file
-- after checking who asked, and no one sends a file of their own for a document.
create function public.store_unsigned_tax_document(p_kind text, p_id uuid, p_pdf text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_bytes bytea;
  v_restaurant_id uuid;
  v_signing text;
  v_number text;
  v_file public.tax_document_files;
  v_queued boolean := false;
begin
  if p_kind is null or p_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  begin
    v_bytes := decode(p_pdf, 'base64');
  exception when others then
    perform private.fail('INVALID_INPUT', 'pdf');
  end;
  if v_bytes is null or octet_length(v_bytes) not between 6 and 2097152
     or substring(v_bytes from 1 for 5) <> '\x255044462d'::bytea then
    perform private.fail('INVALID_INPUT', 'pdf');
  end if;

  if p_kind = 'invoice' then
    select i.restaurant_id, i.signing_mode, i.number into v_restaurant_id, v_signing, v_number
    from public.tax_invoices i where i.id = p_id;
  else
    select c.restaurant_id, c.signing_mode, c.number into v_restaurant_id, v_signing, v_number
    from public.tax_credit_notes c where c.id = p_id;
  end if;
  if v_number is null then
    perform private.fail('NOT_FOUND', p_kind);
  end if;

  -- The first copy stored stays; one stored at the same time waits for it, then compares.
  insert into public.tax_document_files (invoice_id, credit_note_id, variant, bytes)
  values (
    case when p_kind = 'invoice' then p_id end,
    case when p_kind = 'credit_note' then p_id end,
    'unsigned', v_bytes
  )
  on conflict do nothing
  returning * into v_file;

  if v_file.id is null then
    select * into v_file
    from public.tax_document_files f
    where f.variant = 'unsigned'
      and (f.invoice_id = p_id or f.credit_note_id = p_id);
    if v_file.sha256 is distinct from encode(sha256(v_bytes), 'hex') then
      perform private.fail('TAX_DOCUMENT_PDF_MISMATCH', v_number);
    end if;
    return jsonb_build_object('stored', false, 'sha256', v_file.sha256, 'email_queued', false);
  end if;

  if private.tax_document_deliverable(v_signing) = 'unsigned' then
    insert into public.tax_document_emails (restaurant_id, invoice_id, credit_note_id, next_attempt_at)
    values (
      v_restaurant_id,
      case when p_kind = 'invoice' then p_id end,
      case when p_kind = 'credit_note' then p_id end,
      now()
    )
    on conflict do nothing;
    v_queued := found;
  end if;
  return jsonb_build_object('stored', true, 'sha256', v_file.sha256, 'email_queued', v_queued);
end;
$$;

-- ─── Reading a file ─────────────────────────────────────────────────────────
-- A document's PDF, base64, with its number and which copy it is; null when there is none to give
-- (no such document, no such copy, or not the caller's). p_kind 'invoice' or 'credit_note', or
-- null for either (ids are unique). The restaurant's owner gets the copy it receives, and only
-- that: nothing while a signed one is still being made. Managers, and so support sessions, get
-- nothing. The team members who see money (money.view), and the server, get the copy asked for
-- (p_variant), or by default the copy the restaurant receives, else the unsigned one.
create function public.tax_document_pdf(p_kind text, p_id uuid, p_variant text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_restaurant_id uuid;
  v_signing text;
  v_number text;
  v_deliverable text;
  v_team boolean;
  v_file public.tax_document_files;
begin
  if p_kind is not null and p_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  if p_variant is not null and p_variant not in ('unsigned', 'signed') then
    perform private.fail('INVALID_INPUT', 'variant');
  end if;
  if coalesce(p_kind, 'invoice') = 'invoice' then
    select 'invoice', i.restaurant_id, i.signing_mode, i.number
      into v_kind, v_restaurant_id, v_signing, v_number
    from public.tax_invoices i where i.id = p_id;
  end if;
  if v_number is null and coalesce(p_kind, 'credit_note') = 'credit_note' then
    select 'credit_note', c.restaurant_id, c.signing_mode, c.number
      into v_kind, v_restaurant_id, v_signing, v_number
    from public.tax_credit_notes c where c.id = p_id;
  end if;
  if v_number is null then
    return null;
  end if;
  v_deliverable := private.tax_document_deliverable(v_signing);

  -- Who asks: the restaurant's owner, else the server or a team member who sees money.
  if v_restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[])) then
    v_team := false;
    if coalesce(p_variant, v_deliverable) <> v_deliverable then
      return null;
    end if;
  elsif (select auth.uid()) is null or public.platform_can('money.view') then
    v_team := true;
  else
    return null;
  end if;

  select * into v_file
  from public.tax_document_files f
  where f.variant = coalesce(p_variant, v_deliverable)
    and (f.invoice_id = p_id or f.credit_note_id = p_id);
  -- The team's default while the signed copy is being made: the unsigned one.
  if v_file.id is null and v_team and p_variant is null and v_deliverable <> 'unsigned' then
    select * into v_file
    from public.tax_document_files f
    where f.variant = 'unsigned'
      and (f.invoice_id = p_id or f.credit_note_id = p_id);
  end if;
  if v_file.id is null then
    return null;
  end if;
  return jsonb_build_object(
    'kind', v_kind,
    'id', p_id,
    'number', v_number,
    'variant', v_file.variant,
    'deliverable', v_file.variant = v_deliverable,
    'sha256', v_file.sha256,
    'pdf', translate(encode(v_file.bytes, 'base64'), E'\n', '')
  );
end;
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205100800_razorpay_refund_recovery.sql): 'pdfs_waiting' counts
-- the invoices and credit notes with no PDF drawn yet, and 'oldest_pdf_waiting_at' says since when
-- the oldest has waited. The rest is unchanged.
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
        and r.created_at < now() - interval '1 day'
        and not exists (
          select 1 from public.razorpay_dismissals d
          where d.kind = 'unmatched_refund' and d.razorpay_id = r.razorpay_refund_id)),
    'razorpay_unrecorded', (
      select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null),
    'razorpay_paid_count_gaps', (select count(*) from private.razorpay_paid_count_gaps()),
    'razorpay_unrecorded_refunds', (
      select count(*) from public.razorpay_unrecorded_refunds u where u.resolved_at is null),
    'pdfs_waiting', (
      select count(*) from (
        select i.id from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.id from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'oldest_pdf_waiting_at', (
      select min(w.issued_at) from (
        select i.issued_at from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.issued_at from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function private.razorpay_payment_details(text, jsonb, jsonb, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.fill_razorpay_payment() from public, anon, authenticated;
revoke execute on function private.snapshot_tax_invoice_payment() from public, anon, authenticated;
revoke execute on function private.snapshot_credit_note_refund() from public, anon, authenticated;
revoke execute on function private.scrub_email_error(text) from public, anon, authenticated;
revoke execute on function private.tax_document_deliverable(text) from public, anon, authenticated;
revoke execute on function public.store_unsigned_tax_document(text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.store_unsigned_tax_document(text, uuid, text) to service_role;
revoke execute on function public.tax_document_pdf(text, uuid, text) from public, anon;
grant execute on function public.tax_document_pdf(text, uuid, text) to authenticated, service_role;
