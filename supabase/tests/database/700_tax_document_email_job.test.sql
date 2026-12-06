-- The tax documents job and the invoice emails (docs/DECISIONS.md SA-109; the plan's issue 19):
-- issuing again what failed, on its schedule, a credit note held past its time limit never tried;
-- the documents still to draw; taking an email for its try (who it goes to, the reply address, the
-- PDF the restaurant receives, the lease); how each try went, the schedule after the first try and
-- the 23 hours, refused, failed, no one to send to, a late word that it was sent; "Send again", an
-- email brought forward, and their audit rows; email_log's kinds; the minute job's test; Health;
-- grants. Another connection holding a row is 701's.
-- p_at stands in for the clock, always counted from now() (this transaction's start). Numbers are
-- never compared: other tests and e2e runs share the series. Restaurants here are named sa700-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa700-admin@example.test') as admin \gset
select tests.create_platform_admin('sa700-finance@example.test') as finance \gset
select tests.create_platform_admin('sa700-sales@example.test') as sales \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';

-- Its emails go to the active owner and the restaurant's own address; not to an owner no longer
-- active, a manager, or an owner login with a staff placeholder address.
select tests.create_restaurant('sa700-a') as rest \gset
select tests.add_member(:'rest', 'owner', 'sa700owner') as owner \gset
select tests.add_member(:'rest', 'owner', 'sa700former') as former \gset
update public.restaurant_members set is_active = false where user_id = :'former';
select tests.add_member(:'rest', 'manager', 'sa700mgr') as manager \gset
select tests.create_user('sa700staff@sa700-a.staff.menumesh.test') as staff_owner \gset
insert into public.restaurant_members (restaurant_id, user_id, role, display_name, username)
values (:'rest', :'staff_owner', 'owner', 'Sa700 Staff', 'sa700staff');
update public.restaurants set email = ' Accounts@Example.TEST ' where id = :'rest';
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode)
values (:'rest', 'Sa700 Kitchen Private Limited', '1 MG Road', 'Indore', '23', '452001');
-- No owner and no email: no one to send to.
select tests.create_restaurant('sa700-c') as lone \gset

-- Tax invoices began before every day used here; documents aren't signed (local and e2e only),
-- so the unsigned PDF is the one each restaurant receives, unless a section says otherwise.
update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing_none_allowed = true,
  invoice_signing = 'none', support_email = 'support@menumesh.in'
where id = 1;

create function pg_temp.pdf(p_body text) returns bytea language sql as $$
  select convert_to('%PDF-1.7' || chr(10) || p_body || chr(10) || '%%EOF' || chr(10), 'UTF8');
$$;
-- A payment recorded by hand (its trigger issues the invoice); returns its id.
create function pg_temp.pay(p_restaurant uuid) returns uuid language sql as $$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', 106082, now())
  returning id;
$$;
create function pg_temp.invoice(p_payment uuid) returns uuid language sql as $$
  select id from public.tax_invoices where payment_id = p_payment and replaces_invoice_id is null;
$$;
create function pg_temp.email(p_document uuid) returns public.tax_document_emails language sql as $$
  select * from public.tax_document_emails where invoice_id = p_document or credit_note_id = p_document;
$$;
-- Stores a document's unsigned PDF (which queues its email when that PDF is the one it receives).
create function pg_temp.draw(p_kind text, p_id uuid) returns jsonb language sql as $$
  select public.store_unsigned_tax_document(p_kind, p_id,
    encode(pg_temp.pdf('Sa700 ' || p_id), 'base64'));
$$;
create function pg_temp.claim(p_after interval default '0'::interval) returns jsonb
language sql as $$
  select public.tax_document_email_claim(now() + p_after);
$$;
-- How the try a claim gave went, p_after past now().
create function pg_temp.outcome(
  p_claim jsonb, p_outcome text, p_after interval, p_error text default null,
  p_provider text default null
) returns text language sql as $$
  select public.tax_document_email_outcome((p_claim #>> '{email,id}')::uuid,
    (p_claim #>> '{email,generation}')::int, (p_claim #>> '{email,attempt}')::int, p_outcome,
    p_provider, p_error, now() + p_after);
$$;
grant execute on function pg_temp.claim(interval) to service_role;

-- This database's other work, set aside until the rollback: documents that wait to be issued again
-- or to be emailed, and documents with no PDF (a stand-in is stored for each).
update public.tax_document_pending set last_attempt_at = 'infinity'
where resolved_at is null and hold is null;
update public.tax_document_emails set next_attempt_at = 'infinity' where status = 'pending';
insert into public.tax_document_files (invoice_id, variant, bytes)
select i.id, 'unsigned', pg_temp.pdf('set aside') from public.tax_invoices i
where not exists (
  select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'unsigned');
insert into public.tax_document_files (credit_note_id, variant, bytes)
select c.id, 'unsigned', pg_temp.pdf('set aside') from public.tax_credit_notes c
where not exists (
  select 1 from public.tax_document_files f where f.credit_note_id = c.id and f.variant = 'unsigned');

-- The rows this transaction has written, read just before and just after a call (693's way).
create function pg_temp.writes()
returns numeric
language sql as $$
  select coalesce(sum(t.n_tup_ins + t.n_tup_upd + t.n_tup_del), 0)
  from pg_stat_xact_user_tables t
  where t.schemaname !~ '^pg_temp';
$$;

select is(private.tax_documents_waiting(), false, 'with all that set aside, nothing waits');

-- ─── 1. Grants and the email log ────────────────────────────────────────────
select is(
  array[
    has_function_privilege('service_role', 'public.tax_document_pending_retry(timestamptz)', 'execute'),
    has_function_privilege('service_role', 'public.tax_documents_to_draw(integer, uuid[])', 'execute'),
    has_function_privilege('service_role', 'public.tax_document_email_claim(timestamptz)', 'execute'),
    has_function_privilege('service_role',
      'public.tax_document_email_outcome(uuid, integer, integer, text, text, text, timestamptz)', 'execute'),
    has_function_privilege('authenticated', 'public.tax_document_pending_retry(timestamptz)', 'execute'),
    has_function_privilege('authenticated', 'public.tax_documents_to_draw(integer, uuid[])', 'execute'),
    has_function_privilege('authenticated', 'public.tax_document_email_claim(timestamptz)', 'execute'),
    has_function_privilege('authenticated',
      'public.tax_document_email_outcome(uuid, integer, integer, text, text, text, timestamptz)', 'execute'),
    has_function_privilege('anon', 'public.tax_document_email_claim(timestamptz)', 'execute'),
    has_function_privilege('authenticated', 'public.platform_send_tax_document_again(uuid)', 'execute'),
    has_function_privilege('anon', 'public.platform_send_tax_document_again(uuid)', 'execute'),
    has_function_privilege('authenticated', 'private.tax_document_recipients(uuid)', 'execute'),
    has_function_privilege('authenticated', 'private.retry_tax_invoice(uuid)', 'execute'),
    has_function_privilege('authenticated', 'private.tax_documents_waiting()', 'execute'),
    has_function_privilege('authenticated', 'private.tax_document_retry_delay(integer)', 'execute'),
    has_function_privilege('authenticated',
      'private.tax_document_email_retry_at(timestamp with time zone, timestamp with time zone)', 'execute'),
    has_function_privilege('authenticated', 'private.tax_document_email_timed_out(text)', 'execute')
  ],
  array[true, true, true, true, false, false, false, false, false, true, false, false, false, false,
    false, false, false],
  'the job''s functions are the server''s alone; "Send again" is for signed-in users, checked inside'
);
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok('select public.tax_document_email_claim()', '42501', null,
  'an Admin can''t take an email');
select throws_ok('select public.tax_document_pending_retry()', '42501', null,
  'nor try a document again');
select tests.authenticate_as(:'owner');
select throws_ok('select public.tax_documents_to_draw()', '42501', null,
  'an owner can''t list the documents to draw');
select tests.as_anon();
select throws_ok(
  format($$select public.tax_document_email_outcome(%L, 1, 1, 'sent')$$, gen_random_uuid()),
  '42501', null, 'nor can anyone signed out record a try');
select tests.clear_auth();

select lives_ok(
  $$insert into public.email_log (kind, recipient_hashes, status)
    values ('tax_invoice', array[repeat('a', 64)], 'sent'),
      ('credit_note', array[repeat('b', 64)], 'duplicate')$$,
  'the email log takes the documents'' kinds, from their keys'' first part'
);
select throws_ok(
  $$insert into public.email_log (kind, recipient_hashes, status)
    values ('Tax invoice', array[repeat('c', 64)], 'sent')$$,
  '23514', null, 'and still only lower-case letters, hyphens and underscores'
);

-- ─── 2. Issuing again ───────────────────────────────────────────────────────
-- An invoice that can't be issued (a check added for the test refuses it): its pending row waits
-- a minute, 5, 30, 2 hours, then 6 hours between tries, each try counted, until it is issued.
alter table public.tax_invoices add constraint sa700_refused check (false) not valid;
select pg_temp.pay(:'rest') as stuck_pay \gset
select id as stuck_row from public.tax_document_pending
where payment_id = :'stuck_pay' and kind = 'invoice' \gset
select is(
  (select row(attempts, last_attempt_at = now(), error)::text from public.tax_document_pending
   where id = :'stuck_row'),
  row(1, true, 'SQLSTATE 23514 (sa700_refused)')::text,
  'the payment is recorded and its invoice waits, tried once'
);
select is(private.tax_documents_waiting(), false, 'not due yet');
select is(public.tax_document_pending_retry(now() + interval '59 seconds'), null,
  'tried again a minute after its first try, not before');
select is(public.tax_document_pending_retry(now() + interval '1 minute'),
  '{"kind": "invoice", "outcome": "pending"}'::jsonb, 'then tried again, and refused again');
select is(
  (select row(attempts, error, resolved_at)::text from public.tax_document_pending
   where id = :'stuck_row'),
  row(2, 'SQLSTATE 23514 (sa700_refused)', null::timestamptz)::text,
  'its row counts the try and keeps why'
);
select is(
  array[
    public.tax_document_pending_retry(now() + interval '4 minutes 59 seconds') is null,
    public.tax_document_pending_retry(now() + interval '5 minutes') ->> 'outcome' = 'pending',
    public.tax_document_pending_retry(now() + interval '29 minutes') is null,
    public.tax_document_pending_retry(now() + interval '30 minutes') ->> 'outcome' = 'pending',
    public.tax_document_pending_retry(now() + interval '119 minutes') is null,
    public.tax_document_pending_retry(now() + interval '2 hours') ->> 'outcome' = 'pending',
    public.tax_document_pending_retry(now() + interval '359 minutes') is null,
    public.tax_document_pending_retry(now() + interval '6 hours') ->> 'outcome' = 'pending',
    public.tax_document_pending_retry(now() + interval '359 minutes') is null,
    public.tax_document_pending_retry(now() + interval '6 hours') ->> 'outcome' = 'pending'
  ],
  array[true, true, true, true, true, true, true, true, true, true],
  'then 5 minutes, 30 minutes, 2 hours, and every 6 hours after the last try'
);
select is((select attempts from public.tax_document_pending where id = :'stuck_row'), 7,
  'seven tries so far');
select is(private.tax_document_retry_delay(12), interval '6 hours', 'and every 6 hours on');

-- A refund recorded while the invoice waits: its credit note waits for the invoice.
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'stuck_pay', 30000, now(), 'upi', 'Sa700 refund', gen_random_uuid())
returning id as stuck_refund \gset
select id as stuck_cn_row from public.tax_document_pending
where refund_id = :'stuck_refund' and kind = 'credit_note' \gset
update public.tax_document_pending set last_attempt_at = now() - interval '1 hour'
where id = :'stuck_cn_row';
select is(public.tax_document_pending_retry(now() + interval '1 minute'),
  '{"kind": "credit_note", "outcome": "pending"}'::jsonb,
  'the credit note, due first, is tried: its invoice is still pending');
select is(
  (select row(attempts, error, hold)::text from public.tax_document_pending where id = :'stuck_cn_row'),
  row(2, 'INVOICE_PENDING', null::text)::text,
  'and waits on, a try more'
);

-- Once the invoice can be issued, a try issues it, and the credit note that waited for it.
alter table public.tax_invoices drop constraint sa700_refused;
update public.tax_document_pending set last_attempt_at = now() - interval '2 hours'
where id = :'stuck_row';
select is(public.tax_document_pending_retry(now() + interval '1 day'),
  '{"kind": "invoice", "outcome": "issued"}'::jsonb, 'once it can be, the invoice is issued');
select is(
  (select array_agg(row(d.kind, d.resolved_at is not null,
     coalesce(d.invoice_id = pg_temp.invoice(:'stuck_pay'),
       d.credit_note_id = (select c.id from public.tax_credit_notes c where c.refund_id = :'stuck_refund')))::text
     order by d.kind desc)
   from public.tax_document_pending d where d.id in (:'stuck_row', :'stuck_cn_row')),
  array[row('invoice', true, true)::text, row('credit_note', true, true)::text],
  'with the credit note that waited for it, both rows resolved'
);
select is(public.tax_document_pending_retry(now() + interval '10 days'), null,
  'and nothing is left to try');

-- A credit note past its time limit is held for the CA, and never tried again.
select pg_temp.pay(:'rest') as late_pay \gset
alter table public.subscription_refunds disable trigger issue_credit_note;
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'late_pay', 1000, now(), 'cash', 'Sa700 late refund', gen_random_uuid())
returning id as late_refund \gset
alter table public.subscription_refunds enable trigger issue_credit_note;
select is(private.try_issue_credit_note(:'late_refund', now() + interval '3 years'), 'held',
  'a refund credited after 30 November of the next year is held');
select is(public.tax_document_pending_retry(now() + interval '10 years'), null,
  'and the job never tries it');
select is(
  (select row(attempts, hold, resolved_at)::text from public.tax_document_pending
   where refund_id = :'late_refund'),
  row(1, 'time_limit', null::timestamptz)::text,
  'it stays pending, for the CA'
);

-- ─── 3. The documents to draw ───────────────────────────────────────────────
select pg_temp.invoice(:'stuck_pay') as inv_a \gset
select id as cn_a from public.tax_credit_notes where refund_id = :'stuck_refund' \gset
select pg_temp.invoice(:'late_pay') as inv_b \gset
select is(
  array(select row(d.kind, d.id)::text from public.tax_documents_to_draw(100) as d),
  array(
    select row(w.kind, w.id)::text
    from (
      select 'invoice' as kind, i.id, i.issued_at, i.number from public.tax_invoices i
      where i.id in (:'inv_a', :'inv_b')
      union all
      select 'credit_note', c.id, c.issued_at, c.number from public.tax_credit_notes c
      where c.id = :'cn_a'
    ) as w
    order by w.issued_at, w.number
  ),
  'the documents with no PDF yet, oldest first'
);
select is(
  array(select d.id from public.tax_documents_to_draw(1) as d),
  array(select d.id from public.tax_documents_to_draw(100) as d limit 1),
  'as many as asked'
);
select is(
  array(select d.id from public.tax_documents_to_draw(100, array[:'inv_a'::uuid, :'cn_a'::uuid]) as d),
  array[:'inv_b'::uuid],
  'leaving out those the server couldn''t draw lately'
);
select is(private.tax_documents_waiting(), true, 'the minute job finds them');
select is(pg_temp.draw('invoice', :'inv_a') -> 'email_queued', 'true'::jsonb,
  'storing an unsigned invoice''s PDF queues its email');
select is(pg_temp.draw('credit_note', :'cn_a') -> 'email_queued', 'true'::jsonb,
  'and a credit note''s');
select is(pg_temp.draw('invoice', :'inv_b') -> 'email_queued', 'true'::jsonb, 'and another');
select is(array(select d.id from public.tax_documents_to_draw(100) as d), '{}'::uuid[],
  'none is left to draw');

-- Two of the three emails wait for later; the first invoice's goes first.
update public.tax_document_emails set next_attempt_at = 'infinity'
where credit_note_id = :'cn_a' or invoice_id = :'inv_b';

-- ─── 4. Taking an email ─────────────────────────────────────────────────────
select is(private.tax_documents_waiting(), true, 'an email due is work for the minute job');
select pg_temp.writes() as writes \gset
select tests.as_service_role();
select is((public.jobs_waiting() ->> 'tax_documents')::boolean, true, 'jobs_waiting says so');
select tests.clear_auth();
select is(pg_temp.writes(), :writes::numeric, 'and asking writes nothing');

select tests.as_service_role();
select pg_temp.claim() as claim_1 \gset
select tests.clear_auth();
select is(:'claim_1'::jsonb - 'email', '{"failed": 0, "no_recipient": 0}'::jsonb,
  'the server takes an email');
select is(
  (:'claim_1'::jsonb -> 'email') - 'id' - 'pdf' - 'sha256',
  jsonb_build_object(
    'kind', 'invoice', 'document_id', :'inv_a',
    'number', (select number from public.tax_invoices where id = :'inv_a'),
    'generation', 1, 'attempt', 1, 'first_attempt_at', now(),
    'recipients', jsonb_build_array('accounts@example.test', 'sa700owner@sa700-a.test'),
    'reply_to', 'support@menumesh.in'
  ),
  'the invoice''s, its first try, to the active owner and the restaurant''s address, each '
    || 'trimmed and lower-cased, replies to support'
);
select is(
  (select row(f.sha256 = :'claim_1'::jsonb #>> '{email,sha256}',
     translate(encode(f.bytes, 'base64'), E'\n', '') = :'claim_1'::jsonb #>> '{email,pdf}',
     decode(:'claim_1'::jsonb #>> '{email,pdf}', 'base64') = f.bytes)::text
   from public.tax_document_files f where f.invoice_id = :'inv_a' and f.variant = 'unsigned'),
  row(true, true, true)::text,
  'with the PDF the restaurant receives, as base64 on one line, and its SHA-256'
);
-- An address that isn't one (the column checks only for an @ and a dot) would have Resend refuse
-- the email for everyone: it is left out, and the owner still gets it.
update public.restaurants set email = 'a,b<x>@example.test' where id in (:'rest', :'lone');
select is(private.tax_document_recipients(:'rest'), array['sa700owner@sa700-a.test'],
  'a restaurant address that isn''t one is left out, the owner''s kept');
select is(private.tax_document_recipients(:'lone'), null::text[],
  'and with no address left, there is no one to send to');
update public.restaurants set email = ' Accounts@Example.TEST ' where id = :'rest';
update public.restaurants set email = null where id = :'lone';
select is(
  (select row(e.status, e.attempts, e.first_attempt_at = now(),
     e.next_attempt_at = now() + interval '5 minutes', e.generation)::text
   from pg_temp.email(:'inv_a') as e),
  row('pending', 1, true, true, 1)::text,
  'taken for 5 minutes, its first try counted'
);
select is(pg_temp.claim() -> 'email', 'null'::jsonb, 'so no other run takes it meanwhile');
select is(private.tax_documents_waiting(), false, 'nor does the minute job see it waiting');
select is(pg_temp.claim('4 minutes 59 seconds') -> 'email', 'null'::jsonb,
  'until its 5 minutes are up');
select pg_temp.claim('5 minutes') as claim_2 \gset
select is(
  array[:'claim_2'::jsonb #>> '{email,id}', :'claim_2'::jsonb #>> '{email,attempt}',
    :'claim_2'::jsonb #>> '{email,first_attempt_at}'],
  array[:'claim_1'::jsonb #>> '{email,id}', '2', :'claim_1'::jsonb #>> '{email,first_attempt_at}'],
  'then, its run having stopped mid-try, it is tried again, its first try''s time kept'
);
select is(pg_temp.outcome(:'claim_1', 'retry', '5 minutes', 'Resend answered 503'), 'stale',
  'the first try''s word comes too late: nothing changes');

-- ─── 5. How each try went, and the schedule ─────────────────────────────────
select is(pg_temp.outcome(:'claim_2', 'retry', '5 minutes 2 seconds', 'Resend answered 503'),
  'pending', 'a try Resend couldn''t take is tried again');
select is(
  (select row(e.next_attempt_at - e.first_attempt_at, e.last_error)::text
   from pg_temp.email(:'inv_a') as e),
  row(interval '30 minutes', 'Resend answered 503')::text,
  'at the next time still to come: 30 minutes after the first try'
);

-- From the first try: 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 20 hours after it.
update public.tax_document_emails set next_attempt_at = 'infinity' where invoice_id = :'inv_a';
update public.tax_document_emails set next_attempt_at = now() where invoice_id = :'inv_b';
select pg_temp.claim() as b_1 \gset
select is(:'b_1'::jsonb #>> '{email,document_id}', :'inv_b', 'another email');
select is(pg_temp.outcome(:'b_1', 'retry', '1 second', 'Resend answered 429'), 'pending',
  'not taken for now (429)');
create temp table sa700_steps (attempt int, after interval, next_after interval);
do $$
declare
  v_step interval;
  v_claim jsonb;
  v_status text;
begin
  foreach v_step in array array[interval '1 minute', interval '5 minutes', interval '30 minutes',
    interval '2 hours', interval '6 hours', interval '20 hours']
  loop
    v_claim := public.tax_document_email_claim(now() + v_step);
    v_status := public.tax_document_email_outcome((v_claim #>> '{email,id}')::uuid,
      (v_claim #>> '{email,generation}')::int, (v_claim #>> '{email,attempt}')::int, 'retry', null,
      'Resend answered 500', now() + v_step + interval '1 second');
    insert into sa700_steps
    select (v_claim #>> '{email,attempt}')::int, v_step,
      case when v_status = 'pending' then e.next_attempt_at - e.first_attempt_at end
    from public.tax_document_emails e where e.id = (v_claim #>> '{email,id}')::uuid;
  end loop;
end;
$$;
select is(
  (select array_agg(row(attempt, after, next_after)::text order by attempt) from sa700_steps),
  array[
    row(2, interval '1 minute', interval '5 minutes')::text,
    row(3, interval '5 minutes', interval '30 minutes')::text,
    row(4, interval '30 minutes', interval '2 hours')::text,
    row(5, interval '2 hours', interval '6 hours')::text,
    row(6, interval '6 hours', interval '20 hours')::text,
    row(7, interval '20 hours', null::interval)::text
  ],
  'then 5 minutes, 30 minutes, 2 hours, 6 hours and 20 hours after the first try: seven tries'
);
select is(
  (select row(e.status, e.attempts, e.next_attempt_at, e.last_error, e.sent_at)::text
   from pg_temp.email(:'inv_b') as e),
  row('failed', 7, null::timestamptz,
    'Not sent within 23 hours of its first try. Last error: Resend answered 500',
    null::timestamptz)::text,
  'after the seventh it has failed, for the team: no try 23 hours or more after the first'
);
select is(
  array[
    private.tax_document_email_retry_at(now(), now()),
    private.tax_document_email_retry_at(now(), now() + interval '20 hours' - interval '1 second'),
    private.tax_document_email_retry_at(now(), now() + interval '20 hours')
  ],
  array[now() + interval '1 minute', now() + interval '20 hours', null],
  'the schedule: none at 20 hours on'
);

-- Taken 22 hours 59 minutes after its first try; its run stops mid-try, and once its 5 minutes
-- are up, 23 hours after the first try, it is failed instead of taken again.
update public.tax_document_emails set next_attempt_at = now() + interval '6 hours',
  last_error = 'Resend answered 502'
where invoice_id = :'inv_a';
select is(pg_temp.claim('22 hours 59 minutes') #>> '{email,attempt}', '3',
  'taken 22 hours 59 minutes after its first try');
select is(pg_temp.claim('23 hours 3 minutes') -> 'email', 'null'::jsonb, 'held for its try');
select is(pg_temp.claim('23 hours 5 minutes'), '{"failed": 1, "no_recipient": 0, "email": null}'::jsonb,
  'then failed, not taken: 23 hours have passed since its first try');
select is(
  (select row(e.status, e.next_attempt_at, e.last_error)::text from pg_temp.email(:'inv_a') as e),
  row('failed', null::timestamptz,
    'Not sent within 23 hours of its first try. Last error: Resend answered 502')::text,
  'saying so, and keeping its last error'
);

-- One the sweep skipped (another transaction held it then) and let go before a turn: no turn takes
-- it 23 hours or more after its first try either, and the next call's sweep fails it. A trigger
-- stands in for the other transaction, keeping the sweep from changing that one row.
select pg_temp.pay(:'rest') as held_pay \gset
select pg_temp.invoice(:'held_pay') as inv_h \gset
select pg_temp.draw('invoice', :'inv_h');
select is(pg_temp.claim() #>> '{email,document_id}', :'inv_h', 'an email taken for its first try');
create function public.sa700_sweep_skips() returns trigger language plpgsql as $$
begin
  if new.status = 'failed' and new.invoice_id = current_setting('sa700.held')::uuid then
    return null;
  end if;
  return new;
end;
$$;
select set_config('sa700.held', :'inv_h', true);
create trigger sa700_sweep_skips before update on public.tax_document_emails
  for each row execute function public.sa700_sweep_skips();
select is(pg_temp.claim('23 hours 6 minutes'),
  '{"failed": 0, "no_recipient": 0, "email": null}'::jsonb,
  'one the sweep left, due 23 hours after its first try, isn''t taken for another try');
select is((select row(e.status, e.attempts)::text from pg_temp.email(:'inv_h') as e),
  row('pending', 1)::text, 'and stays as it was');
drop trigger sa700_sweep_skips on public.tax_document_emails;
drop function public.sa700_sweep_skips();
select is(pg_temp.claim('23 hours 6 minutes'), '{"failed": 1, "no_recipient": 0, "email": null}'::jsonb,
  'until the next sweep fails it');

-- Sent: when, and Resend's id.
update public.tax_document_emails set next_attempt_at = now() where credit_note_id = :'cn_a';
select pg_temp.claim() as cn_1 \gset
select is(:'cn_1'::jsonb #>> '{email,kind}', 'credit_note', 'the credit note''s email');
select is(pg_temp.outcome(:'cn_1', 'sent', '2 seconds', null, '4ef9a417-02e9-4d39-ad7d-7aa9e7d3a1b1'),
  'sent', 'sent');
select is(
  (select row(e.status, e.sent_at = now() + interval '2 seconds', e.provider_id, e.next_attempt_at,
     e.last_error)::text from pg_temp.email(:'cn_a') as e),
  row('sent', true, '4ef9a417-02e9-4d39-ad7d-7aa9e7d3a1b1', null::timestamptz, null::text)::text,
  'with when, and Resend''s id'
);
select is(pg_temp.outcome(:'cn_1', 'sent', '3 seconds', null, 'em_again'), 'stale',
  'a second word of it changes nothing');

-- Refused by Resend: set aside for the team, the error kept without addresses.
select pg_temp.pay(:'rest') as refused_pay \gset
select pg_temp.invoice(:'refused_pay') as inv_r \gset
select pg_temp.draw('invoice', :'inv_r');
select pg_temp.claim() as r_1 \gset
select is(:'r_1'::jsonb #>> '{email,document_id}', :'inv_r', 'another invoice''s email');
select is(pg_temp.outcome(:'r_1', 'refused', '1 second',
    'Resend answered 422: {"message":"Invalid `to` field: Accounts@Example.TEST"}'),
  'refused', 'refused (422)');
select is(
  (select row(e.status, e.next_attempt_at, e.last_error)::text from pg_temp.email(:'inv_r') as e),
  row('refused', null::timestamptz,
    'Resend answered 422: {"message":"Invalid `to` field: [address]"}')::text,
  'set aside, its error kept without the address'
);

-- Resend held an email for its key already (409): sent, with no id of its own.
select pg_temp.pay(:'rest') as dup_pay \gset
select pg_temp.invoice(:'dup_pay') as inv_d \gset
select pg_temp.draw('invoice', :'inv_d');
select pg_temp.claim() as d_1 \gset
select is(pg_temp.outcome(:'d_1', 'sent', '1 second'), 'sent', 'already sent: sent');
select is((select row(e.status, e.provider_id)::text from pg_temp.email(:'inv_d') as e),
  row('sent', null::text)::text, 'with no id of its own');

-- Past the 23 hours by the run's own clock: failed without a try.
select pg_temp.pay(:'rest') as late_mail_pay \gset
select pg_temp.invoice(:'late_mail_pay') as inv_l \gset
select pg_temp.draw('invoice', :'inv_l');
select pg_temp.claim() as l_1 \gset
select is(pg_temp.outcome(:'l_1', 'expired', '0'), 'failed', 'expired by the run''s clock: failed');
select is((select e.last_error from pg_temp.email(:'inv_l') as e),
  'Not sent within 23 hours of its first try', 'saying why');
select throws_ok(
  format($$select public.tax_document_email_outcome(%L, 1, 1, 'bounced')$$,
    :'l_1'::jsonb #>> '{email,id}'),
  'P0001', 'INVALID_INPUT', 'only the five outcomes'
);

-- A try that ran on past its lease and the 23 hours, its email failed meanwhile: Resend did send
-- it, so that word is kept (and "Send again" needn't send a second copy by mistake).
select pg_temp.pay(:'rest') as slow_pay \gset
select pg_temp.invoice(:'slow_pay') as inv_s \gset
select pg_temp.draw('invoice', :'inv_s');
select pg_temp.claim() as s_1 \gset
select is(pg_temp.claim('23 hours 6 minutes'), '{"failed": 1, "no_recipient": 0, "email": null}'::jsonb,
  'an email failed for time while its try ran on');
select is(pg_temp.outcome(:'s_1', 'retry', '23 hours 7 minutes', 'Resend answered 500'), 'stale',
  'any other word of that try changes nothing');
select is(pg_temp.outcome(:'s_1', 'sent', '23 hours 7 minutes', null, 'em_late'), 'sent',
  'but that it was sent is kept');
select is(
  (select row(e.status, e.provider_id, e.sent_at = now() + interval '23 hours 7 minutes',
     e.next_attempt_at, e.last_error)::text from pg_temp.email(:'inv_s') as e),
  row('sent', 'em_late', true, null::timestamptz, null::text)::text,
  'sent, when, with Resend''s id'
);
select is(pg_temp.outcome(:'s_1', 'sent', '23 hours 8 minutes', null, 'em_again'), 'stale',
  'and a second word of it changes nothing');

-- No address the server would send to (none passed its own check): no one to send to, for the
-- team, the try counted.
select pg_temp.pay(:'rest') as nobody_pay \gset
select pg_temp.invoice(:'nobody_pay') as inv_n \gset
select pg_temp.draw('invoice', :'inv_n');
select pg_temp.claim() as n_1 \gset
select is(pg_temp.outcome(:'n_1', 'no_recipient', '1 second'), 'no_recipient',
  'an email the server found no address for');
select is(
  (select row(e.status, e.attempts, e.next_attempt_at, e.last_error)::text
   from pg_temp.email(:'inv_n') as e),
  row('no_recipient', 1, null::timestamptz, null::text)::text,
  'is set aside as having no one to send to'
);

-- No one to send to: no_recipient, untried, and the next email is taken.
select pg_temp.pay(:'lone') as lone_pay \gset
select pg_temp.invoice(:'lone_pay') as inv_lone \gset
select pg_temp.draw('invoice', :'inv_lone');
select is(pg_temp.claim(), '{"failed": 0, "no_recipient": 1, "email": null}'::jsonb,
  'an email with no one to send it to isn''t taken');
select is(
  (select row(e.status, e.attempts, e.first_attempt_at, e.next_attempt_at)::text
   from pg_temp.email(:'inv_lone') as e),
  row('no_recipient', 0, null::timestamptz, null::timestamptz)::text,
  'it is marked so, untried'
);

-- A document signed on the PC: its email takes the signed copy.
update public.platform_settings set invoice_signing = 'pc_batch' where id = 1;
select pg_temp.pay(:'rest') as pc_pay \gset
update public.platform_settings set invoice_signing = 'none' where id = 1;
select pg_temp.invoice(:'pc_pay') as inv_pc \gset
select is(pg_temp.draw('invoice', :'inv_pc') -> 'email_queued', 'false'::jsonb,
  'one signed on the PC: no email with its unsigned PDF');
insert into public.tax_document_files (invoice_id, variant, bytes)
values (:'inv_pc', 'signed', pg_temp.pdf('Sa700 signed copy'));
insert into public.tax_document_emails (restaurant_id, invoice_id, next_attempt_at)
values (:'rest', :'inv_pc', now());
select pg_temp.claim() as pc_1 \gset
select is(
  :'pc_1'::jsonb #>> '{email,sha256}',
  (select f.sha256 from public.tax_document_files f where f.invoice_id = :'inv_pc' and f.variant = 'signed'),
  'once signed, its email takes the signed copy'
);
select is(pg_temp.outcome(:'pc_1', 'sent', '1 second'), 'sent', 'and goes');

-- An email whose PDF isn't there (never so: it is queued with its copy) fails, for the team.
select pg_temp.pay(:'rest') as gone_pay \gset
select pg_temp.invoice(:'gone_pay') as inv_gone \gset
insert into public.tax_document_emails (restaurant_id, invoice_id, next_attempt_at)
values (:'rest', :'inv_gone', now());
select is(pg_temp.claim(), '{"failed": 1, "no_recipient": 0, "email": null}'::jsonb,
  'an email with no PDF to attach isn''t taken');
select is(
  (select row(e.status, e.last_error)::text from pg_temp.email(:'inv_gone') as e),
  row('failed', 'The PDF to attach is missing')::text,
  'it fails, saying why'
);

-- ─── 6. The outbox's rules ──────────────────────────────────────────────────
select throws_ok(
  format($$update public.tax_document_emails set next_attempt_at = now() where invoice_id = %L$$,
    :'inv_gone'),
  '23514', null, 'only a pending email has a time due'
);
select throws_ok(
  format($$update public.tax_document_emails set first_attempt_at = now(), attempts = 0
    where invoice_id = %L$$, :'inv_lone'),
  '23514', null, 'a first try is a try'
);
select throws_ok(
  format($$update public.tax_document_emails set generation = 0 where invoice_id = %L$$, :'inv_lone'),
  '23514', null, 'the first queueing is generation 1'
);
select throws_ok(
  format($$update public.tax_document_emails set status = 'bounced' where invoice_id = %L$$,
    :'inv_lone'),
  '23514', null, 'and five statuses only'
);

-- ─── 7. Send again ──────────────────────────────────────────────────────────
select pg_temp.pay(:'rest') as queued_pay \gset
select pg_temp.invoice(:'queued_pay') as inv_q \gset
select pg_temp.draw('invoice', :'inv_q');
update public.platform_settings set invoice_signing = 'pc_batch' where id = 1;
select pg_temp.pay(:'rest') as unsigned_pay \gset
update public.platform_settings set invoice_signing = 'none' where id = 1;
select pg_temp.invoice(:'unsigned_pay') as inv_u \gset
select pg_temp.draw('invoice', :'inv_u');

select tests.authenticate_as(:'owner');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_r'),
  'P0001', 'FORBIDDEN', 'an owner can''t send an email again');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_r'),
  'P0001', 'FORBIDDEN', 'nor Sales: it needs money.record');
select tests.authenticate_as_platform_admin(:'finance');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', gen_random_uuid()),
  'P0001', 'NOT_FOUND', 'a document that isn''t one');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_q'),
  'P0001', 'EMAIL_PENDING', 'refused while its email is on its way (due now)');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_u'),
  'P0001', 'EMAIL_NOT_QUEUED', 'and before it is queued (still being signed)');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_lone'),
  'P0001', 'NO_EMAIL_RECIPIENT', 'and while there is still no one to send it to');
select tests.clear_auth();
select is(
  (select array_agg(e.status order by e.status) from public.tax_document_emails e
   where e.invoice_id in (:'inv_q', :'inv_u', :'inv_lone')),
  array['no_recipient', 'pending'],
  'none of them changed'
);

select tests.authenticate_as_platform_admin(:'finance');
select public.platform_send_tax_document_again(:'inv_r') as again_r \gset
select public.platform_send_tax_document_again(:'cn_a') as again_cn \gset
select public.platform_send_tax_document_again(:'inv_b') as again_b \gset
select tests.clear_auth();
select is(
  :'again_r'::jsonb,
  jsonb_build_object('kind', 'invoice', 'id', :'inv_r',
    'number', (select number from public.tax_invoices where id = :'inv_r'), 'generation', 2),
  'a refused email is queued again, its generation the second'
);
select is(
  array[(:'again_cn'::jsonb ->> 'generation'), (:'again_b'::jsonb ->> 'kind')],
  array['2', 'invoice'],
  'a sent one too (asked for again), and a failed one'
);
select is(
  (select array_agg(row(e.status, e.generation, e.attempts, e.first_attempt_at, e.next_attempt_at = now(),
     e.last_error, e.provider_id, e.sent_at)::text order by e.created_at, e.id)
   from public.tax_document_emails e where e.invoice_id in (:'inv_r', :'inv_b')
     or e.credit_note_id = :'cn_a'),
  array_fill(row('pending', 2, 0, null::timestamptz, true, null::text, null::text,
    null::timestamptz)::text, array[3]),
  'each due now, untried, under its new generation, nothing of its last try kept'
);
select is(
  (select array_agg(row(a.action, a.entity_type, a.actor_user_id, a.before ->> 'status',
     a.after ->> 'generation')::text order by a.entity_type, a.before ->> 'status')
   from public.audit_logs a
   where a.action = 'tax_document.email_sent_again' and a.restaurant_id = :'rest'),
  array[
    row('tax_document.email_sent_again', 'tax_credit_note', :'finance', 'sent', '2')::text,
    row('tax_document.email_sent_again', 'tax_invoice', :'finance', 'failed', '2')::text,
    row('tax_document.email_sent_again', 'tax_invoice', :'finance', 'refused', '2')::text
  ],
  'each audited on its document, with what it was'
);
select tests.authenticate_as(:'manager');
select is(
  (select count(*)::int from public.audit_logs where action = 'tax_document.email_sent_again'), 0,
  'which a manager doesn''t read'
);
select tests.authenticate_as(:'owner');
select is(
  (select count(*)::int from public.audit_logs where action = 'tax_document.email_sent_again'), 3,
  'and the owner does'
);
select is(
  (select row(e.generation, e.first_attempt_at)::text from public.tax_document_emails e
   where e.invoice_id = :'inv_r'),
  row(2, null::timestamptz)::text,
  'as the owner reads the email itself'
);
select tests.clear_auth();

-- The next try goes under the new generation (its key tax_invoice/<id>/2), its 23 hours anew.
update public.tax_document_emails set next_attempt_at = 'infinity'
where (invoice_id in (:'inv_b', :'inv_q') or credit_note_id = :'cn_a') and status = 'pending';
select pg_temp.claim('1 hour') as again_1 \gset
select is(
  array[:'again_1'::jsonb #>> '{email,document_id}', :'again_1'::jsonb #>> '{email,generation}',
    :'again_1'::jsonb #>> '{email,attempt}'],
  array[:'inv_r', '2', '1'],
  'the email sent again is taken under its new generation, its first try'
);
select is(
  (select e.first_attempt_at = now() + interval '1 hour' from pg_temp.email(:'inv_r') as e),
  true, 'its 23 hours counted from then'
);
select is(pg_temp.outcome(:'r_1', 'sent', '1 hour 1 second'), 'stale',
  'and a word of the old generation''s try changes nothing');

-- Someone to send it to now: the email with no one can go again.
update public.restaurants set email = 'kitchen@example.test' where id = :'lone';
select tests.authenticate_as_platform_admin(:'finance');
select is(public.platform_send_tax_document_again(:'inv_lone') ->> 'generation', '2',
  'once the restaurant has an address, an email that had no one goes again');
select tests.clear_auth();
update public.tax_document_emails set next_attempt_at = 'infinity' where invoice_id = :'inv_lone';

-- An email waiting for its next try after Resend failed: one due within 5 minutes (as while a run
-- has it) is still on its way; one whose next try is hours away is brought forward to now, under
-- the same generation and key, its tries and its first try's time kept.
update public.tax_document_emails
set attempts = 4, first_attempt_at = now() - interval '1 hour',
  next_attempt_at = now() + interval '4 minutes', last_error = 'Resend answered 503'
where invoice_id = :'inv_q';
select tests.authenticate_as_platform_admin(:'finance');
select throws_ok(format('select public.platform_send_tax_document_again(%L)', :'inv_q'),
  'P0001', 'EMAIL_PENDING', 'an email whose next try is within 5 minutes is on its way');
select tests.clear_auth();
update public.tax_document_emails set next_attempt_at = now() + interval '1 hour'
where invoice_id = :'inv_q';
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_send_tax_document_again(:'inv_q') as sooner_q \gset
select tests.clear_auth();
select is(
  :'sooner_q'::jsonb,
  jsonb_build_object('kind', 'invoice', 'id', :'inv_q',
    'number', (select number from public.tax_invoices where id = :'inv_q'), 'generation', 1),
  'one whose next try is an hour away is brought forward, its generation the same'
);
select is(
  (select row(e.status, e.generation, e.attempts, e.first_attempt_at = now() - interval '1 hour',
     e.next_attempt_at = now(), e.last_error)::text from pg_temp.email(:'inv_q') as e),
  row('pending', 1, 4, true, true, 'Resend answered 503')::text,
  'due now, its tries and its first try''s time kept'
);
select is(
  (select row(a.entity_type, a.actor_user_id, (a.before ->> 'next_attempt_at')::timestamptz,
     a.after ->> 'generation', (a.after ->> 'next_attempt_at')::timestamptz)::text
   from public.audit_logs a
   where a.action = 'tax_document.email_sent_again' and a.entity_id = :'inv_q'),
  row('tax_invoice', :'finance', now() + interval '1 hour', '1', now())::text,
  'audited as sent again, the same generation, brought forward'
);
select pg_temp.claim() as sooner_1 \gset
select is(
  array[:'sooner_1'::jsonb #>> '{email,document_id}', :'sooner_1'::jsonb #>> '{email,generation}',
    :'sooner_1'::jsonb #>> '{email,attempt}',
    ((:'sooner_1'::jsonb #>> '{email,first_attempt_at}')::timestamptz = now() - interval '1 hour')::text],
  array[:'inv_q', '1', '5', 'true'],
  'and taken now for its fifth try, under its key, its 23 hours counted as before'
);

-- ─── 8. Health ──────────────────────────────────────────────────────────────
-- Since when the email failing longest has been failing (one queued long ago may fail only now).
update public.tax_document_emails set created_at = '2001-01-01 00:00:00+00'
where invoice_id = :'inv_l';
select is(
  (select array[(private.tax_document_health() ->> 'emails_failing')::bigint,
     extract(epoch from (private.tax_document_health() ->> 'oldest_email_failing_at')::timestamptz)::bigint]),
  (select array[count(*), extract(epoch from min(e.updated_at))::bigint]
   from public.tax_document_emails e where e.status in ('refused', 'failed', 'no_recipient')),
  'Health counts the emails that need the team (refused, failed, no one to send to), and since '
    || 'when the oldest has been failing'
);
select ok(
  (private.tax_document_health() ->> 'oldest_email_failing_at')::timestamptz > '2001-01-01 00:00:00+00',
  'not since when it was queued'
);
select ok((private.tax_document_health() ->> 'emails_failing')::int >= 3,
  'here, three failed: past the 23 hours, by the run''s clock, and with no PDF to attach');

select * from finish();
rollback;
