-- Structural guards: every future migration must keep these true.
begin;

create extension if not exists pgtap with schema extensions;

select no_plan();

-- ─── RLS and privileges ─────────────────────────────────────────────────────
select is_empty(
  $$
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
  $$,
  'RLS is enabled on every public table'
);

select is_empty(
  $$
    select table_name || ':' || privilege_type
    from information_schema.role_table_grants
    where grantee = 'anon' and table_schema = 'public'
  $$,
  'anon has no privileges on any public table'
);

select is_empty(
  $$
    select table_name || ':' || privilege_type
    from information_schema.role_table_grants
    where grantee = 'authenticated'
      and table_schema = 'public'
      and privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER')
  $$,
  'authenticated never gets TRUNCATE, REFERENCES or TRIGGER'
);

-- No table accepts direct writes: menu and tables change through business
-- functions (P2-3), and plans through platform_update_plan (P7-10).
select is_empty(
  $$
    select table_name || ':' || privilege_type
    from information_schema.role_table_grants
    where grantee = 'authenticated'
      and table_schema = 'public'
      and privilege_type in ('INSERT', 'UPDATE', 'DELETE')
  $$,
  'no table accepts direct writes from authenticated users'
);

select is_empty(
  $$
    select table_name || '.' || column_name
    from information_schema.column_privileges
    where grantee = 'authenticated'
      and table_schema = 'public'
      and privilege_type in ('INSERT', 'UPDATE')
  $$,
  'no column-level write grants remain'
);

-- The PDFs of tax invoices and credit notes are read only through public.tax_document_pdf, which
-- gives each caller the copy it may have (docs/DECISIONS.md SA-103).
select is_empty(
  $$
    select grantee || ':' || privilege_type
    from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'tax_document_files'
      and grantee in ('anon', 'authenticated', 'service_role')
  $$,
  'no API role reads or writes the tax document files directly'
);

select is_empty(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and has_function_privilege('anon', p.oid, 'execute')
  $$,
  'anon cannot execute any public or private function'
);

-- Every function callable by signed-in users must be listed here on purpose.
select set_eq(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private')
      and has_function_privilege('authenticated', p.oid, 'execute')
  $$,
  $$
    values
      ('public.is_platform_admin'),
      ('public.platform_admin_status'),
      ('public.member_role'),
      ('public.has_role'),
      ('public.restaurant_access'),
      ('public.restaurant_plan'),
      ('private.my_restaurant_ids'),
      ('private.is_valid_timezone'),
      -- Phase 2: menu and tables
      ('public.admin_create_category'),
      ('public.admin_update_category'),
      ('public.admin_delete_category'),
      ('public.admin_add_categories'),
      ('public.admin_reorder'),
      ('public.admin_save_menu_item'),
      ('public.admin_update_menu_item'),
      ('public.staff_set_item_availability'),
      ('public.admin_create_tables'),
      ('public.admin_update_table'),
      ('public.admin_regenerate_qr'),
      -- Phase 2: staff, waiters, settings (admin_create_staff is service_role only)
      ('public.admin_list_staff'),
      ('public.admin_update_staff'),
      ('public.admin_deactivate_staff'),
      ('public.admin_reactivate_staff'),
      ('public.admin_reset_staff_password'),
      ('public.admin_upsert_waiter'),
      ('public.admin_set_waiter_on_duty'),
      ('public.admin_delete_waiter'),
      ('public.admin_waiters_overview'),
      ('public.admin_update_settings'),
      -- Phase 4: live board, orders, removals, assignment
      ('public.staff_get_board'),
      ('public.staff_approve_order'),
      ('public.staff_reject_order'),
      ('public.staff_update_item_status'),
      ('public.staff_mark_order_served'),
      ('public.staff_revert_item_status'),
      ('public.staff_place_order'),
      ('public.staff_remove_item'),
      ('public.admin_remove_order'),
      ('public.staff_close_session_unbilled'),
      ('public.admin_assign_waiter'),
      ('public.admin_unassign_waiter'),
      -- Phase 5: billing, payments, total orders
      ('public.admin_billing_sessions'),
      ('public.admin_preview_bill'),
      ('public.admin_generate_bill'),
      ('public.admin_sample_bill'),
      ('public.admin_get_bill'),
      ('public.admin_record_payment'),
      ('public.admin_void_bill'),
      ('public.admin_increment_print_count'),
      ('public.admin_total_orders'),

      -- Phase 6: dashboard and reports
      ('public.admin_report_sales'),
      ('public.admin_report_items'),
      ('public.admin_report_tables'),
      ('public.admin_report_waiters'),
      ('public.admin_report_activity'),
      -- Phase 7: super-admin panel
      ('public.platform_overview'),
      ('public.platform_list_restaurants'),
      ('public.platform_list_subscriptions'),
      ('public.platform_get_restaurant'),
      ('public.platform_restaurant_lookalikes'),
      ('public.platform_set_restaurant_status'),
      ('public.platform_extend_trial'),
      ('public.platform_change_plan'),
      ('public.platform_record_manual_payment'),
      ('public.platform_reset_owner_password'),
      ('public.platform_support_view'),
      ('public.platform_update_plan'),
      ('public.platform_list_audit'),
      -- Phase 8: Razorpay tools
      ('public.platform_audit_payment_link'),
      ('public.platform_reprocess_webhook'),
      -- Phase 9: table service
      ('public.staff_update_service_request'),
      ('public.staff_move_session'),
      -- Phase 9: menu add-ons
      ('public.admin_save_addon_group'),
      ('public.admin_delete_addon_group'),
      ('public.staff_set_addon_availability'),
      -- Phase 7: menu import
      ('public.menu_import_create'),
      ('public.menu_import_set_draft'),
      ('public.menu_import_commit'),
      ('public.menu_import_discard'),
      -- Phase 11: the worker panel's language, takeaway orders
      ('public.member_set_ui_lang'),
      ('public.staff_place_takeaway'),
      ('public.staff_hand_over'),
      -- Phase 11: one bill paid in shares
      ('public.admin_split_bill'),
      ('public.admin_move_split_dishes'),
      ('public.admin_move_split_share'),
      ('public.admin_close_split'),
      ('public.admin_receive_share'),
      ('public.admin_undo_share_payment'),
      -- Phase 11: kitchen tickets, for the printer page and the Settings tab
      ('public.staff_get_kitchen_tickets'),
      ('public.staff_next_kitchen_ticket'),
      ('public.staff_finish_kitchen_ticket'),
      ('public.staff_set_kitchen_tickets'),
      ('public.admin_save_kitchen_tickets'),
      -- Phase 12: platform settings, payments and tracking
      ('public.platform_update_settings'),
      ('public.platform_record_setup_fee'),
      ('public.platform_list_payments'),
      ('public.platform_list_dues'),
      ('public.platform_save_view'),
      ('public.platform_delete_view'),
      ('public.platform_search'),
      -- the restaurants phone index runs it for whoever writes a phone
      ('private.phone10'),
      ('public.member_record_plan_limit'),
      ('public.admin_record_qr_use'),
      ('public.admin_record_cancel_reason'),
      -- Home (12e)
      ('public.platform_home'),
      ('public.platform_needs_attention'),
      ('public.platform_snooze'),
      ('public.platform_activity'),
      ('public.platform_alerts'),
      ('public.platform_mark_alerts_seen'),
      -- Restaurant page (13a)
      ('public.platform_restaurant_overview'),
      ('public.platform_restaurant_billing'),
      ('public.platform_restaurant_usage'),
      ('public.platform_list_notes'),
      ('public.platform_add_note'),
      ('public.platform_edit_note'),
      ('public.platform_pin_note'),
      ('public.platform_create_tag'),
      ('public.platform_delete_tag'),
      ('public.platform_set_restaurant_tags'),
      ('public.platform_team'),
      ('public.platform_set_account_manager'),
      -- Onboarding and support (13b)
      ('public.admin_onboarding'),
      ('public.admin_start_screenshot_upload'),
      ('public.admin_create_support_request'),
      ('public.admin_list_support_requests'),
      ('public.platform_list_support_requests'),
      ('public.platform_get_support_request'),
      ('public.platform_update_support_request'),
      ('public.platform_add_support_note'),
      -- Support sessions (13c)
      ('public.admin_allow_support_access'),
      ('public.admin_end_support_access'),
      ('public.platform_start_support_session'),
      ('public.platform_onboarding_support_session'),
      ('public.platform_end_support_session'),
      -- Growth (13d)
      ('public.platform_list_leads'),
      ('public.platform_get_lead'),
      ('public.platform_create_lead'),
      ('public.platform_update_lead'),
      ('public.platform_add_lead_note'),
      ('public.platform_lead_matches'),
      ('public.platform_unfinished_signups'),
      ('public.platform_funnel'),
      ('public.platform_upgrade_opportunities'),
      ('public.platform_set_acquisition_channel'),
      -- Usage (13e)
      ('public.platform_usage_report'),
      -- Revenue (13f)
      ('public.platform_revenue_report'),
      ('public.platform_revenue_movements'),
      -- Team and roles (13g)
      ('public.platform_can'),
      ('public.platform_my_access'),
      ('public.platform_list_team'),
      ('public.platform_invite_member'),
      ('public.platform_renew_invite'),
      ('public.platform_update_member'),
      ('public.platform_list_offers'),
      ('public.platform_save_offer'),
      ('public.platform_set_deal'),
      ('public.platform_set_override'),
      ('public.platform_remove_override'),
      -- Announcements and standees (14c)
      ('public.platform_list_announcements'),
      ('public.platform_save_announcement'),
      ('public.member_announcements'),
      ('public.member_dismiss_announcement'),
      ('public.platform_save_standees'),
      ('public.platform_get_standees'),
      ('public.platform_list_standees'),
      -- System health (14d)
      ('public.platform_system'),
      ('public.platform_email_sends'),
      -- Close account (14e)
      ('public.platform_close_restaurant'),
      ('public.platform_reopen_restaurant'),
      ('public.platform_closure'),
      ('public.admin_request_data_export'),
      ('public.admin_data_export'),
      ('public.platform_request_data_export'),
      ('public.platform_data_export'),
      -- GST invoices (14a)
      ('public.admin_save_billing_details'),
      ('public.platform_save_billing_details'),
      ('public.platform_record_refund'),
      ('public.platform_reissue_tax_invoice'),
      ('public.platform_credit_tax_invoice_in_error'),
      ('public.platform_record_razorpay_payment'),
      ('public.platform_record_razorpay_refund'),
      ('public.platform_dismiss_razorpay_finding'),
      -- the PDFs: owners and money.view, through the function only
      ('public.tax_document_pdf'),
      -- signing on the PC: money.view lists what waits, money.record looks one up and stores it
      ('public.platform_tax_documents_to_sign'),
      ('public.platform_tax_document_signing'),
      ('public.store_signed_tax_document'),
      -- the director's signature image: uploaded and previewed in Platform settings
      -- (settings.manage); the server alone reads a version to draw a document (SA-113)
      ('public.platform_upload_invoice_signature'),
      ('public.platform_invoice_signature'),
      -- an invoice's or credit note's email sent again (money.record)
      ('public.platform_send_tax_document_again'),
      -- the register for the CA's export and the year's archive, and its PDFs (money.view)
      ('public.platform_tax_register'),
      ('public.platform_tax_document_pdfs'),
      -- the Money group's GST register and Pending and held pages (money.view)
      ('public.platform_list_tax_documents'),
      ('public.platform_list_pending_tax_documents'),
      -- the Money group's Razorpay check page (money.view)
      ('public.platform_list_razorpay_findings'),
      -- System health's counts of GST invoice work (money.view)
      ('public.platform_tax_document_health')
  $$,
  'authenticated can execute only the allowlisted functions'
);

-- A restaurant's data export reads its invoices, credit notes and their PDFs as the server builds
-- it (the service role) alone (SA-103).
select set_eq(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('restaurant_export_tax_documents', 'restaurant_export_tax_document_pdfs')
      and has_function_privilege('service_role', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute')
  $$,
  $$
    values ('public.restaurant_export_tax_documents'), ('public.restaurant_export_tax_document_pdfs')
  $$,
  'the data export''s readers of tax documents are executable by the server only'
);

-- The tax documents job's functions are the server's (the service role) alone (SA-109).
select set_eq(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('tax_document_pending_retry', 'tax_documents_to_draw',
        'tax_document_email_claim', 'tax_document_email_outcome', 'jobs_waiting')
      and has_function_privilege('service_role', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute')
  $$,
  $$
    values ('public.tax_document_pending_retry'), ('public.tax_documents_to_draw'),
           ('public.tax_document_email_claim'), ('public.tax_document_email_outcome'),
           ('public.jobs_waiting')
  $$,
  'the tax documents job''s functions are executable by the server only'
);

-- Leads from ad lead forms are recorded, and their details cleared, by the server (the service role)
-- alone: the intake routes and the daily cron (SA-116).
select set_eq(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('intake_record_lead', 'intake_tidy')
      and has_function_privilege('service_role', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute')
  $$,
  $$ values ('public.intake_record_lead'), ('public.intake_tidy') $$,
  'the ad lead intake''s functions are executable by the server only'
);

-- Old kitchen tickets are deleted by the daily cron alone (docs/DECISIONS.md P11-24).
select is(
  (select array_agg(has_function_privilege(r, 'public.kitchen_tickets_cleanup()', 'execute') order by r)
   from unnest(array['anon', 'authenticated', 'service_role']) as r),
  array[false, false, true],
  'the kitchen tickets'' clean-up is executable by the server only'
);

-- Customers never call the database themselves: the server does, as service_role.
select set_eq(
  $$
    select p.proname::text
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'customer\_%'
      and has_function_privilege('service_role', p.oid, 'execute')
  $$,
  $$
    values ('customer_get_table'), ('customer_place_order'), ('customer_get_session'),
           ('customer_cancel_item'), ('customer_create_service_request'), ('customer_get_bill'),
           ('customer_split_bill'), ('customer_share_dish'), ('customer_claim_share')
  $$,
  'the customer functions are executable by the server (service role)'
);

select set_eq(
  $$
    select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private') and p.prosecdef
      and not exists (
        select 1 from unnest(p.proconfig) as c where c like 'search_path=%'
      )
  $$,
  $$ select null::text where false $$,
  'every security definer function pins its search_path'
);

-- PostgREST refuses a call that fits two versions of a function, so a longer argument list replaces
-- the old one (docs/DECISIONS.md P11-22).
select is_empty(
  $$
    select p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
    group by p.proname
    having count(*) > 1
  $$,
  'no public function has two argument lists'
);

-- ─── Dropped functions ──────────────────────────────────────────────────────
-- The four functions kept for Vercel's older deployments stay gone (docs/DECISIONS.md VPS-25,
-- VPS-121, VPS-166). What replaced them: 690_export_jobs, 691_hindi_names_lease and
-- 692_announcement_email_jobs.
select hasnt_function('public', 'restaurant_export_finish', array['uuid', 'bigint'],
  'restaurant_export_finish(uuid, bigint) is gone');
select hasnt_function('public', 'menu_hindi_names_claim', array['uuid', 'integer'],
  'menu_hindi_names_claim(uuid, int) is gone');
select hasnt_function('public', 'menu_set_hindi_names', array['jsonb'],
  'menu_set_hindi_names(jsonb) is gone');
select hasnt_function('public', 'announcement_emails_due', array['timestamp with time zone'],
  'announcement_emails_due(timestamptz) is gone');

-- ─── Tenant tables ──────────────────────────────────────────────────────────
select col_not_null('public', t, 'restaurant_id', t || '.restaurant_id is not null')
from unnest(array[
  'restaurant_members', 'waiters', 'dining_tables', 'menu_categories', 'menu_items',
  'menu_item_variants', 'table_sessions', 'session_waiter_assignments', 'orders',
  'order_items', 'invoice_counters', 'bills', 'bill_payments', 'bill_shares', 'bill_share_items',
  'kitchen_stations', 'kitchen_tickets', 'kitchen_ticket_items', 'kitchen_ticket_counters',
  'restaurant_subscriptions', 'subscription_payments', 'menu_imports', 'subscription_reminders',
  'service_requests', 'menu_addon_groups', 'menu_addons', 'menu_item_addon_groups',
  'restaurant_tags', 'restaurant_notes', 'restaurant_account_managers', 'support_requests',
  'support_request_events', 'support_screenshot_uploads', 'support_sessions', 'standees',
  'announcement_emails', 'announcement_email_failures', 'restaurant_billing_details',
  'tax_invoices', 'tax_document_pending', 'tax_credit_notes', 'razorpay_unrecorded_refunds',
  'tax_document_emails'
]) as t;

select is_empty(
  $$
    select t
    from unnest(array[
      'restaurant_members', 'waiters', 'dining_tables', 'menu_categories', 'menu_items',
      'menu_item_variants', 'table_sessions', 'session_waiter_assignments', 'orders',
      'order_items', 'invoice_counters', 'bills', 'bill_payments', 'bill_shares',
      'bill_share_items', 'audit_logs', 'kitchen_stations', 'kitchen_tickets',
      'kitchen_ticket_items', 'kitchen_ticket_counters',
      'restaurant_subscriptions', 'subscription_payments', 'menu_imports', 'subscription_reminders',
      'service_requests', 'menu_addon_groups', 'menu_addons', 'menu_item_addon_groups',
      'restaurant_tags', 'restaurant_notes', 'restaurant_account_managers', 'support_requests',
      'support_request_events', 'support_screenshot_uploads', 'support_sessions', 'standees',
      'announcement_emails', 'announcement_email_failures', 'restaurant_billing_details',
      'tax_invoices', 'tax_document_pending', 'tax_credit_notes', 'subscription_refunds',
      'razorpay_unrecorded_payments', 'razorpay_unrecorded_refunds', 'tax_document_emails'
    ]) as t
    where not exists (
      select 1
      from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where i.indrelid = ('public.' || t)::regclass and a.attname = 'restaurant_id'
    )
  $$,
  'every tenant table has an index leading with restaurant_id'
);

-- ─── Realtime ───────────────────────────────────────────────────────────────
select set_eq(
  $$
    select tablename::text from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public'
  $$,
  $$
    values ('orders'), ('order_items'), ('table_sessions'), ('bills'), ('menu_items'), ('waiters'),
           ('service_requests'), ('kitchen_tickets')
  $$,
  'realtime publishes exactly the live-board tables and the printer page''s (spec §8.11)'
);

-- A ticket is made while others may hold its table, order and dish: a key to one of those would make
-- them wait for each other (docs/DECISIONS.md P11-24).
select set_eq(
  $$
    select c.conrelid::regclass::text, c.confrelid::regclass::text
    from pg_constraint c
    where c.contype = 'f' and c.conrelid in (
      'public.kitchen_tickets'::regclass, 'public.kitchen_ticket_items'::regclass,
      'public.kitchen_ticket_counters'::regclass
    )
  $$,
  $$
    values ('kitchen_tickets', 'restaurants'), ('kitchen_tickets', 'kitchen_stations'),
           ('kitchen_ticket_items', 'restaurants'), ('kitchen_ticket_items', 'kitchen_tickets'),
           ('kitchen_ticket_counters', 'restaurants')
  $$,
  'kitchen tickets have no key to sessions, orders or dishes'
);
select set_eq(
  $$
    select t.tgrelid::regclass::text, t.tgname::text, t.tgdeferrable and t.tginitdeferred, p.prosecdef
    from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
    where p.proname = 'make_tickets'
  $$,
  $$
    values ('orders', 'tickets_for_new_order', true, true),
           ('orders', 'tickets_for_approved_order', true, true),
           ('order_items', 'tickets_for_dish_change', true, true),
           ('table_sessions', 'tickets_for_table_change', true, true),
           ('bills', 'tickets_for_void_bill', true, true)
  $$,
  'and are made at commit, by their owner'
);

-- ─── Integrity constraints ──────────────────────────────────────────────────
select tests.create_restaurant('guards') as rest \gset
select tests.create_full_fixture(:'rest');

select throws_ok(
  format(
    $f$
      insert into public.table_sessions (restaurant_id, dining_table_id, table_label_snapshot)
      select %L, id, label from public.dining_tables where restaurant_id = %L
    $f$,
    :'rest', :'rest'
  ),
  '23505',
  null,
  'a table cannot have two open sessions'
);

select tests.create_restaurant('other') as other_rest \gset
select tests.create_full_fixture(:'other_rest');

select throws_ok(
  format(
    $f$
      insert into public.menu_items (restaurant_id, category_id, name, price_paise, food_type)
      select %L, id, 'Cross', 100, 'veg' from public.menu_categories where restaurant_id = %L
    $f$,
    :'rest', :'other_rest'
  ),
  '23503',
  null,
  'an item cannot point at another restaurant''s category'
);

select * from finish();

rollback;
