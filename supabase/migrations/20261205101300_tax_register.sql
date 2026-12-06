-- GST tax invoices, part 8 (docs/DECISIONS.md SA-112, SA-103): the registers. The team's money
-- people (money.view) read the invoices and credit notes issued in a period, page by page, for the
-- CA's monthly export and the financial year's archive (src/features/invoices/register.ts), and the
-- stored PDFs of those documents a few at a time, for the archive (Rule 57: records produced on
-- demand). A restaurant's data export, built by the server, reads its own documents the same way,
-- and only the copies its restaurant receives: the signed one for a document signed on the PC or by
-- a service, the unsigned one for a document that isn't signed, and never the unsigned copy of one
-- waiting to be signed. Every function here only reads. No table changes.

-- ─── One document as the registers list it ─────────────────────────────────
-- The invoices and credit notes issued from p_from to p_to (India dates, both included; null: no
-- bound), of p_restaurant_id (null: every restaurant), after the document numbered p_after (null:
-- from the first), at most p_limit of them (null: all), in register order: the invoices first, then
-- the credit notes, each series by financial year and serial (number order, which is issue order).
-- Each as one jsonb object with everything the registers print: the document's copy (recipient,
-- place of supply, line, amounts), how it is signed and which PDFs are stored (their sizes, never
-- their bytes), and, for an invoice, its payment (paid_on, India), the invoice it replaces and what
-- its credit notes credit so far; for a credit note, the invoice it credits (number, date, total and
-- Razorpay payment id) and its refund (refunded_on, India). Keys of the other kind are null.
create function private.tax_register_documents(
  p_from date,
  p_to date,
  p_restaurant_id uuid,
  p_after text,
  p_limit int
)
returns setof jsonb
language sql
stable
set search_path = ''
as $$
  with documents as (
    select
      '0' || i.financial_year || lpad(i.seq::text, 5, '0') as sort_key,
      jsonb_build_object(
        'kind', 'invoice', 'id', i.id, 'number', i.number, 'financial_year', i.financial_year,
        'issue_date', i.issue_date, 'issued_at', i.issued_at, 'restaurant_id', i.restaurant_id,
        'recipient_legal_name', i.recipient_legal_name,
        'recipient_trade_name', i.recipient_trade_name, 'recipient_gstin', i.recipient_gstin,
        'recipient_is_sez', i.recipient_is_sez, 'place_of_supply_code', i.place_of_supply_code,
        'place_of_supply_name', i.place_of_supply_name, 'supply_type', i.supply_type,
        'purpose', i.purpose, 'description', i.description, 'sac', i.sac,
        'rate_bps', i.rate_bps, 'taxable_paise', i.taxable_paise, 'cgst_paise', i.cgst_paise,
        'sgst_paise', i.sgst_paise, 'igst_paise', i.igst_paise, 'total_paise', i.total_paise,
        'signing_mode', i.signing_mode, 'review_reasons', to_jsonb(i.review_reasons),
        'unsigned_size', (
          select octet_length(f.bytes) from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned'),
        'signed_size', (
          select octet_length(f.bytes) from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'signed')
      ) || jsonb_build_object(
        'payment_source', i.payment_source, 'payment_mode', i.payment_mode,
        'razorpay_payment_id', i.razorpay_payment_id,
        'paid_on', (i.paid_at at time zone 'Asia/Kolkata')::date,
        'replaces_number', (
          select r.number from public.tax_invoices r where r.id = i.replaces_invoice_id),
        'credited_paise', (
          select coalesce(sum(c.total_paise), 0) from public.tax_credit_notes c
          where c.invoice_id = i.id),
        'invoice_number', null, 'invoice_issue_date', null, 'invoice_total_paise', null,
        'reason', null, 'refund_source', null, 'razorpay_refund_id', null, 'refund_mode', null,
        'refunded_on', null
      ) as document
    from public.tax_invoices i
    where (p_restaurant_id is null or i.restaurant_id = p_restaurant_id)
      and (p_from is null or i.issued_at >= (p_from::timestamp at time zone 'Asia/Kolkata'))
      and (p_to is null or i.issued_at < ((p_to + 1)::timestamp at time zone 'Asia/Kolkata'))
    union all
    select
      '1' || c.financial_year || lpad(c.seq::text, 5, '0'),
      jsonb_build_object(
        'kind', 'credit_note', 'id', c.id, 'number', c.number, 'financial_year', c.financial_year,
        'issue_date', c.issue_date, 'issued_at', c.issued_at, 'restaurant_id', c.restaurant_id,
        'recipient_legal_name', c.recipient_legal_name,
        'recipient_trade_name', c.recipient_trade_name, 'recipient_gstin', c.recipient_gstin,
        'recipient_is_sez', c.recipient_is_sez, 'place_of_supply_code', c.place_of_supply_code,
        'place_of_supply_name', c.place_of_supply_name, 'supply_type', c.supply_type,
        'purpose', c.purpose, 'description', c.description, 'sac', c.sac,
        'rate_bps', c.rate_bps, 'taxable_paise', c.taxable_paise, 'cgst_paise', c.cgst_paise,
        'sgst_paise', c.sgst_paise, 'igst_paise', c.igst_paise, 'total_paise', c.total_paise,
        'signing_mode', c.signing_mode, 'review_reasons', to_jsonb(c.review_reasons),
        'unsigned_size', (
          select octet_length(f.bytes) from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned'),
        'signed_size', (
          select octet_length(f.bytes) from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'signed')
      ) || jsonb_build_object(
        'payment_source', null, 'payment_mode', null,
        'razorpay_payment_id', x.razorpay_payment_id, 'paid_on', null, 'replaces_number', null,
        'credited_paise', null,
        'invoice_number', c.invoice_number, 'invoice_issue_date', c.invoice_issue_date,
        'invoice_total_paise', x.total_paise, 'reason', c.reason,
        'refund_source', c.refund_source, 'razorpay_refund_id', c.razorpay_refund_id,
        'refund_mode', c.refund_mode,
        'refunded_on', (c.refunded_at at time zone 'Asia/Kolkata')::date
      )
    from public.tax_credit_notes c
    join public.tax_invoices x on x.id = c.invoice_id
    where (p_restaurant_id is null or c.restaurant_id = p_restaurant_id)
      and (p_from is null or c.issued_at >= (p_from::timestamp at time zone 'Asia/Kolkata'))
      and (p_to is null or c.issued_at < ((p_to + 1)::timestamp at time zone 'Asia/Kolkata'))
  )
  select d.document
  from documents d
  where p_after is null
    or d.sort_key collate "C" > (
      case left(p_after, 2) when 'MM' then '0' else '1' end
        || substring(p_after from 4 for 7) || right(p_after, 5)) collate "C"
  order by d.sort_key collate "C"
  limit p_limit;
$$;

-- ─── The stored PDF each document is listed with ────────────────────────────
-- For each of p_ids (invoices or credit notes), in the order asked: the copy its restaurant
-- receives, and only that, when p_deliverable_only (signed for a document signed on the PC or by a
-- service, unsigned for one that isn't signed); otherwise the signed copy where there is one, else
-- the unsigned one. Only p_restaurant_id's documents when it is given. An id with no such copy, or
-- no such document, is left out. The file's id, size and SHA-256, never its bytes.
create function private.tax_document_copies(
  p_ids uuid[],
  p_restaurant_id uuid,
  p_deliverable_only boolean
)
returns table (
  n bigint, kind text, id uuid, number text, variant text, deliverable boolean, file_id uuid,
  size int, sha256 text
)
language sql
stable
set search_path = ''
as $$
  select w.n, d.kind, d.id, d.number, f.variant,
    f.variant = private.tax_document_deliverable(d.signing_mode), f.id, octet_length(f.bytes),
    f.sha256
  from unnest(p_ids) with ordinality as w(id, n)
  cross join lateral (
    select 'invoice'::text as kind, i.id, i.number, i.signing_mode, i.restaurant_id
    from public.tax_invoices i where i.id = w.id
    union all
    select 'credit_note'::text, c.id, c.number, c.signing_mode, c.restaurant_id
    from public.tax_credit_notes c where c.id = w.id
  ) as d
  cross join lateral (
    select x.id, x.variant, x.bytes, x.sha256
    from public.tax_document_files x
    where (x.invoice_id = d.id or x.credit_note_id = d.id)
      and (not p_deliverable_only or x.variant = private.tax_document_deliverable(d.signing_mode))
    order by x.variant = 'signed' desc
    limit 1
  ) as f
  where p_restaurant_id is null or d.restaurant_id = p_restaurant_id;
$$;

-- The copies' PDFs as a json array, each {kind, id, number, variant, deliverable, sha256, pdf
-- (base64 on one line)}, in the order asked; refused (INVALID_INPUT ids) for no ids, more than 100
-- or a null among them, and (INVALID_INPUT size) when the copies hold more than 16 MiB in all: the
-- reader asks a few at a time, from the sizes the register gives.
create function private.tax_document_copies_json(
  p_ids uuid[],
  p_restaurant_id uuid,
  p_deliverable_only boolean
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_ids is null or cardinality(p_ids) not between 1 and 100
     or array_position(p_ids, null) is not null then
    perform private.fail('INVALID_INPUT', 'ids');
  end if;
  if (select coalesce(sum(c.size), 0)
      from private.tax_document_copies(p_ids, p_restaurant_id, p_deliverable_only) as c)
     > 16777216 then
    perform private.fail('INVALID_INPUT', 'size');
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'id', c.id, 'number', c.number, 'variant', c.variant,
        'deliverable', c.deliverable, 'sha256', c.sha256,
        'pdf', translate(encode(f.bytes, 'base64'), E'\n', '')
      ) order by c.n)
    from private.tax_document_copies(p_ids, p_restaurant_id, p_deliverable_only) as c
    join public.tax_document_files f on f.id = c.file_id
  ), '[]'::jsonb);
end;
$$;

-- ─── The team's registers (money.view) ──────────────────────────────────────
-- The invoices and credit notes issued from p_from to p_to (India dates, both included), in register
-- order (private.tax_register_documents), at most p_limit (1-2000) a page: {documents, next}, next
-- the number to pass as p_after for the page after, null on the last. Refused (INVALID_INPUT period)
-- without both days or with p_from after p_to, (INVALID_INPUT after) for a p_after that isn't a
-- document number, (INVALID_INPUT limit) outside 1-2000.
create function public.platform_tax_register(
  p_from date,
  p_to date,
  p_after text default null,
  p_limit int default 1000
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_documents jsonb[];
begin
  perform private.require_platform_permission('money.view');
  if p_from is null or p_to is null or p_from > p_to then
    perform private.fail('INVALID_INPUT', 'period');
  end if;
  if p_after is not null and p_after !~ '^(MM|CN)/[0-9]{4}-[0-9]{2}/[0-9]{5}$' then
    perform private.fail('INVALID_INPUT', 'after');
  end if;
  if p_limit is null or p_limit not between 1 and 2000 then
    perform private.fail('INVALID_INPUT', 'limit');
  end if;
  -- One more than a page says whether another follows.
  v_documents := array(
    select t.document
    from private.tax_register_documents(p_from, p_to, null, p_after, p_limit + 1)
      with ordinality as t(document, n)
    order by t.n);
  return jsonb_build_object(
    'documents', to_jsonb(v_documents[1:p_limit]),
    'next', case when cardinality(v_documents) > p_limit then v_documents[p_limit] ->> 'number' end
  );
end;
$$;

-- The stored PDFs of p_ids, for the archive: each document's signed copy where there is one, else
-- its unsigned one, saying which and whether it is the copy the restaurant receives. At most 100
-- documents and 16 MiB a call (private.tax_document_copies_json); documents with no PDF are left out.
create function public.platform_tax_document_pdfs(p_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_platform_permission('money.view');
  return private.tax_document_copies_json(p_ids, null, false);
end;
$$;

-- ─── A restaurant's data export (the server) ────────────────────────────────
-- Every invoice and credit note of the restaurant, in register order, as the registers list them
-- (the export's invoices.csv and credit_notes.csv, and which PDFs it can hold). The server's only:
-- it builds the export the owner or the team asked for (public.restaurant_export_claim).
create function public.restaurant_export_tax_documents(p_restaurant_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_restaurant_id is null then
    perform private.fail('INVALID_INPUT', 'restaurant');
  end if;
  return coalesce((
    select jsonb_agg(t.document order by t.n)
    from private.tax_register_documents(null, null, p_restaurant_id, null, null)
      with ordinality as t(document, n)
  ), '[]'::jsonb);
end;
$$;

-- The PDFs of p_ids that the restaurant receives, and only those: the signed copy of a document
-- signed on the PC or by a service (nothing while it is being signed), the unsigned one of a
-- document that isn't signed; of p_restaurant_id's documents only. At most 100 documents and
-- 16 MiB a call. The server's only.
create function public.restaurant_export_tax_document_pdfs(p_restaurant_id uuid, p_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_restaurant_id is null then
    perform private.fail('INVALID_INPUT', 'restaurant');
  end if;
  return private.tax_document_copies_json(p_ids, p_restaurant_id, true);
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- The team's two check the permission inside; the export's two are the server's alone.
revoke execute on function private.tax_register_documents(date, date, uuid, text, int)
  from public, anon, authenticated;
revoke execute on function private.tax_document_copies(uuid[], uuid, boolean)
  from public, anon, authenticated;
revoke execute on function private.tax_document_copies_json(uuid[], uuid, boolean)
  from public, anon, authenticated;
revoke execute on function public.platform_tax_register(date, date, text, int) from public, anon;
grant execute on function public.platform_tax_register(date, date, text, int) to authenticated;
revoke execute on function public.platform_tax_document_pdfs(uuid[]) from public, anon;
grant execute on function public.platform_tax_document_pdfs(uuid[]) to authenticated;
revoke execute on function public.restaurant_export_tax_documents(uuid)
  from public, anon, authenticated;
grant execute on function public.restaurant_export_tax_documents(uuid) to service_role;
revoke execute on function public.restaurant_export_tax_document_pdfs(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function public.restaurant_export_tax_document_pdfs(uuid, uuid[]) to service_role;
