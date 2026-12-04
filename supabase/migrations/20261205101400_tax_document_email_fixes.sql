-- GST tax invoices, review fixes to the email job (docs/DECISIONS.md SA-109; the plan's issue 19).
-- Each function is redefined from 20261205101200_tax_document_email_job.sql, changing only this:
-- - Recipients are only what is an address (the server's own check, zod's z.email(), checks them
--   again), so one malformed restaurant address doesn't have Resend refuse the email for its owners.
-- - The claim never takes an email 23 hours or more after its first try, even one its first sweep
--   skipped while another transaction held it; an email failed for time says so, keeping its last
--   error after that.
-- - A try may end 'no_recipient' (the server found no address to send to), and a late 'sent' of
--   the email's generation is kept even when the email was failed meanwhile: Resend sent it, so
--   "Send again" needn't send a second copy by mistake.
-- - "Send again" brings forward an email whose next try is more than 5 minutes away (after Resend
--   failed, hours away), under its generation and key; one due or being tried is still refused.
-- - Health's oldest failing email is the one failing longest: updated_at, when it began failing
--   (nothing updates a failing email until it is queued again).
-- The outbox is new in this branch, so empty on production.

-- ─── Why an email failed for time ───────────────────────────────────────────
-- 'Not sent within 23 hours of its first try', then the last error kept, scrubbed and cut to 300
-- characters as every outbox error is (private.scrub_email_error).
create function private.tax_document_email_timed_out(p_last_error text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select private.scrub_email_error(
    'Not sent within 23 hours of its first try' || coalesce('. Last error: ' || p_last_error, ''));
$$;

-- ─── Recipients ─────────────────────────────────────────────────────────────
-- As before (the subscription reminders' rule, whatever the restaurant's status), each address
-- trimmed and lower-cased, and now only one that is an address by zod's z.email() pattern, which
-- the server checks again before sending: a malformed restaurant email (its column checks only for
-- an @ and a dot) is left out, and the owners still get theirs. Null when no address is left.
create or replace function private.tax_document_recipients(p_restaurant_id uuid)
returns text[]
language sql
stable
set search_path = ''
as $$
  select array_agg(distinct a.address order by a.address)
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
  cross join lateral (select lower(btrim(e.email)) as address) as a
  where r.id = p_restaurant_id
    and a.address ~ '^([a-z0-9_''+-]+\.)*[a-z0-9_''+-]*[a-z0-9_+-]@([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$';
$$;

-- ─── Sending ────────────────────────────────────────────────────────────────
-- As before; its sweep's error now says the email ran out of time, keeping its last error after
-- that, and its turns never take an email 23 hours or more after its first try: one the sweep
-- skipped (another transaction held it) and let go before a turn waits for the next call's sweep.
create or replace function public.tax_document_email_claim(p_at timestamptz default now())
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
      last_error = private.tax_document_email_timed_out(e.last_error)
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
      and (e.first_attempt_at is null or e.first_attempt_at > p_at - interval '23 hours')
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

-- How the try the claim gave (p_attempt of p_generation) went, as before, and also:
-- - 'no_recipient': the server found no address to send it to (none passed its check): set aside
--   for the team, as the claim does when there is no one;
-- - a 'sent' of the email's generation is kept whatever happened to the email since (taken again,
--   or failed for time while this try ran on), unless it is sent already; any other word of a try
--   the email has moved on from changes nothing ('stale');
-- - an email failed for time (out of tries, or 'expired') says so, keeping its last error.
create or replace function public.tax_document_email_outcome(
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
  if p_outcome is null
     or p_outcome not in ('sent', 'refused', 'retry', 'expired', 'no_recipient') then
    perform private.fail('INVALID_INPUT', 'outcome');
  end if;
  select * into v_row from public.tax_document_emails e where e.id = p_email_id for update;
  if not found then
    perform private.fail('NOT_FOUND', 'email');
  end if;
  if v_row.generation is distinct from p_generation or v_row.status = 'sent'
     or (p_outcome <> 'sent'
       and (v_row.status <> 'pending' or v_row.attempts is distinct from p_attempt)) then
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
  if p_outcome = 'no_recipient' then
    update public.tax_document_emails e
      set status = 'no_recipient', next_attempt_at = null, last_error = null
      where e.id = p_email_id;
    return 'no_recipient';
  end if;

  if p_outcome = 'retry' then
    v_next := private.tax_document_email_retry_at(coalesce(v_row.first_attempt_at, p_at), p_at);
  end if;
  if v_next is null then
    update public.tax_document_emails e
      set status = 'failed', next_attempt_at = null,
        last_error = private.tax_document_email_timed_out(coalesce(v_error, v_row.last_error))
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
-- As before, and an email still on its way is no longer always refused: one due, or taken for a
-- try (its next try within 5 minutes), is (EMAIL_PENDING); one waiting longer, as after Resend
-- failed (its next try hours away), is brought forward to now under its generation and key, with
-- no try more and its 23 hours still counted from its first try (its schedule's last try is at 20
-- hours, so now is well inside them). Audited as the same action, the generation unchanged.
create or replace function public.platform_send_tax_document_again(p_document_id uuid)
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
  if v_row.status = 'pending' and v_row.next_attempt_at <= now() + interval '5 minutes' then
    perform private.fail('EMAIL_PENDING', v_number);
  end if;
  if private.tax_document_recipients(v_restaurant_id) is null then
    perform private.fail('NO_EMAIL_RECIPIENT', v_number);
  end if;

  if v_row.status = 'pending' then
    update public.tax_document_emails e
      set next_attempt_at = now()
      where e.id = v_row.id;
    perform private.audit_platform(
      v_admin, v_restaurant_id, 'tax_document.email_sent_again',
      case v_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_document_id,
      jsonb_build_object('status', v_row.status, 'generation', v_row.generation,
        'attempts', v_row.attempts, 'sent_at', v_row.sent_at,
        'next_attempt_at', v_row.next_attempt_at),
      jsonb_build_object('kind', v_kind, 'number', v_number, 'status', 'pending',
        'generation', v_row.generation, 'next_attempt_at', now())
    );
    return jsonb_build_object('kind', v_kind, 'id', p_document_id, 'number', v_number,
      'generation', v_row.generation);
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

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205101200): 'oldest_email_failing_at' is now when the email
-- failing longest began failing (its updated_at), not when it was queued. The rest is unchanged.
drop index public.tax_document_emails_failing_idx;
create index tax_document_emails_failing_idx on public.tax_document_emails (updated_at)
  where status in ('refused', 'failed', 'no_recipient');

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
      select min(e.updated_at) from public.tax_document_emails e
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
-- The redefined functions keep their grants (create or replace); the new helper is the database's.
revoke execute on function private.tax_document_email_timed_out(text) from public, anon, authenticated;
