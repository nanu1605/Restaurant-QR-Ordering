-- The team's GST pages in the Money group (docs/DECISIONS.md SA-112, SA-101, SA-110): the GST
-- register page (public.platform_list_tax_documents: a month by India date, a kind, a search taken
-- as written, the documents whose email failed, newest first, with the restaurant, the email and
-- the totals) and the
-- Pending and held page (public.platform_list_pending_tax_documents: invoices not issued, credit
-- notes waiting or held, refunds with no credit note, oldest first, with each list's count); who
-- may call them; that they only read. Numbers drawn from the series are never compared with written
-- ones: other tests and e2e runs share them. The copies made here for the month boundaries are
-- numbered in the financial year 2041-42, which nothing else uses. Restaurants are named sa703-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa703-admin@example.test') as admin \gset
select tests.create_platform_admin('sa703-finance@example.test') as finance \gset
select tests.create_platform_admin('sa703-sales@example.test') as sales \gset
select tests.create_platform_admin('sa703-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

-- Unregistered in Madhya Pradesh, and registered in Maharashtra.
select tests.create_restaurant('sa703-mp') as mp \gset
select tests.add_member(:'mp', 'owner', 'sa703owner') as owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'mp', 'Sa703 Kitchen Private Limited', '12 MG Road', 'Indore', '23', '452001');
select tests.create_restaurant('sa703-mh') as mh \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode
) values (:'mh', 'Sa703 Foods LLP', '27AAPFU0939F1ZV', '1 FC Road', 'Pune', '27', '411004');

update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing = 'pc_batch'
where id = 1;

-- A payment recorded by hand (its trigger issues the invoice); returns its id.
create function pg_temp.pay(p_restaurant uuid, p_amount bigint default 106082) returns uuid
language sql as $$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', p_amount, now())
  returning id;
$$;
-- A payment recorded as before tax invoices (no invoice issued).
create function pg_temp.bare_pay(p_restaurant uuid) returns uuid language plpgsql as $$
declare
  v_id uuid;
begin
  perform set_config('tableorder.before_tax_invoices', 'on', true);
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', 106082, now())
  returning id into v_id;
  perform set_config('tableorder.before_tax_invoices', '', true);
  return v_id;
end;
$$;
-- A refund by hand of a payment recorded by hand; returns its id.
create function pg_temp.refund(p_payment uuid, p_amount bigint) returns uuid language sql as $$
  insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at,
    manual_mode, reason, client_request_id)
  values ('manual', p_payment, p_amount, now(), 'upi', 'Sa703 refund', gen_random_uuid())
  returning id;
$$;
-- A call's refusal as 'CODE detail', or 'done'.
create function pg_temp.refusal(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'done';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
grant execute on function pg_temp.refusal(text) to authenticated;
-- The rows this transaction has written, read just before and just after a call (693's way).
create function pg_temp.writes() returns numeric language sql as $$
  select coalesce(sum(t.n_tup_ins + t.n_tup_upd + t.n_tup_del), 0)
  from pg_stat_xact_user_tables t
  where t.schemaname !~ '^pg_temp';
$$;
grant execute on function pg_temp.writes() to authenticated;
-- A register page's numbers, in its order.
create function pg_temp.numbers(p_page jsonb) returns text[] language sql as $$
  select coalesce(array_agg(e.r #>> '{document,number}' order by e.n), '{}')
  from jsonb_array_elements(p_page -> 'rows') with ordinality as e(r, n);
$$;
grant execute on function pg_temp.numbers(jsonb) to authenticated;
-- The register as the team member signed in reads it.
create function pg_temp.register(p_filters jsonb) returns jsonb language sql as $$
  select public.platform_list_tax_documents(p_filters);
$$;
grant execute on function pg_temp.register(jsonb) to authenticated;
-- Every row of a Pending and held list, page after page, oldest first: the database is shared, so
-- this file's rows needn't be on the first page.
create function pg_temp.pending_rows(p_list text) returns jsonb language sql as $$
  with first as (
    select public.platform_list_pending_tax_documents(jsonb_build_object('list', p_list)) as f
  )
  select coalesce(jsonb_agg(e.r order by p.n, e.n), '[]'::jsonb)
  from first
  cross join lateral generate_series(
    1, greatest(1, ceil((first.f ->> 'total')::numeric / 50)::int)) as p(n)
  cross join lateral jsonb_array_elements(public.platform_list_pending_tax_documents(
    jsonb_build_object('list', p_list, 'page', p.n)) -> 'rows') with ordinality as e(r, n);
$$;
grant execute on function pg_temp.pending_rows(text) to authenticated;

-- Issued now: an invoice of each restaurant (the Maharashtra one later), and a credit note for
-- Rs 300 of the first.
select pg_temp.pay(:'mp') as mp_pay \gset
select id as mp_inv, number as mp_inv_number from public.tax_invoices where payment_id = :'mp_pay' \gset
select pg_temp.pay(:'mh', 106082) as mh_pay \gset
select id as mh_inv, number as mh_inv_number from public.tax_invoices where payment_id = :'mh_pay' \gset
select pg_temp.refund(:'mp_pay', 30000) as mp_refund \gset
select id as mp_note, number as mp_note_number
from public.tax_credit_notes where refund_id = :'mp_refund' \gset
-- The India month they were issued in (a run across midnight on a month's last day reads two).
select string_agg(distinct to_char(d, 'YYYY-MM'), ',') as months
from (
  select issue_date as d from public.tax_invoices where id in (:'mp_inv', :'mh_inv')
  union all select issue_date from public.tax_credit_notes where id = :'mp_note'
) as w \gset
select split_part(:'months', ',', 1) as month \gset

-- Signed and emailed; being signed with no email yet; its email failed.
insert into public.tax_document_files (invoice_id, variant, bytes) values
  (:'mp_inv', 'unsigned', convert_to('%PDF-1.7 Sa703 unsigned', 'UTF8')),
  (:'mp_inv', 'signed', convert_to('%PDF-1.7 Sa703 signed', 'UTF8')),
  (:'mh_inv', 'unsigned', convert_to('%PDF-1.7 Sa703 mh', 'UTF8'));
insert into public.tax_document_emails (restaurant_id, invoice_id, status, attempts,
  first_attempt_at, sent_at, provider_id)
values (:'mp', :'mp_inv', 'sent', 1, now(), now(), 'sa703-provider');
insert into public.tax_document_emails (restaurant_id, credit_note_id, status, attempts,
  first_attempt_at, last_error)
values (:'mp', :'mp_note', 'failed', 7, now() - interval '23 hours', 'Not sent within 23 hours of its first try');
-- The first invoice as the registers list it (the CA's export reads the same).
select t.document as mp_inv_document
from private.tax_register_documents(null, null, :'mp', null, null) as t(document)
where t.document ->> 'id' = :'mp_inv' \gset

-- ─── Who may call them ──────────────────────────────────────────────────────
select is(
  array[
    has_function_privilege('authenticated', 'public.platform_list_tax_documents(jsonb)', 'execute'),
    has_function_privilege('anon', 'public.platform_list_tax_documents(jsonb)', 'execute'),
    has_function_privilege('authenticated', 'public.platform_list_pending_tax_documents(jsonb)',
      'execute'),
    has_function_privilege('anon', 'public.platform_list_pending_tax_documents(jsonb)', 'execute')
  ],
  array[true, false, true, false],
  'both are for signed-in users, checked inside; never anon'
);
select is(
  (select array_agg(p.proname::text || ':' || p.provolatile::text || ':' || p.prosecdef::text
     order by p.proname)
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('platform_list_tax_documents', 'platform_list_pending_tax_documents')),
  array['platform_list_pending_tax_documents:s:true', 'platform_list_tax_documents:s:true'],
  'both are stable definer functions: they only read'
);

select tests.authenticate_as_platform_admin(:'sales');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_tax_documents('{}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{}')$$)
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'Sales reads neither page'
);
select tests.authenticate_as_platform_admin(:'support');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_tax_documents('{}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{}')$$)
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'nor does Support'
);
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_tax_documents('{}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{}')$$)
  ],
  array['MFA_REQUIRED', 'MFA_REQUIRED'],
  'nor Finance without the second factor'
);
select tests.authenticate_as(:'owner');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_tax_documents('{}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{}')$$)
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'nor the restaurant''s owner, who has the Subscription page'
);

-- ─── The register ───────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_tax_documents('{"month": "2026-13"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"month": "2017-06"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"month": "26-12"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"kind": "bill"}')$$),
    pg_temp.refusal(format($$select public.platform_list_tax_documents('{"q": "%s"}')$$,
      repeat('x', 81))),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"email": "sent"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"page": 0}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"page": "2"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"status": "signed"}')$$),
    pg_temp.refusal($$select public.platform_list_tax_documents('{"month": "2017-07"}')$$)
  ],
  array['INVALID_INPUT month', 'INVALID_INPUT month', 'INVALID_INPUT month', 'INVALID_INPUT kind',
    'INVALID_INPUT q', 'INVALID_INPUT email', 'INVALID_INPUT page', 'INVALID_INPUT page',
    'INVALID_INPUT status', 'done'],
  'it refuses a month that isn''t one from July 2017, an unknown kind, a long search, another email filter, a bad page or key'
);

select pg_temp.register(jsonb_build_object('month', :'month', 'q', 'sa703')) as page \gset
select is(
  pg_temp.numbers(:'page'),
  array[:'mp_note_number', :'mh_inv_number', :'mp_inv_number'],
  'the month''s documents of a restaurant found by its code, newest first: the credit note, then the invoices'
);
select is(
  (:'page'::jsonb) - 'rows' - 'totals',
  jsonb_build_object('page', 1, 'page_size', 50, 'total', 3),
  'a page of 50, and how many match'
);
select is(
  (select array_agg(jsonb_build_array(e.r -> 'restaurant_name', e.r -> 'restaurant_slug') order by e.n)
   from jsonb_array_elements((:'page'::jsonb) -> 'rows') with ordinality as e(r, n)),
  array[
    jsonb_build_array((select name from public.restaurants where id = :'mp'), 'sa703-mp'),
    jsonb_build_array((select name from public.restaurants where id = :'mh'), 'sa703-mh'),
    jsonb_build_array((select name from public.restaurants where id = :'mp'), 'sa703-mp')
  ],
  'each with its restaurant''s name and code'
);
select is(
  (select e.r -> 'document' from jsonb_array_elements((:'page'::jsonb) -> 'rows') as e(r)
   where e.r #>> '{document,id}' = :'mp_inv'),
  :'mp_inv_document'::jsonb,
  'a document is as the registers list it (what the CA''s export reads)'
);
select is(
  (select array_agg(case jsonb_typeof(e.r -> 'email')
       when 'object' then (e.r -> 'email') - 'sent_at' - 'next_attempt_at'
       else e.r -> 'email' end order by e.n)
   from jsonb_array_elements((:'page'::jsonb) -> 'rows') with ordinality as e(r, n)),
  array[
    jsonb_build_object('status', 'failed',
      'last_error', 'Not sent within 23 hours of its first try'),
    'null'::jsonb,
    jsonb_build_object('status', 'sent', 'last_error', null)
  ],
  'with its email: failed and why, none before the copy the restaurant receives is ready, or sent'
);
select is(
  (select (e.r #>> '{email,sent_at}') is not null
   from jsonb_array_elements((:'page'::jsonb) -> 'rows') as e(r)
   where e.r #>> '{document,id}' = :'mp_inv'),
  true,
  'and when it was sent'
);
select is(
  (:'page'::jsonb) -> 'totals',
  jsonb_build_object(
    'invoice', jsonb_build_object('count', 2,
      'taxable_paise', (select sum(taxable_paise) from public.tax_invoices where id in (:'mp_inv', :'mh_inv')),
      'cgst_paise', (select sum(cgst_paise) from public.tax_invoices where id in (:'mp_inv', :'mh_inv')),
      'sgst_paise', (select sum(sgst_paise) from public.tax_invoices where id in (:'mp_inv', :'mh_inv')),
      'igst_paise', (select sum(igst_paise) from public.tax_invoices where id in (:'mp_inv', :'mh_inv')),
      'total_paise', 212164),
    'credit_note', jsonb_build_object('count', 1, 'taxable_paise', 25424, 'cgst_paise', 2288,
      'sgst_paise', 2288, 'igst_paise', 0, 'total_paise', 30000)),
  'the totals of every match, each kind apart'
);
select is(
  array[
    (select jsonb_build_array(i.cgst_paise, i.sgst_paise, i.igst_paise) from public.tax_invoices i where i.id = :'mh_inv'),
    (select jsonb_build_array(i.cgst_paise, i.sgst_paise, i.igst_paise) from public.tax_invoices i where i.id = :'mp_inv')
  ],
  array[jsonb_build_array(0, 0, 16182), jsonb_build_array(8091, 8091, 0)],
  '(the Maharashtra invoice is IGST, the Madhya Pradesh one CGST and SGST)'
);

-- Kinds and searches.
select is(
  jsonb_build_array(
    pg_temp.numbers(pg_temp.register(jsonb_build_object('month', :'month', 'q', 'sa703', 'kind', 'invoice'))),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('month', :'month', 'q', 'sa703', 'kind', 'credit_note')))
  ),
  jsonb_build_array(array[:'mh_inv_number', :'mp_inv_number'], array[:'mp_note_number']),
  'the tax invoices alone, or the credit notes alone'
);
select is(
  array[
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', :'mp_inv_number'))),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', lower(replace(:'mp_inv_number', '/', '-'))))),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', '27aapfu0939f1zv'))),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', 'Sa703 Foods'))),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', ' sa703-mh ')))
  ]::text,
  array[
    array[:'mp_inv_number'], array[:'mp_inv_number'], array[:'mh_inv_number'],
    array[:'mh_inv_number'], array[:'mh_inv_number']
  ]::text,
  'found in every month by its number (also as its PDF''s name writes it), a GSTIN in any case, a legal name or a code'
);
select is(
  pg_temp.numbers(pg_temp.register(jsonb_build_object('q', 'sa703', 'email', 'failing'))),
  array[:'mp_note_number'],
  'the documents whose email failed'
);
select is(
  (pg_temp.register(jsonb_build_object('month', :'month', 'q', 'sa703', 'page', 2))) - 'totals',
  jsonb_build_object('page', 2, 'page_size', 50, 'total', 3, 'rows', '[]'::jsonb),
  'a page past the last is empty, with the count'
);

-- Months end at midnight in India, whatever the session's time zone: copies of the first invoice
-- issued at the last instant of April 2041 and the first of May.
select tests.clear_auth();
select pg_temp.bare_pay(:'mp') as fx_pay1 \gset
select pg_temp.bare_pay(:'mp') as fx_pay2 \gset
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay1', 'financial_year', '2041-42', 'seq', 99703,
  'number', 'MM/2041-42/99703', 'issued_at', '2041-04-30 23:59:59.999999+05:30',
  'issue_date', '2041-04-30'))).*
from public.tax_invoices i where i.id = :'mp_inv';
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay2', 'financial_year', '2041-42', 'seq', 99704,
  'number', 'MM/2041-42/99704', 'issued_at', '2041-05-01 00:00:00+05:30',
  'issue_date', '2041-05-01'))).*
from public.tax_invoices i where i.id = :'mp_inv';
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.numbers(pg_temp.register('{"month": "2041-04"}')),
    pg_temp.numbers(pg_temp.register('{"month": "2041-05"}'))
  ]::text,
  array[array['MM/2041-42/99703'], array['MM/2041-42/99704']]::text,
  'a month is an India month'
);
set local timezone = 'Pacific/Kiritimati';
select is(
  array[
    pg_temp.numbers(pg_temp.register('{"month": "2041-04"}')),
    pg_temp.numbers(pg_temp.register('{"month": "2041-05"}'))
  ]::text,
  array[array['MM/2041-42/99703'], array['MM/2041-42/99704']]::text,
  'also in a session at UTC+14'
);
set local timezone = 'Etc/GMT+12';
select is(
  array[
    pg_temp.numbers(pg_temp.register('{"month": "2041-04"}')),
    pg_temp.numbers(pg_temp.register('{"month": "2041-05"}'))
  ]::text,
  array[array['MM/2041-42/99703'], array['MM/2041-42/99704']]::text,
  'and at UTC-12'
);
reset timezone;
select is(
  pg_temp.numbers(pg_temp.register('{"q": "MM/2041-42/9970"}')),
  array['MM/2041-42/99704', 'MM/2041-42/99703'],
  'every month, newest first'
);

-- A search is taken as written: its % and _ (and \) match only themselves.
select tests.clear_auth();
select tests.create_restaurant('sa703-pct') as pct \gset
update public.restaurants set name = 'Sa703 Half 50%_Off \Cafe' where id = :'pct';
select pg_temp.pay(:'pct') as pct_pay \gset
select number as pct_inv_number from public.tax_invoices where payment_id = :'pct_pay' \gset
select tests.authenticate_as_platform_admin(:'finance');
select is(
  jsonb_build_array(
    pg_temp.numbers(pg_temp.register('{"q": "50%_off"}')),
    pg_temp.numbers(pg_temp.register(jsonb_build_object('q', 'off \cafe'))),
    pg_temp.numbers(pg_temp.register('{"q": "sa703_mh"}')),
    pg_temp.numbers(pg_temp.register('{"q": "sa703%mh"}'))
  ),
  jsonb_build_array(array[:'pct_inv_number'], array[:'pct_inv_number'], '{}'::text[],
    '{}'::text[]),
  'a search''s %, _ and \ are its own characters, never wildcards'
);
select ok(
  (select coalesce(bool_and(strpos(concat_ws(' ', e.r #>> '{document,number}',
       e.r #>> '{document,recipient_legal_name}', e.r #>> '{document,recipient_trade_name}',
       e.r #>> '{document,recipient_gstin}', e.r ->> 'restaurant_name', e.r ->> 'restaurant_slug'),
       '_') > 0), false)
   from jsonb_array_elements(pg_temp.register('{"q": "_"}') -> 'rows') as e(r)),
  'a search for "_" finds only what has one, not every document'
);

select pg_temp.writes() as writes_before \gset
select pg_temp.register(jsonb_build_object('month', :'month', 'q', 'sa703')) as read_again \gset
select pg_temp.writes() as writes_after \gset
select is(:writes_after::numeric - :writes_before::numeric, 0::numeric, 'reading the register writes nothing');
select tests.clear_auth();

-- ─── Pending and held ───────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_list_pending_tax_documents('{}') -> 'counts' as counts_before \gset
select tests.clear_auth();

-- An invoice that failed and waits for its third try, and a payment with no invoice and no try
-- queued (the trigger off, as a bug would leave it).
alter table public.subscription_payments disable trigger issue_tax_invoice;
select pg_temp.pay(:'mh', 58882) as waiting_pay \gset
select pg_temp.pay(:'mh', 58882) as lost_pay \gset
alter table public.subscription_payments enable trigger issue_tax_invoice;
insert into public.tax_document_pending (kind, restaurant_id, payment_id, error, attempts,
  created_at, last_attempt_at)
values ('invoice', :'mh', :'waiting_pay', 'SQLSTATE 23514 (sa703_refused)', 2,
  now() - interval '2 hours', now() - interval '10 minutes')
returning id as waiting_pending \gset
update public.subscription_payments set created_at = now() - interval '3 hours' where id = :'lost_pay';
-- A refund of the waiting payment: its credit note waits for the invoice.
select pg_temp.refund(:'waiting_pay', 10000) as waiting_refund \gset
-- A refund of money from before tax invoices: its credit note is held for the CA.
select pg_temp.bare_pay(:'mh') as before_pay \gset
select pg_temp.refund(:'before_pay', 5000) as held_refund \gset
-- A refund with neither a credit note nor a try queued (its trigger off).
alter table public.subscription_refunds disable trigger issue_credit_note;
select pg_temp.refund(:'mp_pay', 1000) as lost_refund \gset
alter table public.subscription_refunds enable trigger issue_credit_note;

select is(
  array[
    (select d.error || ' ' || coalesce(d.hold, '-') from public.tax_document_pending d
     where d.refund_id = :'waiting_refund' and d.resolved_at is null),
    (select d.error || ' ' || coalesce(d.hold, '-') from public.tax_document_pending d
     where d.refund_id = :'held_refund' and d.resolved_at is null),
    (select count(*)::text from public.tax_document_pending d where d.refund_id = :'lost_refund')
  ],
  array['INVOICE_PENDING -', 'NO_TAX_INVOICE no_tax_invoice', '0'],
  '(the fixtures: one credit note waits for its invoice, one is held, one refund has neither)'
);

select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{"list": "emails"}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{"page": 0}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{"kind": "invoice"}')$$),
    pg_temp.refusal($$select public.platform_list_pending_tax_documents('{"list": "held", "page": 3}')$$)
  ],
  array['INVALID_INPUT list', 'INVALID_INPUT page', 'INVALID_INPUT kind', 'done'],
  'it refuses an unknown list, a bad page or key'
);
select public.platform_list_pending_tax_documents('{}') as invoices \gset
select pg_temp.pending_rows('invoices') as invoice_rows \gset
select is(
  (select jsonb_object_agg(k.key, (k.value)::int - ((:'counts_before'::jsonb) ->> k.key)::int)
   from jsonb_each((:'invoices'::jsonb) -> 'counts') as k),
  '{"invoices": 2, "credit_notes": 1, "held": 1, "refunds": 1}'::jsonb,
  'each list counts what joined it'
);
select is(
  (:'invoices'::jsonb) ->> 'list',
  'invoices',
  'the invoices not issued are the list by default'
);
select is(
  (select jsonb_agg(e.r - 'restaurant_id' - 'restaurant_name' - 'payment' - 'since'
       - 'last_attempt_at' - 'next_attempt_at' order by e.n)
   from jsonb_array_elements(:'invoice_rows'::jsonb) with ordinality as e(r, n)
   where e.r ->> 'restaurant_slug' = 'sa703-mh'),
  jsonb_build_array(
    jsonb_build_object('pending_id', null, 'payment_id', :'lost_pay', 'refund_id', null,
      'restaurant_slug', 'sa703-mh', 'refund', null, 'invoice_number', null, 'error', null,
      'hold', null, 'attempts', null),
    jsonb_build_object('pending_id', :'waiting_pending', 'payment_id', :'waiting_pay',
      'refund_id', null, 'restaurant_slug', 'sa703-mh', 'refund', null, 'invoice_number', null,
      'error', 'SQLSTATE 23514 (sa703_refused)', 'hold', null, 'attempts', 2)
  ),
  'oldest first: the payment with no try queued, then the invoice waiting, with its error and tries'
);
select is(
  (select jsonb_agg(jsonb_build_array(
       (e.r ->> 'since')::timestamptz = (case when e.r ->> 'pending_id' is null
         then now() - interval '3 hours' else now() - interval '2 hours' end),
       (e.r ->> 'last_attempt_at')::timestamptz,
       (e.r ->> 'next_attempt_at')::timestamptz) order by e.n)
   from jsonb_array_elements(:'invoice_rows'::jsonb) with ordinality as e(r, n)
   where e.r ->> 'restaurant_slug' = 'sa703-mh'),
  jsonb_build_array(
    jsonb_build_array(true, null, null),
    jsonb_build_array(true, now() - interval '10 minutes', now() - interval '5 minutes')),
  'since when, the last try, and the next one (5 minutes after a second try); none queued for the other'
);
select is(
  (select e.r -> 'payment' from jsonb_array_elements(:'invoice_rows'::jsonb) as e(r)
   where e.r ->> 'payment_id' = :'waiting_pay'),
  jsonb_build_object('amount_paise', 58882, 'source', 'manual', 'manual_mode', 'upi',
    'razorpay_payment_id', null,
    'paid_at', (select paid_at from public.subscription_payments where id = :'waiting_pay')),
  'with the payment: how much, how, and when the money came'
);

select pg_temp.pending_rows('credit_notes') as waiting_rows \gset
select is(
  (select jsonb_agg(e.r - 'restaurant_id' - 'restaurant_name' - 'since' - 'last_attempt_at'
       - 'next_attempt_at' - 'payment' - 'pending_id')
   from jsonb_array_elements(:'waiting_rows'::jsonb) as e(r)
   where e.r ->> 'restaurant_slug' like 'sa703-%'),
  jsonb_build_array(jsonb_build_object('payment_id', :'waiting_pay', 'refund_id', :'waiting_refund',
    'restaurant_slug', 'sa703-mh',
    'refund', jsonb_build_object('amount_paise', 10000, 'source', 'manual', 'manual_mode', 'upi',
      'razorpay_refund_id', null,
      'refunded_at', (select refunded_at from public.subscription_refunds where id = :'waiting_refund')),
    'invoice_number', null, 'error', 'INVOICE_PENDING', 'hold', null, 'attempts', 1)),
  'a credit note waiting: its refund, no invoice yet to credit, why, and its tries'
);
select is(
  (select (e.r ->> 'next_attempt_at')::timestamptz - (e.r ->> 'last_attempt_at')::timestamptz
   from jsonb_array_elements(:'waiting_rows'::jsonb) as e(r)
   where e.r ->> 'refund_id' = :'waiting_refund'),
  interval '1 minute',
  'tried again a minute after its first try'
);
select pg_temp.pending_rows('held') as held_rows \gset
select is(
  (select jsonb_agg(jsonb_build_array(e.r ->> 'refund_id', e.r ->> 'hold', e.r ->> 'error',
       e.r ->> 'next_attempt_at', e.r ->> 'invoice_number'))
   from jsonb_array_elements(:'held_rows'::jsonb) as e(r)
   where e.r ->> 'restaurant_slug' like 'sa703-%'),
  jsonb_build_array(jsonb_build_array(:'held_refund', 'no_tax_invoice', 'NO_TAX_INVOICE', null, null)),
  'a credit note held for the CA: why, and never tried again'
);
select pg_temp.pending_rows('refunds') as lost_rows \gset
select is(
  (select jsonb_agg(jsonb_build_array(e.r ->> 'refund_id', e.r ->> 'invoice_number',
       e.r ->> 'pending_id', e.r ->> 'error', e.r ->> 'next_attempt_at', e.r #>> '{refund,amount_paise}'))
   from jsonb_array_elements(:'lost_rows'::jsonb) as e(r)
   where e.r ->> 'restaurant_slug' like 'sa703-%'),
  jsonb_build_array(jsonb_build_array(:'lost_refund', :'mp_inv_number', null, null, null, '1000')),
  'a refund with no credit note and no try queued, with the invoice it would credit'
);
select is(
  (select array_agg(distinct e.r ->> 'restaurant_name')
   from jsonb_array_elements(:'invoice_rows'::jsonb) as e(r)
   where e.r ->> 'restaurant_slug' = 'sa703-mh'),
  array[(select name from public.restaurants where id = :'mh')],
  'each with its restaurant''s name'
);

-- Resolved: issued at its next try, it leaves the list.
select tests.clear_auth();
select private.retry_tax_invoice(:'waiting_pay');
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    (select count(*)::int from jsonb_array_elements(
       pg_temp.pending_rows('invoices')) as e(r)
     where e.r ->> 'payment_id' = :'waiting_pay'),
    (select count(*)::int from jsonb_array_elements(
       pg_temp.pending_rows('credit_notes')) as e(r)
     where e.r ->> 'refund_id' = :'waiting_refund')
  ],
  array[0, 0],
  'an invoice issued leaves the list, and so does the credit note that waited for it'
);

select pg_temp.writes() as writes_before \gset
select public.platform_list_pending_tax_documents('{"list": "held"}') as read_again \gset
select pg_temp.writes() as writes_after \gset
select is(:writes_after::numeric - :writes_before::numeric, 0::numeric, 'reading the lists writes nothing');
select tests.clear_auth();

select * from finish();
rollback;
