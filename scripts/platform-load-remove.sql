-- Removes the local load data (scripts/platform-load.sql): the load-*
-- restaurants with everything made for them, and the load leads. Run by
-- `pnpm seed:platform-load` before loading again, or alone with
-- `pnpm seed:platform-load:remove`; both query the local stack only.
do $$
begin
  create temp table load_ids on commit drop as
  select id from public.restaurants where slug like 'load-%';

  delete from public.bills where restaurant_id in (select id from load_ids);
  delete from public.orders where restaurant_id in (select id from load_ids);
  delete from public.table_sessions where restaurant_id in (select id from load_ids);
  delete from public.dining_tables where restaurant_id in (select id from load_ids);
  delete from public.menu_items where restaurant_id in (select id from load_ids);
  delete from public.menu_categories where restaurant_id in (select id from load_ids);
  delete from public.waiters where restaurant_id in (select id from load_ids);
  -- Tax invoices are never deleted (docs/DECISIONS.md SA-103); the load issues none, but one
  -- made by hand for a load restaurant goes with it here, the insert-only trigger off as the
  -- table's owner, on the local stack only. So do refunds recorded for one and their credit
  -- notes (SA-110), which point at its payments and invoices.
  delete from public.tax_document_pending where restaurant_id in (select id from load_ids);
  -- Their PDFs and the emails for them (SA-103, SA-109), which point at the documents.
  if exists (
    select 1 from public.tax_document_files f
    where f.invoice_id in (select i.id from public.tax_invoices i where i.restaurant_id in (select id from load_ids))
      or f.credit_note_id in (
        select c.id from public.tax_credit_notes c where c.restaurant_id in (select id from load_ids))
  ) then
    alter table public.tax_document_files disable trigger tax_document_files_insert_only;
    delete from public.tax_document_files f
    where f.invoice_id in (select i.id from public.tax_invoices i where i.restaurant_id in (select id from load_ids))
      or f.credit_note_id in (
        select c.id from public.tax_credit_notes c where c.restaurant_id in (select id from load_ids));
    alter table public.tax_document_files enable trigger tax_document_files_insert_only;
  end if;
  if exists (select 1 from public.tax_document_emails where restaurant_id in (select id from load_ids)) then
    alter table public.tax_document_emails disable trigger tax_document_emails_kept;
    delete from public.tax_document_emails where restaurant_id in (select id from load_ids);
    alter table public.tax_document_emails enable trigger tax_document_emails_kept;
  end if;
  if exists (select 1 from public.tax_credit_notes where restaurant_id in (select id from load_ids)) then
    alter table public.tax_credit_notes disable trigger tax_credit_notes_insert_only;
    delete from public.tax_credit_notes where restaurant_id in (select id from load_ids);
    alter table public.tax_credit_notes enable trigger tax_credit_notes_insert_only;
  end if;
  if exists (select 1 from public.subscription_refunds where restaurant_id in (select id from load_ids)) then
    alter table public.subscription_refunds disable trigger guard_subscription_refund;
    delete from public.subscription_refunds where restaurant_id in (select id from load_ids);
    alter table public.subscription_refunds enable trigger guard_subscription_refund;
  end if;
  if exists (select 1 from public.tax_invoices where restaurant_id in (select id from load_ids)) then
    alter table public.tax_invoices disable trigger tax_invoices_insert_only;
    delete from public.tax_invoices where restaurant_id in (select id from load_ids);
    alter table public.tax_invoices enable trigger tax_invoices_insert_only;
  end if;
  delete from public.subscription_payments where restaurant_id in (select id from load_ids);
  delete from public.subscription_reminders where restaurant_id in (select id from load_ids);
  -- Billing details saved for a load restaurant, to record a payment for it or send it a link.
  delete from public.restaurant_billing_details where restaurant_id in (select id from load_ids);
  -- Razorpay payments and refunds the nightly check flagged for one (SA-111; the load makes none).
  delete from public.razorpay_unrecorded_payments where restaurant_id in (select id from load_ids);
  delete from public.razorpay_unrecorded_refunds where restaurant_id in (select id from load_ids);
  delete from public.restaurant_subscriptions where restaurant_id in (select id from load_ids);
  delete from public.metrics_usage_daily where restaurant_id in (select id from load_ids);
  delete from public.metrics_subscription_daily where restaurant_id in (select id from load_ids);
  delete from public.audit_logs where restaurant_id in (select id from load_ids);
  delete from public.restaurants where id in (select id from load_ids);
  delete from public.site_leads where name like 'Load lead %';
  -- Notes, support requests and the tags on restaurants went with them.
  delete from public.platform_tags where name like 'Load %';
end
$$;
