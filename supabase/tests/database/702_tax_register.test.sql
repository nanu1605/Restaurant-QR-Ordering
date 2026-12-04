-- The registers (docs/DECISIONS.md SA-112, SA-103): the team's register of the tax invoices and
-- credit notes issued in a period, by India date (a month or a financial year ends at midnight
-- India time, whatever the session's time zone), page by page; the stored PDFs a few at a time (the
-- signed copy where there is one, else the unsigned one); a restaurant's own documents for its data
-- export, and only the PDFs that restaurant receives (never the unsigned copy of one waiting to be
-- signed); who may call each; and that they only read. Numbers drawn from the series are never
-- compared with written ones: other tests and e2e runs share them. The copies made here for the
-- boundaries are numbered in the financial years 2040-41 to 2042-43, which nothing else uses.
-- Restaurants here are named sa702-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa702-admin@example.test') as admin \gset
select tests.create_platform_admin('sa702-finance@example.test') as finance \gset
select tests.create_platform_admin('sa702-sales@example.test') as sales \gset
select tests.create_platform_admin('sa702-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

select '23AABCS1702K1Z' || private.gstin_check_character('23AABCS1702K1Z') as gstin_sez \gset

-- Unregistered in Madhya Pradesh, as MenuMesh is: CGST and SGST.
select tests.create_restaurant('sa702-mp') as mp \gset
select tests.add_member(:'mp', 'owner', 'sa702owner') as owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'mp', 'Sa702 Kitchen Private Limited', '12 MG Road', 'Indore', '23', '452001');
-- Registered in Maharashtra: IGST.
select tests.create_restaurant('sa702-mh') as mh \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode
) values (:'mh', 'Sa702 Foods LLP', '27AAPFU0939F1ZV', '1 FC Road', 'Pune', '27', '411004');
-- An SEZ unit in Madhya Pradesh: IGST all the same.
select tests.create_restaurant('sa702-sez') as sez \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode, is_sez
) values (:'sez', 'Sa702 SEZ Kitchens Private Limited', :'gstin_sez', 'Plot 4, IT SEZ', 'Indore',
  '23', '452010', true);

-- Tax invoices began before every day used here; documents are signed on the PC unless a copy
-- here says otherwise.
update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing = 'pc_batch'
where id = 1;

-- A payment recorded by hand (its trigger issues the invoice); returns its id.
create function pg_temp.pay(p_restaurant uuid) returns uuid language sql as $$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', 106082, now())
  returning id;
$$;
-- A payment recorded as before tax invoices (no invoice issued), for the copies below.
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
create function pg_temp.pdf(p_body text) returns bytea language sql as $$
  select convert_to('%PDF-1.7' || chr(10) || p_body || chr(10) || '%%EOF' || chr(10), 'UTF8');
$$;
-- The ids of a register page, in its order.
create function pg_temp.ids(p_page jsonb) returns uuid[] language sql as $$
  select coalesce(array_agg((e.d ->> 'id')::uuid order by e.n), '{}')
  from jsonb_array_elements(p_page -> 'documents') with ordinality as e(d, n);
$$;
-- The ids of a json array of PDFs, in its order.
create function pg_temp.pdf_ids(p_pdfs jsonb) returns uuid[] language sql as $$
  select coalesce(array_agg((e.d ->> 'id')::uuid order by e.n), '{}')
  from jsonb_array_elements(p_pdfs) with ordinality as e(d, n);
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
grant execute on function pg_temp.refusal(text) to authenticated, service_role, anon;
-- The rows this transaction has written, read just before and just after a call (693's way).
create function pg_temp.writes() returns numeric language sql as $$
  select coalesce(sum(t.n_tup_ins + t.n_tup_upd + t.n_tup_del), 0)
  from pg_stat_xact_user_tables t
  where t.schemaname !~ '^pg_temp';
$$;
grant execute on function pg_temp.writes() to authenticated;

-- Issued now: an invoice of each restaurant, and a credit note for Rs 300 of the first, by hand.
select pg_temp.pay(:'mp') as mp_pay \gset
select pg_temp.pay(:'mh') as mh_pay \gset
select pg_temp.pay(:'sez') as sez_pay \gset
select id as mp_inv, number as mp_inv_number, issue_date as mp_inv_date
from public.tax_invoices where payment_id = :'mp_pay' \gset
select id as mh_inv from public.tax_invoices where payment_id = :'mh_pay' \gset
select id as sez_inv from public.tax_invoices where payment_id = :'sez_pay' \gset
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'mp_pay', 30000, now(), 'upi', 'Sa702 refund', gen_random_uuid())
returning id as mp_refund \gset
select id as mp_note from public.tax_credit_notes where refund_id = :'mp_refund' \gset
-- The months they fall in (a run across midnight on a month's last day still finds them all).
select date_trunc('month', min(d))::date as now_from,
  (date_trunc('month', max(d)) + interval '1 month - 1 day')::date as now_to
from (
  select issue_date as d from public.tax_invoices where id in (:'mp_inv', :'mh_inv', :'sez_inv')
  union all select issue_date from public.tax_credit_notes where id = :'mp_note'
) as w \gset

-- Copies of the first invoice issued at the edges of months and years, each for a payment of its
-- own (the second replaces the first, as a reissue does, for the same payment), and a credit note
-- against one of them. Their signing modes vary for the PDFs below.
select pg_temp.bare_pay(:'mp') as fx_pay1 \gset
select pg_temp.bare_pay(:'mp') as fx_pay2 \gset
select pg_temp.bare_pay(:'mp') as fx_pay3 \gset
select pg_temp.bare_pay(:'mp') as fx_pay4 \gset
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay1', 'financial_year', '2040-41', 'seq', 99001,
  'number', 'MM/2040-41/99001', 'issued_at', '2041-03-31 23:59:59.999999+05:30',
  'issue_date', '2041-03-31', 'signing_mode', 'pc_batch'))).*
from public.tax_invoices i where i.id = :'mp_inv'
returning id as fx_mar \gset
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay2', 'financial_year', '2041-42', 'seq', 99001,
  'number', 'MM/2041-42/99001', 'issued_at', '2041-04-01 00:00:00+05:30',
  'issue_date', '2041-04-01', 'signing_mode', 'pc_batch'))).*
from public.tax_invoices i where i.id = :'mp_inv'
returning id as fx_apr1, number as fx_apr1_number \gset
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay2', 'replaces_invoice_id', :'fx_apr1',
  'financial_year', '2041-42', 'seq', 99002, 'number', 'MM/2041-42/99002',
  'issued_at', '2041-04-30 23:59:59.999999+05:30', 'issue_date', '2041-04-30',
  'signing_mode', 'pc_batch'))).*
from public.tax_invoices i where i.id = :'mp_inv'
returning id as fx_apr30, number as fx_apr30_number \gset
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay3', 'financial_year', '2041-42', 'seq', 99003,
  'number', 'MM/2041-42/99003', 'issued_at', '2041-05-01 00:00:00+05:30',
  'issue_date', '2041-05-01', 'signing_mode', 'none'))).*
from public.tax_invoices i where i.id = :'mp_inv'
returning id as fx_may1, number as fx_may1_number \gset
insert into public.tax_credit_notes
select (jsonb_populate_record(c, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay2', 'invoice_id', :'fx_apr1',
  'invoice_number', :'fx_apr1_number', 'invoice_financial_year', '2041-42',
  'invoice_issue_date', '2041-04-01', 'financial_year', '2041-42', 'seq', 99001,
  'number', 'CN/2041-42/99001', 'issued_at', '2041-04-15 12:00:00+05:30',
  'issue_date', '2041-04-15', 'refund_id', null, 'reason', 'invoice_error',
  'client_request_id', gen_random_uuid(), 'signing_mode', 'remote'))).*
from public.tax_credit_notes c where c.id = :'mp_note'
returning id as fx_note \gset
-- In 2042-43, alone: a copy whose PDF is the largest the files table takes (2 MiB).
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'payment_id', :'fx_pay4', 'financial_year', '2042-43', 'seq', 99001,
  'number', 'MM/2042-43/99001', 'issued_at', '2042-06-01 10:00:00+05:30',
  'issue_date', '2042-06-01', 'signing_mode', 'pc_batch'))).*
from public.tax_invoices i where i.id = :'mp_inv'
returning id as fx_big \gset

-- ─── 1. Who may call them ───────────────────────────────────────────────────
select is(
  array[
    has_function_privilege('authenticated',
      'public.platform_tax_register(date, date, text, integer)', 'execute'),
    has_function_privilege('authenticated', 'public.platform_tax_document_pdfs(uuid[])', 'execute'),
    has_function_privilege('anon', 'public.platform_tax_register(date, date, text, integer)', 'execute'),
    has_function_privilege('anon', 'public.platform_tax_document_pdfs(uuid[])', 'execute'),
    has_function_privilege('service_role', 'public.restaurant_export_tax_documents(uuid)', 'execute'),
    has_function_privilege('service_role',
      'public.restaurant_export_tax_document_pdfs(uuid, uuid[])', 'execute'),
    has_function_privilege('authenticated', 'public.restaurant_export_tax_documents(uuid)', 'execute'),
    has_function_privilege('authenticated',
      'public.restaurant_export_tax_document_pdfs(uuid, uuid[])', 'execute'),
    has_function_privilege('anon', 'public.restaurant_export_tax_documents(uuid)', 'execute'),
    has_function_privilege('authenticated',
      'private.tax_register_documents(date, date, uuid, text, integer)', 'execute'),
    has_function_privilege('authenticated', 'private.tax_document_copies(uuid[], uuid, boolean)',
      'execute'),
    has_function_privilege('authenticated',
      'private.tax_document_copies_json(uuid[], uuid, boolean)', 'execute')
  ],
  array[true, true, false, false, true, true, false, false, false, false, false, false],
  'the registers are for signed-in users, checked inside; the export''s readers are the server''s'
);
select is(
  (select array_agg(p.proname::text || ':' || p.provolatile::text order by p.proname)
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'private')
     and p.proname in ('platform_tax_register', 'platform_tax_document_pdfs',
       'restaurant_export_tax_documents', 'restaurant_export_tax_document_pdfs',
       'tax_register_documents', 'tax_document_copies', 'tax_document_copies_json')),
  array['platform_tax_document_pdfs:s', 'platform_tax_register:s',
    'restaurant_export_tax_document_pdfs:s', 'restaurant_export_tax_documents:s',
    'tax_document_copies:s', 'tax_document_copies_json:s', 'tax_register_documents:s'],
  'every one of them is stable: it only reads'
);

select tests.authenticate_as_platform_admin(:'sales');
select is(
  array[
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30')$$),
    pg_temp.refusal(format($$select public.platform_tax_document_pdfs(array[%L]::uuid[])$$, :'fx_apr1'))
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'Sales reads neither the register nor its PDFs'
);
select tests.authenticate_as_platform_admin(:'support');
select is(
  array[
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30')$$),
    pg_temp.refusal(format($$select public.platform_tax_document_pdfs(array[%L]::uuid[])$$, :'fx_apr1'))
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'nor does Support'
);
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select is(
  pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30')$$),
  'MFA_REQUIRED',
  'Finance needs its second factor first'
);
select tests.authenticate_as(:'owner');
select is(
  array[
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30')$$),
    pg_temp.refusal(format($$select public.platform_tax_document_pdfs(array[%L]::uuid[])$$, :'fx_apr1'))
  ],
  array['FORBIDDEN', 'FORBIDDEN'],
  'the restaurant''s owner reads neither: its own documents come through its pages and its export'
);
select throws_ok(format('select public.restaurant_export_tax_documents(%L)', :'mp'), '42501', null,
  'nor calls the export''s readers');
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok(format('select public.restaurant_export_tax_documents(%L)', :'mp'), '42501', null,
  'which an Admin can''t call either:');
select throws_ok(
  format('select public.restaurant_export_tax_document_pdfs(%L, array[%L]::uuid[])', :'mp', :'fx_apr1'),
  '42501', null, 'they are the server''s, as it builds an export');
select tests.as_anon();
select throws_ok($$select public.platform_tax_register('2041-04-01', '2041-04-30')$$, '42501', null,
  'and no one signed out calls the register');
select tests.clear_auth();

-- ─── 2. What a row says ─────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register(:'now_from', :'now_to', null, 2000) as now_page \gset
select tests.clear_auth();
select is(
  (select array_agg((e.d ->> 'id')::uuid order by e.n)
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') with ordinality as e(d, n)
   where e.d ->> 'restaurant_id' in (:'mp', :'mh', :'sez')),
  array[:'mp_inv', :'mh_inv', :'sez_inv', :'mp_note']::uuid[],
  'Finance reads the month''s invoices in number order, then its credit notes'
);
select is(
  (select d - array['id', 'issued_at', 'restaurant_id', 'number', 'issue_date', 'financial_year',
     'paid_on', 'signing_mode']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'mp_inv'),
  jsonb_build_object(
    'kind', 'invoice', 'recipient_legal_name', 'Sa702 Kitchen Private Limited',
    'recipient_trade_name', null, 'recipient_gstin', null, 'recipient_is_sez', false,
    'place_of_supply_code', '23', 'place_of_supply_name', 'Madhya Pradesh', 'supply_type', 'intra',
    'purpose', 'subscription',
    'description', (select description from public.tax_invoices where id = :'mp_inv'),
    'sac', '998313', 'rate_bps', 1800, 'taxable_paise', 89900, 'cgst_paise', 8091,
    'sgst_paise', 8091, 'igst_paise', 0, 'total_paise', 106082, 'review_reasons', '[]'::jsonb,
    'unsigned_size', null, 'signed_size', null, 'payment_source', 'manual', 'payment_mode', 'upi',
    'razorpay_payment_id', null, 'replaces_number', null, 'credited_paise', 30000,
    'invoice_number', null, 'invoice_issue_date', null, 'invoice_total_paise', null,
    'reason', null, 'refund_source', null, 'razorpay_refund_id', null, 'refund_mode', null,
    'refunded_on', null),
  'an invoice: its copy''s recipient, place of supply, line and amounts, its payment, what its '
    || 'credit notes credit, and no PDF yet'
);
select is(
  (select array[d ->> 'number', d ->> 'issue_date', d ->> 'financial_year', d ->> 'paid_on',
     d ->> 'signing_mode']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'mp_inv'),
  (select array[i.number, i.issue_date::text, i.financial_year,
     (p.paid_at at time zone 'Asia/Kolkata')::date::text, i.signing_mode]
   from public.tax_invoices i join public.subscription_payments p on p.id = i.payment_id
   where i.id = :'mp_inv'),
  'its number, date and year as issued, and the India day its money came'
);
select is(
  (select array[d ->> 'recipient_gstin', d ->> 'place_of_supply_code', d ->> 'supply_type',
     d ->> 'igst_paise', d ->> 'cgst_paise', d ->> 'recipient_is_sez']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'mh_inv'),
  array['27AAPFU0939F1ZV', '27', 'inter', '16182', '0', 'false'],
  'a registered restaurant in another state: its GSTIN and IGST'
);
select is(
  (select array[d ->> 'recipient_gstin', d ->> 'place_of_supply_code', d ->> 'supply_type',
     d ->> 'igst_paise', d ->> 'recipient_is_sez']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'sez_inv'),
  array[:'gstin_sez', '23', 'inter', '16182', 'true'],
  'an SEZ unit in Madhya Pradesh: IGST, and marked SEZ'
);
select is(
  (select d - array['id', 'issued_at', 'restaurant_id', 'number', 'issue_date', 'financial_year',
     'refunded_on', 'signing_mode', 'invoice_number', 'invoice_issue_date', 'description']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'mp_note'),
  jsonb_build_object(
    'kind', 'credit_note', 'recipient_legal_name', 'Sa702 Kitchen Private Limited',
    'recipient_trade_name', null, 'recipient_gstin', null, 'recipient_is_sez', false,
    'place_of_supply_code', '23', 'place_of_supply_name', 'Madhya Pradesh', 'supply_type', 'intra',
    'purpose', 'subscription', 'sac', '998313', 'rate_bps', 1800, 'taxable_paise', 25424,
    'cgst_paise', 2288, 'sgst_paise', 2288, 'igst_paise', 0, 'total_paise', 30000,
    'review_reasons', '[]'::jsonb, 'unsigned_size', null, 'signed_size', null,
    'payment_source', null, 'payment_mode', null, 'razorpay_payment_id', null, 'paid_on', null,
    'replaces_number', null, 'credited_paise', null, 'invoice_total_paise', 106082,
    'reason', 'refund', 'refund_source', 'manual', 'razorpay_refund_id', null,
    'refund_mode', 'upi'),
  'a credit note: what it credits, the invoice''s total, and how the money went back'
);
select is(
  (select array[d ->> 'invoice_number', d ->> 'invoice_issue_date', d ->> 'refunded_on']
   from jsonb_array_elements(:'now_page'::jsonb -> 'documents') as d where d ->> 'id' = :'mp_note'),
  array[:'mp_inv_number', :'mp_inv_date',
    (select (refunded_at at time zone 'Asia/Kolkata')::date::text
     from public.subscription_refunds where id = :'mp_refund')],
  'with the number and date of the invoice it credits, and the India day of the refund'
);

-- ─── 3. Months and years end at midnight in India ──────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register('2041-03-01', '2041-03-31') as march \gset
select public.platform_tax_register('2041-04-01', '2041-04-30') as april \gset
select public.platform_tax_register('2041-05-01', '2041-05-31') as may \gset
select public.platform_tax_register('2040-04-01', '2041-03-31') as fy4041 \gset
select public.platform_tax_register('2041-04-01', '2042-03-31') as fy4142 \gset
select public.platform_tax_register('2041-04-15', '2041-04-15') as one_day \gset
select tests.clear_auth();
select is(pg_temp.ids(:'march'), array[:'fx_mar']::uuid[],
  'March 2041 ends with the invoice of 23:59:59.999999 on the 31st, India time');
select is(pg_temp.ids(:'april'), array[:'fx_apr1', :'fx_apr30', :'fx_note']::uuid[],
  'April starts at midnight on the 1st and ends with 23:59:59.999999 on the 30th: invoices first, '
    || 'then the credit note');
select is(pg_temp.ids(:'may'), array[:'fx_may1']::uuid[], 'May starts at midnight on the 1st');
select is(pg_temp.ids(:'fy4041'), array[:'fx_mar']::uuid[], '2040-41 ends on 31 March');
select is(pg_temp.ids(:'fy4142'), array[:'fx_apr1', :'fx_apr30', :'fx_may1', :'fx_note']::uuid[],
  'and 2041-42 starts on 1 April');
select is(pg_temp.ids(:'one_day'), array[:'fx_note']::uuid[], 'a single day is a period too');
select is(
  array[(:'april'::jsonb ->> 'next'), (:'fy4142'::jsonb ->> 'next')],
  array[null, null]::text[],
  'a period that fits one page says no page follows'
);

-- The same in other session time zones: the database's clock, not the session's, decides.
set local timezone = 'Pacific/Kiritimati';
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register('2041-03-01', '2041-03-31') as march_kiritimati \gset
select public.platform_tax_register('2041-04-01', '2041-04-30') as april_kiritimati \gset
select tests.clear_auth();
set local timezone = 'Etc/GMT+12';
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register('2041-04-01', '2041-04-30') as april_minus12 \gset
select public.platform_tax_register('2041-05-01', '2041-05-31') as may_minus12 \gset
select tests.clear_auth();
reset timezone;
select is(pg_temp.ids(:'march_kiritimati'), array[:'fx_mar']::uuid[],
  'the same March in a session at UTC+14,');
select is(pg_temp.ids(:'april_kiritimati'), array[:'fx_apr1', :'fx_apr30', :'fx_note']::uuid[],
  'the same April there');
select is(pg_temp.ids(:'april_minus12'), array[:'fx_apr1', :'fx_apr30', :'fx_note']::uuid[],
  'and in a session at UTC-12,');
select is(pg_temp.ids(:'may_minus12'), array[:'fx_may1']::uuid[], 'the same May');
select is(
  (select array_agg(e.d ->> 'issue_date' order by e.n)
   from jsonb_array_elements(:'april_minus12'::jsonb -> 'documents') with ordinality as e(d, n)),
  array['2041-04-01', '2041-04-30', '2041-04-15'],
  'each with its India date'
);

-- ─── 4. Pages ───────────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register('2041-04-01', '2042-03-31', null, 2) as page1 \gset
select public.platform_tax_register('2041-04-01', '2042-03-31', :'page1'::jsonb ->> 'next', 2)
  as page2 \gset
select public.platform_tax_register('2041-04-01', '2042-03-31', null, 3) as three1 \gset
select public.platform_tax_register('2041-04-01', '2042-03-31', :'three1'::jsonb ->> 'next', 3)
  as three2 \gset
select public.platform_tax_register('2041-04-01', '2042-03-31', 'CN/2041-42/99001') as after_note \gset
select public.platform_tax_register('2041-04-01', '2042-03-31', 'MM/2040-41/99999') as after_old \gset
select tests.clear_auth();
select is(
  array[pg_temp.ids(:'page1'), pg_temp.ids(:'page2')],
  array[array[:'fx_apr1', :'fx_apr30'], array[:'fx_may1', :'fx_note']]::uuid[],
  'two a page: the first two, then the rest'
);
select is(
  array[:'page1'::jsonb ->> 'next', :'page2'::jsonb ->> 'next'],
  array[:'fx_apr30_number', null],
  'the first page names its last number for the next; the last page names none'
);
select is(
  array[pg_temp.ids(:'three1')::text, pg_temp.ids(:'three2')::text, :'three1'::jsonb ->> 'next',
    :'three2'::jsonb ->> 'next'],
  array[array[:'fx_apr1', :'fx_apr30', :'fx_may1']::uuid[]::text, array[:'fx_note']::uuid[]::text,
    :'fx_may1_number', null],
  'three a page: a page ends with the last invoice, and the next starts with the credit notes'
);
select is(pg_temp.ids(:'after_note'), '{}'::uuid[], 'after the last credit note, nothing');
select is(pg_temp.ids(:'after_old'), array[:'fx_apr1', :'fx_apr30', :'fx_may1', :'fx_note']::uuid[],
  'after a number of an earlier year, everything of this one');
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30', null, 0)$$),
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30', null, 2001)$$),
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30', null, null)$$),
    pg_temp.refusal(
      $$select public.platform_tax_register('2041-04-01', '2041-04-30', 'MM-2041-42-99001')$$),
    pg_temp.refusal(
      $$select public.platform_tax_register('2041-04-01', '2041-04-30', 'MMH/2026-27/001')$$),
    pg_temp.refusal($$select public.platform_tax_register('2041-04-30', '2041-04-01')$$),
    pg_temp.refusal($$select public.platform_tax_register(null, '2041-04-30')$$),
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', null)$$),
    pg_temp.refusal($$select public.platform_tax_register('2041-04-01', '2041-04-30', null, 2000)$$)
  ],
  array['INVALID_INPUT limit', 'INVALID_INPUT limit', 'INVALID_INPUT limit', 'INVALID_INPUT after',
    'INVALID_INPUT after', 'INVALID_INPUT period', 'INVALID_INPUT period', 'INVALID_INPUT period',
    'done'],
  'a page holds 1 to 2000; the cursor is a document number; a period needs both days, in order'
);
select tests.clear_auth();

-- ─── 5. The stored PDFs, for the archive ────────────────────────────────────
-- The April invoice is signed (both copies stored); the one replacing it waits to be signed (its
-- unsigned copy only); May's isn't signed (signing none: its unsigned copy is the one the
-- restaurant receives); the credit note waits for a signing service; March's has no PDF at all.
insert into public.tax_document_files (invoice_id, variant, bytes) values
  (:'fx_apr1', 'unsigned', pg_temp.pdf('Sa702 April unsigned')),
  (:'fx_apr1', 'signed', pg_temp.pdf('Sa702 April unsigned') || convert_to('% signed', 'UTF8')),
  (:'fx_apr30', 'unsigned', pg_temp.pdf('Sa702 April 30 unsigned')),
  (:'fx_may1', 'unsigned', pg_temp.pdf('Sa702 May unsigned')),
  (:'mh_inv', 'unsigned', pg_temp.pdf('Sa702 Pune unsigned')),
  (:'mh_inv', 'signed', pg_temp.pdf('Sa702 Pune unsigned') || convert_to('% signed', 'UTF8')),
  (:'fx_big', 'unsigned', '\x255044462d'::bytea || decode(repeat('41', 2097152 - 5), 'hex'));
insert into public.tax_document_files (credit_note_id, variant, bytes) values
  (:'fx_note', 'unsigned', pg_temp.pdf('Sa702 note unsigned'));

select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_register('2041-04-01', '2042-03-31') as sized \gset
select pg_temp.writes() as writes_before \gset
select public.platform_tax_document_pdfs(
  array[:'fx_mar', :'fx_apr30', :'fx_apr1', gen_random_uuid(), :'fx_may1', :'fx_note']::uuid[]
) as pdfs \gset
select pg_temp.writes() as writes_after \gset
select tests.clear_auth();
select is(
  (select array_agg(
     array[e.d ->> 'id', coalesce(e.d ->> 'unsigned_size', '-'), coalesce(e.d ->> 'signed_size', '-')]
     order by e.n)
   from jsonb_array_elements(:'sized'::jsonb -> 'documents') with ordinality as e(d, n)),
  array[
    array[:'fx_apr1', octet_length(pg_temp.pdf('Sa702 April unsigned'))::text,
      (octet_length(pg_temp.pdf('Sa702 April unsigned')) + 8)::text],
    array[:'fx_apr30', octet_length(pg_temp.pdf('Sa702 April 30 unsigned'))::text, '-'],
    array[:'fx_may1', octet_length(pg_temp.pdf('Sa702 May unsigned'))::text, '-'],
    array[:'fx_note', octet_length(pg_temp.pdf('Sa702 note unsigned'))::text, '-']],
  'the register gives each stored PDF''s size, so an archive is weighed before a byte is read'
);
select is(
  pg_temp.pdf_ids(:'pdfs'),
  array[:'fx_apr30', :'fx_apr1', :'fx_may1', :'fx_note']::uuid[],
  'the PDFs come in the order asked; a document with none, or no such document, is left out'
);
select is(
  (select array_agg(array[e.d ->> 'kind', e.d ->> 'variant', e.d ->> 'deliverable'] order by e.n)
   from jsonb_array_elements(:'pdfs'::jsonb) with ordinality as e(d, n)),
  array[array['invoice', 'unsigned', 'false'], array['invoice', 'signed', 'true'],
    array['invoice', 'unsigned', 'true'], array['credit_note', 'unsigned', 'false']],
  'each the signed copy where there is one, else the unsigned one, saying whether it is the copy '
    || 'the restaurant receives'
);
select is(
  (select array_agg(
     (decode(e.d ->> 'pdf', 'base64') = f.bytes and e.d ->> 'sha256' = f.sha256
      and e.d ->> 'number' = coalesce(i.number, c.number)) order by e.n)
   from jsonb_array_elements(:'pdfs'::jsonb) with ordinality as e(d, n)
   join public.tax_document_files f
     on (f.invoice_id = (e.d ->> 'id')::uuid or f.credit_note_id = (e.d ->> 'id')::uuid)
       and f.variant = e.d ->> 'variant'
   left join public.tax_invoices i on i.id = (e.d ->> 'id')::uuid
   left join public.tax_credit_notes c on c.id = (e.d ->> 'id')::uuid),
  array[true, true, true, true],
  'each as stored, byte for byte, with its SHA-256 and number'
);
select is(:'writes_after'::numeric, :'writes_before'::numeric, 'reading them writes nothing');

select tests.authenticate_as_platform_admin(:'admin');
select is(
  array[
    pg_temp.refusal($$select public.platform_tax_document_pdfs('{}'::uuid[])$$),
    pg_temp.refusal($$select public.platform_tax_document_pdfs(null)$$),
    pg_temp.refusal(format($$select public.platform_tax_document_pdfs(array[%L, null]::uuid[])$$,
      :'fx_apr1')),
    pg_temp.refusal($$select public.platform_tax_document_pdfs(
      array(select gen_random_uuid() from generate_series(1, 101)))$$),
    pg_temp.refusal(format($$select public.platform_tax_document_pdfs(array_fill(%L::uuid, array[9]))$$,
      :'fx_big')),
    pg_temp.refusal(format(
      $$select jsonb_array_length(public.platform_tax_document_pdfs(array_fill(%L::uuid, array[8])))$$,
      :'fx_big')),
    pg_temp.refusal($$select public.platform_tax_document_pdfs(
      array(select gen_random_uuid() from generate_series(1, 100)))$$)
  ],
  array['INVALID_INPUT ids', 'INVALID_INPUT ids', 'INVALID_INPUT ids', 'INVALID_INPUT ids',
    'INVALID_INPUT size', 'done', 'done'],
  'an Admin reads them too, 1 to 100 documents and at most 16 MiB a call'
);
select tests.clear_auth();

-- ─── 6. A restaurant's own, for its data export (the server) ───────────────
select tests.as_service_role();
select public.restaurant_export_tax_documents(:'mp') as mp_docs \gset
select public.restaurant_export_tax_documents(:'mh') as mh_docs \gset
select public.restaurant_export_tax_document_pdfs(:'mp',
  array[:'fx_mar', :'fx_apr1', :'fx_apr30', :'fx_may1', :'fx_note', :'mh_inv', :'mp_inv']::uuid[]
) as mp_pdfs \gset
select public.restaurant_export_tax_document_pdfs(:'mh', array[:'mh_inv', :'fx_apr1']::uuid[])
  as mh_pdfs \gset
select tests.clear_auth();
select is(
  (select array_agg((e.d ->> 'id')::uuid order by e.n)
   from jsonb_array_elements(:'mp_docs'::jsonb) with ordinality as e(d, n)),
  array[:'mp_inv', :'fx_mar', :'fx_apr1', :'fx_apr30', :'fx_may1', :'fx_big', :'mp_note',
    :'fx_note']::uuid[],
  'a restaurant''s export lists every document of its own, whenever issued: the invoices by year '
    || 'and number, then the credit notes'
);
select is(
  (select array_agg((e.d ->> 'id')::uuid) from jsonb_array_elements(:'mh_docs'::jsonb) as e(d)),
  array[:'mh_inv']::uuid[],
  'and nothing of another restaurant'
);
select is(
  (select array_agg(array[e.d ->> 'replaces_number', e.d ->> 'credited_paise'] order by e.n)
   from jsonb_array_elements(:'mp_docs'::jsonb) with ordinality as e(d, n)
   where e.d ->> 'id' in (:'fx_apr1', :'fx_apr30')),
  array[array[null, '30000'], array[:'fx_apr1_number', '0']],
  'an invoice says which it replaces, and what its credit notes credit'
);
select is(
  (select array_agg(array[e.d ->> 'id', e.d ->> 'variant'] order by e.n)
   from jsonb_array_elements(:'mp_pdfs'::jsonb) with ordinality as e(d, n)),
  array[array[:'fx_apr1', 'signed'], array[:'fx_may1', 'unsigned']],
  'only the PDFs the restaurant receives: the signed copy of a signed document, the unsigned one of '
    || 'a document that isn''t signed; never the unsigned copy of one waiting to be signed (by the '
    || 'PC or by a service), nothing for one with no PDF, and nothing of another restaurant'
);
select is(
  (select bool_and(e.d ->> 'deliverable' = 'true'
     and decode(e.d ->> 'pdf', 'base64') = f.bytes and e.d ->> 'sha256' = f.sha256)
   from jsonb_array_elements(:'mp_pdfs'::jsonb) as e(d)
   join public.tax_document_files f
     on (f.invoice_id = (e.d ->> 'id')::uuid or f.credit_note_id = (e.d ->> 'id')::uuid)
       and f.variant = e.d ->> 'variant'),
  true,
  'each as stored, byte for byte'
);
select is(
  (select array_agg(array[e.d ->> 'id', e.d ->> 'variant'])
   from jsonb_array_elements(:'mh_pdfs'::jsonb) as e(d)),
  array[array[:'mh_inv', 'signed']],
  'another restaurant gets its own signed copy, and none of the first''s'
);
select tests.as_service_role();
select is(
  array[
    pg_temp.refusal('select public.restaurant_export_tax_documents(null)'),
    pg_temp.refusal(format('select public.restaurant_export_tax_document_pdfs(null, array[%L]::uuid[])',
      :'fx_apr1')),
    pg_temp.refusal(format($$select public.restaurant_export_tax_document_pdfs(%L, '{}'::uuid[])$$, :'mp')),
    pg_temp.refusal(format(
      $$select public.restaurant_export_tax_document_pdfs(%L, array_fill(%L::uuid, array[9]))$$,
      :'mp', :'fx_big'))
  ],
  array['INVALID_INPUT restaurant', 'INVALID_INPUT restaurant', 'INVALID_INPUT ids', 'done'],
  'the export names its restaurant and a few documents; a copy it doesn''t receive weighs nothing'
);
select tests.clear_auth();

select * from finish();
rollback;
