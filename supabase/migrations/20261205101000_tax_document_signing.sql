-- GST tax invoices, part 6 (docs/DECISIONS.md SA-108): signing. Documents issued with signing
-- pc_batch (the owner's choice of 4 Dec 2026) wait for the director to sign them on the PC with
-- the Class 3 DSC on its USB token: the team downloads the unsigned PDFs waiting as a batch,
-- signs each in append mode, and uploads the signed files one at a time. A signed file is the
-- unsigned PDF, byte for byte, with a signature appended (an incremental update); it is stored
-- once, as the copy the restaurant receives, and in the same transaction its email is queued and
-- the signing audited. Documents issued with signing remote wait for a signing service, which no
-- vendor provides yet: they are never sent unsigned, and Health counts them. A service's signed
-- file, once there is one, comes through the same function and the same checks, as the server.

-- ─── The checks on a signed file ────────────────────────────────────────────
-- Why a signed PDF can't be stored for the unsigned PDF it was made from, or null when it can.
-- src/features/invoices/signed-pdf.ts makes the same checks first (and reads the appended part
-- object by object); these hold for every writer:
--   too_large: over 1.5 MiB; not_pdf: doesn't start %PDF-;
--   not_appended: not the unsigned PDF, byte for byte, with more after it (append mode);
--   no_signature: no signature dictionary (/Type /Sig) in what was appended;
--   byte_range: the last /ByteRange there isn't [0 a b c] with a after the unsigned PDF, a < b;
--   not_to_end: b + c isn't the file's length: something (an LTV or DSS revision, say) came
--     after the signature, or the file is cut short;
--   contents: the gap a..b isn't exactly /Contents' hex string, or it is empty or all zeros;
--   not_incremental: what was appended doesn't start on a line of its own, its last /Prev isn't
--     the unsigned PDF's last cross-reference offset, or it doesn't end with startxref (an offset
--     in the update where a cross-reference section starts) and %%EOF.
-- The appended part is read as escape-encoded text (ASCII as it is, other bytes as \nnn), so the
-- patterns see its keywords and numbers; offsets are taken from the bytes themselves.
create function private.signed_pdf_problem(p_pdf bytea, p_unsigned bytea)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_size bigint := octet_length(p_pdf);
  v_n bigint := octet_length(p_unsigned);
  v_tail text;
  v_range text[];
  v_a bigint;
  v_b bigint;
  v_from bigint;
  v_prev text;
  v_xref bigint;
begin
  if p_pdf is null or p_unsigned is null then
    return 'not_pdf';
  end if;
  if v_size > 1572864 then
    return 'too_large';
  end if;
  if v_size < 5 or substring(p_pdf from 1 for 5) <> '\x255044462d'::bytea then
    return 'not_pdf';
  end if;
  if v_n = 0 or v_size <= v_n or substring(p_pdf from 1 for v_n::int) <> p_unsigned then
    return 'not_appended';
  end if;

  v_tail := encode(substring(p_pdf from v_n::int + 1), 'escape');
  if v_tail !~ '/Type[\t\n\f\r ]*/Sig($|[\t\n\f\r ()<>\[\]{}/%])' then
    return 'no_signature';
  end if;

  -- The last /ByteRange: [0 a b c].
  select regexp_match(r.m[1], '^[\t\n\f\r ]*\[[\t\n\f\r ]*([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]*\]$')
    into v_range
  from regexp_matches(v_tail, '/ByteRange([\t\n\f\r ]*\[[^]]{0,128}\])?', 'g') with ordinality as r(m, i)
  order by r.i desc
  limit 1;
  if v_range is null then
    return 'byte_range';
  end if;
  v_a := v_range[2]::bigint;
  v_b := v_range[3]::bigint;
  if v_range[1]::bigint <> 0 or v_a <= v_n or v_b <= v_a then
    return 'byte_range';
  end if;
  if v_b + v_range[4]::bigint <> v_size then
    return 'not_to_end';
  end if;

  -- The gap: exactly /Contents' hex string, with something in it.
  if v_b - v_a < 3 then
    return 'contents';
  end if;
  if encode(substring(p_pdf from v_a::int + 1 for (v_b - v_a)::int), 'escape') !~ '^<[0-9A-Fa-f]+>$' then
    return 'contents';
  end if;
  if encode(substring(p_pdf from v_a::int + 2 for (v_b - v_a - 2)::int), 'escape') !~ '[1-9A-Fa-f]' then
    return 'contents';
  end if;
  v_from := greatest(v_n, v_a - 64);
  if encode(substring(p_pdf from v_from::int + 1 for (v_a - v_from)::int), 'escape')
       !~ '/Contents[\t\n\f\r ]*$' then
    return 'contents';
  end if;

  -- One incremental update: on a line of its own after the unsigned PDF's %%EOF (a comment), its
  -- last /Prev back at the unsigned PDF's cross-reference section, and its own at the end.
  if get_byte(p_unsigned, (v_n - 1)::int) not in (10, 13) and v_tail !~ '^[\t\f ]*[\r\n]' then
    return 'not_incremental';
  end if;
  v_prev := (regexp_match(
    encode(substring(p_unsigned from greatest(1, v_n - 1023)::int), 'escape'),
    'startxref[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+%%EOF[\t\n\f\r ]*$'))[1];
  if v_prev is null or v_prev::bigint is distinct from (
      select r.m[1]::bigint
      from regexp_matches(v_tail, '/Prev[\t\n\f\r ]+([0-9]{1,10})', 'g') with ordinality as r(m, i)
      order by r.i desc
      limit 1) then
    return 'not_incremental';
  end if;
  v_xref := (regexp_match(v_tail,
    'startxref[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+%%EOF(\r\n|\r|\n)?$'))[1]::bigint;
  if v_xref is null or v_xref <= v_n or v_xref >= v_size
     or encode(substring(p_pdf from v_xref::int + 1 for 32), 'escape')
       !~ '^(xref|[0-9]{1,10}[\t\n\f\r ]+[0-9]{1,5}[\t\n\f\r ]+obj)' then
    return 'not_incremental';
  end if;
  return null;
end;
$$;

-- ─── What waits to be signed on the PC ──────────────────────────────────────
-- The documents issued with signing pc_batch that have no signed copy yet, oldest first, at most
-- p_limit (1-500), with how many wait in all and since when: for the batch ZIP (and Finance's To
-- sign later). Each says whether its unsigned PDF is drawn yet (the batch draws those that
-- aren't) and, when it is, that PDF's length and SHA-256, which the manifest and the upload's
-- checks use. The team members who see money (money.view; everyone with money.record has it).
create function public.platform_tax_documents_to_sign(p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_platform_permission('money.view');
  if p_limit is null or p_limit not between 1 and 500 then
    perform private.fail('INVALID_INPUT', 'limit');
  end if;
  return (
    with waiting as (
      select 'invoice' as kind, i.id, i.number, i.issue_date, i.issued_at, i.total_paise
      from public.tax_invoices i
      where i.signing_mode = 'pc_batch'
        and not exists (
          select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'signed')
      union all
      select 'credit_note', c.id, c.number, c.issue_date, c.issued_at, c.total_paise
      from public.tax_credit_notes c
      where c.signing_mode = 'pc_batch'
        and not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'signed')
    ),
    batch as (
      select w.*, coalesce(ui.sha256, uc.sha256) as unsigned_sha256,
        coalesce(octet_length(ui.bytes), octet_length(uc.bytes)) as unsigned_size
      from (select * from waiting order by issued_at, number limit p_limit) as w
      left join public.tax_document_files ui
        on w.kind = 'invoice' and ui.invoice_id = w.id and ui.variant = 'unsigned'
      left join public.tax_document_files uc
        on w.kind = 'credit_note' and uc.credit_note_id = w.id and uc.variant = 'unsigned'
    )
    select jsonb_build_object(
      'waiting', (select count(*) from waiting),
      'oldest_issued_at', (select min(w.issued_at) from waiting w),
      'documents', coalesce((
        select jsonb_agg(jsonb_build_object(
          'kind', b.kind, 'id', b.id, 'number', b.number, 'issue_date', b.issue_date,
          'issued_at', b.issued_at, 'total_paise', b.total_paise,
          'unsigned', b.unsigned_sha256 is not null,
          'unsigned_size', b.unsigned_size, 'unsigned_sha256', b.unsigned_sha256
        ) order by b.issued_at, b.number)
        from batch b), '[]'::jsonb)
    )
  );
end;
$$;

-- ─── One document, by its number, for an upload ─────────────────────────────
-- What an upload needs to know of the document a signed file's name names: its kind and id, how
-- it is signed, its unsigned PDF's length and SHA-256 (null before it is drawn), and the signed
-- copy's SHA-256 (null until there is one). Null for a number no document has. money.record.
create function public.platform_tax_document_signing(p_number text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_id uuid;
  v_signing text;
begin
  perform private.require_platform_permission('money.record');
  if p_number is null or p_number !~ '^(MM|CN)/[0-9]{4}-[0-9]{2}/[0-9]{5}$' then
    perform private.fail('INVALID_INPUT', 'number');
  end if;
  if left(p_number, 2) = 'MM' then
    select 'invoice', i.id, i.signing_mode into v_kind, v_id, v_signing
    from public.tax_invoices i where i.number = p_number;
  else
    select 'credit_note', c.id, c.signing_mode into v_kind, v_id, v_signing
    from public.tax_credit_notes c where c.number = p_number;
  end if;
  if v_id is null then
    return null;
  end if;
  return (
    select jsonb_build_object(
      'kind', v_kind, 'id', v_id, 'number', p_number, 'signing_mode', v_signing,
      'unsigned_size', octet_length(u.bytes), 'unsigned_sha256', u.sha256,
      'signed_sha256', s.sha256)
    from (select 1) as one
    left join public.tax_document_files u
      on u.variant = 'unsigned' and (u.invoice_id = v_id or u.credit_note_id = v_id)
    left join public.tax_document_files s
      on s.variant = 'signed' and (s.invoice_id = v_id or s.credit_note_id = v_id)
  );
end;
$$;

-- ─── Storing the signed copy ────────────────────────────────────────────────
-- Stores a document's signed PDF (base64): a team member's upload from the PC (money.record), for
-- a document signed pc_batch, or a signing service's file, by the server (the service role), for
-- one signed remote. The unsigned PDF must be stored already, and the file must pass the checks
-- above against it (SIGNED_PDF_INVALID, DETAIL the problem). Once: the same file again changes
-- nothing; another one is refused (TAX_DOCUMENT_ALREADY_SIGNED, DETAIL the number). In the same
-- transaction the document's email is queued (the signed copy is the one its restaurant receives)
-- and the signing is audited (tax_document.signed: the number and the files' SHA-256, no bytes).
create function public.store_signed_tax_document(p_kind text, p_id uuid, p_pdf text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_server boolean := (select auth.uid()) is null;
  v_admin private.platform_admin_context;
  v_bytes bytea;
  v_restaurant_id uuid;
  v_signing text;
  v_number text;
  v_unsigned public.tax_document_files;
  v_file public.tax_document_files;
  v_problem text;
  v_queued boolean;
begin
  if not v_server then
    v_admin := private.require_platform_permission('money.record');
  end if;
  if p_kind is null or p_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  begin
    v_bytes := decode(p_pdf, 'base64');
  exception when others then
    perform private.fail('INVALID_INPUT', 'pdf');
  end;
  if v_bytes is null then
    perform private.fail('INVALID_INPUT', 'pdf');
  end if;

  if p_kind = 'invoice' then
    select i.restaurant_id, i.signing_mode, i.number into v_restaurant_id, v_signing, v_number
    from public.tax_invoices i where i.id = p_id;
  else
    select c.restaurant_id, c.signing_mode, c.number into v_restaurant_id, v_signing, v_number
    from public.tax_credit_notes c where c.id = p_id;
  end if;
  if v_number is null then
    perform private.fail('NOT_FOUND', p_kind);
  end if;
  -- The PC's signatures for documents signed pc_batch; a service's, through the server, for
  -- those signed remote; none for those that aren't signed.
  if v_signing is distinct from (case when v_server then 'remote' else 'pc_batch' end) then
    perform private.fail('SIGNING_MODE_MISMATCH', v_signing);
  end if;

  select * into v_file
  from public.tax_document_files f
  where f.variant = 'signed' and (f.invoice_id = p_id or f.credit_note_id = p_id);
  if v_file.id is not null then
    if v_file.sha256 <> encode(sha256(v_bytes), 'hex') then
      perform private.fail('TAX_DOCUMENT_ALREADY_SIGNED', v_number);
    end if;
    return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', false,
      'sha256', v_file.sha256, 'email_queued', false);
  end if;
  select * into v_unsigned
  from public.tax_document_files f
  where f.variant = 'unsigned' and (f.invoice_id = p_id or f.credit_note_id = p_id);
  if v_unsigned.id is null then
    perform private.fail('UNSIGNED_PDF_MISSING', v_number);
  end if;
  v_problem := private.signed_pdf_problem(v_bytes, v_unsigned.bytes);
  if v_problem is not null then
    perform private.fail('SIGNED_PDF_INVALID', v_problem);
  end if;

  -- The first signed copy stored stays; one stored at the same time waits for it, then compares.
  insert into public.tax_document_files (invoice_id, credit_note_id, variant, bytes, created_by)
  values (
    case when p_kind = 'invoice' then p_id end,
    case when p_kind = 'credit_note' then p_id end,
    'signed', v_bytes, v_admin.user_id
  )
  on conflict do nothing
  returning * into v_file;
  if v_file.id is null then
    select * into v_file
    from public.tax_document_files f
    where f.variant = 'signed' and (f.invoice_id = p_id or f.credit_note_id = p_id);
    if v_file.sha256 is distinct from encode(sha256(v_bytes), 'hex') then
      perform private.fail('TAX_DOCUMENT_ALREADY_SIGNED', v_number);
    end if;
    return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', false,
      'sha256', v_file.sha256, 'email_queued', false);
  end if;

  insert into public.tax_document_emails (restaurant_id, invoice_id, credit_note_id, next_attempt_at)
  values (
    v_restaurant_id,
    case when p_kind = 'invoice' then p_id end,
    case when p_kind = 'credit_note' then p_id end,
    now()
  )
  on conflict do nothing;
  v_queued := found;

  if v_server then
    perform private.write_audit(
      v_restaurant_id, 'system', null, null, 'Signing service', 'tax_document.signed',
      case p_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_id, null,
      jsonb_build_object('kind', p_kind, 'number', v_number, 'signing_mode', v_signing,
        'sha256', v_file.sha256, 'unsigned_sha256', v_unsigned.sha256,
        'size', octet_length(v_bytes), 'email_queued', v_queued)
    );
  else
    perform private.audit_platform(
      v_admin, v_restaurant_id, 'tax_document.signed',
      case p_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_id, null,
      jsonb_build_object('kind', p_kind, 'number', v_number, 'signing_mode', v_signing,
        'sha256', v_file.sha256, 'unsigned_sha256', v_unsigned.sha256,
        'size', octet_length(v_bytes), 'email_queued', v_queued)
    );
  end if;
  return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', true,
    'sha256', v_file.sha256, 'email_queued', v_queued);
end;
$$;

-- ─── Health ─────────────────────────────────────────────────────────────────
-- private.tax_document_health (20261205100900_tax_document_files_emails.sql): 'to_sign' counts the
-- documents waiting to be signed on the PC and 'oldest_to_sign_at' says since when;
-- 'signing_overdue' is true once that is over 2 days (the batches are daily; Rule 47 allows 30
-- days at the outside); 'remote_to_sign' counts those waiting for a signing service, which no
-- vendor provides yet (so none of them can be signed until one is added). The rest is unchanged.
create or replace function private.tax_document_health()
returns jsonb
language sql
stable
set search_path = ''
as $$
  with signing as (
    select i.signing_mode, i.issued_at
    from public.tax_invoices i
    where i.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f where f.invoice_id = i.id and f.variant = 'signed')
    union all
    select c.signing_mode, c.issued_at
    from public.tax_credit_notes c
    where c.signing_mode in ('pc_batch', 'remote')
      and not exists (
        select 1 from public.tax_document_files f
        where f.credit_note_id = c.id and f.variant = 'signed')
  )
  select jsonb_build_object(
    'pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'oldest_pending_at', (
      select min(d.created_at) from public.tax_document_pending d
      where d.kind = 'invoice' and d.resolved_at is null),
    'unissued', (
      select count(*) from public.subscription_payments p
      where not p.before_tax_invoices
        and not exists (select 1 from public.tax_invoices i where i.payment_id = p.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.payment_id = p.id and d.kind = 'invoice')),
    'credit_notes_pending', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold is null),
    'refunds_held', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null
        and d.hold in ('no_tax_invoice', 'fully_credited')),
    'refunds_withheld', (
      select count(*) from public.tax_document_pending d
      where d.kind = 'credit_note' and d.resolved_at is null and d.hold = 'time_limit'),
    'refunds_unissued', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is not null
        and not exists (select 1 from public.tax_credit_notes c where c.refund_id = r.id)
        and not exists (
          select 1 from public.tax_document_pending d
          where d.refund_id = r.id and d.kind = 'credit_note')),
    'unmatched_refunds', (
      select count(*) from public.subscription_refunds r
      where r.payment_id is null and r.amount_paise > 1000
        and r.created_at < now() - interval '1 day'
        and not exists (
          select 1 from public.razorpay_dismissals d
          where d.kind = 'unmatched_refund' and d.razorpay_id = r.razorpay_refund_id)),
    'razorpay_unrecorded', (
      select count(*) from public.razorpay_unrecorded_payments u where u.resolved_at is null),
    'razorpay_paid_count_gaps', (select count(*) from private.razorpay_paid_count_gaps()),
    'razorpay_unrecorded_refunds', (
      select count(*) from public.razorpay_unrecorded_refunds u where u.resolved_at is null),
    'pdfs_waiting', (
      select count(*) from (
        select i.id from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.id from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'oldest_pdf_waiting_at', (
      select min(w.issued_at) from (
        select i.issued_at from public.tax_invoices i
        where not exists (
          select 1 from public.tax_document_files f
          where f.invoice_id = i.id and f.variant = 'unsigned')
        union all
        select c.issued_at from public.tax_credit_notes c
        where not exists (
          select 1 from public.tax_document_files f
          where f.credit_note_id = c.id and f.variant = 'unsigned')
      ) as w),
    'to_sign', (select count(*) from signing s where s.signing_mode = 'pc_batch'),
    'oldest_to_sign_at', (select min(s.issued_at) from signing s where s.signing_mode = 'pc_batch'),
    'signing_overdue', coalesce((
      select min(s.issued_at) < now() - interval '2 days'
      from signing s where s.signing_mode = 'pc_batch'), false),
    'remote_to_sign', (select count(*) from signing s where s.signing_mode = 'remote'),
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'financial_year', c.financial_year, 'last_seq', c.last_seq,
        'near_full', c.last_seq >= 90000
      ) order by c.kind)
      from public.tax_document_counters c
      where c.financial_year = private.financial_year(now(), 'Asia/Kolkata')), '[]'::jsonb)
  );
$$;

-- ─── Audit: a credit note's rows are the owner's ────────────────────────────
-- The audit-log read policy (20261205100800_razorpay_refund_recovery.sql): rows about a credit
-- note (entity 'tax_credit_note', its signing) are owner-only like those about an invoice, so
-- managers and support sessions don't read them. The rest is unchanged.
alter policy "managers and platform admins read audit logs" on public.audit_logs
  using (
    (restaurant_id in (select private.my_restaurant_ids('{owner,manager}'::public.member_role[]))
      and coalesce(entity_type, '') <> all (
        array['restaurant_note', 'restaurant_tags', 'account_manager', 'subscription_deal',
          'restaurant_override', 'standee', 'razorpay_check'])
      and (coalesce(entity_type, '') <> all (
          array['restaurant_billing_details', 'subscription_refund', 'tax_invoice',
            'tax_credit_note'])
        or restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[]))))
    or (select public.platform_can('audit.view'))
  );

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function private.signed_pdf_problem(bytea, bytea) from public, anon, authenticated;
revoke execute on function public.platform_tax_documents_to_sign(integer) from public, anon;
grant execute on function public.platform_tax_documents_to_sign(integer) to authenticated;
revoke execute on function public.platform_tax_document_signing(text) from public, anon;
grant execute on function public.platform_tax_document_signing(text) to authenticated;
revoke execute on function public.store_signed_tax_document(text, uuid, text) from public, anon;
grant execute on function public.store_signed_tax_document(text, uuid, text)
  to authenticated, service_role;
