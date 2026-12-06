-- Two runs of the tax documents job at once (docs/DECISIONS.md SA-109): an email another run has
-- taken, or a pending document whose payment or row another transaction holds, is skipped, never
-- waited for, and taken once let go; so two runs never send the same email or try the same
-- document together. Same dblink pattern as 696: a committed fixture (a restaurant, a payment with
-- its invoice, the invoice's PDFs, its email and a pending row for it) that another connection
-- holds. The main session's calls that take the committed rows run inside savepoints it rolls
-- back (keeping their answers in psql variables), so it holds nothing the clean-up waits for. The
-- committed email and pending row fall due only a hundred years on, the time those calls pass as
-- p_at, so that a dev server's minute job running meanwhile takes neither. The fixture is deleted
-- at the end, with the insert-only and keep triggers off as the tables' owner (local only); the
-- invoice's number stays used.
begin;

create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select no_plan();

select format(
  'host=%s port=5432 dbname=postgres user=postgres password=postgres',
  host(inet_server_addr())
) as conn \gset

select substr(md5(random()::text), 1, 10) as tag \gset
select 'sa701-' || :'tag' as slug \gset
-- When the fixture's email and pending row fall due: no real run's clock gets there.
select (now() + interval '100 years')::text as due_at \gset

select extensions.dblink_connect('setup', :'conn');
select extensions.dblink_connect('holder', :'conn');

create function pg_temp.setup(p_sql text)
returns text
language sql
as $$
  select value from extensions.dblink('setup', p_sql) as t(value text);
$$;

create function pg_temp.hold(p_sql text)
returns text
language sql
as $$
  select value from extensions.dblink('holder', p_sql) as t(value text);
$$;

-- The clean-up, for this run's restaurant or one an interrupted run left (any sa701-*).
create function pg_temp.clean_up_sql(p_where text)
returns text
language sql
immutable
as $$
  select format($f$
    begin;
    set local lock_timeout = '10s';
    create temp table sa701_gone on commit drop as
      select id from public.restaurants where %1$s;
    alter table public.tax_document_emails disable trigger tax_document_emails_kept;
    delete from public.tax_document_emails where restaurant_id in (select id from sa701_gone);
    alter table public.tax_document_emails enable trigger tax_document_emails_kept;
    alter table public.tax_document_files disable trigger tax_document_files_insert_only;
    delete from public.tax_document_files f using public.tax_invoices i
      where f.invoice_id = i.id and i.restaurant_id in (select id from sa701_gone);
    alter table public.tax_document_files enable trigger tax_document_files_insert_only;
    delete from public.tax_document_pending where restaurant_id in (select id from sa701_gone);
    alter table public.tax_invoices disable trigger tax_invoices_insert_only;
    delete from public.tax_invoices where restaurant_id in (select id from sa701_gone);
    alter table public.tax_invoices enable trigger tax_invoices_insert_only;
    delete from public.subscription_payments where restaurant_id in (select id from sa701_gone);
    delete from public.audit_logs where restaurant_id in (select id from sa701_gone);
    delete from public.restaurant_subscriptions where restaurant_id in (select id from sa701_gone);
    delete from public.restaurants where id in (select id from sa701_gone);
    commit;
  $f$, p_where);
$$;

-- ─── Committed fixture ──────────────────────────────────────────────────────
select extensions.dblink_exec('setup', pg_temp.clean_up_sql($$slug like 'sa701-%'$$));
select is(
  pg_temp.setup($$select count(*)::text from public.restaurants where slug like 'sa701-%'$$), '0',
  'no restaurant is left from an earlier run'
);

select pg_temp.setup(format('select tests.create_restaurant(%L)', :'slug')) as rest \gset
select pg_temp.setup(format(
  $f$update public.restaurants set email = 'kitchen@example.test' where id = %L returning id::text$f$,
  :'rest'));
select pg_temp.setup(format($f$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (%L, 'manual', 'upi', 106082, now())
  returning id::text
$f$, :'rest')) as pay \gset
select pg_temp.setup(format(
  'select id::text from public.tax_invoices where payment_id = %L', :'pay')) as invoice \gset
-- Its PDFs, both copies (the restaurant receives the signed one or the unsigned one, by the mode
-- it was issued in), its email and a pending row as if its issuing had failed, both falling due
-- a hundred years on.
select pg_temp.setup(format($f$
  insert into public.tax_document_files (invoice_id, variant, bytes)
  values (%1$L, 'unsigned', convert_to('%%PDF-1.7 Sa701 unsigned', 'UTF8')),
    (%1$L, 'signed', convert_to('%%PDF-1.7 Sa701 signed', 'UTF8'))
  returning 'stored'
$f$, :'invoice'));
select pg_temp.setup(format($f$
  insert into public.tax_document_emails (restaurant_id, invoice_id, next_attempt_at)
  values (%L, %L, %L)
  returning id::text
$f$, :'rest', :'invoice', :'due_at')) as email \gset
select pg_temp.setup(format($f$
  insert into public.tax_document_pending (kind, restaurant_id, payment_id, error, last_attempt_at)
  values ('invoice', %L, %L, 'Sa701 waiting', %L::timestamptz - interval '1 hour')
  returning id::text
$f$, :'rest', :'pay', :'due_at')) as pending \gset

-- Waiting would be a failure here, not a hang.
set local lock_timeout = '5s';

-- ─── An email another run has taken ─────────────────────────────────────────
select extensions.dblink_exec('holder', 'begin');
select pg_temp.hold(format(
  'select id::text from public.tax_document_emails where id = %L for update', :'email'));

savepoint held_email;
update public.tax_document_emails set next_attempt_at = 'infinity'
where status = 'pending' and id <> :'email';
select public.tax_document_email_claim(:'due_at') as claim_held \gset
select attempts as attempts_held from public.tax_document_emails where id = :'email' \gset
rollback to savepoint held_email;
select is(:'claim_held'::jsonb -> 'email', 'null'::jsonb,
  'an email another run holds is skipped, not waited for');
select is(:'attempts_held'::int, 0, 'and left as it was');

select extensions.dblink_exec('holder', 'rollback');
savepoint free_email;
update public.tax_document_emails set next_attempt_at = 'infinity'
where status = 'pending' and id <> :'email';
select public.tax_document_email_claim(:'due_at') as claim_free \gset
rollback to savepoint free_email;
select is(
  array[:'claim_free'::jsonb #>> '{email,id}', :'claim_free'::jsonb #>> '{email,attempt}'],
  array[:'email', '1'],
  'once let go, the next run takes it'
);

-- ─── A pending document whose payment, or row, another transaction holds ────
select extensions.dblink_exec('holder', 'begin');
select pg_temp.hold(format(
  'select id::text from public.subscription_payments where id = %L for update', :'pay'));
savepoint held_payment;
update public.tax_document_pending set last_attempt_at = 'infinity'
where resolved_at is null and hold is null and id <> :'pending';
select coalesce(public.tax_document_pending_retry(:'due_at')::text, 'none') as retry_payment_held \gset
select attempts as attempts_payment_held from public.tax_document_pending where id = :'pending' \gset
rollback to savepoint held_payment;
select is(:'retry_payment_held'::text, 'none',
  'a document whose payment is held (a refund or an issuer at work) is skipped, not waited for');
select is(:'attempts_payment_held'::int, 1, 'and not tried');
select extensions.dblink_exec('holder', 'rollback');

select extensions.dblink_exec('holder', 'begin');
select pg_temp.hold(format(
  'select id::text from public.tax_document_pending where id = %L for update', :'pending'));
savepoint held_row;
update public.tax_document_pending set last_attempt_at = 'infinity'
where resolved_at is null and hold is null and id <> :'pending';
select coalesce(public.tax_document_pending_retry(:'due_at')::text, 'none') as retry_row_held \gset
rollback to savepoint held_row;
select is(:'retry_row_held'::text, 'none', 'as is one whose row another run holds');
select extensions.dblink_exec('holder', 'rollback');

savepoint free_row;
update public.tax_document_pending set last_attempt_at = 'infinity'
where resolved_at is null and hold is null and id <> :'pending';
select public.tax_document_pending_retry(:'due_at') as retry_free \gset
select (resolved_at is not null and invoice_id = :'invoice') as resolved_free
from public.tax_document_pending where id = :'pending' \gset
rollback to savepoint free_row;
select is(:'retry_free'::jsonb, '{"kind": "invoice", "outcome": "issued"}'::jsonb,
  'once let go, the next run tries it: its invoice is there');
select is(:'resolved_free'::boolean, true, 'and the row is resolved');

set local lock_timeout = 0;

-- ─── Clean up the committed fixture ─────────────────────────────────────────
select extensions.dblink_exec('setup', pg_temp.clean_up_sql(format('id = %L', :'rest')));
select is(
  (select sum(n)::int from (
     select count(*) as n from public.restaurants where id = :'rest'
     union all select count(*) from public.subscription_payments where restaurant_id = :'rest'
     union all select count(*) from public.tax_invoices where restaurant_id = :'rest'
     union all select count(*) from public.tax_document_emails where restaurant_id = :'rest'
     union all select count(*) from public.tax_document_pending where restaurant_id = :'rest'
   ) as leftovers),
  0,
  'the committed restaurant, its payment, invoice, PDFs, email and pending row are removed'
);
select ok(
  (select bool_and(tgenabled = 'O') from pg_trigger
   where tgname in ('tax_invoices_insert_only', 'tax_document_files_insert_only',
     'tax_document_emails_kept')),
  'and the documents, their files and their emails are kept again'
);

select extensions.dblink_disconnect('setup');
select extensions.dblink_disconnect('holder');

select * from finish();
rollback;
