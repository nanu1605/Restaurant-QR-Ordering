-- GST tax invoices, the team's screens in the Money group (docs/DECISIONS.md SA-112, SA-101,
-- SA-110): what the GST register page and the Pending and held page read. Both only read, for the
-- team members who see money (money.view), a page of 50 at a time, newest or oldest first, with the
-- counts the page's tabs and totals show. Months are India months, as the CA's export counts them.
-- No table changes.

-- ─── The GST register ───────────────────────────────────────────────────────
-- The tax invoices and credit notes issued, as the registers list them
-- (private.tax_register_documents), with the restaurant each is for and its email. p_filters:
-- month ('YYYY-MM': issued in that India month; absent or null: every month), kind ('invoice' or
-- 'credit_note'), q (part of a number, written with slashes or with dashes as its PDF's name has
-- it, of a recipient's legal or trade name, a GSTIN, or a restaurant's name or code; at most 80
-- characters), email ('failing': only those whose email was refused, failed or found no one to
-- send to), page. Newest first. Returns {page, page_size, total, totals {invoice, credit_note:
-- {count, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise}}, rows [{document,
-- restaurant_name, restaurant_slug, email: {status, next_attempt_at, last_error, sent_at}, null
-- while the copy the restaurant receives isn't ready}]}; the totals are of every match, not only
-- the page's.
create function public.platform_list_tax_documents(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_month text;
  v_from date;
  v_to date;
  v_kind text;
  v_q text;
  v_email text;
  v_page int;
  v_page_size constant int := 50;
  v_totals jsonb;
  v_rows jsonb;
  v_total bigint;
begin
  perform private.require_platform_permission('money.view');
  perform private.assert_keys(v_filters, array['month', 'kind', 'q', 'email', 'page']);
  v_month := private.json_text(v_filters, 'month');
  if v_month is not null then
    -- GST began in July 2017.
    if v_month !~ '^20[0-9]{2}-(0[1-9]|1[0-2])$' or v_month < '2017-07' then
      perform private.fail('INVALID_INPUT', 'month');
    end if;
    v_from := (v_month || '-01')::date;
    v_to := (v_from + interval '1 month' - interval '1 day')::date;
  end if;
  v_kind := private.json_text(v_filters, 'kind');
  if v_kind is not null and v_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  v_q := nullif(btrim(coalesce(private.json_text(v_filters, 'q'), '')), '');
  if length(v_q) > 80 then
    perform private.fail('INVALID_INPUT', 'q');
  end if;
  v_email := private.json_text(v_filters, 'email');
  if v_email is not null and v_email <> 'failing' then
    perform private.fail('INVALID_INPUT', 'email');
  end if;
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;

  with documents as (
    select t.document, t.n, (t.document ->> 'id')::uuid as id
    from private.tax_register_documents(v_from, v_to, null, null, null)
      with ordinality as t(document, n)
    where v_kind is null or t.document ->> 'kind' = v_kind
  ),
  matching as (
    select d.document, d.n, r.name, r.slug, e.status, e.next_attempt_at, e.last_error, e.sent_at,
      (d.document ->> 'issued_at')::timestamptz as issued_at
    from documents d
    join public.restaurants r on r.id = (d.document ->> 'restaurant_id')::uuid
    left join lateral (
      select x.status, x.next_attempt_at, x.last_error, x.sent_at
      from public.tax_document_emails x
      where x.invoice_id = d.id or x.credit_note_id = d.id
    ) as e on true
    where (v_q is null
        or (d.document ->> 'number') ilike '%' || v_q || '%'
        or replace(d.document ->> 'number', '/', '-') ilike '%' || v_q || '%'
        or (d.document ->> 'recipient_legal_name') ilike '%' || v_q || '%'
        or coalesce(d.document ->> 'recipient_trade_name', '') ilike '%' || v_q || '%'
        or coalesce(d.document ->> 'recipient_gstin', '') ilike '%' || v_q || '%'
        or r.name ilike '%' || v_q || '%'
        or r.slug ilike '%' || v_q || '%')
      and (v_email is null or e.status in ('refused', 'failed', 'no_recipient'))
  ),
  page as (
    select m.*
    from matching m
    order by m.issued_at desc, m.n desc
    limit v_page_size offset (v_page - 1) * v_page_size
  )
  select
    (select count(*) from matching),
    (
      select jsonb_object_agg(t.kind, t.totals)
      from (
        select k.kind, jsonb_build_object(
          'count', count(m.document),
          'taxable_paise', coalesce(sum((m.document ->> 'taxable_paise')::bigint), 0),
          'cgst_paise', coalesce(sum((m.document ->> 'cgst_paise')::bigint), 0),
          'sgst_paise', coalesce(sum((m.document ->> 'sgst_paise')::bigint), 0),
          'igst_paise', coalesce(sum((m.document ->> 'igst_paise')::bigint), 0),
          'total_paise', coalesce(sum((m.document ->> 'total_paise')::bigint), 0)
        ) as totals
        from (values ('invoice'), ('credit_note')) as k(kind)
        left join matching m on m.document ->> 'kind' = k.kind
        group by k.kind
      ) as t
    ),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'document', p.document,
        'restaurant_name', p.name,
        'restaurant_slug', p.slug,
        'email', case when p.status is not null then jsonb_build_object(
          'status', p.status, 'next_attempt_at', p.next_attempt_at, 'last_error', p.last_error,
          'sent_at', p.sent_at) end
      ) order by p.issued_at desc, p.n desc)
      from page p
    ), '[]'::jsonb)
  into v_total, v_totals, v_rows;

  return jsonb_build_object(
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'totals', v_totals,
    'rows', v_rows
  );
end;
$$;

-- ─── Pending and held ───────────────────────────────────────────────────────
-- What is owed a tax document and hasn't one, for the team to watch (none of it is a button: the
-- tax documents job tries again by itself, and what is held is the CA's). p_filters: list, one of
--   invoices      payments whose invoice isn't issued: waiting for the job's next try (an open
--                 pending row: its error, tries and next try), or with no try queued at all (a
--                 payment after tax invoices began with neither an invoice nor a pending row, which
--                 the job never finds: for the developer);
--   credit_notes  refunds whose credit note waits for the job's next try (an error, or its invoice
--                 not issued yet);
--   held          refunds whose credit note is held on purpose (no MM invoice, its invoice credited
--                 in full, or past 30 November after the invoice's year): for the CA;
--   refunds       refunds of a recorded payment with neither a credit note nor a pending row: for
--                 the developer;
-- and page. Oldest first. Returns {list, page, page_size, total, counts {invoices, credit_notes,
-- held, refunds}, rows [{pending_id, payment_id, refund_id, restaurant_id, restaurant_name,
-- restaurant_slug, payment {amount_paise, source, manual_mode, razorpay_payment_id, paid_at}, refund
-- {amount_paise, source, manual_mode, razorpay_refund_id, refunded_at} or null, invoice_number (the
-- payment's current invoice, for a credit note's), error (a code, never names: the app words it),
-- hold, attempts, since, last_attempt_at, next_attempt_at (null when held or when no try is
-- queued)}]}.
create function public.platform_list_pending_tax_documents(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_list text;
  v_page int;
  v_page_size constant int := 50;
  v_counts jsonb;
  v_rows jsonb;
  v_total bigint;
begin
  perform private.require_platform_permission('money.view');
  perform private.assert_keys(v_filters, array['list', 'page']);
  v_list := coalesce(private.json_text(v_filters, 'list'), 'invoices');
  if v_list not in ('invoices', 'credit_notes', 'held', 'refunds') then
    perform private.fail('INVALID_INPUT', 'list');
  end if;
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;

  with waiting as (
    -- Invoices waiting for the job's next try.
    select 'invoices' as list, d.id as pending_id, p.id as payment_id, null::uuid as refund_id,
      d.error, d.hold, d.attempts, d.created_at as since, d.last_attempt_at,
      d.last_attempt_at + private.tax_document_retry_delay(d.attempts) as next_attempt_at
    from public.tax_document_pending d
    join public.subscription_payments p on p.id = d.payment_id
    where d.kind = 'invoice' and d.resolved_at is null
    union all
    -- Payments with no invoice and no try queued.
    select 'invoices', null, p.id, null, null, null, null, p.created_at, null, null
    from public.subscription_payments p
    where not p.before_tax_invoices
      and not exists (select 1 from public.tax_invoices i where i.payment_id = p.id)
      and not exists (
        select 1 from public.tax_document_pending d
        where d.payment_id = p.id and d.kind = 'invoice')
    union all
    -- Credit notes waiting for the job's next try, and those held on purpose.
    select case when d.hold is null then 'credit_notes' else 'held' end, d.id, d.payment_id,
      d.refund_id, d.error, d.hold, d.attempts, d.created_at, d.last_attempt_at,
      case when d.hold is null
        then d.last_attempt_at + private.tax_document_retry_delay(d.attempts) end
    from public.tax_document_pending d
    where d.kind = 'credit_note' and d.resolved_at is null
    union all
    -- Refunds of a recorded payment with neither a credit note nor a try queued.
    select 'refunds', null, f.payment_id, f.id, null, null, null, f.created_at, null, null
    from public.subscription_refunds f
    where f.payment_id is not null
      and not exists (select 1 from public.tax_credit_notes c where c.refund_id = f.id)
      and not exists (
        select 1 from public.tax_document_pending d
        where d.refund_id = f.id and d.kind = 'credit_note')
  ),
  listed as (
    select w.*
    from waiting w
    where w.list = v_list
  ),
  page as (
    select l.*
    from listed l
    order by l.since, l.payment_id, l.refund_id
    limit v_page_size offset (v_page - 1) * v_page_size
  )
  select
    (select count(*) from listed),
    (
      select jsonb_build_object(
        'invoices', count(*) filter (where w.list = 'invoices'),
        'credit_notes', count(*) filter (where w.list = 'credit_notes'),
        'held', count(*) filter (where w.list = 'held'),
        'refunds', count(*) filter (where w.list = 'refunds'))
      from waiting w
    ),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'pending_id', g.pending_id,
        'payment_id', g.payment_id,
        'refund_id', g.refund_id,
        'restaurant_id', p.restaurant_id,
        'restaurant_name', r.name,
        'restaurant_slug', r.slug,
        'payment', jsonb_build_object(
          'amount_paise', p.amount_paise, 'source', p.source, 'manual_mode', p.manual_mode,
          'razorpay_payment_id', p.razorpay_payment_id,
          'paid_at', coalesce(p.paid_at, p.created_at)),
        'refund', case when f.id is not null then jsonb_build_object(
          'amount_paise', f.amount_paise, 'source', f.source, 'manual_mode', f.manual_mode,
          'razorpay_refund_id', f.razorpay_refund_id, 'refunded_at', f.refunded_at) end,
        'invoice_number', case when f.id is not null then (
          select i.number from public.tax_invoices i
          where i.payment_id = p.id
            and not exists (
              select 1 from public.tax_invoices n where n.replaces_invoice_id = i.id)) end,
        'error', g.error,
        'hold', g.hold,
        'attempts', g.attempts,
        'since', g.since,
        'last_attempt_at', g.last_attempt_at,
        'next_attempt_at', g.next_attempt_at
      ) order by g.since, g.payment_id, g.refund_id)
      from page g
      join public.subscription_payments p on p.id = g.payment_id
      join public.restaurants r on r.id = p.restaurant_id
      left join public.subscription_refunds f on f.id = g.refund_id
    ), '[]'::jsonb)
  into v_total, v_counts, v_rows;

  return jsonb_build_object(
    'list', v_list,
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'counts', v_counts,
    'rows', v_rows
  );
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function public.platform_list_tax_documents(jsonb) from public, anon;
grant execute on function public.platform_list_tax_documents(jsonb) to authenticated;
revoke execute on function public.platform_list_pending_tax_documents(jsonb) from public, anon;
grant execute on function public.platform_list_pending_tax_documents(jsonb) to authenticated;
