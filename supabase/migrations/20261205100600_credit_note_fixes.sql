-- GST tax invoices, review fixes to parts 3 and 4 (docs/DECISIONS.md SA-101, SA-110): what the
-- issuing path logs, and the financial year a reissue stays in. Three functions are redefined from
-- their latest definitions; nothing else changes.
-- - The server log names only an error's code and the constraint or column it is about
--   (private.tax_document_error, as the pending row keeps it): a check violation's DETAIL quotes
--   the whole row, the recipient's name, GSTIN and address and support@menumesh.in among it.
-- - A credit note that keeps failing is logged when it first fails, not on every retry.
-- - An invoice is reissued only within its own financial year: the corrected invoice is numbered
--   in the year it is issued, so after 1 April it would move the supply into the next year's
--   series and return, which is the CA's call. Every invoice a chain of reissues makes then shares
--   the first one's year, and the 30 November time limit for credit notes (CGST Act s.34(2)),
--   counted from the invoice's year, is the supply's.

-- ─── Invoices ───────────────────────────────────────────────────────────────
-- private.issue_tax_invoice_on_payment (20261205100200_tax_invoices.sql): the warning names the
-- error as the pending row does, never its DETAIL. The rest is unchanged.
create or replace function private.issue_tax_invoice_on_payment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sqlstate text;
  v_message text;
  v_detail text;
  v_constraint text;
  v_column text;
  v_error text;
begin
  begin
    perform private.issue_tax_invoice(new.id, new.recorded_by);
  exception when others then
    get stacked diagnostics v_sqlstate = returned_sqlstate, v_message = message_text,
      v_detail = pg_exception_detail, v_constraint = constraint_name, v_column = column_name;
    v_error := private.tax_document_error(
      v_sqlstate, v_message, v_detail, coalesce(nullif(v_constraint, ''), v_column));
    raise warning 'Tax invoice for payment % not issued: %', new.id, v_error;
    begin
      insert into public.tax_document_pending (kind, restaurant_id, payment_id, error)
      values ('invoice', new.restaurant_id, new.id, v_error);
    exception when others then
      -- Still not the payment: the health check finds one with neither.
      raise warning 'No tax invoice or pending row for payment %: %', new.id, sqlerrm;
    end;
  end;
  return null;
end;
$$;

-- ─── Credit notes ───────────────────────────────────────────────────────────
-- private.try_issue_credit_note (20261205100400_credit_notes_refunds.sql): an unexpected error
-- is logged once, when its pending row is made, and as the pending row names it; a retry that
-- fails again (the later job tries each run) updates the row and logs nothing. The rest is
-- unchanged.
create or replace function private.try_issue_credit_note(p_refund_id uuid, p_at timestamptz default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_refund public.subscription_refunds;
  v_sqlstate text;
  v_message text;
  v_detail text;
  v_constraint text;
  v_column text;
  v_error text;
  v_hold text;
  v_waiting boolean;
begin
  select * into v_refund from public.subscription_refunds r where r.id = p_refund_id;
  if v_refund.payment_id is null then
    return 'unmatched';
  end if;
  begin
    perform private.issue_credit_note(p_refund_id, p_at);
    return 'issued';
  exception when others then
    get stacked diagnostics v_sqlstate = returned_sqlstate, v_message = message_text,
      v_detail = pg_exception_detail, v_constraint = constraint_name, v_column = column_name;
  end;

  v_error := private.tax_document_error(
    v_sqlstate, v_message, v_detail, coalesce(nullif(v_constraint, ''), v_column));
  v_hold := case when v_sqlstate = 'P0001' then case v_message
    when 'NO_TAX_INVOICE' then 'no_tax_invoice'
    when 'INVOICE_FULLY_CREDITED' then 'fully_credited'
    when 'CREDIT_NOTE_TIME_LIMIT' then 'time_limit'
  end end;
  select exists (
    select 1 from public.tax_document_pending d
    where d.refund_id = p_refund_id and d.kind = 'credit_note' and d.resolved_at is null
  ) into v_waiting;
  if not v_waiting and v_hold is null
     and not (v_sqlstate = 'P0001' and v_message = 'INVOICE_PENDING') then
    raise warning 'Credit note for refund % not issued: %', p_refund_id, v_error;
  end if;
  begin
    insert into public.tax_document_pending as d (kind, restaurant_id, payment_id, refund_id, error, hold)
    values (
      'credit_note', v_refund.restaurant_id, v_refund.payment_id, p_refund_id, v_error, v_hold
    )
    on conflict (refund_id) where kind = 'credit_note' and resolved_at is null
    do update set error = excluded.error, hold = excluded.hold, attempts = d.attempts + 1,
      last_attempt_at = now();
  exception when others then
    -- Still not the refund: the health check finds one with neither.
    raise warning 'No credit note or pending row for refund %: %', p_refund_id, sqlerrm;
  end;
  return case when v_hold is null then 'pending' else 'held' end;
end;
$$;

-- ─── Reissue ────────────────────────────────────────────────────────────────
-- public.platform_reissue_tax_invoice (20261205100400_credit_notes_refunds.sql): refused for an
-- invoice of a financial year that has ended (REISSUE_YEAR_CLOSED, DETAIL its year), before the
-- time limit is looked at; and if the new invoice's number fell in the next year after all (the
-- series held across midnight on 31 March), neither document stands. The rest is unchanged.
create or replace function public.platform_reissue_tax_invoice(p_invoice_id uuid, p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_request jsonb := coalesce(p_request, '{}'::jsonb);
  v_request_id uuid;
  v_reason text;
  v_invoice public.tax_invoices;
  v_payment public.subscription_payments;
  v_note public.tax_credit_notes;
  v_new public.tax_invoices;
  v_last_day date;
  v_id uuid;
begin
  perform private.assert_keys(v_request, array['client_request_id', 'reason']);
  v_request_id := private.json_uuid(v_request, 'client_request_id');
  v_reason := private.tidy_text(private.json_text(v_request, 'reason'));
  if v_reason is null then
    perform private.fail('REASON_REQUIRED');
  end if;
  if length(v_reason) > 500 then
    perform private.fail('INVALID_INPUT', 'reason');
  end if;

  select * into v_invoice from public.tax_invoices i where i.id = p_invoice_id;
  if not found then
    perform private.fail('NOT_FOUND', 'invoice');
  end if;
  -- The payment first, as every issuer takes it.
  select * into v_payment
  from public.subscription_payments p
  where p.id = v_invoice.payment_id
  for update;

  -- The same request again: what it issued.
  select * into v_note from public.tax_credit_notes c where c.client_request_id = v_request_id;
  if found then
    if v_note.invoice_id <> p_invoice_id or v_note.reason <> 'reissue' then
      perform private.fail('INVALID_INPUT', 'client_request_id');
    end if;
    select * into v_new from public.tax_invoices i where i.replaces_invoice_id = p_invoice_id;
  else
    if exists (select 1 from public.tax_invoices n where n.replaces_invoice_id = p_invoice_id) then
      perform private.fail('INVOICE_REPLACED');
    end if;
    if exists (select 1 from public.tax_credit_notes c where c.invoice_id = p_invoice_id) then
      perform private.fail('INVOICE_ALREADY_CREDITED');
    end if;
    -- Only within the invoice's own financial year (India).
    if private.financial_year(clock_timestamp(), 'Asia/Kolkata') <> v_invoice.financial_year then
      perform private.fail('REISSUE_YEAR_CLOSED', v_invoice.financial_year);
    end if;
    v_last_day := private.credit_note_last_day(v_invoice.financial_year);
    if (clock_timestamp() at time zone 'Asia/Kolkata')::date > v_last_day then
      perform private.fail('CREDIT_NOTE_TIME_LIMIT', v_last_day::text);
    end if;
    if not exists (
      select 1 from public.restaurant_billing_details d where d.restaurant_id = v_invoice.restaurant_id
    ) then
      perform private.fail('BILLING_DETAILS_REQUIRED');
    end if;

    v_id := private.insert_credit_note(
      v_invoice, 'reissue', null, v_invoice.taxable_paise, v_invoice.cgst_paise,
      v_invoice.sgst_paise, v_invoice.igst_paise, v_admin.user_id, v_request_id
    );
    select * into v_note from public.tax_credit_notes c where c.id = v_id;
    v_id := private.insert_tax_invoice(v_payment, v_admin.user_id, p_invoice_id);
    select * into v_new from public.tax_invoices i where i.id = v_id;
    -- Numbered in the next year after all: neither stands, and both numbers go back.
    if v_new.financial_year <> v_invoice.financial_year then
      perform private.fail('REISSUE_YEAR_CLOSED', v_invoice.financial_year);
    end if;

    perform private.audit_platform(
      v_admin, v_invoice.restaurant_id, 'tax_invoice.reissued', 'tax_invoice', p_invoice_id, null,
      jsonb_build_object(
        'invoice_number', v_invoice.number, 'credit_note_number', v_note.number,
        'new_invoice_number', v_new.number
      ),
      v_reason
    );
  end if;
  return jsonb_build_object(
    'credit_note_id', v_note.id, 'credit_note_number', v_note.number,
    'invoice_id', v_new.id, 'invoice_number', v_new.number
  );
end;
$$;
