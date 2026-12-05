-- GST invoices on Home, System health and the daily digest (docs/DECISIONS.md SA-101, SA-105,
-- SA-108 to SA-111): Needs attention's four groups read from private.tax_document_health() for the
-- members who see money (money.view): a summary a kind counting what Health counts, with its
-- thresholds (a PDF not drawn 15 minutes on; a credit note held in the last 7 days), and the
-- invoices made out without billing details that a reissue can still correct, one a row; their
-- snoozes (a summary's keyed by what it shows: its count, the India day of its oldest, and whether
-- signing is late); the digest's summaries (counts, never a name); public.platform_tax_document_health()
-- for System health. The database is shared with other tests and e2e runs: a summary's count is
-- compared with Health's at the same moment, changes are deltas, and numbers drawn from the series
-- are never compared with written ones. Restaurants are named sa705-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa705-admin@example.test') as admin \gset
select tests.create_platform_admin('sa705-finance@example.test') as finance \gset
select tests.create_platform_admin('sa705-sales@example.test') as sales \gset
select tests.create_platform_admin('sa705-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing = 'pc_batch'
where id = 1;

-- Made out to billing details, and made out from the restaurant's profile (no details).
select tests.create_restaurant('sa705-billed') as billed \gset
select tests.add_member(:'billed', 'owner', 'sa705owner') as owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'billed', 'Sa705 Kitchen Private Limited', '12 MG Road', 'Indore', '23', '452001');
select tests.create_restaurant('sa705-profile') as profile \gset
select tests.create_restaurant('sa705-again') as again \gset
select tests.create_restaurant('sa705-erred') as erred \gset
select tests.create_restaurant('sa705-old') as old \gset
select tests.create_restaurant('sa705-late') as late \gset

-- A payment recorded by hand (its trigger issues the invoice); returns its id.
create function pg_temp.pay(p_restaurant uuid) returns uuid language sql as $$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', 106082, now())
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
-- A payment's first invoice.
create function pg_temp.invoice(p_payment uuid) returns uuid language sql as $$
  select id from public.tax_invoices where payment_id = p_payment and replaces_invoice_id is null;
$$;
-- A refund by hand of a payment recorded by hand; returns its id.
create function pg_temp.refund(p_payment uuid, p_amount bigint) returns uuid language sql as $$
  insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at,
    manual_mode, reason, client_request_id)
  values ('manual', p_payment, p_amount, now(), 'upi', 'Sa705 refund', gen_random_uuid())
  returning id;
$$;
-- A copy of an invoice issued `p_ago` before now with another serial (its payment's invoice being
-- the one it replaces, as the one-invoice-a-payment index asks), signing as `p_mode`.
create function pg_temp.copy(p_invoice uuid, p_ago interval, p_seq int, p_mode text default null)
returns uuid language sql as $$
  insert into public.tax_invoices
  select (jsonb_populate_record(i, jsonb_build_object(
    'id', gen_random_uuid(),
    'financial_year', private.financial_year(now() - p_ago, 'Asia/Kolkata'),
    'seq', p_seq,
    'number', 'MM/' || private.financial_year(now() - p_ago, 'Asia/Kolkata') || '/'
      || lpad(p_seq::text, 5, '0'),
    'issued_at', now() - p_ago,
    'issue_date', ((now() - p_ago) at time zone 'Asia/Kolkata')::date,
    'signing_mode', coalesce(p_mode, i.signing_mode),
    'replaces_invoice_id', i.id))).*
  from public.tax_invoices i where i.id = p_invoice
  returning id;
$$;
-- Every document waiting for a PDF, or to be signed, given both, and every email not delivered
-- marked sent (inside this transaction), so the counts that follow are this file's.
create function pg_temp.set_aside() returns void language sql as $$
  insert into public.tax_document_files (invoice_id, variant, bytes)
  select i.id, v.variant, convert_to('%PDF-1.7 Sa705 set aside', 'UTF8')
  from public.tax_invoices i
  cross join (values ('unsigned'), ('signed')) as v(variant)
  where not exists (
    select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = v.variant);
  insert into public.tax_document_files (credit_note_id, variant, bytes)
  select c.id, v.variant, convert_to('%PDF-1.7 Sa705 set aside', 'UTF8')
  from public.tax_credit_notes c
  cross join (values ('unsigned'), ('signed')) as v(variant)
  where not exists (
    select 1 from public.tax_document_files f where f.credit_note_id = c.id and f.variant = v.variant);
  update public.tax_document_emails set status = 'sent', sent_at = now()
  where status in ('refused', 'failed', 'no_recipient');
$$;
-- A group's keys but a number series' (a series this full is another test's business).
create function pg_temp.but_series(p_keys text[]) returns text[] language sql as $$
  select coalesce(array_agg(k order by n), '{}')
  from unnest(p_keys) with ordinality as x(k, n)
  where k not like 'tax_documents:series_%';
$$;

-- Needs attention with every item (no limit), as the digest asks (no admin) or for p_admin.
create function pg_temp.attention(p_admin uuid default null, p_money boolean default true)
returns jsonb language sql as $$
  select private.attention(p_admin, p_money, true, true, 10000);
$$;
-- An item's data, by its key; null when it isn't there. A summary is found by its kind
-- ('tax_documents:to_sign'): its key goes on with what it shows.
create function pg_temp.item(p jsonb, p_key text) returns jsonb language sql as $$
  select i -> 'data'
  from jsonb_array_elements(p -> 'groups') as g
  cross join jsonb_array_elements(g -> 'items') as i
  where i ->> 'key' = p_key
    or (g ->> 'group' in ('razorpay', 'tax_documents', 'tax_documents_pending')
      and starts_with(i ->> 'key', p_key || ':'));
$$;
-- A summary's whole key, by its kind; null when it isn't there.
create function pg_temp.key(p jsonb, p_kind text) returns text language sql as $$
  select i ->> 'key'
  from jsonb_array_elements(p -> 'groups') as g
  cross join jsonb_array_elements(g -> 'items') as i
  where g ->> 'group' in ('razorpay', 'tax_documents', 'tax_documents_pending')
    and (i ->> 'key' = p_kind or starts_with(i ->> 'key', p_kind || ':'));
$$;
-- The keys of a group's items, in order; a summary's as its kind.
create function pg_temp.keys(p jsonb, p_group text) returns text[] language sql as $$
  select coalesce(array_agg(case
      when p_group in ('razorpay', 'tax_documents', 'tax_documents_pending')
        then regexp_replace(i ->> 'key', '^([^:]+:[^:]+):.*$', '\1')
      else i ->> 'key' end order by n), '{}')
  from jsonb_array_elements(p -> 'groups') as g
  cross join jsonb_array_elements(g -> 'items') with ordinality as x(i, n)
  where g ->> 'group' = p_group;
$$;
-- The groups, in order.
create function pg_temp.groups(p jsonb) returns text[] language sql as $$
  select coalesce(array_agg(g ->> 'group' order by n), '{}')
  from jsonb_array_elements(p -> 'groups') with ordinality as x(g, n);
$$;
-- A count Health gives.
create function pg_temp.health(p_key text) returns bigint language sql as $$
  select (private.tax_document_health() ->> p_key)::bigint;
$$;
-- What a summary says, against what Health says at the same moment.
create function pg_temp.agrees(p_key text, p_health bigint) returns boolean language sql as $$
  select case
    when p_health > 0 then (pg_temp.item(pg_temp.attention(), p_key) ->> 'count')::bigint = p_health
    else pg_temp.item(pg_temp.attention(), p_key) is null
  end;
$$;

-- ─── 1. System health's counts: who may read them ───────────────────────────
select is(
  (select array[p.provolatile::text, p.prosecdef::text] from pg_proc p
   where p.oid = 'public.platform_tax_document_health()'::regprocedure),
  array['s', 'true'],
  'System health''s counts only read, as the database'
);
select ok(
  has_function_privilege('authenticated', 'public.platform_tax_document_health()', 'execute')
    and not has_function_privilege('anon', 'public.platform_tax_document_health()', 'execute'),
  'a signed-in member may ask for them, nobody signed out'
);
select ok(
  not has_function_privilege('authenticated', 'private.tax_invoices_to_review()', 'execute')
    and not has_function_privilege('anon', 'private.tax_invoices_to_review()', 'execute')
    and not has_function_privilege('authenticated', 'private.tax_document_health()', 'execute'),
  'the invoices to review and Health itself are the database''s'
);
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_tax_document_health() as finance_health \gset
select tests.clear_auth();
select is(:'finance_health'::jsonb, private.tax_document_health(),
  'Finance reads the counts Health keeps');
select tests.authenticate_as_platform_admin(:'admin');
select ok(public.platform_tax_document_health() ? 'to_sign', 'and an Admin');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok($$select public.platform_tax_document_health()$$, 'P0001', 'FORBIDDEN',
  'Sales doesn''t');
select tests.authenticate_as_platform_admin(:'support');
select throws_ok($$select public.platform_tax_document_health()$$, 'P0001', 'FORBIDDEN',
  'nor Support, though it sees System health');
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select throws_ok($$select public.platform_tax_document_health()$$, 'P0001', 'MFA_REQUIRED',
  'Finance needs the second factor');
select tests.authenticate_as(:'owner');
select throws_ok($$select public.platform_tax_document_health()$$, 'P0001', 'FORBIDDEN',
  'a restaurant''s owner doesn''t');
select tests.as_anon();
select throws_ok($$select public.platform_tax_document_health()$$, '42501', null,
  'nor anyone signed out');
select tests.clear_auth();

-- ─── 2. Signing and PDFs ────────────────────────────────────────────────────
select pg_temp.set_aside();
select is(
  array[pg_temp.health('to_sign'), pg_temp.health('pdfs_waiting'), pg_temp.health('remote_to_sign')],
  array[0, 0, 0]::bigint[],
  'with what waited set aside, nothing waits'
);
select is(pg_temp.but_series(pg_temp.keys(pg_temp.attention(), 'tax_documents')), '{}'::text[],
  'and GST invoices and credit notes need nothing');

select pg_temp.pay(:'billed') as billed_pay \gset
select pg_temp.invoice(:'billed_pay') as billed_inv \gset
select pg_temp.attention() as att \gset
select is(pg_temp.item(:'att', 'tax_documents:to_sign'),
  jsonb_build_object('what', 'to_sign', 'count', 1,
    'oldest_at', (select issued_at from public.tax_invoices where id = :'billed_inv')),
  'an invoice issued waits to be signed: how many, and the oldest'
);
select is(pg_temp.key(:'att', 'tax_documents:to_sign'),
  'tax_documents:to_sign:1:' || to_char(
    (select issued_at from public.tax_invoices where id = :'billed_inv') at time zone 'Asia/Kolkata',
    'YYYY-MM-DD'),
  'its key is what it shows: how many, and the India day of the oldest'
);
select tests.authenticate_as_platform_admin(:'finance');
select ok(public.platform_snooze(pg_temp.key(:'att', 'tax_documents:to_sign'), 7) > now(),
  'Finance snoozes it for a week');
select ok(pg_temp.item(public.platform_needs_attention(), 'tax_documents:to_sign') is null,
  'and it is gone for Finance');
select tests.clear_auth();
select ok(pg_temp.health('pdfs_waiting') = 1 and pg_temp.item(:'att', 'tax_documents:pdfs_waiting') is null,
  'its PDF, not drawn yet, is no news: the tax documents job draws it within a minute');

select pg_temp.copy(:'billed_inv', interval '20 minutes', 99981) as late_copy \gset
select pg_temp.attention() as att \gset
select is(pg_temp.item(:'att', 'tax_documents:pdfs_waiting'),
  jsonb_build_object('what', 'pdfs_waiting', 'count', 2, 'oldest_at', now() - interval '20 minutes'),
  'one not drawn 20 minutes on is: every PDF waiting, and since when'
);
select is((pg_temp.item(:'att', 'tax_documents:to_sign') ->> 'count')::int, 2,
  'both wait to be signed');
select tests.authenticate_as_platform_admin(:'finance');
select is(
  (pg_temp.item(public.platform_needs_attention(), 'tax_documents:to_sign') ->> 'count')::int, 2,
  'another document to sign shows it to Finance again, snoozed or not'
);
select tests.clear_auth();

select pg_temp.copy(:'late_copy', interval '1 minute', 99982, 'remote') as remote_copy \gset
select is(pg_temp.item(pg_temp.attention(), 'tax_documents:remote_to_sign'),
  jsonb_build_object('what', 'remote_to_sign', 'count', 1, 'oldest_at', null),
  'one for a signing service waits apart'
);
select is(pg_temp.but_series(pg_temp.keys(pg_temp.attention(), 'tax_documents')),
  array['tax_documents:to_sign', 'tax_documents:pdfs_waiting', 'tax_documents:remote_to_sign'],
  'in their order'
);
-- Signing turning late is news of its own: the key says it, so no snooze from before hides it.
select pg_temp.copy(:'remote_copy', interval '3 days', 99984, 'pc_batch') as overdue_copy \gset
select is(pg_temp.key(pg_temp.attention(), 'tax_documents:to_sign'),
  'tax_documents:to_sign:3:'
    || to_char((now() - interval '3 days') at time zone 'Asia/Kolkata', 'YYYY-MM-DD')
    || ':overdue',
  'one waiting more than 2 days makes signing overdue, in its key too'
);
select is(pg_temp.key(pg_temp.attention(), 'tax_documents:remote_to_sign'),
  'tax_documents:remote_to_sign:1', 'a summary with no oldest is keyed by its count alone');
select pg_temp.set_aside();
select is(pg_temp.but_series(pg_temp.keys(pg_temp.attention(), 'tax_documents')), '{}'::text[],
  'signed and drawn, they go by themselves');

-- ─── 3. Emails not delivered ────────────────────────────────────────────────
insert into public.tax_document_emails (restaurant_id, invoice_id, status, attempts,
  first_attempt_at, last_error)
values (:'billed', :'billed_inv', 'refused', 1, now() - interval '2 hours', 'Sa705 refused');
select ok(pg_temp.agrees('tax_documents:emails_failing', pg_temp.health('emails_failing')),
  'emails not delivered: as many as Health counts');
select is(
  (pg_temp.item(pg_temp.attention(), 'tax_documents:emails_failing') ->> 'oldest_at')::timestamptz,
  (private.tax_document_health() ->> 'oldest_email_failing_at')::timestamptz,
  'and since when the oldest failed'
);

-- ─── 4. Invoices to review ──────────────────────────────────────────────────
select pg_temp.pay(:'profile') as profile_pay \gset
select pg_temp.invoice(:'profile_pay') as profile_inv \gset
select pg_temp.pay(:'again') as again_pay \gset
select pg_temp.invoice(:'again_pay') as again_inv \gset
select pg_temp.pay(:'erred') as erred_pay \gset
select pg_temp.invoice(:'erred_pay') as erred_inv \gset
select pg_temp.pay(:'old') as old_pay \gset
select pg_temp.invoice(:'old_pay') as old_inv \gset
select is(
  (select array_agg(needs_review order by issued_at) from public.tax_invoices
   where id in (:'billed_inv', :'profile_inv')),
  array[false, true],
  'one invoice made out to billing details, one from the restaurant''s profile'
);
select ok(
  (select array_agg(invoice_id order by invoice_id) from private.tax_invoices_to_review()
   where restaurant_id in (:'billed', :'profile', :'again', :'erred', :'old'))
    = (select array_agg(id order by id) from unnest(
        array[:'profile_inv', :'again_inv', :'erred_inv', :'old_inv']::uuid[]) as id),
  'those made out from the profile are to review'
);
select pg_temp.health('needs_review') as review_before \gset

-- Corrected and issued again from the billing details added since; credited as issued in error;
-- issued in a financial year that has ended (a copy, which replaces the payment's invoice).
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'again', 'Sa705 Again LLP', '1 FC Road', 'Pune', '27', '411004');
select pg_temp.copy(:'old_inv', interval '400 days', 99983) as old_copy \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_reissue_tax_invoice(:'again_inv', jsonb_build_object(
  'client_request_id', gen_random_uuid(), 'reason', 'Sa705 wrong details')) ->> 'invoice_id'
  as again_new \gset
select public.platform_credit_tax_invoice_in_error(:'erred_inv', jsonb_build_object(
  'client_request_id', gen_random_uuid(), 'reason', 'Sa705 issued in error')) ->> 'credit_note_id'
  as erred_note \gset
select tests.clear_auth();
select is(
  (select array_agg(invoice_id) from private.tax_invoices_to_review()
   where restaurant_id in (:'billed', :'profile', :'again', :'erred', :'old')),
  array[:'profile_inv']::uuid[],
  'a reissued invoice, its replacement made out to billing details, one credited in error and '
    || 'one of a past year are not'
);
select is(pg_temp.health('needs_review'), (:review_before - 3)::bigint,
  'Health counts the invoices to review');
select is(
  (private.tax_document_health() ->> 'oldest_needs_review_at')::timestamptz,
  (select min(issued_at) from private.tax_invoices_to_review()),
  'and the oldest'
);

select pg_temp.attention() as att \gset
select is(pg_temp.item(:'att', 'invoice_review:' || :'profile_inv'),
  (select jsonb_build_object('invoice_id', i.id, 'number', i.number, 'restaurant_id', i.restaurant_id,
     'name', 'Sa705-Profile', 'issued_at', i.issued_at, 'review_reasons', '["no_billing_details"]'::jsonb)
   from public.tax_invoices i where i.id = :'profile_inv'),
  'Needs attention lists it: its number, restaurant and why'
);
select ok(
  not (pg_temp.keys(:'att', 'invoice_review') && array[
    'invoice_review:' || :'again_inv', 'invoice_review:' || :'again_new',
    'invoice_review:' || :'erred_inv', 'invoice_review:' || :'old_inv',
    'invoice_review:' || :'old_copy']),
  'not the others'
);
select is(
  (select count(*)::int from jsonb_array_elements(:'att'::jsonb -> 'groups') as g
   where g ->> 'group' = 'invoice_review'
     and (g ->> 'count')::int = (select count(*) from private.tax_invoices_to_review())),
  1, 'its count is every invoice to review'
);

-- ─── 5. Invoices and credit notes not issued ────────────────────────────────
select pg_temp.health('pending') + pg_temp.health('unissued') as not_issued_before \gset
-- An invoice waiting for its retry, and a payment with neither an invoice nor a try queued.
insert into public.tax_document_pending (kind, restaurant_id, payment_id, error, created_at)
values ('invoice', :'billed', :'billed_pay', 'SQLSTATE 23514 (sa705)', now() - interval '3 hours');
alter table public.subscription_payments disable trigger issue_tax_invoice;
select pg_temp.pay(:'late') as unissued_pay \gset
alter table public.subscription_payments enable trigger issue_tax_invoice;
select pg_temp.attention() as att \gset
select is(
  (pg_temp.item(:'att', 'tax_documents_pending:invoices') ->> 'count')::bigint,
  (:not_issued_before + 2)::bigint,
  'invoices not issued: those waiting for a try and those with none queued'
);
select is(
  (pg_temp.item(:'att', 'tax_documents_pending:invoices') ->> 'unissued')::bigint,
  pg_temp.health('unissued'),
  'saying how many have no try queued'
);
select is(
  (pg_temp.item(:'att', 'tax_documents_pending:invoices') ->> 'oldest_at')::timestamptz,
  (private.tax_document_health() ->> 'oldest_pending_at')::timestamptz,
  'and since when the oldest waits'
);

-- A refund with no credit note and no try queued; then a try queued for it.
select pg_temp.health('refunds_unissued') as refunds_before \gset
alter table public.subscription_refunds disable trigger issue_credit_note;
select pg_temp.refund(:'profile_pay', 100) as stuck_refund \gset
alter table public.subscription_refunds enable trigger issue_credit_note;
select is(
  (pg_temp.item(pg_temp.attention(), 'tax_documents_pending:refunds') ->> 'count')::bigint,
  (:refunds_before + 1)::bigint,
  'a refund with no credit note and nothing to try it'
);
insert into public.tax_document_pending (kind, restaurant_id, payment_id, refund_id, error)
values ('credit_note', :'profile', :'profile_pay', :'stuck_refund', 'INVOICE_PENDING');
select ok(
  pg_temp.agrees('tax_documents_pending:credit_notes', pg_temp.health('credit_notes_pending'))
    and pg_temp.health('credit_notes_pending') >= 1,
  'a credit note waiting for its try'
);
select ok(pg_temp.agrees('tax_documents_pending:refunds', pg_temp.health('refunds_unissued')),
  'no longer a refund with nothing to try it');

-- Held for the CA: news for a week.
select pg_temp.health('refunds_held_recent') as held_before \gset
select pg_temp.bare_pay(:'old') as bare_pay \gset
select pg_temp.refund(:'bare_pay', 100) as held_refund \gset
select is(
  (select hold from public.tax_document_pending where refund_id = :'held_refund'),
  'no_tax_invoice', 'a refund of money invoiced by hand is held'
);
select is(pg_temp.health('refunds_held_recent'), (:held_before + 1)::bigint,
  'Health counts it as held in the last 7 days');
select ok(pg_temp.agrees('tax_documents_pending:held', pg_temp.health('refunds_held_recent')),
  'credit notes held for the CA: those held in the last 7 days');
update public.tax_document_pending set last_attempt_at = now() - interval '8 days'
where refund_id = :'held_refund';
select is(pg_temp.health('refunds_held_recent'), :held_before::bigint,
  'one held 8 days ago is no longer news');
select ok(pg_temp.health('refunds_held') >= 1, 'Health still counts every hold');
select is(
  pg_temp.keys(pg_temp.attention(), 'tax_documents_pending')
    <@ array['tax_documents_pending:invoices', 'tax_documents_pending:credit_notes',
      'tax_documents_pending:held', 'tax_documents_pending:refunds'],
  true, 'a summary a list of Pending and held'
);

-- ─── 6. Razorpay money not recorded ─────────────────────────────────────────
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_payment_link_id, amount_paise)
values ('pay_SA705flag', :'billed', 'payment_link', 'plink_SA705flag', 105082);
insert into public.razorpay_unrecorded_refunds (razorpay_refund_id, razorpay_payment_id,
  restaurant_id, amount_paise)
values ('rfnd_SA705flag', 'pay_SA705flag', :'billed', 1000);
insert into public.subscription_refunds (source, razorpay_refund_id, razorpay_payment_id,
  amount_paise, refunded_at, created_at)
values ('razorpay', 'rfnd_SA705stray', 'pay_SA705nowhere', 5000, now() - interval '2 days',
  now() - interval '2 days');
select ok(
  pg_temp.agrees('razorpay:unrecorded_payment', pg_temp.health('razorpay_unrecorded'))
    and pg_temp.health('razorpay_unrecorded') >= 1,
  'payments Razorpay took that nobody recorded'
);
select ok(
  pg_temp.agrees('razorpay:unrecorded_refund', pg_temp.health('razorpay_unrecorded_refunds'))
    and pg_temp.health('razorpay_unrecorded_refunds') >= 1,
  'refunds it made that nobody recorded'
);
select ok(
  pg_temp.agrees('razorpay:unmatched_refund', pg_temp.health('unmatched_refunds'))
    and pg_temp.health('unmatched_refunds') >= 1,
  'refunds matching no payment'
);
select ok(pg_temp.agrees('razorpay:paid_count_gap', pg_temp.health('razorpay_paid_count_gaps')),
  'autopays Razorpay counts more charges of');
select is(
  pg_temp.item(pg_temp.attention(), 'razorpay:unrecorded_payment') - 'count',
  '{"what": "unrecorded_payment", "oldest_at": null}'::jsonb,
  'a count, no names'
);

-- ─── 7. A number series running out ─────────────────────────────────────────
select ok(pg_temp.item(pg_temp.attention(), 'tax_documents:series_invoice') is null
    or (select last_seq >= 90000 from public.tax_document_counters
        where kind = 'invoice' and financial_year = private.financial_year(now(), 'Asia/Kolkata')),
  'a series far from full is no news');
update public.tax_document_counters set last_seq = 90000
where kind = 'invoice' and financial_year = private.financial_year(now(), 'Asia/Kolkata');
select is(pg_temp.item(pg_temp.attention(), 'tax_documents:series_invoice'),
  jsonb_build_object('what', 'series', 'kind', 'invoice',
    'financial_year', private.financial_year(now(), 'Asia/Kolkata'), 'count', 90000),
  'at 90,000 of its 99,999, the year''s invoice series is'
);

-- ─── 8. Who sees them ───────────────────────────────────────────────────────
select ok(
  not (pg_temp.groups(pg_temp.attention(null, false))
    && array['razorpay', 'tax_documents', 'tax_documents_pending', 'invoice_review']),
  'without money.view, none of the four groups'
);
select is(
  (select array_agg(g order by n) from unnest(pg_temp.groups(pg_temp.attention())) with ordinality
     as x(g, n)
   where g in ('needs_payment', 'razorpay', 'tax_documents', 'tax_documents_pending',
     'invoice_review', 'new_leads')),
  (select array_agg(g order by n) from unnest(array['needs_payment', 'razorpay', 'tax_documents',
     'tax_documents_pending', 'invoice_review', 'new_leads']) with ordinality as x(g, n)
   where g = any (pg_temp.groups(pg_temp.attention()))),
  'after the money groups, before the leads'
);
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_needs_attention() as att_finance \gset
select tests.authenticate_as_platform_admin(:'sales');
select public.platform_needs_attention() as att_sales \gset
select tests.authenticate_as_platform_admin(:'support');
select public.platform_needs_attention() as att_support \gset
select tests.clear_auth();
select ok(
  pg_temp.groups(:'att_finance')
    @> array['razorpay', 'tax_documents', 'tax_documents_pending', 'invoice_review'],
  'Finance sees them on Home'
);
select ok(
  not (pg_temp.groups(:'att_sales') || pg_temp.groups(:'att_support')
    && array['razorpay', 'tax_documents', 'tax_documents_pending', 'invoice_review']),
  'Sales and Support don''t'
);
select ok(
  (select bool_and(jsonb_array_length(g -> 'items') <= 5)
   from jsonb_array_elements(:'att_finance'::jsonb -> 'groups') as g),
  'the page gets at most 5 items a group, these too'
);

-- ─── 9. Snoozes ─────────────────────────────────────────────────────────────
select pg_temp.key(pg_temp.attention(), 'razorpay:unrecorded_payment') as rzp_key \gset
select tests.authenticate_as_platform_admin(:'finance');
select ok(public.platform_snooze('tax_documents_pending:held:1', 1) > now(),
  'a summary''s key is one a snooze takes');
select ok(public.platform_snooze(:'rzp_key', 3) > now(), 'Razorpay''s too');
select ok(public.platform_snooze('invoice_review:' || :'profile_inv', 7) > now(),
  'and an invoice to review');
select public.platform_needs_attention() as att_snoozed \gset
select tests.clear_auth();
select ok(
  pg_temp.item(:'att_snoozed', 'razorpay:unrecorded_payment') is null
    and pg_temp.item(:'att_snoozed', 'invoice_review:' || :'profile_inv') is null,
  'gone for whoever snoozed them'
);
select ok(
  pg_temp.item(pg_temp.attention(:'admin'), 'razorpay:unrecorded_payment') is not null
    and pg_temp.item(pg_temp.attention(), 'invoice_review:' || :'profile_inv') is not null,
  'not for anyone else, nor the digest'
);
-- One more payment nobody recorded: the summary no longer says what was snoozed.
insert into public.razorpay_unrecorded_payments (razorpay_payment_id, restaurant_id, kind,
  razorpay_payment_link_id, amount_paise)
values ('pay_SA705flag2', :'billed', 'payment_link', 'plink_SA705flag2', 105082);
select isnt(pg_temp.key(pg_temp.attention(), 'razorpay:unrecorded_payment'), :'rzp_key',
  'its key changes with its count');
select tests.authenticate_as_platform_admin(:'finance');
select ok(
  pg_temp.item(public.platform_needs_attention(), 'razorpay:unrecorded_payment') is not null,
  'so it shows again for whoever snoozed it'
);
select tests.clear_auth();

-- ─── 10. The digest ─────────────────────────────────────────────────────────
select tests.as_service_role();
select public.platform_digest() -> 'attention' as dg \gset
select tests.clear_auth();
select is(
  (select g -> 'items' from jsonb_array_elements(:'dg'::jsonb -> 'groups') as g
   where g ->> 'group' = 'razorpay'),
  (select jsonb_agg(i -> 'data' order by n)
   from jsonb_array_elements(pg_temp.attention() -> 'groups') as g
   cross join jsonb_array_elements(g -> 'items') with ordinality as x(i, n)
   where g ->> 'group' = 'razorpay'),
  'the digest has every summary, for a line each'
);
select is(
  (select array_agg(g ->> 'group' order by g ->> 'group')
   from jsonb_array_elements(:'dg'::jsonb -> 'groups') as g where g ? 'items'),
  array['razorpay', 'tax_documents', 'tax_documents_pending'],
  'the other groups, the invoices to review among them, only their counts'
);
select is(
  (select count(*)::int from jsonb_array_elements(:'dg'::jsonb -> 'groups') as g
   cross join jsonb_array_elements(g -> 'items') as i
   where i ?| array['name', 'restaurant_id', 'number', 'invoice_id']),
  0, 'no names, restaurants or documents in the digest'
);
select ok(
  (select (g ->> 'count')::int from jsonb_array_elements(:'dg'::jsonb -> 'groups') as g
   where g ->> 'group' = 'invoice_review') >= 1,
  'the invoices to review counted'
);

select * from finish();
rollback;
