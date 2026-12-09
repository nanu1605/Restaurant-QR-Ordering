-- Signing with the director's signature image (docs/DECISIONS.md SA-113): the table no API role
-- reads, who may upload an image and what is refused, the audit (never the bytes), the settings'
-- refusal of image without one and of none where it isn't allowed, the version each document keeps
-- and that it is never deleted, and a document signed with it: final once its PDF is stored (its
-- email queued, the owner's copy, the registers' and the export's), never waiting to be signed (To
-- sign, Health, Home and the digest), refused on the PC's upload. Numbers are never compared:
-- other tests and e2e runs share the series. Restaurants here are named sa706-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa706-admin@example.test') as admin \gset
select tests.create_platform_admin('sa706-finance@example.test') as finance \gset
select tests.create_platform_admin('sa706-sales@example.test') as sales \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
select tests.create_restaurant('sa706-a') as rest \gset
select tests.add_member(:'rest', 'owner', 'sa706owner') as owner \gset
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode)
values (:'rest', 'Sa706 Kitchen Private Limited', '1 MG Road', 'Indore', '23', '452001');

-- Tax invoices began long ago; documents are signed on the PC; no image is current; unsigned
-- documents aren't allowed (as on staging and production).
update public.platform_settings
set tax_invoices_from = now() - interval '400 days', invoice_signing = 'pc_batch',
    invoice_signing_none_allowed = false, invoice_signature_image_id = null
where id = 1;

-- A PNG as the database reads one: the signature and a header saying p_w x p_h pixels, then p_pad
-- bytes (the server reads the rest: src/features/invoices/signature-png.ts).
create function pg_temp.png(p_w int, p_h int, p_pad int default 12) returns bytea language sql as $$
  select '\x89504e470d0a1a0a0000000d49484452'::bytea || int4send(p_w) || int4send(p_h)
    || '\x0806000000'::bytea || decode(repeat('5a', p_pad), 'hex');
$$;
create function pg_temp.upload(p_png bytea) returns jsonb language sql as $$
  select public.platform_upload_invoice_signature(encode(p_png, 'base64'));
$$;
-- The refusal's code and detail, or 'stored' / 'unchanged'.
create function pg_temp.upload_error(p_png bytea) returns text language plpgsql as $$
declare
  v_detail text;
begin
  return case when (pg_temp.upload(p_png) ->> 'stored')::boolean then 'stored' else 'unchanged' end;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
create function pg_temp.settings_error(p_patch jsonb) returns text language plpgsql as $$
declare
  v_detail text;
begin
  perform public.platform_update_settings(p_patch);
  return 'saved';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
-- A payment recorded by hand, straight into the table: its invoice is issued with it.
create function pg_temp.pay(p_restaurant uuid) returns uuid language sql as $$
  insert into public.subscription_payments (restaurant_id, source, manual_mode, amount_paise, paid_at)
  values (p_restaurant, 'manual', 'upi', 106082, now())
  returning id;
$$;
create function pg_temp.invoice(p_payment uuid) returns uuid language sql as $$
  select id from public.tax_invoices where payment_id = p_payment and replaces_invoice_id is null;
$$;
create function pg_temp.refund(p_payment uuid) returns uuid language sql as $$
  insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at,
    manual_mode, reason, client_request_id)
  values ('manual', p_payment, 10000, now(), 'upi', 'Sa706 refund', gen_random_uuid())
  returning id;
$$;
-- A copy of an issued document with another serial, as a direct insert would make it (its
-- payment's invoice being the one it replaces, as the one-invoice-a-payment index asks), with
-- `p_change` over it.
create function pg_temp.copy_invoice(p_invoice uuid, p_seq int, p_change jsonb) returns void
language sql as $$
  insert into public.tax_invoices
  select (jsonb_populate_record(i, jsonb_build_object(
    'id', gen_random_uuid(), 'seq', p_seq,
    'number', 'MM/' || i.financial_year || '/' || lpad(p_seq::text, 5, '0'),
    'replaces_invoice_id', i.id) || p_change)).*
  from public.tax_invoices i where i.id = p_invoice;
$$;
create function pg_temp.copy_credit_note(p_note uuid, p_seq int, p_change jsonb) returns void
language sql as $$
  insert into public.tax_credit_notes
  select (jsonb_populate_record(c, jsonb_build_object(
    'id', gen_random_uuid(), 'seq', p_seq,
    'number', 'CN/' || c.financial_year || '/' || lpad(p_seq::text, 5, '0')) || p_change)).*
  from public.tax_credit_notes c where c.id = p_note;
$$;
-- A small file shaped like a PDF.
create function pg_temp.pdf(p_body text) returns bytea language sql as $$
  select convert_to('%PDF-1.7' || chr(10) || p_body || chr(10) || '%%EOF' || chr(10), 'UTF8');
$$;
create function pg_temp.got(p_id uuid) returns text language sql as $$
  select coalesce(r ->> 'variant', 'none') || ':' || coalesce(r ->> 'deliverable', '-')
  from (select public.tax_document_pdf(null, p_id) as r) as x;
$$;
-- The server stores a document's drawn PDF: whether that queued its email.
create function pg_temp.store_ok(p_kind text, p_id uuid, p_bytes bytea) returns boolean
language sql as $$
  select (public.store_unsigned_tax_document(p_kind, p_id, encode(p_bytes, 'base64'))
    ->> 'email_queued')::boolean;
$$;
grant execute on function pg_temp.upload(bytea), pg_temp.upload_error(bytea),
  pg_temp.settings_error(jsonb), pg_temp.got(uuid), pg_temp.store_ok(text, uuid, bytea)
  to authenticated, service_role;

-- ─── 1. The table ───────────────────────────────────────────────────────────
select is_empty(
  $$
    select grantee || ':' || privilege_type
    from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'invoice_signature_images'
      and grantee in ('anon', 'authenticated', 'service_role')
  $$,
  'no API role reads or writes the signature images directly'
);
select ok((select c.relrowsecurity from pg_class c where c.oid = 'public.invoice_signature_images'::regclass)
    and not exists (select 1 from pg_policies p
      where p.schemaname = 'public' and p.tablename = 'invoice_signature_images'),
  'row level security is on, and no policy lets anyone read a row');
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok('select count(*) from public.invoice_signature_images', '42501', null,
  'not an Admin');
select tests.authenticate_as(:'owner');
select throws_ok('select count(*) from public.invoice_signature_images', '42501', null,
  'nor a restaurant''s owner');
select tests.as_service_role();
select throws_ok('select count(*) from public.invoice_signature_images', '42501', null,
  'nor the server: a version comes through public.invoice_signature_image');
select tests.as_anon();
select throws_ok('select count(*) from public.invoice_signature_images', '42501', null,
  'nor anyone signed out');
select tests.clear_auth();
select is(
  array[
    has_function_privilege('authenticated', 'public.platform_upload_invoice_signature(text)', 'execute'),
    has_function_privilege('authenticated', 'public.platform_invoice_signature(boolean)', 'execute'),
    has_function_privilege('authenticated', 'public.invoice_signature_image(uuid)', 'execute'),
    has_function_privilege('service_role', 'public.invoice_signature_image(uuid)', 'execute'),
    has_function_privilege('anon', 'public.platform_upload_invoice_signature(text)', 'execute'),
    has_function_privilege('anon', 'public.platform_invoice_signature(boolean)', 'execute'),
    has_function_privilege('anon', 'public.invoice_signature_image(uuid)', 'execute'),
    has_function_privilege('authenticated', 'private.png_size(bytea)', 'execute')
  ],
  array[true, true, false, true, false, false, false, false],
  'the team uploads and previews through its functions; the server alone reads a version to draw'
);

-- ─── 2. Choosing it with no image ───────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select is(public.platform_invoice_signature(), null, 'no image is uploaded to begin with');
select is(
  array[
    pg_temp.settings_error('{"invoice_signing": "image"}'),
    pg_temp.settings_error('{"invoice_signing": "none"}'),
    pg_temp.settings_error('{"invoice_signing": "remote"}'),
    pg_temp.settings_error(jsonb_build_object('invoice_signature_image_id', gen_random_uuid()))
  ],
  array['SIGNATURE_IMAGE_MISSING invoice_signing', 'SIGNING_MODE_UNAVAILABLE none',
    'SIGNING_MODE_UNAVAILABLE remote', 'INVALID_INPUT invoice_signature_image_id'],
  'the signature image is refused until one is uploaded; unsigned stays where it isn''t allowed; '
    || 'the current image is no setting'
);
select tests.clear_auth();
select throws_ok($$ update public.platform_settings set invoice_signing = 'image' where id = 1 $$,
  '23514', null, 'and the table holds the rule for any other writer');
select throws_ok($$ update public.platform_settings set invoice_signing = 'none' where id = 1 $$,
  '23514', null, 'as it holds unsigned where it isn''t allowed');

-- ─── 3. Uploading (settings.manage) ─────────────────────────────────────────
select pg_temp.png(600, 200) as v1_png \gset
select tests.authenticate_as_platform_admin(:'finance');
select throws_ok(format($$ select pg_temp.upload(%L) $$, :'v1_png'), 'P0001', 'FORBIDDEN',
  'Finance uploads none');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok(format($$ select pg_temp.upload(%L) $$, :'v1_png'), 'P0001', 'FORBIDDEN',
  'nor Sales');
select tests.authenticate_as_platform_admin(:'admin', 'aal1');
select throws_ok(format($$ select pg_temp.upload(%L) $$, :'v1_png'), 'P0001', 'MFA_REQUIRED',
  'an Admin needs the second factor');
select tests.authenticate_as(:'owner');
select throws_ok(format($$ select pg_temp.upload(%L) $$, :'v1_png'), 'P0001', 'FORBIDDEN',
  'a restaurant''s owner uploads none');
select tests.as_anon();
select throws_ok(format($$ select public.platform_upload_invoice_signature(%L) $$,
  encode(:'v1_png'::bytea, 'base64')), '42501', null, 'nor anyone signed out');

select tests.authenticate_as_platform_admin(:'admin');
select is(
  array[
    pg_temp.upload_error(convert_to('not base64!', 'UTF8')),
    pg_temp.upload_error(convert_to('GIF89a', 'UTF8')),
    pg_temp.upload_error(pg_temp.png(600, 200, 307200)),
    pg_temp.upload_error(pg_temp.png(199, 200)),
    pg_temp.upload_error(pg_temp.png(600, 49)),
    pg_temp.upload_error(pg_temp.png(3001, 200)),
    pg_temp.upload_error(pg_temp.png(600, 1501)),
    pg_temp.upload_error('\x89504e470d0a1a0a0000000e494844520000025800000064'::bytea)
  ],
  array['SIGNATURE_IMAGE_INVALID not_png', 'SIGNATURE_IMAGE_INVALID not_png',
    'SIGNATURE_IMAGE_INVALID too_large', 'SIGNATURE_IMAGE_INVALID too_small',
    'SIGNATURE_IMAGE_INVALID too_small', 'SIGNATURE_IMAGE_INVALID too_big',
    'SIGNATURE_IMAGE_INVALID too_big', 'SIGNATURE_IMAGE_INVALID not_png'],
  'a PNG by its signature and header only, at most 300 KB, 200 x 50 to 3,000 x 1,500 pixels'
);
select is((select count(*)::int from public.audit_logs where action = 'invoice_signature.uploaded'
    and actor_user_id = :'admin'), 0, 'nothing refused is stored or audited');
-- The bounds themselves are taken (each made current in turn here): 29 bytes of header, then
-- what makes the file 300 KB exactly.
select is(
  array[pg_temp.upload_error(pg_temp.png(200, 50)), pg_temp.upload_error(pg_temp.png(3000, 1500)),
    pg_temp.upload_error(pg_temp.png(600, 200, 307200 - 29))],
  array['stored', 'stored', 'stored'], 'the smallest, the largest, and one of 300 KB exactly'
);

select pg_temp.upload(:'v1_png') as v1 \gset
select is(
  :'v1'::jsonb - 'id' - 'uploaded_at',
  jsonb_build_object('sha256', encode(sha256(:'v1_png'::bytea), 'hex'),
    'byte_size', octet_length(:'v1_png'::bytea), 'width', 600, 'height', 200, 'stored', true),
  'an Admin uploads one: its SHA-256, size and size in pixels, as its header says'
);
select (:'v1'::jsonb ->> 'id') as v1_id \gset
select is(
  public.platform_invoice_signature(),
  :'v1'::jsonb - 'stored',
  'it is the current one'
);
select is(
  decode(public.platform_invoice_signature(true) ->> 'png', 'base64'), :'v1_png'::bytea,
  'and its preview gives the PNG as uploaded'
);
select is(
  (select row(restaurant_id, actor_type, entity_type, before, after)::text from public.audit_logs
   where action = 'invoice_signature.uploaded' and entity_id = :'v1_id'),
  row(null::uuid, 'platform_admin', 'invoice_signature_image',
    jsonb_build_object('sha256', encode(sha256(pg_temp.png(600, 200, 307200 - 29)), 'hex'),
      'byte_size', 307200, 'width', 600, 'height', 200),
    jsonb_build_object('sha256', encode(sha256(:'v1_png'::bytea), 'hex'),
      'byte_size', octet_length(:'v1_png'::bytea), 'width', 600, 'height', 200))::text,
  'audited with the image replaced and the new one: SHA-256, size and pixels, never the bytes'
);
select is(
  (select count(*)::int from public.audit_logs where action = 'invoice_signature.uploaded'
     and actor_user_id = :'admin'),
  4, 'each version uploaded once, each audited once'
);
select is(pg_temp.upload_error(:'v1_png'), 'unchanged',
  'the current image again changes nothing');
select tests.clear_auth();
select is(
  (select count(*)::int from public.invoice_signature_images
   where sha256 = encode(sha256(:'v1_png'::bytea), 'hex')),
  1, 'and keeps no second copy'
);
select tests.authenticate_as_platform_admin(:'finance');
select throws_ok('select public.platform_invoice_signature()', 'P0001', 'FORBIDDEN',
  'Finance doesn''t see it in the settings');
select tests.as_service_role();
select is(
  (select row(r ->> 'id', decode(r ->> 'png', 'base64') = :'v1_png'::bytea)::text
   from (select public.invoice_signature_image(:'v1_id') as r) as x),
  row(:'v1_id', true)::text,
  'the server reads a version by its id, to draw a document'
);
select is(public.invoice_signature_image(gen_random_uuid()), null, 'and nothing for another id');
select tests.clear_auth();

-- ─── 4. Choosing it ─────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select is(public.platform_update_settings('{"invoice_signing": "image"}') ->> 'invoice_signing',
  'image', 'with an image uploaded, an Admin chooses it');
select is(
  (select row(before, after)::text from public.audit_logs
   where action = 'platform_settings.updated' and actor_user_id = :'admin' and after ? 'invoice_signing'),
  row('{"invoice_signing": "pc_batch"}'::jsonb, '{"invoice_signing": "image"}'::jsonb)::text,
  'audited like every setting'
);
select is(pg_temp.settings_error('{"invoice_signing": "none"}'), 'SIGNING_MODE_UNAVAILABLE none',
  'unsigned stays refused');
select tests.clear_auth();

-- ─── 5. What each document keeps ────────────────────────────────────────────
-- What waited before (other files', and e2e runs' on a shared database) is set aside as drawn
-- and signed, inside this rolled-back transaction, so the counts below are this file's.
insert into public.tax_document_files (invoice_id, variant, bytes)
select i.id, v.variant, convert_to('%PDF-1.7 Sa706 set aside', 'UTF8')
from public.tax_invoices i cross join (values ('unsigned'), ('signed')) as v(variant)
where not exists (
  select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = v.variant);
insert into public.tax_document_files (credit_note_id, variant, bytes)
select c.id, v.variant, convert_to('%PDF-1.7 Sa706 set aside', 'UTF8')
from public.tax_credit_notes c cross join (values ('unsigned'), ('signed')) as v(variant)
where not exists (
  select 1 from public.tax_document_files f where f.credit_note_id = c.id and f.variant = v.variant);
select is(
  array[(private.tax_document_health() ->> 'to_sign')::int,
    (private.tax_document_health() ->> 'remote_to_sign')::int,
    (private.tax_document_health() ->> 'pdfs_waiting')::int],
  array[0, 0, 0], 'nothing waits to begin with'
);

select pg_temp.pay(:'rest') as pay1 \gset
select pg_temp.invoice(:'pay1') as inv1 \gset
select pg_temp.refund(:'pay1') as refund1 \gset
select id as cn1 from public.tax_credit_notes where refund_id = :'refund1' \gset
select is(
  (select array[i.signing_mode, i.signature_image_id::text, c.signing_mode, c.signature_image_id::text]
   from public.tax_invoices i, public.tax_credit_notes c where i.id = :'inv1' and c.id = :'cn1'),
  array['image', :'v1_id', 'image', :'v1_id'],
  'an invoice and a credit note issued now keep the current image'
);

-- A new version: documents issued from now on keep it, those issued keep theirs.
select tests.authenticate_as_platform_admin(:'admin');
select pg_temp.upload(pg_temp.png(800, 240)) ->> 'id' as v2_id \gset
select tests.clear_auth();
select pg_temp.pay(:'rest') as pay2 \gset
select pg_temp.invoice(:'pay2') as inv2 \gset
select is(
  (select array_agg(i.signature_image_id::text order by i.issued_at, i.number)
   from public.tax_invoices i where i.id in (:'inv1', :'inv2')),
  array[:'v1_id', :'v2_id'], 'a replaced image changes no issued document'
);

-- Signed on the PC again: no image kept.
update public.platform_settings set invoice_signing = 'pc_batch' where id = 1;
select pg_temp.pay(:'rest') as pay3 \gset
select pg_temp.invoice(:'pay3') as inv3 \gset
select is(
  (select row(signing_mode, signature_image_id)::text from public.tax_invoices where id = :'inv3'),
  row('pc_batch', null::uuid)::text, 'a document signed otherwise keeps none'
);
update public.platform_settings set invoice_signing = 'image' where id = 1;

-- The rule, for any writer: the mode image exactly when an image is named.
select throws_ok(
  format($$ select pg_temp.copy_invoice(%L, 99991, '{"signature_image_id": null}') $$, :'inv1'),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_signature_image"',
  'an invoice signed with the image names its version'
);
select throws_ok(
  format($$ select pg_temp.copy_invoice(%L, 99992, %L) $$, :'inv3',
    jsonb_build_object('signature_image_id', :'v1_id')),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_signature_image"',
  'and one signed otherwise names none'
);
select throws_ok(
  format($$ select pg_temp.copy_credit_note(%L, 99991, '{"signature_image_id": null}') $$, :'cn1'),
  '23514',
  'new row for relation "tax_credit_notes" violates check constraint "tax_credit_notes_signature_image"',
  'a credit note likewise'
);
select throws_ok(
  format($$ select pg_temp.copy_invoice(%L, 99993, %L) $$, :'inv1',
    jsonb_build_object('signature_image_id', gen_random_uuid())),
  '23503', null, 'and only a version that is stored'
);

-- Never changed or deleted; and a version a document names stays, past the trigger too.
select throws_ok(format($$ delete from public.invoice_signature_images where id = %L $$, :'v1_id'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'a version is never deleted');
select throws_ok(format($$ update public.invoice_signature_images set width = 601 where id = %L $$, :'v1_id'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor changed');
-- (Truncating stops sooner still: the documents and the settings refer to the table.)
select throws_ok('truncate public.invoice_signature_images', '0A000', null, 'nor truncated');
alter table public.invoice_signature_images disable trigger invoice_signature_images_insert_only;
select throws_ok(format($$ delete from public.invoice_signature_images where id = %L $$, :'v1_id'),
  '23503', null, 'and one a document names stays even past that (8 years and more)');
alter table public.invoice_signature_images enable trigger invoice_signature_images_insert_only;
select throws_ok(
  $$ insert into public.invoice_signature_images (bytes, width, height) values (pg_temp.png(600, 200), 601, 200) $$,
  '23514', null, 'the table keeps the size the header says'
);
select throws_ok(
  $$ insert into public.invoice_signature_images (bytes, width, height) values (convert_to('GIF89a', 'UTF8'), 600, 200) $$,
  '23514', null, 'and only a PNG'
);

-- ─── 6. Final once drawn ────────────────────────────────────────────────────
select is(
  (select array_agg(d.id order by d.number) from public.tax_documents_to_draw(100) as d
   where d.id in (:'inv1', :'inv2', :'cn1')),
  array[:'cn1', :'inv1', :'inv2']::uuid[],
  'the job draws them'
);
select tests.as_service_role();
select is(
  array[
    pg_temp.store_ok('invoice', :'inv1', pg_temp.pdf('Sa706 invoice')),
    pg_temp.store_ok('credit_note', :'cn1', pg_temp.pdf('Sa706 credit note'))
  ],
  array[true, true], 'storing its drawn PDF queues its email: nothing signs it after'
);
select tests.clear_auth();
select is(
  (select row(e.status, e.next_attempt_at = now(), e.attempts)::text
   from public.tax_document_emails e where e.invoice_id = :'inv1'),
  row('pending', true, 0)::text, 'the email waits, due now'
);
select is(
  (select count(*)::int from public.tax_document_emails where credit_note_id = :'cn1'), 1,
  'the credit note''s too'
);
select tests.authenticate_as(:'owner');
select is(array[pg_temp.got(:'inv1'), pg_temp.got(:'cn1'), pg_temp.got(:'inv2')],
  array['unsigned:true', 'unsigned:true', 'none:-'],
  'the owner downloads it as drawn, the copy the restaurant receives; nothing before it is drawn'
);
select tests.authenticate_as_platform_admin(:'finance');
select is(
  (select array_agg((d ->> 'variant') || ':' || (d ->> 'deliverable') order by d ->> 'number')
   from jsonb_array_elements(public.platform_tax_document_pdfs(array[:'inv1', :'cn1']::uuid[])) as d),
  array['unsigned:true', 'unsigned:true'],
  'the register''s archive takes it as the restaurant''s copy'
);
select tests.as_service_role();
select is(
  (select array_agg(d ->> 'id' order by d ->> 'number')
   from jsonb_array_elements(public.restaurant_export_tax_document_pdfs(:'rest',
     array[:'inv1', :'cn1']::uuid[])) as d),
  array[:'cn1', :'inv1'], 'and so does the restaurant''s data export'
);
select tests.clear_auth();

-- ─── 7. Never waiting to be signed ──────────────────────────────────────────
-- The one issued while PC batches were chosen, signed (set aside here too).
insert into public.tax_document_files (invoice_id, variant, bytes)
values (:'inv3', 'signed', convert_to('%PDF-1.7 Sa706 signed on the PC', 'UTF8'));
-- One signed with the image issued a week ago, still not drawn: late, were it waiting for a
-- signature.
select pg_temp.copy_invoice(:'inv2', 99994, jsonb_build_object(
  'issued_at', now() - interval '7 days',
  'issue_date', ((now() - interval '7 days') at time zone 'Asia/Kolkata')::date,
  'financial_year', private.financial_year(now() - interval '7 days', 'Asia/Kolkata'),
  'number', 'MM/' || private.financial_year(now() - interval '7 days', 'Asia/Kolkata') || '/99994'));
select is(
  array[private.tax_document_health() -> 'to_sign', private.tax_document_health() -> 'remote_to_sign',
    private.tax_document_health() -> 'signing_overdue', private.tax_document_health() -> 'oldest_to_sign_at'],
  array['0', '0', 'false', 'null']::jsonb[],
  'Health, Home and the digest count none to sign, and none late'
);
select ok((private.tax_document_health() ->> 'pdfs_waiting')::int >= 2,
  'only as PDFs to draw, until the job draws them');
select ok(
  not exists (
    select 1 from jsonb_array_elements(private.attention(null, true, true, true, 10000) -> 'groups') as g
    cross join jsonb_array_elements(g -> 'items') as i
    where i ->> 'key' like 'tax_documents:to_sign%'),
  'Needs attention, and so the digest, has no documents to sign'
);
select tests.authenticate_as_platform_admin(:'finance');
select is(
  public.platform_tax_documents_to_sign(500) - 'oldest_issued_at',
  jsonb_build_object('waiting', 0, 'documents', '[]'::jsonb),
  'To sign lists none, nor the batch'
);
select is(
  public.platform_tax_document_signing((select number from public.tax_invoices where id = :'inv1'))
    ->> 'signing_mode',
  'image', 'an upload looks one up as signed with the image'
);
select throws_ok(
  format($$ select public.store_signed_tax_document('invoice', %L, %L) $$, :'inv1',
    encode(pg_temp.pdf('Sa706 invoice') || convert_to('% a signature' || chr(10), 'UTF8'), 'base64')),
  'P0001', 'SIGNING_MODE_MISMATCH', 'and a PDF signed on the PC is refused for it'
);
select tests.clear_auth();
select is(
  (select array[private.tax_document_deliverable('image'), private.tax_document_deliverable('none'),
     private.tax_document_deliverable('pc_batch'), private.tax_document_deliverable('remote')]),
  array['unsigned', 'unsigned', 'signed', 'signed'],
  'the copy the restaurant receives: as drawn for image and none, signed for the others'
);

select * from finish();
rollback;
