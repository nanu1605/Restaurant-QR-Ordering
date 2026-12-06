-- GST tax invoices, part 7 (docs/DECISIONS.md SA-109; the plan's issue 19): the job that finishes
-- what issuing left and takes each invoice and credit note to its restaurant. Each run of the new
-- job kind 'tax_documents' (src/features/invoices/document-jobs.ts) tries again the documents
-- whose issuing failed, draws the unsigned PDF of every document that has none, and sends the
-- emails due, one at a time, each with the PDF the restaurant receives attached.
-- - An email is tried at once, then 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 20 hours
--   after its first try, and never 23 hours or more after it: Resend keeps an idempotency key for
--   24 hours, so a later try under the same key could send it twice. It is then failed, for the
--   team, who send it again under a new key (its generation: tax_invoice/<id>/2).
-- - Refused by Resend (400, 422): refused, for the team. No one to send it to: no_recipient.
-- - Rows are taken with `for update skip locked` and a lease of 5 minutes, so two runs never send
--   the same email; only the server calls the job's functions.
-- - email_log's kind (the key's first part) now takes the documents' kinds, tax_invoice and
--   credit_note.
-- The outbox and the documents' tables are new in this branch, so empty on production; email_log's
-- rows all match its wider check.

-- ─── The email log ──────────────────────────────────────────────────────────
-- 20261030100000_system_health.sql: kinds were lower-case words and hyphens; the documents' keys
-- name them with an underscore, as everything else about them does.
alter table public.email_log drop constraint email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check
  check (kind ~ '^[a-z_-]{1,40}$');

-- ─── The outbox ─────────────────────────────────────────────────────────────
-- generation: how often it has been queued, the first time 1, one more at each "Send again"; its
-- idempotency key gains it from the second (tax_invoice/<id>/2), so Resend sends that one too.
-- first_attempt_at: the first try of this generation, from which its 23 hours count. attempts:
-- the tries of this generation. failed: not sent within those 23 hours, or the PDF to attach
-- missing. Pending, and only pending, has a time due.
alter table public.tax_document_emails
  add column generation int not null default 1 check (generation >= 1),
  add column first_attempt_at timestamptz;
alter table public.tax_document_emails drop constraint tax_document_emails_status_check;
alter table public.tax_document_emails add constraint tax_document_emails_status_check
  check (status in ('pending', 'sent', 'refused', 'no_recipient', 'failed'));
alter table public.tax_document_emails drop constraint tax_document_emails_due;
alter table public.tax_document_emails add constraint tax_document_emails_due
  check ((status = 'pending') = (next_attempt_at is not null));
alter table public.tax_document_emails add constraint tax_document_emails_tried
  check (first_attempt_at is null or attempts >= 1);

-- Health's count of the emails that need the team.
create index tax_document_emails_failing_idx on public.tax_document_emails (created_at)
  where status in ('refused', 'failed', 'no_recipient');

-- ─── What the job looks at ──────────────────────────────────────────────────
-- The documents whose issuing failed and may be tried again (a nearly empty index), and the
-- documents of the last days (whether one is still without a PDF).
create index tax_document_pending_retry_idx on public.tax_document_pending (last_attempt_at)
  where resolved_at is null and hold is null;
create index tax_invoices_issued_idx on public.tax_invoices (issued_at);
create index tax_credit_notes_issued_idx on public.tax_credit_notes (issued_at);

-- ─── Schedules ──────────────────────────────────────────────────────────────
-- How long a document whose issuing failed waits before the job tries it again, by the tries it
-- has had: 1 minute, 5 minutes, 30 minutes, 2 hours, then every 6 hours until it is issued. Most
-- such failures need a fix first, so a try after a deploy comes within 6 hours.
create function private.tax_document_retry_delay(p_attempts int)
returns interval
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when p_attempts is null or p_attempts <= 1 then interval '1 minute'
    when p_attempts = 2 then interval '5 minutes'
    when p_attempts = 3 then interval '30 minutes'
    when p_attempts = 4 then interval '2 hours'
    else interval '6 hours'
  end;
$$;

-- When an email whose try failed is tried next: 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours
-- and 20 hours after its first try, the first of those still to come at p_at (a try that came late
-- doesn't bring the next one forward); null once none is left, and the email has failed. None is
-- 23 hours or more after the first try (Resend's key lasts 24).
create function private.tax_document_email_retry_at(p_first timestamptz, p_at timestamptz)
returns timestamptz
language sql
immutable
parallel safe
set search_path = ''
as $$
  select min(p_first + o.step)
  from unnest(array[
    interval '1 minute', interval '5 minutes', interval '30 minutes',
    interval '2 hours', interval '6 hours', interval '20 hours'
  ]) as o(step)
  where p_first + o.step > p_at;
$$;

-- ─── Recipients ─────────────────────────────────────────────────────────────
-- Who a restaurant's invoices and credit notes go to: the subscription reminders' rule
-- (public.subscription_reminders_due, 20261028100000_offers.sql), its active owners' login
-- addresses without the staff placeholders, and the restaurant's own email (Terms 6.7),
-- trimmed and lower-cased, each once; null when there is none. Whatever the restaurant's status,
-- as a tax document is owed to it either way: a suspended restaurant's owners still get them; a
-- closed account's owners are no longer active, so its documents go to the restaurant's email
-- until its personal data is removed (SA-97), and to no one after. Never kept: asked as each email
-- is sent.
create function private.tax_document_recipients(p_restaurant_id uuid)
returns text[]
language sql
stable
set search_path = ''
as $$
  select array_agg(distinct lower(btrim(e.email)) order by lower(btrim(e.email)))
  from public.restaurants r
  cross join lateral (
    select u.email
    from public.restaurant_members m
    join auth.users u on u.id = m.user_id
    where m.restaurant_id = r.id and m.role = 'owner' and m.is_active
      and split_part(u.email, '@', 2) not like r.slug || '.staff.%'
    union all
    select r.email
  ) as e
  where r.id = p_restaurant_id and nullif(btrim(e.email), '') is not null;
$$;

-- ─── Issuing again (the job's first step) ───────────────────────────────────
-- A payment's pending invoice tried again: issued (with the credit notes that waited for it), or
-- its pending row says why not, one try more. Logs nothing: the payment's trigger logged its first
-- failure (20261205100600_credit_note_fixes.sql), and the job logs one line a run.
create function private.retry_tax_invoice(p_payment_id uuid)
returns text
language plpgsql
volatile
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
    perform private.issue_tax_invoice(
      p_payment_id,
      (select p.recorded_by from public.subscription_payments p where p.id = p_payment_id)
    );
    return 'issued';
  exception when others then
    get stacked diagnostics v_sqlstate = returned_sqlstate, v_message = message_text,
      v_detail = pg_exception_detail, v_constraint = constraint_name, v_column = column_name;
  end;
  update public.tax_document_pending d
    set error = private.tax_document_error(
        v_sqlstate, v_message, v_detail, coalesce(nullif(v_constraint, ''), v_column)),
      attempts = d.attempts + 1,
      last_attempt_at = now()
    where d.payment_id = p_payment_id and d.kind = 'invoice' and d.resolved_at is null;
  return 'pending';
end;
$$;

-- The oldest document whose issuing failed and is due again (private.tax_document_retry_delay),
-- tried once more: an invoice through private.retry_tax_invoice, a credit note through
-- private.try_issue_credit_note, which holds one past its time limit (30 November after its
-- invoice's year) for the CA, never tried again, as it holds a refund with no invoice to credit.
-- Its payment is locked first, as every issuer locks it, then the row; either one another
-- transaction holds is skipped, never waited for, so two runs never try the same document and
-- no lock waits on another. Returns {kind, outcome: issued, pending, held or unmatched}, or null
-- when none is due. For the server only; p_at stands in for the clock in tests.
create function public.tax_document_pending_retry(p_at timestamptz default now())
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_candidate record;
  v_row public.tax_document_pending;
  v_outcome text;
begin
  for v_candidate in
    select d.id, d.payment_id
    from public.tax_document_pending d
    where d.resolved_at is null and d.hold is null
      and d.last_attempt_at + private.tax_document_retry_delay(d.attempts) <= p_at
    order by d.last_attempt_at, d.created_at, d.id
    limit 20
  loop
    perform 1 from public.subscription_payments p
    where p.id = v_candidate.payment_id
    for update skip locked;
    continue when not found;
    select * into v_row
    from public.tax_document_pending d
    where d.id = v_candidate.id and d.resolved_at is null and d.hold is null
      and d.last_attempt_at + private.tax_document_retry_delay(d.attempts) <= p_at
    for update skip locked;
    continue when not found;

    if v_row.kind = 'invoice' then
      v_outcome := private.retry_tax_invoice(v_row.payment_id);
    else
      v_outcome := private.try_issue_credit_note(v_row.refund_id);
    end if;
    return jsonb_build_object('kind', v_row.kind, 'outcome', v_outcome);
  end loop;
  return null;
end;
$$;

-- ─── Drawing (the job's second step) ────────────────────────────────────────
-- Documents with no unsigned PDF yet, oldest first, at most p_limit (1 to 100), leaving out
-- p_exclude (those the server couldn't draw lately). Every signing mode: for a document that isn't
-- signed, storing its PDF queues its email (public.store_unsigned_tax_document); one signed on the
-- PC is then in the batch drawn already. For the server only.
create function public.tax_documents_to_draw(p_limit int default 20, p_exclude uuid[] default '{}')
returns table (kind text, id uuid, number text)
language sql
stable
security definer
set search_path = ''
as $$
  select w.kind, w.id, w.number
  from (
    select 'invoice'::text as kind, i.id, i.number, i.issued_at
    from public.tax_invoices i
    where not exists (
      select 1 from public.tax_document_files f
      where f.invoice_id = i.id and f.variant = 'unsigned')
    union all
    select 'credit_note'::text, c.id, c.number, c.issued_at
    from public.tax_credit_notes c
    where not exists (
      select 1 from public.tax_document_files f
      where f.credit_note_id = c.id and f.variant = 'unsigned')
  ) as w
  where w.id <> all (coalesce(p_exclude, '{}'::uuid[]))
  order by w.issued_at, w.number
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

-- ─── Sending (the job's third step) ─────────────────────────────────────────
-- One email to send, taken for its try. First, every email still due 23 hours after its first try
-- is failed: the job no longer sends it (Resend's key lasts 24 hours), and the team sends it again
-- under a new key. Then the oldest email due, skipping one another run holds, is taken for 5
-- minutes (a run that stops meanwhile leaves it to the next after that), one try more; it comes
-- with who it goes to (private.tax_document_recipients), where replies go (the support address in
-- Platform settings), and the PDF the restaurant receives (signed, or unsigned for a document that
-- isn't signed), base64. An email with no one to send it to is marked no_recipient and the next
-- one taken. Returns {failed, no_recipient, email} (email null when none is due). An idle call
-- takes no lock. For the server only; p_at stands in for the clock in tests.
create function public.tax_document_email_claim(p_at timestamptz default now())
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_failed int := 0;
  v_no_recipient int := 0;
  v_row public.tax_document_emails;
  v_kind text;
  v_document_id uuid;
  v_number text;
  v_signing text;
  v_recipients text[];
  v_file public.tax_document_files;
begin
  if not exists (
    select 1 from public.tax_document_emails e
    where e.status = 'pending' and e.next_attempt_at <= p_at
  ) then
    return jsonb_build_object('failed', 0, 'no_recipient', 0, 'email', null);
  end if;

  update public.tax_document_emails e
    set status = 'failed', next_attempt_at = null,
      last_error = coalesce(e.last_error, 'Not sent within 23 hours of its first try')
    where e.id in (
      select x.id from public.tax_document_emails x
      where x.status = 'pending' and x.next_attempt_at <= p_at
        and x.first_attempt_at <= p_at - interval '23 hours'
      for update skip locked
    );
  get diagnostics v_failed = row_count;

  -- Each turn takes one email off the due list; a few dozen at most before one is returned.
  for v_turn in 1..50 loop
    select * into v_row
    from public.tax_document_emails e
    where e.status = 'pending' and e.next_attempt_at <= p_at
    order by e.next_attempt_at, e.created_at, e.id
    limit 1
    for update skip locked;
    exit when not found;

    if v_row.invoice_id is not null then
      select 'invoice', i.id, i.number, i.signing_mode
        into v_kind, v_document_id, v_number, v_signing
      from public.tax_invoices i where i.id = v_row.invoice_id;
    else
      select 'credit_note', c.id, c.number, c.signing_mode
        into v_kind, v_document_id, v_number, v_signing
      from public.tax_credit_notes c where c.id = v_row.credit_note_id;
    end if;

    v_recipients := private.tax_document_recipients(v_row.restaurant_id);
    if v_recipients is null then
      update public.tax_document_emails e
        set status = 'no_recipient', next_attempt_at = null, last_error = null
        where e.id = v_row.id;
      v_no_recipient := v_no_recipient + 1;
      continue;
    end if;

    select * into v_file
    from public.tax_document_files f
    where f.variant = private.tax_document_deliverable(v_signing)
      and (f.invoice_id = v_document_id or f.credit_note_id = v_document_id);
    if not found then
      -- Never so: an email is queued with the copy it sends, and files are never deleted.
      update public.tax_document_emails e
        set status = 'failed', next_attempt_at = null, last_error = 'The PDF to attach is missing'
        where e.id = v_row.id;
      v_failed := v_failed + 1;
      continue;
    end if;

    update public.tax_document_emails e
      set attempts = e.attempts + 1,
        first_attempt_at = coalesce(e.first_attempt_at, p_at),
        next_attempt_at = p_at + interval '5 minutes'
      where e.id = v_row.id
      returning * into v_row;
    return jsonb_build_object(
      'failed', v_failed,
      'no_recipient', v_no_recipient,
      'email', jsonb_build_object(
        'id', v_row.id,
        'kind', v_kind,
        'document_id', v_document_id,
        'number', v_number,
        'generation', v_row.generation,
        'attempt', v_row.attempts,
        'first_attempt_at', v_row.first_attempt_at,
        'recipients', to_jsonb(v_recipients),
        'reply_to', (select s.support_email from public.platform_settings s where s.id = 1),
        'sha256', v_file.sha256,
        'pdf', translate(encode(v_file.bytes, 'base64'), E'\n', '')
      )
    );
  end loop;
  return jsonb_build_object('failed', v_failed, 'no_recipient', v_no_recipient, 'email', null);
end;
$$;

-- How the try the claim gave (p_attempt of p_generation) went:
-- - 'sent': Resend took it (p_provider_id its id), or already had an email for the key (none);
-- - 'refused': Resend won't take it (400, 422: an address, say): set aside for the team;
-- - 'retry': anything else (no answer, 429, 5xx): tried again on the schedule
--   (private.tax_document_email_retry_at), or failed when none of it is left;
-- - 'expired': not sent, 23 hours having passed since its first try by the server's clock: failed.
-- The error is kept through private.scrub_email_error: no addresses, at most 300 characters. A try
-- the email has moved on from (taken again once its 5 minutes ran out, sent, or queued again)
-- changes nothing, except that a sent one is sent. Returns the email's status after, or 'stale'.
-- For the server only; p_at stands in for the clock in tests.
create function public.tax_document_email_outcome(
  p_email_id uuid,
  p_generation int,
  p_attempt int,
  p_outcome text,
  p_provider_id text default null,
  p_error text default null,
  p_at timestamptz default now()
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row public.tax_document_emails;
  v_next timestamptz;
  v_error text := private.scrub_email_error(p_error);
begin
  if p_outcome is null or p_outcome not in ('sent', 'refused', 'retry', 'expired') then
    perform private.fail('INVALID_INPUT', 'outcome');
  end if;
  select * into v_row from public.tax_document_emails e where e.id = p_email_id for update;
  if not found then
    perform private.fail('NOT_FOUND', 'email');
  end if;
  if v_row.status <> 'pending' or v_row.generation is distinct from p_generation
     or (p_outcome <> 'sent' and v_row.attempts is distinct from p_attempt) then
    return 'stale';
  end if;

  if p_outcome = 'sent' then
    update public.tax_document_emails e
      set status = 'sent', sent_at = p_at, next_attempt_at = null, last_error = null,
        provider_id = case
          when char_length(p_provider_id) between 1 and 200 and private.printable_line(p_provider_id)
            then p_provider_id
        end
      where e.id = p_email_id;
    return 'sent';
  end if;
  if p_outcome = 'refused' then
    update public.tax_document_emails e
      set status = 'refused', next_attempt_at = null, last_error = v_error
      where e.id = p_email_id;
    return 'refused';
  end if;

  if p_outcome = 'retry' then
    v_next := private.tax_document_email_retry_at(coalesce(v_row.first_attempt_at, p_at), p_at);
  end if;
  if v_next is null then
    update public.tax_document_emails e
      set status = 'failed', next_attempt_at = null,
        last_error = coalesce(v_error, case when p_outcome = 'expired'
          then 'Not sent within 23 hours of its first try' end)
      where e.id = p_email_id;
    return 'failed';
  end if;
  update public.tax_document_emails e
    set next_attempt_at = v_next, last_error = v_error
    where e.id = p_email_id;
  return 'pending';
end;
$$;

-- ─── Sending again (the team) ───────────────────────────────────────────────
-- "Send again" (money.record) for an invoice's or credit note's email that was refused, failed,
-- found no one to send to, or was sent (a restaurant or its accountant asking for it again): it is
-- queued once more under a new key (generation + 1, so Resend really sends it), due now, with no
-- tries yet, so its 23 hours start with its next try. Refused while it is on its way
-- (EMAIL_PENDING), before it is queued (EMAIL_NOT_QUEUED: the copy the restaurant receives isn't
-- stored yet, as while it is being signed), and when there is no one to send it to
-- (NO_EMAIL_RECIPIENT); each with the number as DETAIL. Audited on the document.
create function public.platform_send_tax_document_again(p_document_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_kind text;
  v_number text;
  v_restaurant_id uuid;
  v_row public.tax_document_emails;
begin
  select 'invoice', i.number, i.restaurant_id into v_kind, v_number, v_restaurant_id
  from public.tax_invoices i where i.id = p_document_id;
  if v_kind is null then
    select 'credit_note', c.number, c.restaurant_id into v_kind, v_number, v_restaurant_id
    from public.tax_credit_notes c where c.id = p_document_id;
  end if;
  if v_kind is null then
    perform private.fail('NOT_FOUND', 'document');
  end if;

  select * into v_row
  from public.tax_document_emails e
  where e.invoice_id = p_document_id or e.credit_note_id = p_document_id
  for update;
  if not found then
    perform private.fail('EMAIL_NOT_QUEUED', v_number);
  end if;
  if v_row.status = 'pending' then
    perform private.fail('EMAIL_PENDING', v_number);
  end if;
  if private.tax_document_recipients(v_restaurant_id) is null then
    perform private.fail('NO_EMAIL_RECIPIENT', v_number);
  end if;

  update public.tax_document_emails e
    set status = 'pending', generation = e.generation + 1, attempts = 0, first_attempt_at = null,
      next_attempt_at = now(), last_error = null, provider_id = null, sent_at = null
    where e.id = v_row.id;

  perform private.audit_platform(
    v_admin, v_restaurant_id, 'tax_document.email_sent_again',
    case v_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_document_id,
    jsonb_build_object('status', v_row.status, 'generation', v_row.generation,
      'attempts', v_row.attempts, 'sent_at', v_row.sent_at),
    jsonb_build_object('kind', v_kind, 'number', v_number, 'status', 'pending',
      'generation', v_row.generation + 1)
  );
  return jsonb_build_object('kind', v_kind, 'id', p_document_id, 'number', v_number,
    'generation', v_row.generation + 1);
end;
$$;

-- ─── The minute job ─────────────────────────────────────────────────────────
-- Work for 'tax_documents': a document due to be issued again, a document of the last 7 days with
-- no PDF yet (one older is a drawing that keeps failing, which Health shows and every run tries;
-- left out here, it doesn't start a run every minute for good), or an email due. Of nearly empty
-- partial indexes and a week of documents; writes nothing.
create function private.tax_documents_waiting()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
      select 1 from public.tax_document_pending d
      where d.resolved_at is null and d.hold is null
        and d.last_attempt_at + private.tax_document_retry_delay(d.attempts) <= now())
    or exists (
      select 1 from public.tax_invoices i
      where i.issued_at > now() - interval '7 days'
        and not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned'))
    or exists (
      select 1 from public.tax_credit_notes c
      where c.issued_at > now() - interval '7 days'
        and not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned'))
    or exists (
      select 1 from public.tax_document_emails e
      where e.status = 'pending' and e.next_attempt_at <= now());
$$;

-- public.jobs_waiting (20261108100300_jobs_waiting.sql) with the new kind. The rest is unchanged.
create or replace function public.jobs_waiting()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'data_exports', private.export_jobs_waiting(),
    'hindi_names', private.hindi_names_waiting(),
    'announcement_emails', private.announcement_emails_waiting(),
    'tax_documents', private.tax_documents_waiting()
  );
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205101000_tax_document_signing.sql): 'emails_failing' counts
-- the emails that need the team (refused, failed, or with no one to send to) and
-- 'oldest_email_failing_at' says since when the oldest was queued. The rest is unchanged.
create or replace function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
  with signing as (
    select i.signing_mode, i.issued_at
    from public.tax_invoices i
    where i.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'signed')
    union all
    select c.signing_mode, c.issued_at
    from public.tax_credit_notes c
    where c.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f
        where f.credit_note_id = c.id and f.variant = 'signed')
  )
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
    'to_sign', (select count(*) from signing s where s.signing_mode = 'pc_batch'),
    'oldest_to_sign_at', (select min(s.issued_at) from signing s where s.signing_mode = 'pc_batch'),
    'signing_overdue', coalesce((
      select min(s.issued_at) < now() - interval '2 days'
      from signing s where s.signing_mode = 'pc_batch'), false),
    'remote_to_sign', (select count(*) from signing s where s.signing_mode = 'remote'),
    'emails_failing', (
      select count(*) from public.tax_document_emails e
      where e.status in ('refused', 'failed', 'no_recipient')),
    'oldest_email_failing_at', (
      select min(e.created_at) from public.tax_document_emails e
      where e.status in ('refused', 'failed', 'no_recipient')),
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
-- The job's functions are the server's (the service role) only; "Send again" is the team's, the
-- permission checked inside.
revoke execute on function private.tax_document_retry_delay(int) from public, anon, authenticated;
revoke execute on function private.tax_document_email_retry_at(timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.tax_document_recipients(uuid) from public, anon, authenticated;
revoke execute on function private.retry_tax_invoice(uuid) from public, anon, authenticated;
revoke execute on function private.tax_documents_waiting() from public, anon, authenticated;
revoke execute on function public.tax_document_pending_retry(timestamptz)
  from public, anon, authenticated;
grant execute on function public.tax_document_pending_retry(timestamptz) to service_role;
revoke execute on function public.tax_documents_to_draw(int, uuid[])
  from public, anon, authenticated;
grant execute on function public.tax_documents_to_draw(int, uuid[]) to service_role;
revoke execute on function public.tax_document_email_claim(timestamptz)
  from public, anon, authenticated;
grant execute on function public.tax_document_email_claim(timestamptz) to service_role;
revoke execute on function public.tax_document_email_outcome(uuid, int, int, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.tax_document_email_outcome(uuid, int, int, text, text, text, timestamptz)
  to service_role;
revoke execute on function public.platform_send_tax_document_again(uuid) from public, anon;
grant execute on function public.platform_send_tax_document_again(uuid) to authenticated;
