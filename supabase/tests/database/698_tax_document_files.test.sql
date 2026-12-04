-- The PDFs of tax invoices and credit notes, and the emails waiting for them (docs/DECISIONS.md
-- SA-103, SA-107, SA-109): what the copies keep for the PDF (when an invoice's payment was made,
-- how a refund went back), the files table's rules, storing the unsigned copy once, the outbox row
-- that comes with the copy a restaurant receives, who gets which copy, who reads what, Health.
-- Then signing (SA-108): what waits to be signed on the PC, the checks on a signed file (its shape,
-- and that its update only adds a signature in its box), storing it once with its email and an
-- audit row, a signing service's file through the server, Health, and the copies a team member who
-- also owns the restaurant gets.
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

-- ─── 8. Signing on the PC ───────────────────────────────────────────────────
-- Every document already waiting to be signed (other files', and e2e runs' on a shared database)
-- is set aside here as if signed, inside this rolled-back transaction, so the counts below are
-- this section's own.
insert into public.tax_document_files (invoice_id, variant, bytes)
select i.id, 'signed', convert_to('%PDF-set aside', 'UTF8') from public.tax_invoices i
where not exists (
  select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'signed');
insert into public.tax_document_files (credit_note_id, variant, bytes)
select c.id, 'signed', convert_to('%PDF-set aside', 'UTF8') from public.tax_credit_notes c
where not exists (
  select 1 from public.tax_document_files f where f.credit_note_id = c.id and f.variant = 'signed');
select is(
  array[private.tax_document_health() -> 'to_sign', private.tax_document_health() -> 'remote_to_sign',
    private.tax_document_health() -> 'signing_overdue', private.tax_document_health() -> 'oldest_to_sign_at'],
  array['0', '0', 'false', 'null']::jsonb[],
  'nothing waits to be signed to begin with'
);

-- A small PDF as the renderer saves one: a header; a page tree whose one page draws the label with
-- a font; the catalogue and the document information; a cross-reference table, a trailer,
-- startxref and %%EOF; then a line feed, which the renderer adds (pdf-lib's own file ends at
-- %%EOF: p_line_end false).
create function pg_temp.unsigned_pdf(p_label text, p_line_end boolean default true)
returns bytea language plpgsql as $$
declare
  v_content text := 'BT /F1 12 Tf 72 720 Td (' || p_label || ') Tj ET';
  v_objects text[] := array[
    '<< /Type /Pages /Kids [ 4 0 R ] /Count 1 >>',
    '<< /Type /Catalog /Pages 1 0 R >>',
    '<< /Title (' || p_label || ') /Producer (Sa698) >>',
    '<< /Type /Page /Parent 1 0 R /Resources << /Font << /F1 5 0 R >> >> '
      || '/MediaBox [ 0 0 595.28 841.89 ] /Annots [ ] /Contents [ 6 0 R ] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' || length(v_content) || ' >>' || chr(10) || 'stream' || chr(10) || v_content
      || chr(10) || 'endstream'];
  v_text text := '%PDF-1.7' || chr(10);
  v_offsets int[] := '{}';
  v_xref int;
begin
  for i in 1 .. cardinality(v_objects) loop
    v_offsets := v_offsets || length(v_text);
    v_text := v_text || i || ' 0 obj' || chr(10) || v_objects[i] || chr(10) || 'endobj' || chr(10);
  end loop;
  v_xref := length(v_text);
  v_text := v_text || 'xref' || chr(10) || '0 7' || chr(10) || '0000000000 65535 f ' || chr(10);
  for i in 1 .. cardinality(v_offsets) loop
    v_text := v_text || lpad(v_offsets[i]::text, 10, '0') || ' 00000 n ' || chr(10);
  end loop;
  return convert_to(v_text || 'trailer' || chr(10) || '<< /Size 7 /Root 2 0 R /Info 3 0 R >>'
    || chr(10) || 'startxref' || chr(10) || v_xref || chr(10) || '%%EOF'
    || case when p_line_end then chr(10) else '' end, 'UTF8');
end;
$$;
-- That PDF with a made-up signature appended as one incremental update, as
-- tests/fake-signature.ts makes one: a signature dictionary whose /ByteRange covers the whole
-- final file and whose /Contents starts as a CMS SignedData does; a signature field's widget in
-- the signature box (p_rect); the page (written as a tool writes it, its values the same) and the
-- catalogue again, pointing at it; a cross-reference table (the free list's head, then the
-- objects), a trailer whose /Prev is the unsigned PDF's, startxref and %%EOF. The variants after
-- the first few, which are valid too, break one rule each.
create function pg_temp.fake_sign(p_unsigned bytea, p_variant text default 'valid',
  p_name text default 'Sa698 signer', p_rect text default '375 56 555 116')
returns bytea language plpgsql as $$
declare
  v_n int := octet_length(p_unsigned);
  v_prev int := (regexp_match(convert_from(p_unsigned, 'UTF8'), 'startxref\s+([0-9]+)\s+%%EOF\s*$'))[1]::int;
  v_timestamp boolean := p_variant in ('not_a_signature', 'timestamp_with_sig_text');
  v_overlay text := 'q 1 1 1 rg 440 455 120 20 re f Q';
  v_sig text;
  v_nums int[] := '{}';
  v_bodies text[] := '{}';
  v_update text;
  v_offsets int[] := '{}';
  v_xref int;
  v_size int;
  v_rows bytea := '';
  v_file bytea;
  v_a int;
  v_b int;
  v_range bytea;
  v_fill text;
  v_dss text;
begin
  v_sig := '<< ' || case when p_variant = 'no_type' then '' when v_timestamp then '/Type /DocTimeStamp '
      else '/Type /Sig ' end
    || '/Filter /Adobe.PPKLite /SubFilter '
    || case when v_timestamp then '/ETSI.RFC3161' else '/adbe.pkcs7.detached' end
    || ' /Name (' || p_name || ')'
    || case when p_variant = 'timestamp_with_sig_text' then ' /Reason (/Type /Sig)' else '' end
    || ' /ByteRange ' || repeat('#', 40)
    || ' /Contents <' || case when p_variant = 'empty_contents' then '' else repeat('0', 128) end || '>'
    || case when p_variant = 'contents_outside_gap' then ' /Note <' || repeat('ab', 16) || '>' else '' end
    || ' >>';
  if p_variant <> 'nested_signature' then
    v_nums := v_nums || 7;
    v_bodies := v_bodies || v_sig;
  end if;
  v_nums := v_nums || array[8, 9, 4, 2];
  v_bodies := v_bodies || array[
    '<< /Type /XObject /Subtype /Form /BBox [ 0 0 180 60 ] /Length 10 >>' || chr(10) || 'stream'
      || chr(10) || '0 g 2 2 m' || chr(10) || 'endstream',
    '<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V '
      || case when p_variant = 'nested_signature' then v_sig else '7 0 R' end
      || ' /F 132 /Rect [ ' || case when p_variant = 'invisible' then '0 0 0 0' else p_rect end
      || ' ] /P 4 0 R /AP << /N 8 0 R >> >>',
    -- the page as iText writes it: no spaces, a number with a trailing zero
    '<</Type/Page/Parent 1 0 R/Resources<</Font<</F1 '
      || case when p_variant = 'resources_changed' then '10 0 R' else '5 0 R' end
      || '>>>>/MediaBox[0 0 595.280 841.89]/Annots[9 0 R'
      || case when p_variant = 'stamp_annotation' then ' 11 0 R' else '' end
      || ']/Contents[6 0 R' || case when p_variant = 'page_content_overridden' then ' 10 0 R' else '' end
      || ']>>',
    '<< /Type /Catalog /Pages ' || case when p_variant = 'catalog_pages_changed' then '10 0 R' else '1 0 R' end
      || case when p_variant = 'needs_rendering' then ' /NeedsRendering true' else '' end
      || ' /AcroForm << /Fields [ 9 0 R ] /SigFlags 3 >> >>'];
  if p_variant in ('page_content_overridden', 'rewrites_object') then
    v_nums := v_nums || case when p_variant = 'rewrites_object' then 6 else 10 end;
    v_bodies := v_bodies || ('<< /Length ' || length(v_overlay) || ' >>' || chr(10) || 'stream'
      || chr(10) || v_overlay || chr(10) || 'endstream');
  elsif p_variant = 'resources_changed' then
    v_nums := v_nums || 10;
    v_bodies := v_bodies || '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'::text;
  elsif p_variant = 'catalog_pages_changed' then
    v_nums := v_nums || 10;
    v_bodies := v_bodies || '<< /Type /Pages /Kids [ 4 0 R ] /Count 1 >>'::text;
  elsif p_variant = 'stamp_annotation' then
    v_nums := v_nums || array[10, 11];
    v_bodies := v_bodies || array[
      '<< /Type /XObject /Subtype /Form /BBox [ 0 0 120 20 ] /Length ' || length(v_overlay) || ' >>'
        || chr(10) || 'stream' || chr(10) || v_overlay || chr(10) || 'endstream',
      '<< /Type /Annot /Subtype /Stamp /F 4 /Rect [ 440 455 560 475 ] /AP << /N 10 0 R >> >>'];
  elsif p_variant = 'object_stream' then
    v_nums := v_nums || 10;
    v_bodies := v_bodies || ('<< /Type /ObjStm /N 0 /First 0 /Length 0 >>' || chr(10) || 'stream'
      || chr(10) || chr(10) || 'endstream');
  end if;

  v_update := case when p_variant = 'no_line_break' then '' else chr(10) end;
  for i in 1 .. cardinality(v_nums) loop
    v_offsets := v_offsets || (v_n + length(v_update));
    v_update := v_update || v_nums[i] || ' 0 obj' || chr(10) || v_bodies[i] || chr(10) || 'endobj'
      || chr(10);
  end loop;
  v_xref := v_n + length(v_update);
  v_size := (select max(x) from unnest(v_nums) as x) + 1;
  if p_variant in ('xref_stream', 'xref_stream_no_index') then
    -- A cross-reference stream: a row an object (type 1, its offset in 4 bytes, generation in 2),
    -- the stream itself last.
    for i in 1 .. cardinality(v_nums) loop
      v_rows := v_rows || decode('01' || lpad(to_hex(v_offsets[i]), 8, '0') || '0000', 'hex');
    end loop;
    v_rows := v_rows || decode('01' || lpad(to_hex(v_xref), 8, '0') || '0000', 'hex');
    v_file := p_unsigned || convert_to(v_update || v_size || ' 0 obj' || chr(10)
      || '<< /Type /XRef /Size ' || (v_size + 1) || ' /Root 2 0 R /Info 3 0 R /Prev ' || v_prev
      || case when p_variant = 'xref_stream' then ' /Index [ '
        || (select string_agg(x || ' 1', ' ') from unnest(v_nums || v_size) as x) || ' ]' else '' end
      || ' /W [ 1 4 2 ] /Length ' || octet_length(v_rows) || ' >>' || chr(10) || 'stream' || chr(10),
      'UTF8')
      || v_rows || convert_to(chr(10) || 'endstream' || chr(10) || 'endobj' || chr(10) || 'startxref'
      || chr(10) || v_xref || chr(10) || '%%EOF' || chr(10), 'UTF8');
  else
    v_update := v_update || 'xref' || chr(10) || '0 1' || chr(10) || '0000000000 65535 f ' || chr(10)
      || case when p_variant = 'frees_object' then '6 1' || chr(10) || '0000000000 00001 f ' || chr(10)
         else '' end
      || (select string_agg(x.num || ' 1' || chr(10) || lpad(x.pos::text, 10, '0') || ' 00000 n '
           || chr(10), '' order by x.num)
          from unnest(v_nums, v_offsets) as x(num, pos))
      || 'trailer' || chr(10) || '<< /Size ' || v_size || ' /Root 2 0 R /Info 3 0 R /Prev '
      || (v_prev + case when p_variant = 'wrong_prev' then 1 else 0 end) || ' >>' || chr(10)
      || 'startxref' || chr(10) || v_xref || chr(10)
      || case p_variant when 'no_eof' then ''
           when 'trailing_white_space' then '%%EOF' || chr(13) || chr(10) || ' ' || chr(10)
           else '%%EOF' || chr(10) end;
    v_file := p_unsigned || convert_to(v_update, 'UTF8');
  end if;

  -- The gap, as offsets from 0: the hex string's < and just past its >.
  v_a := case when p_variant = 'contents_outside_gap'
    then position(convert_to('/Note <', 'UTF8') in v_file) - 1 + length('/Note ')
    else position(convert_to('/Contents <', 'UTF8') in v_file) - 1 + length('/Contents ') end;
  v_b := case when p_variant = 'one_byte_gap' then v_a + 1
    else v_a + position(convert_to('>', 'UTF8') in substring(v_file from v_a + 1)) end;
  -- [0 a b c] in place of the placeholder; NUL, which is white space too, between them for one.
  v_range := convert_to('[' || case when p_variant = 'range_not_from_start' then 1 else 0 end, 'UTF8')
    || case when p_variant = 'nul_white_space' then '\x00'::bytea else convert_to(' ', 'UTF8') end
    || convert_to(v_a || ' ' || v_b || ' '
      || (octet_length(v_file) - v_b - case when p_variant = 'short_range' then 1 else 0 end) || ']', 'UTF8');
  v_file := overlay(v_file placing v_range || convert_to(repeat(' ', 40 - octet_length(v_range)), 'UTF8')
    from position(convert_to(repeat('#', 40), 'UTF8') in v_file) for 40);
  if p_variant not in ('empty_contents', 'zero_contents', 'one_byte_gap') then
    v_fill := case when p_variant = 'not_cms' then 'ab'
      else '3082' || lpad(to_hex((v_b - v_a - 2) / 2 - 4), 4, '0') || '06092a864886f70d010702' end
      || md5(v_file) || md5(p_name);
    v_file := overlay(v_file placing convert_to(rpad(v_fill, v_b - v_a - 2, '0'), 'UTF8')
      from v_a + 2 for v_b - v_a - 2);
  end if;
  if p_variant = 'later_revision' then
    -- A document security store added after signing, as an LTV tool does: a revision of its own.
    v_dss := (v_size) || ' 0 obj' || chr(10) || '<< /Type /DSS >>' || chr(10) || 'endobj' || chr(10);
    v_file := v_file || convert_to(v_dss || 'xref' || chr(10) || v_size || ' 1' || chr(10)
      || lpad(octet_length(v_file)::text, 10, '0') || ' 00000 n ' || chr(10)
      || 'trailer' || chr(10) || '<< /Size ' || (v_size + 1) || ' /Root 2 0 R /Prev ' || v_xref || ' >>'
      || chr(10) || 'startxref' || chr(10) || (octet_length(v_file) + length(v_dss)) || chr(10)
      || '%%EOF' || chr(10), 'UTF8');
  end if;
  return v_file;
end;
$$;

-- Two invoices and a credit note signed on the PC, one invoice signed by a service.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'rest', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-01-04', 'period_end', '2027-02-03'
)) ->> 'payment_id' as sign_pay1 \gset
select public.platform_record_manual_payment(:'rest', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'cash', 'billing_cycle', 'monthly',
  'period_start', '2027-02-04', 'period_end', '2027-03-03'
)) ->> 'payment_id' as sign_pay2 \gset
select tests.clear_auth();
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode,
  reason, client_request_id)
values ('manual', :'sign_pay1', 20000, now(), 'upi', 'Sa698 signed refund', gen_random_uuid())
returning id as sign_refund \gset
update public.platform_settings set invoice_signing = 'remote' where id = 1;
insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
values (:'rest', 'manual', 'upi', 106082, now())
returning id as remote_pay \gset
update public.platform_settings set invoice_signing = 'pc_batch' where id = 1;
select id as inv_s1, number as inv_s1_number from public.tax_invoices where payment_id = :'sign_pay1' \gset
select id as inv_s2, number as inv_s2_number from public.tax_invoices where payment_id = :'sign_pay2' \gset
select id as cn_s1, number as cn_s1_number from public.tax_credit_notes where refund_id = :'sign_refund' \gset
select id as inv_remote from public.tax_invoices where payment_id = :'remote_pay' \gset
select is(
  (select array_agg(signing_mode order by issued_at) from public.tax_invoices
   where id in (:'inv_s1', :'inv_s2', :'inv_remote')),
  array['pc_batch', 'pc_batch', 'remote'], 'issued to be signed on the PC, and by a service'
);
select is(
  array[private.tax_document_health() -> 'to_sign', private.tax_document_health() -> 'remote_to_sign',
    private.tax_document_health() -> 'signing_overdue'],
  array['3', '1', 'false']::jsonb[],
  'Health counts three to sign on the PC and one waiting for a signing service; none is late'
);
select is(
  (private.tax_document_health() ->> 'oldest_to_sign_at')::timestamptz,
  (select issued_at from public.tax_invoices where id = :'inv_s1'),
  'and since when the oldest has waited'
);

-- ─── 8a. What waits ─────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  (select array_agg((d ->> 'kind') || ':' || (d ->> 'id') || ':' || (d ->> 'unsigned') order by o)
   from jsonb_array_elements(public.platform_tax_documents_to_sign(50) -> 'documents')
     with ordinality as e(d, o)),
  array['invoice:' || :'inv_s1' || ':false', 'invoice:' || :'inv_s2' || ':false',
    'credit_note:' || :'cn_s1' || ':false'],
  'Finance lists what waits to be signed on the PC, oldest first, none drawn yet; not the one '
    || 'waiting for a service'
);
select is(
  (select row(l ->> 'waiting', jsonb_array_length(l -> 'documents'),
     (l ->> 'oldest_issued_at')::timestamptz)::text
   from (select public.platform_tax_documents_to_sign(1) as l) as x),
  row('3', 1, (select issued_at from public.tax_invoices where id = :'inv_s1'))::text,
  'at most as many as asked, with how many wait in all and since when'
);
select is(
  (select d - 'id' - 'issued_at'
   from jsonb_array_elements(public.platform_tax_documents_to_sign(50) -> 'documents') as d
   where d ->> 'id' = :'cn_s1'),
  jsonb_build_object('kind', 'credit_note', 'number', :'cn_s1_number',
    'issue_date', (select issue_date from public.tax_credit_notes where id = :'cn_s1'),
    'total_paise', 20000,
    'unsigned', false, 'unsigned_size', null, 'unsigned_sha256', null),
  'each with its number, date and total'
);
select throws_ok('select public.platform_tax_documents_to_sign(0)', 'P0001', 'INVALID_INPUT',
  'a batch of 1 to 500');
select throws_ok('select public.platform_tax_documents_to_sign(501)', 'P0001', 'INVALID_INPUT',
  'not more');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok('select public.platform_tax_documents_to_sign(50)', 'P0001', 'FORBIDDEN',
  'Sales lists nothing');
select tests.authenticate_as(:'owner');
select throws_ok('select public.platform_tax_documents_to_sign(50)', 'P0001', 'FORBIDDEN',
  'nor does an owner');
select tests.clear_auth();

-- The batch draws the unsigned PDFs: here the invoice's and the credit note's, and the one the
-- service will sign; the second invoice's isn't drawn yet.
select pg_temp.unsigned_pdf('Sa698 sign one') as u1 \gset
select pg_temp.unsigned_pdf('Sa698 sign note') as ucn \gset
select pg_temp.unsigned_pdf('Sa698 sign remote') as ur \gset
select tests.as_service_role();
select pg_temp.store('invoice', :'inv_s1', :'u1');
select pg_temp.store('credit_note', :'cn_s1', :'ucn');
select is(pg_temp.store('invoice', :'inv_remote', :'ur') -> 'email_queued', 'false'::jsonb,
  'a document a service signs: its unsigned copy queues no email either');
select tests.clear_auth();
select tests.authenticate_as_platform_admin(:'finance');
select is(
  (select row((d ->> 'unsigned')::boolean, (d ->> 'unsigned_size')::int, d ->> 'unsigned_sha256')::text
   from jsonb_array_elements(public.platform_tax_documents_to_sign(50) -> 'documents') as d
   where d ->> 'id' = :'inv_s1'),
  row(true, octet_length(:'u1'::bytea), encode(sha256(:'u1'::bytea), 'hex'))::text,
  'once drawn, with its unsigned PDF''s length and SHA-256'
);

-- ─── 8b. The document an upload names ───────────────────────────────────────
select is(
  public.platform_tax_document_signing(:'inv_s1_number'),
  jsonb_build_object('kind', 'invoice', 'id', :'inv_s1', 'number', :'inv_s1_number',
    'signing_mode', 'pc_batch', 'unsigned_size', octet_length(:'u1'::bytea),
    'unsigned_sha256', encode(sha256(:'u1'::bytea), 'hex'), 'signed_sha256', null),
  'an upload finds the document its file names: how it is signed and its unsigned PDF'
);
select is(
  public.platform_tax_document_signing(:'inv_s2_number') -> 'unsigned_size', 'null'::jsonb,
  'one not drawn yet has none'
);
select is(public.platform_tax_document_signing('MM/2001-02/00001'), null,
  'a number no document has: nothing');
select throws_ok($$select public.platform_tax_document_signing('MM-2026-27-00001')$$, 'P0001',
  'INVALID_INPUT', 'a number as printed');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok(format('select public.platform_tax_document_signing(%L)', :'inv_s1_number'),
  'P0001', 'FORBIDDEN', 'not for Sales');
select tests.clear_auth();

-- ─── 8c. The checks on a signed file ────────────────────────────────────────
create temp table sa698_signed on commit drop as
select v as variant, pg_temp.fake_sign(:'u1'::bytea, v) as bytes
from unnest(array['valid', 'empty_contents', 'zero_contents', 'short_range',
  'range_not_from_start', 'later_revision', 'contents_outside_gap', 'not_a_signature',
  'wrong_prev', 'no_eof', 'one_byte_gap', 'not_cms', 'timestamp_with_sig_text',
  'page_content_overridden', 'stamp_annotation', 'resources_changed', 'rewrites_object',
  'frees_object', 'catalog_pages_changed', 'needs_rendering', 'object_stream',
  'xref_stream_no_index', 'no_line_break', 'nested_signature', 'no_type', 'trailing_white_space',
  'nul_white_space', 'invisible', 'xref_stream']) as v;
insert into sa698_signed values
  ('tampered', overlay(pg_temp.fake_sign(:'u1'::bytea) placing '\x58'::bytea from 20 for 1)),
  ('unsigned', :'u1'::bytea),
  ('not_pdf', convert_to('Not a PDF at all', 'UTF8')),
  ('too_large', pg_temp.fake_sign(:'u1'::bytea) || decode(repeat('20', 1572864), 'hex')),
  -- the credit note's, its update straight after the line feed the PDF ends with (iText's way)
  ('note', pg_temp.fake_sign(:'ucn'::bytea, 'no_line_break')),
  ('remote', pg_temp.fake_sign(:'ur'::bytea)),
  ('resigned', pg_temp.fake_sign(:'u1'::bytea, 'valid', 'Sa698 another signer')),
  -- the visible signature where a tool puts it by default, 7 points left of the box, and drawn
  -- by hand up to 6 points around it
  ('box_origin', pg_temp.fake_sign(:'u1'::bytea, 'valid', 'Sa698 signer', '0 0 180 60')),
  ('box_left7', pg_temp.fake_sign(:'u1'::bytea, 'valid', 'Sa698 signer', '368 56 555 116')),
  ('box_around6', pg_temp.fake_sign(:'u1'::bytea, 'valid', 'Sa698 signer', '369 50 561 122'));
grant select on sa698_signed to authenticated, service_role;
create function pg_temp.sign(p_kind text, p_id uuid, p_variant text) returns jsonb
language sql as $$
  select public.store_signed_tax_document(p_kind, p_id,
    encode((select s.bytes from sa698_signed s where s.variant = p_variant), 'base64'));
$$;
create function pg_temp.attempt(p_kind text, p_id uuid, p_variant text) returns text
language plpgsql as $$
declare
  v_detail text;
begin
  return case when (pg_temp.sign(p_kind, p_id, p_variant) ->> 'stored')::boolean
    then 'stored' else 'stored already' end;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
grant execute on function pg_temp.sign(text, uuid, text) to authenticated, service_role;
grant execute on function pg_temp.attempt(text, uuid, text) to authenticated, service_role;

select tests.authenticate_as(:'owner');
select is(pg_temp.got(null, :'inv_s1'), 'none:-', 'until it is signed, the owner gets nothing');
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.attempt('invoice', :'inv_s1', 'unsigned'),
    pg_temp.attempt('invoice', :'inv_s1', 'tampered'),
    pg_temp.attempt('invoice', :'inv_s1', 'note'),
    pg_temp.attempt('invoice', :'inv_s1', 'not_pdf'),
    pg_temp.attempt('invoice', :'inv_s1', 'too_large'),
    pg_temp.attempt('invoice', :'inv_s1', 'not_a_signature'),
    pg_temp.attempt('invoice', :'inv_s1', 'range_not_from_start'),
    pg_temp.attempt('invoice', :'inv_s1', 'short_range'),
    pg_temp.attempt('invoice', :'inv_s1', 'later_revision'),
    pg_temp.attempt('invoice', :'inv_s1', 'empty_contents'),
    pg_temp.attempt('invoice', :'inv_s1', 'zero_contents'),
    pg_temp.attempt('invoice', :'inv_s1', 'contents_outside_gap'),
    pg_temp.attempt('invoice', :'inv_s1', 'wrong_prev'),
    pg_temp.attempt('invoice', :'inv_s1', 'no_eof'),
    pg_temp.attempt('invoice', :'inv_s1', 'one_byte_gap')
  ],
  array[
    'SIGNED_PDF_INVALID not_appended', 'SIGNED_PDF_INVALID not_appended',
    'SIGNED_PDF_INVALID not_appended', 'SIGNED_PDF_INVALID not_pdf',
    'SIGNED_PDF_INVALID too_large', 'SIGNED_PDF_INVALID no_signature',
    'SIGNED_PDF_INVALID byte_range', 'SIGNED_PDF_INVALID not_to_end',
    'SIGNED_PDF_INVALID not_to_end', 'SIGNED_PDF_INVALID contents',
    'SIGNED_PDF_INVALID contents', 'SIGNED_PDF_INVALID contents',
    'SIGNED_PDF_INVALID not_incremental', 'SIGNED_PDF_INVALID not_incremental',
    'SIGNED_PDF_INVALID contents'
  ],
  'refused: the unsigned file itself, one byte changed, another document''s signed file, not a PDF, '
    || 'over 1.5 MB, no signature dictionary, a range not from the start, one short of the end, a '
    || 'revision after the signature, empty or zero /Contents, a gap that isn''t /Contents, a /Prev '
    || 'elsewhere, no %%EOF, a gap of one byte'
);
select is(
  array[
    pg_temp.attempt('invoice', :'inv_s1', 'not_cms'),
    pg_temp.attempt('invoice', :'inv_s1', 'timestamp_with_sig_text'),
    pg_temp.attempt('invoice', :'inv_s1', 'page_content_overridden'),
    pg_temp.attempt('invoice', :'inv_s1', 'stamp_annotation'),
    pg_temp.attempt('invoice', :'inv_s1', 'resources_changed'),
    pg_temp.attempt('invoice', :'inv_s1', 'rewrites_object'),
    pg_temp.attempt('invoice', :'inv_s1', 'frees_object'),
    pg_temp.attempt('invoice', :'inv_s1', 'catalog_pages_changed'),
    pg_temp.attempt('invoice', :'inv_s1', 'needs_rendering'),
    pg_temp.attempt('invoice', :'inv_s1', 'object_stream'),
    pg_temp.attempt('invoice', :'inv_s1', 'xref_stream_no_index'),
    pg_temp.attempt('invoice', :'inv_s1', 'box_origin'),
    pg_temp.attempt('invoice', :'inv_s1', 'box_left7')
  ],
  array[
    'SIGNED_PDF_INVALID contents', 'SIGNED_PDF_INVALID no_signature',
    'SIGNED_PDF_INVALID changes_document', 'SIGNED_PDF_INVALID changes_document',
    'SIGNED_PDF_INVALID changes_document', 'SIGNED_PDF_INVALID changes_document',
    'SIGNED_PDF_INVALID changes_document', 'SIGNED_PDF_INVALID changes_document',
    'SIGNED_PDF_INVALID changes_document', 'SIGNED_PDF_INVALID changes_document',
    'SIGNED_PDF_INVALID changes_document', 'SIGNED_PDF_INVALID signature_box',
    'SIGNED_PDF_INVALID signature_box'
  ],
  'refused: /Contents that isn''t a CMS signature, a timestamp with "/Type /Sig" only in a string, '
    || 'and an update that changes the document: another content stream on the page, a stamp over '
    || 'the total, a font pointed elsewhere, the page''s content rewritten or freed, a new page '
    || 'tree, an XFA form drawn instead, an object stream, a cross-reference stream listing every '
    || 'object; and a visible signature outside the box'
);
select is(
  array[
    pg_temp.attempt('invoice', :'inv_s2', 'valid'),
    pg_temp.attempt('invoice', :'inv_none', 'valid'),
    pg_temp.attempt('invoice', :'inv_remote', 'remote'),
    pg_temp.attempt('bill', :'inv_s1', 'valid'),
    pg_temp.attempt('credit_note', :'inv_s1', 'valid')
  ],
  array[
    'UNSIGNED_PDF_MISSING ' || :'inv_s2_number', 'SIGNING_MODE_MISMATCH none',
    'SIGNING_MODE_MISMATCH remote', 'INVALID_INPUT kind', 'NOT_FOUND credit_note'
  ],
  'and: a signed copy only after the unsigned one; none for a document that isn''t signed, nor '
    || 'from the PC for one a service signs; only invoices and credit notes that exist'
);
select throws_ok(
  format($$select public.store_signed_tax_document('invoice', %L, 'not base64!')$$, :'inv_s1'),
  'P0001', 'INVALID_INPUT', 'what isn''t base64 is refused'
);
select tests.authenticate_as_platform_admin(:'sales');
select is(pg_temp.attempt('invoice', :'inv_s1', 'valid'), 'FORBIDDEN', 'Sales uploads nothing');
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select is(pg_temp.attempt('invoice', :'inv_s1', 'valid'), 'MFA_REQUIRED',
  'nor Finance without the second factor');
select tests.authenticate_as(:'owner');
select is(pg_temp.attempt('invoice', :'inv_s1', 'valid'), 'FORBIDDEN', 'nor an owner');
select tests.clear_auth();
select is(
  (select count(*)::int from public.tax_document_files
   where invoice_id = :'inv_s1' and variant = 'signed'),
  0, 'nothing refused was stored'
);
select is(
  array[
    private.signed_pdf_problem((select bytes from sa698_signed where variant = 'valid'), ''::bytea),
    private.signed_pdf_problem((select bytes from sa698_signed where variant = 'valid'), null),
    private.signed_pdf_problem((select bytes from sa698_signed where variant = 'valid'), :'u1'::bytea)
  ],
  array['not_appended', 'not_pdf', null],
  'the check itself takes no empty or missing unsigned PDF'
);
select is(
  array(
    select v || ':' || coalesce(private.signed_pdf_problem(s.bytes, :'u1'::bytea), 'ok')
    from sa698_signed s, unnest(array['valid', 'no_line_break', 'nested_signature', 'no_type',
      'trailing_white_space', 'nul_white_space', 'invisible', 'xref_stream', 'box_around6']) as v
    where s.variant = v
    order by v
  ),
  array['box_around6:ok', 'invisible:ok', 'nested_signature:ok', 'no_line_break:ok', 'no_type:ok',
    'nul_white_space:ok', 'trailing_white_space:ok', 'valid:ok', 'xref_stream:ok'],
  'taken as signing tools write them: an update straight after the line feed, the signature '
    || 'written inside its field, no /Type, white space after %%EOF, NUL as white space, an '
    || 'invisible signature, a cross-reference stream, the page written their own way (always), a '
    || 'box drawn up to 6 points around the printed one'
);
-- pdf-lib's own file ends at %%EOF: an update glued to it would sit in that comment.
select is(
  array[
    private.signed_pdf_problem(pg_temp.fake_sign(pg_temp.unsigned_pdf('Sa698 bare', false), 'no_line_break'),
      pg_temp.unsigned_pdf('Sa698 bare', false)),
    coalesce(private.signed_pdf_problem(pg_temp.fake_sign(pg_temp.unsigned_pdf('Sa698 bare', false)),
      pg_temp.unsigned_pdf('Sa698 bare', false)), 'ok')
  ],
  array['not_incremental', 'ok'],
  'after a PDF that ends at %%EOF, the update must start on a line of its own'
);

-- ─── 8d. Storing it ─────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  pg_temp.sign('invoice', :'inv_s1', 'valid'),
  jsonb_build_object('kind', 'invoice', 'id', :'inv_s1', 'number', :'inv_s1_number',
    'stored', true,
    'sha256', encode(sha256((select bytes from sa698_signed where variant = 'valid')), 'hex'),
    'email_queued', true),
  'Finance stores the signed file, and the document''s email is queued with it'
);
select is(pg_temp.sign('invoice', :'inv_s1', 'valid') -> 'stored', 'false'::jsonb,
  'the same file again changes nothing');
select is(pg_temp.attempt('invoice', :'inv_s1', 'resigned'),
  'TAX_DOCUMENT_ALREADY_SIGNED ' || :'inv_s1_number',
  'another signed file for it is refused: the first stays');
select tests.clear_auth();
select is(
  (select row(f.created_by, f.bytes = (select bytes from sa698_signed where variant = 'valid'))::text
   from public.tax_document_files f where f.invoice_id = :'inv_s1' and f.variant = 'signed'),
  row(:'finance'::uuid, true)::text,
  'the signed copy, as uploaded, and who stored it'
);
select is(
  (select row(e.restaurant_id, e.status, e.attempts, e.next_attempt_at <= now())::text
   from public.tax_document_emails e where e.invoice_id = :'inv_s1'),
  row(:'rest'::uuid, 'pending', 0, true)::text,
  'one email waits for it, due now'
);
select is(
  (select row(a.actor_type, a.actor_user_id, a.restaurant_id, a.entity_type, a.entity_id,
     a.after ->> 'number', a.after ->> 'sha256', a.after ->> 'unsigned_sha256',
     (a.after ->> 'size')::int, a.after ->> 'email_queued', a.after ->> 'signing_mode')::text
   from public.audit_logs a where a.action = 'tax_document.signed' and a.entity_id = :'inv_s1'),
  row('platform_admin', :'finance'::uuid, :'rest'::uuid, 'tax_invoice', :'inv_s1'::uuid,
    :'inv_s1_number', encode(sha256((select bytes from sa698_signed where variant = 'valid')), 'hex'),
    encode(sha256(:'u1'::bytea), 'hex'),
    octet_length((select bytes from sa698_signed where variant = 'valid')), 'true', 'pc_batch')::text,
  'the signing is audited once: who, the number, both files'' SHA-256 and the size'
);
select is(
  (select array_agg(k order by k) from public.audit_logs a, jsonb_object_keys(a.after) as k
   where a.action = 'tax_document.signed' and a.entity_id = :'inv_s1'),
  array['email_queued', 'kind', 'number', 'sha256', 'signing_mode', 'size', 'unsigned_sha256'],
  'and never the PDF'
);
select tests.authenticate_as(:'owner');
select is(
  array[pg_temp.got(null, :'inv_s1'), pg_temp.got(null, :'inv_s1', 'unsigned')],
  array['signed:true', 'none:-'],
  'from then on the owner gets the signed copy, and still never the unsigned one'
);
select is(
  decode(public.tax_document_pdf(null, :'inv_s1') ->> 'pdf', 'base64'),
  (select bytes from sa698_signed where variant = 'valid'),
  'as uploaded'
);

-- A credit note is signed the same way; its audit row is the owner's, as an invoice's is.
select tests.authenticate_as_platform_admin(:'admin');
select is(pg_temp.sign('credit_note', :'cn_s1', 'note') -> 'stored', 'true'::jsonb,
  'an Admin signs the credit note');
select tests.authenticate_as(:'owner');
select is(
  (select array_agg(entity_type order by entity_type) from public.audit_logs
   where action = 'tax_document.signed' and restaurant_id = :'rest'),
  array['tax_credit_note', 'tax_invoice'],
  'the owner reads both signings in the restaurant''s log'
);
select tests.authenticate_as(:'manager');
select is(
  (select count(*)::int from public.audit_logs where action = 'tax_document.signed'), 0,
  'a manager reads neither'
);
select tests.clear_auth();
select is(
  array[private.tax_document_health() -> 'to_sign', private.tax_document_health() -> 'remote_to_sign'],
  array['1', '1']::jsonb[],
  'Health counts one fewer to sign on the PC for each'
);

-- ─── 8e. A signing service's file, through the server ───────────────────────
select tests.authenticate_as(:'owner');
select is(pg_temp.got(null, :'inv_remote'), 'none:-',
  'a document a service signs is never given unsigned in the meantime');
select tests.as_service_role();
select is(
  array[
    pg_temp.attempt('invoice', :'inv_s2', 'valid'),
    pg_temp.attempt('invoice', :'inv_remote', 'valid')
  ],
  array['SIGNING_MODE_MISMATCH pc_batch', 'SIGNED_PDF_INVALID not_appended'],
  'the server stores no signature for a document signed on the PC, and checks a service''s file '
    || 'the same way'
);
select is(pg_temp.sign('invoice', :'inv_remote', 'remote') -> 'stored', 'true'::jsonb,
  'it stores the service''s signed file');
select tests.clear_auth();
select is(
  (select row(f.created_by, a.actor_type, a.actor_user_id, a.actor_label, e.status)::text
   from public.tax_document_files f, public.audit_logs a, public.tax_document_emails e
   where f.invoice_id = :'inv_remote' and f.variant = 'signed'
     and a.action = 'tax_document.signed' and a.entity_id = :'inv_remote'
     and e.invoice_id = :'inv_remote'),
  row(null::uuid, 'system', null::uuid, 'Signing service', 'pending')::text,
  'as the server''s, audited as the signing service, its email queued'
);
select is(private.tax_document_health() -> 'remote_to_sign', '0'::jsonb,
  'and nothing waits for a service any more');

-- ─── 8f. Late ───────────────────────────────────────────────────────────────
select is(private.tax_document_health() -> 'signing_overdue', 'false'::jsonb,
  'one waiting since today is not late');
-- A copy of the second invoice issued three days ago, still waiting: signing is late.
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(),
  'financial_year', private.financial_year(now() - interval '3 days', 'Asia/Kolkata'),
  'seq', 99991,
  'number', 'MM/' || private.financial_year(now() - interval '3 days', 'Asia/Kolkata') || '/99991',
  'issued_at', now() - interval '3 days',
  'issue_date', ((now() - interval '3 days') at time zone 'Asia/Kolkata')::date,
  'replaces_invoice_id', i.id))).*
from public.tax_invoices i where i.id = :'inv_s2'
returning id as late_invoice \gset
select is(
  array[private.tax_document_health() -> 'to_sign', private.tax_document_health() -> 'signing_overdue'],
  array['2', 'true']::jsonb[],
  'one waiting since three days ago: Health says signing is late'
);
select is(
  (private.tax_document_health() ->> 'oldest_to_sign_at')::timestamptz, now() - interval '3 days',
  'and since when'
);
select tests.authenticate_as_platform_admin(:'finance');
select is(
  public.platform_tax_documents_to_sign(50) -> 'documents' -> 0 ->> 'id', :'late_invoice',
  'the batch starts with it'
);
select tests.clear_auth();

-- ─── 8g. A team member who also owns a restaurant ───────────────────────────
-- Finance asks for the unsigned copies of a batch; one who also owns the restaurant gets them as
-- any team member who sees money does (its owner's own download keeps to the copy it receives).
select tests.create_platform_admin('sa698-finance-owner@example.test') as finance_owner \gset
update public.platform_admins set role = 'finance' where user_id = :'finance_owner';
insert into public.restaurant_members (restaurant_id, user_id, role, display_name, username)
values (:'rest', :'finance_owner', 'owner', 'Sa698 Finance owner', 'sa698finowner');
select pg_temp.unsigned_pdf('Sa698 sign two') as u2 \gset
select tests.as_service_role();
select pg_temp.store('invoice', :'inv_s2', :'u2');
select tests.authenticate_as_platform_admin(:'finance_owner');
select is(public.member_role(:'rest'::uuid), 'owner'::public.member_role, 'a Finance member who owns it');
select is(
  array[
    pg_temp.got('invoice', :'inv_s2', 'unsigned'),
    pg_temp.got(null, :'inv_s2'),
    pg_temp.got(null, :'inv_s1'),
    (select (d ->> 'unsigned') from jsonb_array_elements(
       public.platform_tax_documents_to_sign(50) -> 'documents') as d where d ->> 'id' = :'inv_s2')
  ],
  array['unsigned:false', 'unsigned:false', 'signed:true', 'true'],
  'gets the unsigned copy to sign, asked for or by default while it waits, and the signed one once '
    || 'there is one'
);
select tests.authenticate_as(:'owner');
select is(pg_temp.got(null, :'inv_s2'), 'none:-', 'an owner who isn''t on the team still gets nothing');
select tests.clear_auth();

select is(
  array[
    has_function_privilege('authenticated', 'public.platform_tax_documents_to_sign(integer)', 'execute'),
    has_function_privilege('authenticated', 'public.platform_tax_document_signing(text)', 'execute'),
    has_function_privilege('authenticated', 'public.store_signed_tax_document(text, uuid, text)', 'execute'),
    has_function_privilege('service_role', 'public.store_signed_tax_document(text, uuid, text)', 'execute'),
    has_function_privilege('anon', 'public.store_signed_tax_document(text, uuid, text)', 'execute'),
    has_function_privilege('authenticated', 'private.signed_pdf_problem(bytea, bytea)', 'execute')
  ],
  array[true, true, true, true, false, false],
  'signed-in team members list, look up and store signed files (the functions check who); the '
    || 'server stores a service''s; the checks themselves are the database''s'
);
select is(
  (select array_agg(p.proname::text order by p.proname)
   from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname like 'pdf\_%'
     and not has_function_privilege('authenticated', p.oid, 'execute')
     and not has_function_privilege('anon', p.oid, 'execute')),
  array['pdf_object', 'pdf_ref', 'pdf_scan_text', 'pdf_table_object', 'pdf_tokens', 'pdf_value',
    'pdf_xref_table'],
  'and so are its readers of PDF objects'
);

-- ─── 9. Health's signing keys ───────────────────────────────────────────────
select is(
  (select array_agg(k order by k) from jsonb_object_keys(private.tax_document_health()) as k
   where k like '%sign%'),
  array['oldest_to_sign_at', 'remote_to_sign', 'signing_overdue', 'to_sign'],
  'Health says how many documents wait to be signed, on the PC and by a service, since when, and '
    || 'whether that is late'
);

select * from finish();
rollback;
