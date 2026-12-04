-- The PDFs of tax invoices and credit notes, and the emails waiting for them (docs/DECISIONS.md
-- SA-103, SA-107, SA-109): what the copies keep for the PDF (when an invoice's payment was made,
-- how a refund went back), the files table's rules, storing the unsigned copy once, the outbox row
-- that comes with the copy a restaurant receives, who gets which copy, who reads what, Health.
-- Numbers are never compared: other tests and e2e runs share the series. Restaurants here are named
-- sa698-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa698-admin@example.test') as admin \gset
select tests.create_platform_admin('sa698-finance@example.test') as finance \gset
select tests.create_platform_admin('sa698-sales@example.test') as sales \gset
select tests.create_platform_admin('sa698-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

select tests.create_restaurant('sa698-a') as rest \gset
select tests.add_member(:'rest', 'owner', 'sa698owner') as owner \gset
select tests.add_member(:'rest', 'manager', 'sa698mgr') as manager \gset
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode)
values (:'rest', 'Sa698 Kitchen Private Limited', '1 MG Road', 'Indore', '23', '452001');
select tests.create_restaurant('sa698-b') as other \gset
select tests.add_member(:'other', 'owner', 'sa698other') as other_owner \gset

-- Tax invoices began before every day used here; documents are signed on the PC unless a section
-- says otherwise.
update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing = 'pc_batch'
where id = 1;

create function pg_temp.charged(p_sub text, p_payment jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'event', 'subscription.charged',
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'subscription', jsonb_build_object('entity', jsonb_build_object(
        'id', p_sub, 'status', 'active',
        'current_start', extract(epoch from now())::bigint,
        'current_end', extract(epoch from now() + interval '30 days')::bigint)),
      'payment', jsonb_build_object('entity', p_payment)));
$$;
create function pg_temp.link_paid(p_restaurant uuid, p_payment jsonb, p_created bigint)
returns jsonb language sql as $$
  select jsonb_build_object(
    'event', 'payment_link.paid',
    'created_at', p_created,
    'payload', jsonb_build_object(
      'payment_link', jsonb_build_object('entity', jsonb_build_object(
        'id', 'plink_Sa698', 'amount', p_payment -> 'amount',
        'notes', jsonb_build_object('restaurant_id', p_restaurant, 'purpose', 'setup_fee',
          'list_price_paise', '99900', 'discount_paise', '50000'))),
      'payment', jsonb_build_object('entity', p_payment)));
$$;
create function pg_temp.invoice(p_payment uuid) returns public.tax_invoices language sql as $$
  select * from public.tax_invoices where payment_id = p_payment and replaces_invoice_id is null;
$$;
-- A small file shaped like a PDF.
create function pg_temp.pdf(p_body text) returns bytea language sql as $$
  select convert_to('%PDF-1.7' || chr(10) || p_body || chr(10) || '%%EOF' || chr(10), 'UTF8');
$$;
create function pg_temp.store(p_kind text, p_id uuid, p_bytes bytea) returns jsonb language sql as $$
  select public.store_unsigned_tax_document(p_kind, p_id, encode(p_bytes, 'base64'));
$$;
create function pg_temp.got(p_kind text, p_id uuid, p_variant text default null) returns text
language sql as $$
  select coalesce(r ->> 'variant', 'none') || ':' || coalesce(r ->> 'deliverable', '-')
  from (select public.tax_document_pdf(p_kind, p_id, p_variant) as r) as x;
$$;
grant execute on function pg_temp.got(text, uuid, text) to authenticated, service_role;
grant execute on function pg_temp.store(text, uuid, bytea) to authenticated, service_role;

-- ─── 1. What the copies keep for the PDF ────────────────────────────────────
-- A payment recorded by hand: paid on the day it was received.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'rest', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'bank_transfer', 'billing_cycle', 'monthly',
  'period_start', '2026-12-04', 'period_end', '2027-01-03',
  'received_on', ((now() at time zone 'Asia/Kolkata')::date - 2)::text
)) ->> 'payment_id' as manual_pay \gset
select tests.clear_auth();
select is(
  (pg_temp.invoice(:'manual_pay')).paid_at,
  (((now() at time zone 'Asia/Kolkata')::date - 2)::timestamp at time zone 'Asia/Kolkata'),
  'an invoice for money recorded by hand keeps the day it was received, 00:00 India'
);
select is(
  (pg_temp.invoice(:'manual_pay')).paid_at,
  (select paid_at from public.subscription_payments where id = :'manual_pay'),
  'the payment''s own time'
);

-- An autopay charge: its Razorpay particulars are on the payment as it is inserted, so the invoice
-- issued with it keeps the payment's own time.
select tests.as_service_role();
select public.razorpay_save_subscription(:'rest', jsonb_build_object(
  'id', 'sub_Sa698', 'status', 'authenticated',
  'notes', jsonb_build_object('restaurant_id', :'rest', 'plan_code', 'growth', 'billing_cycle', 'monthly')
));
select is(
  public.razorpay_record_webhook('evt_sa698_1', pg_temp.charged('sub_Sa698', jsonb_build_object(
    'id', 'pay_Sa698charge', 'amount', 106082, 'status', 'captured', 'method', 'upi',
    'invoice_id', 'inv_Sa698charge', 'order_id', 'order_Sa698charge',
    'created_at', extract(epoch from '2026-12-01 09:30+05:30'::timestamptz)::bigint))),
  'applied',
  'a charge is applied'
);
select tests.clear_auth();
select id as charge_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa698charge' \gset
select is(
  (select row(i.paid_at, i.signing_mode)::text from pg_temp.invoice(:'charge_pay') i),
  row('2026-12-01 09:30+05:30'::timestamptz, 'pc_batch')::text,
  'its invoice keeps when the payment was made, from Razorpay''s payment'
);
select is(
  (select row(razorpay_subscription_id, razorpay_invoice_id, razorpay_order_id, method, paid_at)::text
   from public.subscription_payments where id = :'charge_pay'),
  row('sub_Sa698', 'inv_Sa698charge', 'order_Sa698charge', 'upi',
    '2026-12-01 09:30+05:30'::timestamptz)::text,
  'the payment has all of Razorpay''s particulars, as before'
);
select is(coalesce(current_setting('tableorder.razorpay_payment', true), ''), '',
  'and the router''s setting is cleared after the event');

-- A paid link whose payment has no time of its own: the event's.
select tests.as_service_role();
select public.razorpay_record_webhook('evt_sa698_2', pg_temp.link_paid(:'rest',
  '{"id": "pay_Sa698link", "amount": 58882, "order_id": "order_Sa698link"}',
  extract(epoch from '2026-12-03 18:00+05:30'::timestamptz)::bigint));
select tests.clear_auth();
select id as link_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa698link' \gset
select is(
  (pg_temp.invoice(:'link_pay')).paid_at, '2026-12-03 18:00+05:30'::timestamptz,
  'a paid link''s invoice keeps the event''s time when the payment has none'
);

-- A payment inserted directly, with no time: the invoice leaves it out.
insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise)
values (:'rest', 'manual', 'cash', 58882)
returning id as bare_pay \gset
select is((pg_temp.invoice(:'bare_pay')).paid_at, null, 'a payment with no time: none kept');
-- Copied as the invoice is inserted, whatever the insert says.
select is(
  (select count(*)::int from public.tax_invoices i
   join public.subscription_payments p on p.id = i.payment_id
   where i.restaurant_id = :'rest' and i.paid_at is distinct from p.paid_at),
  0, 'every invoice keeps its payment''s time'
);

-- A refund by hand and one by Razorpay: their credit notes keep how and when the money went back.
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'manual_pay', 30000, '2026-12-05 00:00+05:30', 'upi', 'Sa698 refund', gen_random_uuid())
returning id as manual_refund \gset
insert into public.subscription_refunds (source, razorpay_refund_id, razorpay_payment_id, payment_id,
  amount_paise, refunded_at)
values ('razorpay', 'rfnd_Sa698', 'pay_Sa698charge', :'charge_pay', 10000, '2026-12-06 11:00+05:30')
returning id as razorpay_refund \gset
select is(
  (select row(c.reason, c.refund_source, c.razorpay_refund_id, c.refund_mode, c.refunded_at)::text
   from public.tax_credit_notes c where c.refund_id = :'manual_refund'),
  row('refund', 'manual', null::text, 'upi', '2026-12-05 00:00+05:30'::timestamptz)::text,
  'a credit note for a refund by hand: its mode and day'
);
select is(
  (select row(c.reason, c.refund_source, c.razorpay_refund_id, c.refund_mode, c.refunded_at)::text
   from public.tax_credit_notes c where c.refund_id = :'razorpay_refund'),
  row('refund', 'razorpay', 'rfnd_Sa698', null::text, '2026-12-06 11:00+05:30'::timestamptz)::text,
  'one for Razorpay''s: its refund id and time'
);

-- A reissue: the credit note has no refund; the new invoice keeps the payment's time.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_reissue_tax_invoice((pg_temp.invoice(:'link_pay')).id,
  jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Sa698 corrected'))
  as reissued \gset
select tests.clear_auth();
select is(
  (select row(c.reason, c.refund_source, c.razorpay_refund_id, c.refund_mode, c.refunded_at)::text
   from public.tax_credit_notes c
   where c.invoice_id = (pg_temp.invoice(:'link_pay')).id and c.reason = 'reissue'),
  row('reissue', null::text, null::text, null::text, null::timestamptz)::text,
  'a credit note with no refund keeps none'
);
select is(
  (select i.paid_at from public.tax_invoices i
   where i.replaces_invoice_id = (pg_temp.invoice(:'link_pay')).id),
  '2026-12-03 18:00+05:30'::timestamptz,
  'and the corrected invoice keeps its payment''s time'
);

-- ─── 2. The files table ─────────────────────────────────────────────────────
select id as inv_pc from public.tax_invoices where payment_id = :'charge_pay' \gset
select id as inv_manual from public.tax_invoices where payment_id = :'manual_pay' \gset
select pg_temp.pdf('Sa698 one') as pdf_one \gset

select throws_ok(
  format($$insert into public.tax_document_files (invoice_id, variant, bytes) values (%L, 'unsigned', %L)$$,
    :'inv_manual', convert_to('Not a PDF at all', 'UTF8')),
  '23514', null, 'a file must start with %PDF-'
);
select throws_ok(
  format($$insert into public.tax_document_files (invoice_id, variant, bytes) values (%L, 'unsigned', %L)$$,
    :'inv_manual', '\x255044462d'::bytea || decode(repeat('00', 2097152), 'hex')),
  '23514', null, 'and be at most 2 MB'
);
select throws_ok(
  format($$insert into public.tax_document_files (invoice_id, credit_note_id, variant, bytes)
    values (%L, (select id from public.tax_credit_notes where refund_id = %L), 'unsigned', %L)$$,
    :'inv_manual', :'manual_refund', :'pdf_one'),
  '23514', null, 'of exactly one document'
);
select throws_ok(
  format($$insert into public.tax_document_files (variant, bytes) values ('unsigned', %L)$$, :'pdf_one'),
  '23514', null, 'not of none'
);
select throws_ok(
  format($$insert into public.tax_document_files (invoice_id, variant, bytes) values (%L, 'draft', %L)$$,
    :'inv_manual', :'pdf_one'),
  '23514', null, 'unsigned or signed'
);
insert into public.tax_document_files (invoice_id, variant, bytes) values (:'inv_manual', 'unsigned', :'pdf_one');
select is(
  (select sha256 from public.tax_document_files where invoice_id = :'inv_manual'),
  encode(sha256(:'pdf_one'::bytea), 'hex'),
  'its SHA-256 is kept with it'
);
select throws_ok(
  format($$insert into public.tax_document_files (invoice_id, variant, bytes) values (%L, 'unsigned', %L)$$,
    :'inv_manual', pg_temp.pdf('Sa698 other')),
  '23505', null, 'one copy of each kind a document'
);
select throws_ok(
  format($$update public.tax_document_files set created_by = %L where invoice_id = %L$$, :'admin', :'inv_manual'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'a file is never changed'
);
select throws_ok(
  format($$delete from public.tax_document_files where invoice_id = %L$$, :'inv_manual'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor deleted'
);
select throws_ok('truncate public.tax_document_files', 'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor truncated');
select throws_ok(
  format($$delete from public.tax_invoices where id = %L$$, :'inv_manual'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'and its invoice stays'
);

-- ─── 3. Storing the unsigned copy (the server) ──────────────────────────────
select (private.tax_document_health() ->> 'pdfs_waiting')::int as waiting_before \gset
select ok((private.tax_document_health() ->> 'pdfs_waiting')::int >= 1
    and private.tax_document_health() ->> 'oldest_pdf_waiting_at' is not null,
  'Health counts the documents waiting for a PDF, and since when');
select pg_temp.pdf('Sa698 autopay invoice') as pdf_pc \gset

select tests.authenticate_as_platform_admin(:'admin');
select throws_ok(format($$select pg_temp.store('invoice', %L, %L)$$, :'inv_pc', :'pdf_pc'),
  '42501', null, 'no team member stores a file, an Admin neither');
select tests.authenticate_as(:'owner');
select throws_ok(format($$select pg_temp.store('invoice', %L, %L)$$, :'inv_pc', :'pdf_pc'),
  '42501', null, 'nor an owner');

select tests.as_service_role();
select is(
  pg_temp.store('invoice', :'inv_pc', :'pdf_pc'),
  jsonb_build_object('stored', true, 'sha256', encode(sha256(:'pdf_pc'::bytea), 'hex'),
    'email_queued', false),
  'the server stores an invoice''s unsigned copy; signed on the PC, no email yet'
);
select is(
  pg_temp.store('invoice', :'inv_pc', :'pdf_pc'),
  jsonb_build_object('stored', false, 'sha256', encode(sha256(:'pdf_pc'::bytea), 'hex'),
    'email_queued', false),
  'the same file again changes nothing'
);
select throws_ok(format($$select pg_temp.store('invoice', %L, %L)$$, :'inv_pc', pg_temp.pdf('Sa698 changed')),
  'P0001', 'TAX_DOCUMENT_PDF_MISMATCH', 'another file for it is refused');
select throws_ok(format($$select public.store_unsigned_tax_document('invoice', %L, 'not base64!')$$, :'inv_pc'),
  'P0001', 'INVALID_INPUT', 'what isn''t base64 is refused');
select throws_ok(format($$select pg_temp.store('invoice', %L, convert_to('Hello', 'UTF8'))$$, :'inv_pc'),
  'P0001', 'INVALID_INPUT', 'and what isn''t a PDF');
select throws_ok(format($$select pg_temp.store('bill', %L, %L)$$, :'inv_pc', :'pdf_pc'),
  'P0001', 'INVALID_INPUT', 'only invoices and credit notes');
select throws_ok(format($$select pg_temp.store('credit_note', %L, %L)$$, :'inv_pc', :'pdf_pc'),
  'P0001', 'NOT_FOUND', 'of a document that exists');
select tests.clear_auth();
select is(
  (select row(f.variant, f.created_by, f.bytes = :'pdf_pc'::bytea)::text
   from public.tax_document_files f where f.invoice_id = :'inv_pc'),
  '(unsigned,,t)', 'one unsigned copy, the server''s, as sent'
);
select is((select count(*)::int from public.tax_document_emails where invoice_id = :'inv_pc'), 0,
  'and no email: the restaurant receives the signed copy');
select is((private.tax_document_health() ->> 'pdfs_waiting')::int, :waiting_before - 1,
  'Health counts one fewer waiting');

-- Documents that aren't signed (local and e2e only): the unsigned copy is the one the restaurant
-- receives, so its email waits from the moment it is stored.
update public.platform_settings set invoice_signing_none_allowed = true, invoice_signing = 'none'
where id = 1;
insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
values (:'rest', 'manual', 'upi', 106082, now())
returning id as none_pay \gset
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'none_pay', 1000, now(), 'cash', 'Sa698 none refund', gen_random_uuid())
returning id as none_refund \gset
update public.platform_settings set invoice_signing = 'pc_batch' where id = 1;
select id as inv_none from public.tax_invoices where payment_id = :'none_pay' \gset
select id as cn_none from public.tax_credit_notes where refund_id = :'none_refund' \gset
select is(
  (select array[i.signing_mode, c.signing_mode] from public.tax_invoices i, public.tax_credit_notes c
   where i.id = :'inv_none' and c.id = :'cn_none'),
  array['none', 'none'], 'issued unsigned, they stay so after the setting changes'
);
select pg_temp.pdf('Sa698 unsigned invoice') as pdf_none \gset
select pg_temp.pdf('Sa698 unsigned credit note') as pdf_cn \gset
select tests.as_service_role();
select is(pg_temp.store('invoice', :'inv_none', :'pdf_none') -> 'email_queued', 'true'::jsonb,
  'storing an unsigned invoice''s copy queues its email');
select is(pg_temp.store('credit_note', :'cn_none', :'pdf_cn') -> 'email_queued', 'true'::jsonb,
  'and an unsigned credit note''s');
select is(pg_temp.store('invoice', :'inv_none', :'pdf_none') -> 'email_queued', 'false'::jsonb,
  'once');
select tests.clear_auth();
select is(
  (select row(e.restaurant_id, e.status, e.attempts, e.next_attempt_at = now(), e.last_error,
     e.provider_id, e.sent_at)::text
   from public.tax_document_emails e where e.invoice_id = :'inv_none'),
  row(:'rest'::uuid, 'pending', 0, true, null::text, null::text, null::timestamptz)::text,
  'the email waits, due now, untried'
);
select is(
  (select count(*)::int from public.tax_document_emails
   where invoice_id = :'inv_none' or credit_note_id = :'cn_none'),
  2, 'one email a document'
);

-- ─── 4. The outbox's rules ──────────────────────────────────────────────────
select throws_ok(
  format($$update public.tax_document_emails set last_error = 'Refused for owner@example.test'
    where invoice_id = %L$$, :'inv_none'),
  '23514', null, 'an error kept has no address'
);
select throws_ok(
  format($$update public.tax_document_emails set last_error = repeat('x', 301) where invoice_id = %L$$,
    :'inv_none'),
  '23514', null, 'and at most 300 characters'
);
select throws_ok(
  format($$update public.tax_document_emails set status = 'sent' where invoice_id = %L$$, :'inv_none'),
  '23514', null, 'sent means a time sent'
);
select throws_ok(
  format($$update public.tax_document_emails set next_attempt_at = null where invoice_id = %L$$, :'inv_none'),
  '23514', null, 'and pending a time due'
);
select throws_ok(
  format($$insert into public.tax_document_emails (restaurant_id, invoice_id, credit_note_id, next_attempt_at)
    values (%L, %L, %L, now())$$, :'rest', :'inv_pc', :'cn_none'),
  '23514', null, 'an email is for one document'
);
select lives_ok(
  format($$update public.tax_document_emails
    set status = 'sent', sent_at = now(), attempts = 1, provider_id = 'em_Sa698', next_attempt_at = null
    where invoice_id = %L$$, :'inv_none'),
  'the job marks one sent'
);
select throws_ok(
  format($$delete from public.tax_document_emails where invoice_id = %L$$, :'inv_none'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'and none is deleted'
);
select throws_ok('truncate public.tax_document_emails', 'P0001', 'TAX_DOCUMENT_IMMUTABLE',
  'nor truncated');
select is(
  array[
    private.scrub_email_error(E'Invalid `to` field: <owner.one+bill@example.test>,\n  x@y and a lone @'),
    private.scrub_email_error(repeat('Too long ', 50)),
    private.scrub_email_error('   '),
    private.scrub_email_error(null)
  ],
  array['Invalid `to` field: <[address]>, [address] and a lone [address]',
    left(btrim(repeat('Too long ', 50)), 300), null, null],
  'an error is kept without addresses, on one line, at most 300 characters'
);
select ok(char_length(private.scrub_email_error(repeat('a@b ', 200))) <= 300
    and strpos(private.scrub_email_error(repeat('a@b ', 200)), '@') = 0,
  'whatever it says');

-- ─── 5. Who gets which copy ─────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select is(
  array[
    pg_temp.got('invoice', :'inv_none'),
    pg_temp.got(null, :'inv_none'),
    pg_temp.got('invoice', :'inv_none', 'unsigned'),
    pg_temp.got('invoice', :'inv_none', 'signed'),
    pg_temp.got(null, :'cn_none'),
    pg_temp.got('credit_note', :'inv_none'),
    pg_temp.got('invoice', :'inv_pc'),
    pg_temp.got('invoice', :'inv_pc', 'unsigned'),
    pg_temp.got('invoice', :'inv_manual')
  ],
  array['unsigned:true', 'unsigned:true', 'unsigned:true', 'none:-', 'unsigned:true', 'none:-',
    'none:-', 'none:-', 'none:-'],
  'the owner gets the copy the restaurant receives: an unsigned document''s, by its kind or either; '
    || 'nothing of one still being signed, nor its unsigned copy'
);
select is(
  (select row(r ->> 'kind', r ->> 'id', r ->> 'number', decode(r ->> 'pdf', 'base64') = :'pdf_none'::bytea,
     r ->> 'sha256' = encode(sha256(:'pdf_none'::bytea), 'hex'))::text
   from (select public.tax_document_pdf(null, :'inv_none') as r) as x),
  row('invoice', :'inv_none', (select number from public.tax_invoices where id = :'inv_none'), true,
    true)::text,
  'with its number, and the file as stored'
);
select is(
  (select row(r ->> 'kind', r ->> 'number')::text
   from (select public.tax_document_pdf(null, :'cn_none') as r) as x),
  row('credit_note', (select number from public.tax_credit_notes where id = :'cn_none'))::text,
  'a credit note likewise'
);
select throws_ok(format($$select public.tax_document_pdf('invoice', %L, 'draft')$$, :'inv_none'),
  'P0001', 'INVALID_INPUT', 'unsigned or signed');
select throws_ok(format($$select public.tax_document_pdf('bill', %L)$$, :'inv_none'),
  'P0001', 'INVALID_INPUT', 'an invoice or a credit note');

select tests.authenticate_as(:'other_owner');
select is(
  array[pg_temp.got(null, :'inv_none'), pg_temp.got(null, :'cn_none'), pg_temp.got(null, :'inv_pc')],
  array['none:-', 'none:-', 'none:-'], 'another restaurant''s owner gets nothing'
);
select tests.authenticate_as(:'manager');
select is(
  array[pg_temp.got(null, :'inv_none'), pg_temp.got(null, :'cn_none'), pg_temp.got(null, :'inv_pc')],
  array['none:-', 'none:-', 'none:-'], 'nor does a manager'
);

-- A support session acts as a manager: nothing either.
select tests.authenticate_as(:'owner');
select public.admin_allow_support_access(1);
select tests.authenticate_as_platform_admin(:'support');
select public.platform_start_support_session(:'rest', 'Sa698 support');
select is(public.member_role(:'rest'::uuid), 'manager'::public.member_role, 'in a support session');
select is(
  array[pg_temp.got(null, :'inv_none'), pg_temp.got(null, :'cn_none'), pg_temp.got(null, :'inv_pc')],
  array['none:-', 'none:-', 'none:-'], 'a support session gets nothing'
);

select tests.authenticate_as_platform_admin(:'sales');
select is(
  array[pg_temp.got(null, :'inv_none'), pg_temp.got(null, :'inv_pc')],
  array['none:-', 'none:-'], 'nor does Sales'
);
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select is(pg_temp.got(null, :'inv_pc'), 'none:-', 'nor a team member without the second factor');

select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.got(null, :'inv_pc'),
    pg_temp.got(null, :'inv_pc', 'unsigned'),
    pg_temp.got(null, :'inv_pc', 'signed'),
    pg_temp.got(null, :'inv_none'),
    pg_temp.got(null, :'cn_none')
  ],
  array['unsigned:false', 'unsigned:false', 'none:-', 'unsigned:true', 'unsigned:true'],
  'Finance (money.view) gets either copy; by default the one the restaurant receives, else, while '
    || 'it is being signed, the unsigned one'
);
select tests.clear_auth();

-- Signed (the next commit stores signed copies; here, directly): the owner gets it from then on.
insert into public.tax_document_files (invoice_id, variant, bytes)
values (:'inv_pc', 'signed', :'pdf_pc'::bytea || convert_to('% a signature, appended' || chr(10), 'UTF8'));
select tests.authenticate_as(:'owner');
select is(
  array[pg_temp.got(null, :'inv_pc'), pg_temp.got(null, :'inv_pc', 'signed'),
    pg_temp.got(null, :'inv_pc', 'unsigned')],
  array['signed:true', 'signed:true', 'none:-'],
  'once signed, the owner gets the signed copy, and still never the unsigned one'
);
select tests.authenticate_as_platform_admin(:'admin');
select is(
  array[pg_temp.got(null, :'inv_pc'), pg_temp.got(null, :'inv_pc', 'unsigned')],
  array['signed:true', 'unsigned:false'],
  'an Admin gets the signed copy by default, and the unsigned one when asked'
);
select tests.as_service_role();
select is(
  array[pg_temp.got(null, :'inv_pc'), pg_temp.got(null, :'inv_pc', 'unsigned'),
    pg_temp.got(null, :'inv_none')],
  array['signed:true', 'unsigned:false', 'unsigned:true'],
  'the server (the invoice job) gets what it asks for'
);
select tests.as_anon();
select throws_ok(format($$select public.tax_document_pdf(null, %L)$$, :'inv_pc'), '42501', null,
  'anon calls nothing');
select tests.clear_auth();

-- ─── 6. Who reads the tables ────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select throws_ok('select count(*) from public.tax_document_files', '42501', null,
  'no one reads the files table: not an owner');
select is(
  (select count(*)::int from public.tax_document_emails where restaurant_id = :'rest'), 2,
  'the owner reads the restaurant''s emails'
);
select throws_ok(
  format($$insert into public.tax_document_emails (restaurant_id, invoice_id, next_attempt_at)
    values (%L, %L, now())$$, :'rest', :'inv_pc'),
  '42501', null, 'and writes none'
);
select tests.authenticate_as(:'manager');
select is((select count(*)::int from public.tax_document_emails), 0, 'a manager reads none');
select tests.authenticate_as(:'other_owner');
select is((select count(*)::int from public.tax_document_emails where restaurant_id = :'rest'), 0,
  'nor another restaurant''s owner');
select tests.authenticate_as_platform_admin(:'finance');
select throws_ok('select count(*) from public.tax_document_files', '42501', null, 'not Finance');
select is((select count(*)::int from public.tax_document_emails where restaurant_id = :'rest'), 2,
  'Finance reads the emails');
select tests.authenticate_as_platform_admin(:'sales');
select is((select count(*)::int from public.tax_document_emails where restaurant_id = :'rest'), 0,
  'Sales doesn''t');
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok('select count(*) from public.tax_document_files', '42501', null, 'not an Admin');
select tests.as_service_role();
select throws_ok('select count(*) from public.tax_document_files', '42501', null,
  'nor the server: files come through public.tax_document_pdf');
select is((select count(*)::int from public.tax_document_emails where restaurant_id = :'rest'), 2,
  'the server reads the emails (the job)');
select tests.as_anon();
select throws_ok('select count(*) from public.tax_document_emails', '42501', null, 'anon reads none');
select tests.clear_auth();

select is(
  array[
    has_function_privilege('authenticated', 'public.store_unsigned_tax_document(text, uuid, text)', 'execute'),
    has_function_privilege('service_role', 'public.store_unsigned_tax_document(text, uuid, text)', 'execute'),
    has_function_privilege('authenticated', 'public.tax_document_pdf(text, uuid, text)', 'execute'),
    has_function_privilege('service_role', 'public.tax_document_pdf(text, uuid, text)', 'execute'),
    has_function_privilege('authenticated', 'private.scrub_email_error(text)', 'execute'),
    has_function_privilege('authenticated', 'private.razorpay_payment_details(text, jsonb, jsonb, timestamptz)', 'execute')
  ],
  array[false, true, true, true, false, false],
  'the server alone stores files; signed-in users and the server read them through the function'
);

-- ─── 7. Health ──────────────────────────────────────────────────────────────
select is(
  (select array_agg(k order by k) from jsonb_object_keys(private.tax_document_health()) as k
   where k like '%pdf%'),
  array['oldest_pdf_waiting_at', 'pdfs_waiting'],
  'Health says how many documents wait for a PDF, and since when'
);

select * from finish();
rollback;
