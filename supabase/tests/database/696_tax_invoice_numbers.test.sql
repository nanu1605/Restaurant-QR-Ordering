-- Numbering tax invoices when payments are recorded at once (docs/DECISIONS.md SA-102; the plan's
-- issue 8). Same dblink pattern as 250_billing_concurrency: A holds the series in an open
-- transaction, B is sent meanwhile and must wait. A rolled back leaves B its number, so the series
-- has no gap; a committed one gives B the next. The time is read once the series is held, so a
-- later number never has an earlier time. The year turns on 1 April in India, each series on its
-- own (p_at stands in for the clock). Numbers are only compared with each other: other tests and
-- e2e runs share the series. The committed fixture is deleted at the end, with the invoices'
-- insert-only trigger off as the table's owner (local only); the numbers it took stay used.
-- The main session reads invoices only through the other connections until then, so it holds
-- nothing the clean-up has to wait for.
begin;

create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select no_plan();

select format(
  'host=%s port=5432 dbname=postgres user=postgres password=postgres',
  host(inet_server_addr())
) as conn \gset

select substr(md5(random()::text), 1, 10) as tag \gset
select 'sa696-' || :'tag' as slug \gset

select extensions.dblink_connect('setup', :'conn');
select extensions.dblink_connect('race_a', :'conn');
select extensions.dblink_connect('race_b', :'conn');

-- ─── Helpers ────────────────────────────────────────────────────────────────
create function pg_temp.setup(p_sql text)
returns text
language sql
as $$
  select value from extensions.dblink('setup', p_sql) as t(value text);
$$;

create function pg_temp.run_on(p_conn text, p_sql text)
returns jsonb
language sql
as $$
  select result from extensions.dblink(p_conn, p_sql) as t(result jsonb);
$$;

create function pg_temp.result_of(p_conn text)
returns jsonb
language plpgsql
as $$
declare
  v_result jsonb;
begin
  select result into v_result from extensions.dblink_get_result(p_conn) as t(result jsonb);
  perform * from extensions.dblink_get_result(p_conn) as t(result jsonb);
  return v_result;
end;
$$;

create function pg_temp.wait_for_lock_wait(p_marker text)
returns boolean
language plpgsql
as $$
begin
  for i in 1..50 loop
    perform pg_stat_clear_snapshot();
    if exists (
      select 1 from pg_stat_activity
      where wait_event_type = 'Lock' and wait_event = 'advisory'
        and query like '%' || p_marker || '%' and pid <> pg_backend_pid()
    ) then
      return true;
    end if;
    perform pg_sleep(0.1);
  end loop;
  return false;
end;
$$;

-- A payment recorded straight into the table (its trigger issues the invoice); p_marker, its
-- note, finds the waiting call. Returns the payment id.
create function pg_temp.pay_sql(p_restaurant uuid, p_marker text)
returns text
language sql
immutable
as $$
  select format($f$
    insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, notes)
    values (%L, 'manual', 106082, 'upi', %L)
    returning to_jsonb(id)
  $f$, p_restaurant, p_marker);
$$;

-- The invoice of a payment, as the connection that asks sees it.
create function pg_temp.invoice_sql(p_payment jsonb)
returns text
language sql
immutable
as $$
  select format($f$
    select jsonb_build_object('number', number, 'financial_year', financial_year, 'seq', seq,
      'issued_at', issued_at, 'transaction_start', now())
    from public.tax_invoices where payment_id = %L
  $f$, p_payment #>> '{}');
$$;

-- ─── Committed fixture ──────────────────────────────────────────────────────
-- First what a run that stopped before its clean-up left behind (any sa696-* restaurant), the same
-- way as the clean-up below.
select extensions.dblink_exec('setup', $f$
  begin;
  create temp table sa696_left on commit drop as
    select id from public.restaurants where slug like 'sa696-%';
  alter table public.tax_invoices disable trigger tax_invoices_insert_only;
  delete from public.tax_document_pending where restaurant_id in (select id from sa696_left);
  delete from public.tax_invoices where restaurant_id in (select id from sa696_left);
  alter table public.tax_invoices enable trigger tax_invoices_insert_only;
  delete from public.subscription_payments where restaurant_id in (select id from sa696_left);
  delete from public.restaurant_billing_details where restaurant_id in (select id from sa696_left);
  delete from public.audit_logs where restaurant_id in (select id from sa696_left);
  delete from public.restaurant_subscriptions where restaurant_id in (select id from sa696_left);
  delete from public.restaurants where id in (select id from sa696_left);
  commit;
$f$);
select is(
  pg_temp.setup($$select count(*)::text from public.restaurants where slug like 'sa696-%'$$), '0',
  'no restaurant is left from an earlier run'
);

select pg_temp.setup(format('select tests.create_restaurant(%L)', :'slug')) as rest \gset
select pg_temp.setup(format($f$
  insert into public.restaurant_billing_details (
    restaurant_id, legal_name, address_line1, city, state_code, pincode
  ) values (%L, 'Sa696 Foods', '1 Race Road', 'Indore', '23', '452001')
  returning restaurant_id::text
$f$, :'rest'));

-- ─── A rolled back leaves B its number ──────────────────────────────────────
select extensions.dblink_exec('race_a', 'begin');
select pg_temp.run_on('race_a', pg_temp.pay_sql(:'rest', 'sa696-a1')) as pay_a1 \gset
select pg_temp.run_on('race_a', pg_temp.invoice_sql(:'pay_a1')) as inv_a1 \gset

select extensions.dblink_exec('race_b', 'begin');
select extensions.dblink_send_query('race_b', pg_temp.pay_sql(:'rest', 'sa696-b1'));
select ok(pg_temp.wait_for_lock_wait('sa696-b1'), 'B waits while A holds the series');
select clock_timestamp() as before_rollback \gset
select extensions.dblink_exec('race_a', 'rollback');
select pg_temp.result_of('race_b') as pay_b1 \gset
select pg_temp.run_on('race_b', pg_temp.invoice_sql(:'pay_b1')) as inv_b1 \gset

select is(
  (:'inv_b1'::jsonb) ->> 'number', (:'inv_a1'::jsonb) ->> 'number',
  'A rolled back: B takes the number A had, so none is missed'
);
select ok(
  ((:'inv_b1'::jsonb) ->> 'issued_at')::timestamptz > :'before_rollback'::timestamptz
  and ((:'inv_b1'::jsonb) ->> 'transaction_start')::timestamptz < :'before_rollback'::timestamptz,
  'B''s time is read once it holds the series, not when its transaction began'
);

-- ─── A committed gives B the next ───────────────────────────────────────────
select extensions.dblink_exec('race_a', 'begin');
select extensions.dblink_send_query('race_a', pg_temp.pay_sql(:'rest', 'sa696-c1'));
select ok(pg_temp.wait_for_lock_wait('sa696-c1'), 'the next waits while B holds the series');
select extensions.dblink_exec('race_b', 'commit');
select pg_temp.result_of('race_a') as pay_c1 \gset
select pg_temp.run_on('race_a', pg_temp.invoice_sql(:'pay_c1')) as inv_c1 \gset
select extensions.dblink_exec('race_a', 'commit');

select is(
  ((:'inv_c1'::jsonb) ->> 'seq')::int - ((:'inv_b1'::jsonb) ->> 'seq')::int, 1,
  'B committed: the next takes the next number'
);
select ok(
  ((:'inv_c1'::jsonb) ->> 'issued_at')::timestamptz > ((:'inv_b1'::jsonb) ->> 'issued_at')::timestamptz,
  'and a later time: dates run in number order'
);
select ok(
  (:'inv_c1'::jsonb) ->> 'number' = 'MM/' || ((:'inv_c1'::jsonb) ->> 'financial_year') || '/'
    || lpad((:'inv_c1'::jsonb) ->> 'seq', 5, '0'),
  'the number is MM, the year and five digits'
);
select is(
  pg_temp.setup(format(
    'select count(*)::text from public.tax_invoices where restaurant_id = %L', :'rest')),
  '2',
  'two invoices stay, for the two payments that stayed'
);

-- ─── Clean up the committed fixture ─────────────────────────────────────────
select extensions.dblink_exec('setup', format($f$
  begin;
  alter table public.tax_invoices disable trigger tax_invoices_insert_only;
  delete from public.tax_document_pending where restaurant_id = %1$L;
  delete from public.tax_invoices where restaurant_id = %1$L;
  alter table public.tax_invoices enable trigger tax_invoices_insert_only;
  delete from public.subscription_payments where restaurant_id = %1$L;
  delete from public.restaurant_billing_details where restaurant_id = %1$L;
  delete from public.audit_logs where restaurant_id = %1$L;
  delete from public.restaurant_subscriptions where restaurant_id = %1$L;
  delete from public.restaurants where id = %1$L;
  commit;
$f$, :'rest'));

select is(
  (select sum(n)::int from (
     select count(*) as n from public.restaurants where id = :'rest'
     union all select count(*) from public.subscription_payments where restaurant_id = :'rest'
     union all select count(*) from public.tax_invoices where restaurant_id = :'rest'
   ) as leftovers),
  0,
  'the committed restaurant, its payments and its invoices are removed'
);
select ok(
  (select tgenabled = 'O' from pg_trigger
   where tgrelid = 'public.tax_invoices'::regclass and tgname = 'tax_invoices_insert_only'),
  'and invoices are insert-only again'
);

select extensions.dblink_disconnect('setup');
select extensions.dblink_disconnect('race_a');
select extensions.dblink_disconnect('race_b');

-- ─── The year turns on 1 April, India time ──────────────────────────────────
-- From here this session holds the series, to the rollback.
create function pg_temp.last_seq(p_kind text, p_year text)
returns int
language sql
as $$
  select coalesce((select c.last_seq from public.tax_document_counters c
    where c.kind = p_kind and c.financial_year = p_year), 0);
$$;
select pg_temp.last_seq('invoice', '2026-27') as last_2627,
  pg_temp.last_seq('invoice', '2027-28') as last_2728,
  pg_temp.last_seq('credit_note', '2027-28') as last_cn_2728 \gset

select is(
  (select row(o_number, o_financial_year, o_seq)::text
   from private.next_tax_document_number('invoice', '2027-03-31 23:59:59.999+05:30')),
  row('MM/2026-27/' || lpad((:last_2627 + 1)::text, 5, '0'), '2026-27', :last_2627 + 1)::text,
  'the last moment of 31 March is still 2026-27'
);
select is(
  (select row(o_number, o_financial_year, o_seq)::text
   from private.next_tax_document_number('invoice', '2027-04-01 00:00:00+05:30')),
  row('MM/2027-28/' || lpad((:last_2728 + 1)::text, 5, '0'), '2027-28', :last_2728 + 1)::text,
  '1 April starts 2027-28 on its own count'
);
select is(
  (select row(o_number, o_financial_year)::text
   from private.next_tax_document_number('invoice', '2027-03-31 18:30:00+00')),
  row('MM/2027-28/' || lpad((:last_2728 + 2)::text, 5, '0'), '2027-28')::text,
  'which is 18:30 on 31 March in UTC'
);
select is(
  (select row(o_number, o_financial_year, o_seq)::text
   from private.next_tax_document_number('credit_note', '2027-04-01 00:00:00+05:30')),
  row('CN/2027-28/' || lpad((:last_cn_2728 + 1)::text, 5, '0'), '2027-28', :last_cn_2728 + 1)::text,
  'credit notes count on their own'
);
select is(
  (select o_issued_at from private.next_tax_document_number('invoice', '2027-04-01 09:00+05:30')),
  '2027-04-01 09:00+05:30'::timestamptz,
  'the time given is the time returned'
);
select throws_ok(
  'select private.next_tax_document_number(''bill'')',
  'P0001', 'INVALID_INPUT', 'two series only'
);

select * from finish();

rollback;
