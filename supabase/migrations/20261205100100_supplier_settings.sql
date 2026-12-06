-- GST tax invoices, part 2 (docs/DECISIONS.md SA-106, SA-108): MenuMesh's particulars as the
-- supplier its invoices name, the SAC for each kind of charge, and how invoices are signed, kept
-- in Platform settings. Seeded with the facts the site's legal and contact pages print (Terms 1.2,
-- Privacy 11.1, the contact page): the registered office in Indore, Madhya Pradesh (the owner's
-- choice, 2026-12-04). The GST rate stays in code (private.fee_gst_bps, FEE_GST_BPS), so changing
-- a SAC here does not change the 18%.

-- ─── The supplier ───────────────────────────────────────────────────────────
-- Printed on every invoice as issued (Rule 46(a)) with the Companies Act's billhead line (s.12(3)(c):
-- CIN, registered office, phone, email, website). The state is the GSTIN's own.
alter table public.platform_settings
  add column supplier_legal_name text,
  add column supplier_trade_name text,
  add column supplier_address_line1 text,
  add column supplier_address_line2 text,
  add column supplier_city text,
  add column supplier_pincode text,
  add column supplier_state_code text references public.gst_states (code),
  add column supplier_gstin text,
  add column supplier_cin text,
  add column supplier_phone text,
  add column supplier_email text,
  add column supplier_website text;

update public.platform_settings
set supplier_legal_name = 'JAINAV INFOTECH PRIVATE LIMITED',
    supplier_trade_name = 'MenuMesh',
    supplier_address_line1 = '8A Brejeshwary Annex',
    supplier_address_line2 = 'Near Bangali Square',
    supplier_city = 'Indore',
    supplier_pincode = '452016',
    supplier_state_code = '23',
    supplier_gstin = '23AAHCJ6800H1ZS',
    supplier_cin = 'U62099MP2026PTC087972',
    supplier_phone = '+91 92441 17127',
    supplier_email = 'support@menumesh.in',
    supplier_website = 'menumesh.in'
where id = 1;

alter table public.platform_settings
  alter column supplier_legal_name set not null,
  alter column supplier_trade_name set not null,
  alter column supplier_address_line1 set not null,
  alter column supplier_city set not null,
  alter column supplier_pincode set not null,
  alter column supplier_state_code set not null,
  alter column supplier_gstin set not null,
  alter column supplier_cin set not null,
  alter column supplier_phone set not null,
  alter column supplier_email set not null,
  alter column supplier_website set not null,
  add constraint platform_settings_supplier_legal_name_check check (
    char_length(supplier_legal_name) between 1 and 160 and private.printable_line(supplier_legal_name)),
  add constraint platform_settings_supplier_trade_name_check check (
    char_length(supplier_trade_name) between 1 and 160 and private.printable_line(supplier_trade_name)),
  add constraint platform_settings_supplier_address_line1_check check (
    char_length(supplier_address_line1) between 1 and 200
    and private.printable_line(supplier_address_line1)),
  add constraint platform_settings_supplier_address_line2_check check (
    char_length(supplier_address_line2) between 1 and 200
    and private.printable_line(supplier_address_line2)),
  add constraint platform_settings_supplier_city_check check (
    char_length(supplier_city) between 1 and 80 and private.printable_line(supplier_city)),
  add constraint platform_settings_supplier_pincode_check check (supplier_pincode ~ '^[1-9][0-9]{5}$'),
  add constraint platform_settings_supplier_gstin_check check (private.gstin_valid(supplier_gstin)),
  add constraint platform_settings_supplier_gstin_state_check check (
    left(supplier_gstin, 2) = supplier_state_code),
  -- L or U, the industry, the state, the year, the company type, the registration number.
  add constraint platform_settings_supplier_cin_check check (
    supplier_cin ~ '^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$'),
  add constraint platform_settings_supplier_phone_check check (
    supplier_phone ~ '^\+?[0-9][0-9 -]{6,17}[0-9]$'),
  add constraint platform_settings_supplier_email_check check (
    char_length(supplier_email) <= 254 and private.printable_ascii(supplier_email)
    and supplier_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  -- A host name as printed, e.g. menumesh.in.
  add constraint platform_settings_supplier_website_check check (
    char_length(supplier_website) <= 100
    and supplier_website ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$');

-- ─── SACs and signing ───────────────────────────────────────────────────────
-- A SAC for each kind of charge (the CA may give the setup fee its own); a change applies to
-- invoices issued after it. Signing (SA-108): pc_batch, the director signs each day's batch with
-- the USB-token DSC on the owner's PC (the owner's choice, 2026-12-04); remote, a signing service,
-- refused until one is set up (no vendor is chosen); none, unsigned, only where
-- invoice_signing_none_allowed is on. Only the local seed turns that on (supabase/seed.sql: local
-- and CI databases); no function changes it, so staging and production can never choose none.
alter table public.platform_settings
  add column invoice_sac_subscription text not null default '998313'
    check (invoice_sac_subscription ~ '^99[0-9]{4}$'),
  add column invoice_sac_setup_fee text not null default '998313'
    check (invoice_sac_setup_fee ~ '^99[0-9]{4}$'),
  add column invoice_signing text not null default 'pc_batch'
    check (invoice_signing in ('pc_batch', 'remote', 'none')),
  add column invoice_signing_none_allowed boolean not null default false,
  add constraint platform_settings_invoice_signing_none_check
    check (invoice_signing <> 'none' or invoice_signing_none_allowed);

-- ─── Redefined from its live definition ─────────────────────────────────────
-- public.platform_update_settings (20261030100000_system_health.sql): the supplier, the SACs and
-- signing join the allow-list, each checked as its column is; the rest is unchanged. (Whole-rupee
-- setup fees are the table's own rule: 20261205100300_whole_rupee_prices.sql.)
CREATE OR REPLACE FUNCTION public.platform_update_settings(p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('settings.manage');
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_old public.platform_settings;
  v_new public.platform_settings;
  v_key text;
  v_before jsonb := '{}'::jsonb;
  v_after jsonb := '{}'::jsonb;
  v_selectable boolean;
begin
  perform private.assert_keys(v_patch, array[
    'trial_days', 'grace_days', 'setup_fee_paise', 'setup_fee_discount_paise',
    'setup_fee_discount_ends_at', 'support_phone', 'support_email', 'health_setup_days',
    'health_inactive_days', 'health_slowing_percent', 'health_slowing_min_orders',
    'db_limit_mb', 'storage_limit_mb',
    'supplier_legal_name', 'supplier_trade_name', 'supplier_address_line1',
    'supplier_address_line2', 'supplier_city', 'supplier_pincode', 'supplier_state_code',
    'supplier_gstin', 'supplier_cin', 'supplier_phone', 'supplier_email', 'supplier_website',
    'invoice_sac_subscription', 'invoice_sac_setup_fee', 'invoice_signing'
  ]);

  select * into v_old from public.platform_settings s where s.id = 1 for update;
  v_new := v_old;

  if v_patch ? 'trial_days' then
    v_new.trial_days := private.json_int(v_patch, 'trial_days');
    if v_new.trial_days not between 1 and 365 then
      perform private.fail('INVALID_INPUT', 'trial_days');
    end if;
  end if;
  if v_patch ? 'grace_days' then
    v_new.grace_days := private.json_int(v_patch, 'grace_days');
    if v_new.grace_days not between 0 and 90 then
      perform private.fail('INVALID_INPUT', 'grace_days');
    end if;
  end if;
  if v_patch ? 'setup_fee_paise' then
    v_new.setup_fee_paise := private.json_int(v_patch, 'setup_fee_paise');
    if v_new.setup_fee_paise not between 100 and 100000000 then
      perform private.fail('INVALID_INPUT', 'setup_fee_paise');
    end if;
  end if;
  if v_patch ? 'setup_fee_discount_paise' then
    v_new.setup_fee_discount_paise := private.json_int(v_patch, 'setup_fee_discount_paise');
  end if;
  -- On the merged row, so lowering only the fee can't leave the discount above it.
  if v_new.setup_fee_discount_paise < 0 or v_new.setup_fee_discount_paise >= v_new.setup_fee_paise then
    perform private.fail('INVALID_INPUT', 'setup_fee_discount_paise');
  end if;
  if v_patch ? 'setup_fee_discount_ends_at' then
    -- A past time is allowed: it ends the offer now (SA-5).
    begin
      v_new.setup_fee_discount_ends_at := private.json_text(v_patch, 'setup_fee_discount_ends_at')::timestamptz;
    exception when data_exception then
      perform private.fail('INVALID_INPUT', 'setup_fee_discount_ends_at');
    end;
    -- Not 'infinity' or a far-off year, which the screen could not show.
    if v_new.setup_fee_discount_ends_at not between '2000-01-01T00:00:00Z' and '2100-01-01T00:00:00Z' then
      perform private.fail('INVALID_INPUT', 'setup_fee_discount_ends_at');
    end if;
  end if;
  if v_patch ? 'support_phone' then
    v_new.support_phone := private.tidy_text(private.json_text(v_patch, 'support_phone'));
    if length(v_new.support_phone) > 20 then
      perform private.fail('INVALID_INPUT', 'support_phone');
    end if;
  end if;
  if v_patch ? 'support_email' then
    v_new.support_email := private.tidy_text(private.json_text(v_patch, 'support_email'));
    if length(v_new.support_email) > 254 or v_new.support_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      perform private.fail('INVALID_INPUT', 'support_email');
    end if;
  end if;

  if v_patch ? 'health_setup_days' then
    v_new.health_setup_days := private.json_int(v_patch, 'health_setup_days');
    if v_new.health_setup_days not between 1 and 90 then
      perform private.fail('INVALID_INPUT', 'health_setup_days');
    end if;
  end if;
  if v_patch ? 'health_inactive_days' then
    v_new.health_inactive_days := private.json_int(v_patch, 'health_inactive_days');
    if v_new.health_inactive_days not between 1 and 60 then
      perform private.fail('INVALID_INPUT', 'health_inactive_days');
    end if;
  end if;
  if v_patch ? 'health_slowing_percent' then
    v_new.health_slowing_percent := private.json_int(v_patch, 'health_slowing_percent');
    if v_new.health_slowing_percent not between 1 and 99 then
      perform private.fail('INVALID_INPUT', 'health_slowing_percent');
    end if;
  end if;
  if v_patch ? 'health_slowing_min_orders' then
    v_new.health_slowing_min_orders := private.json_int(v_patch, 'health_slowing_min_orders');
    if v_new.health_slowing_min_orders not between 1 and 10000 then
      perform private.fail('INVALID_INPUT', 'health_slowing_min_orders');
    end if;
  end if;

  -- Plan limits in MB: null clears one.
  if v_patch ? 'db_limit_mb' then
    v_new.db_limit_mb := case when jsonb_typeof(v_patch -> 'db_limit_mb') <> 'null'
      then private.json_int(v_patch, 'db_limit_mb') end;
    if v_new.db_limit_mb not between 1 and 10000000 then
      perform private.fail('INVALID_INPUT', 'db_limit_mb');
    end if;
  end if;
  if v_patch ? 'storage_limit_mb' then
    v_new.storage_limit_mb := case when jsonb_typeof(v_patch -> 'storage_limit_mb') <> 'null'
      then private.json_int(v_patch, 'storage_limit_mb') end;
    if v_new.storage_limit_mb not between 1 and 10000000 then
      perform private.fail('INVALID_INPUT', 'storage_limit_mb');
    end if;
  end if;

  -- The supplier (SA-106): printable ASCII, tidied to one line (tabs and line breaks too); only
  -- the second address line may be empty.
  if v_patch ? 'supplier_legal_name' then
    v_new.supplier_legal_name := private.tidy_line(private.json_text(v_patch, 'supplier_legal_name'));
    if v_new.supplier_legal_name is null or char_length(v_new.supplier_legal_name) > 160
       or not private.printable_ascii(v_new.supplier_legal_name) then
      perform private.fail('INVALID_INPUT', 'supplier_legal_name');
    end if;
  end if;
  if v_patch ? 'supplier_trade_name' then
    v_new.supplier_trade_name := private.tidy_line(private.json_text(v_patch, 'supplier_trade_name'));
    if v_new.supplier_trade_name is null or char_length(v_new.supplier_trade_name) > 160
       or not private.printable_ascii(v_new.supplier_trade_name) then
      perform private.fail('INVALID_INPUT', 'supplier_trade_name');
    end if;
  end if;
  if v_patch ? 'supplier_address_line1' then
    v_new.supplier_address_line1 := private.tidy_line(private.json_text(v_patch, 'supplier_address_line1'));
    if v_new.supplier_address_line1 is null or char_length(v_new.supplier_address_line1) > 200
       or not private.printable_ascii(v_new.supplier_address_line1) then
      perform private.fail('INVALID_INPUT', 'supplier_address_line1');
    end if;
  end if;
  if v_patch ? 'supplier_address_line2' then
    v_new.supplier_address_line2 := private.tidy_line(private.json_text(v_patch, 'supplier_address_line2'));
    if char_length(v_new.supplier_address_line2) > 200
       or not private.printable_ascii(v_new.supplier_address_line2) then
      perform private.fail('INVALID_INPUT', 'supplier_address_line2');
    end if;
  end if;
  if v_patch ? 'supplier_city' then
    v_new.supplier_city := private.tidy_line(private.json_text(v_patch, 'supplier_city'));
    if v_new.supplier_city is null or char_length(v_new.supplier_city) > 80
       or not private.printable_ascii(v_new.supplier_city) then
      perform private.fail('INVALID_INPUT', 'supplier_city');
    end if;
  end if;
  if v_patch ? 'supplier_pincode' then
    v_new.supplier_pincode := regexp_replace(
      coalesce(private.json_text(v_patch, 'supplier_pincode'), ''), '\s', '', 'g');
    if v_new.supplier_pincode !~ '^[1-9][0-9]{5}$' then
      perform private.fail('INVALID_INPUT', 'supplier_pincode');
    end if;
  end if;
  if v_patch ? 'supplier_state_code' then
    v_new.supplier_state_code := btrim(private.json_text(v_patch, 'supplier_state_code'));
    select s.selectable into v_selectable from public.gst_states s where s.code = v_new.supplier_state_code;
    if not coalesce(v_selectable, false) then
      perform private.fail('INVALID_INPUT', 'supplier_state_code');
    end if;
  end if;
  if v_patch ? 'supplier_gstin' then
    v_new.supplier_gstin := upper(regexp_replace(
      coalesce(private.json_text(v_patch, 'supplier_gstin'), ''), '\s', '', 'g'));
    if not private.gstin_valid(v_new.supplier_gstin) then
      perform private.fail('GSTIN_INVALID', 'supplier_gstin');
    end if;
  end if;
  -- On the merged row: a new GSTIN in another state comes with that state.
  if left(v_new.supplier_gstin, 2) is distinct from v_new.supplier_state_code then
    perform private.fail('GSTIN_STATE_MISMATCH', 'supplier_state_code');
  end if;
  if v_patch ? 'supplier_cin' then
    v_new.supplier_cin := upper(regexp_replace(
      coalesce(private.json_text(v_patch, 'supplier_cin'), ''), '\s', '', 'g'));
    if v_new.supplier_cin !~ '^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$' then
      perform private.fail('INVALID_INPUT', 'supplier_cin');
    end if;
  end if;
  if v_patch ? 'supplier_phone' then
    v_new.supplier_phone := private.tidy_line(private.json_text(v_patch, 'supplier_phone'));
    if v_new.supplier_phone is null or v_new.supplier_phone !~ '^\+?[0-9][0-9 -]{6,17}[0-9]$' then
      perform private.fail('INVALID_INPUT', 'supplier_phone');
    end if;
  end if;
  if v_patch ? 'supplier_email' then
    v_new.supplier_email := private.tidy_line(private.json_text(v_patch, 'supplier_email'));
    if v_new.supplier_email is null or char_length(v_new.supplier_email) > 254
       or not private.printable_ascii(v_new.supplier_email)
       or v_new.supplier_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      perform private.fail('INVALID_INPUT', 'supplier_email');
    end if;
  end if;
  if v_patch ? 'supplier_website' then
    v_new.supplier_website := lower(private.tidy_line(private.json_text(v_patch, 'supplier_website')));
    if v_new.supplier_website is null or char_length(v_new.supplier_website) > 100
       or v_new.supplier_website !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' then
      perform private.fail('INVALID_INPUT', 'supplier_website');
    end if;
  end if;

  -- SACs and signing (SA-106, SA-108).
  if v_patch ? 'invoice_sac_subscription' then
    v_new.invoice_sac_subscription := btrim(private.json_text(v_patch, 'invoice_sac_subscription'));
    if v_new.invoice_sac_subscription is null or v_new.invoice_sac_subscription !~ '^99[0-9]{4}$' then
      perform private.fail('INVALID_INPUT', 'invoice_sac_subscription');
    end if;
  end if;
  if v_patch ? 'invoice_sac_setup_fee' then
    v_new.invoice_sac_setup_fee := btrim(private.json_text(v_patch, 'invoice_sac_setup_fee'));
    if v_new.invoice_sac_setup_fee is null or v_new.invoice_sac_setup_fee !~ '^99[0-9]{4}$' then
      perform private.fail('INVALID_INPUT', 'invoice_sac_setup_fee');
    end if;
  end if;
  if v_patch ? 'invoice_signing' then
    v_new.invoice_signing := private.json_text(v_patch, 'invoice_signing');
    if v_new.invoice_signing is null or v_new.invoice_signing not in ('pc_batch', 'remote', 'none') then
      perform private.fail('INVALID_INPUT', 'invoice_signing');
    end if;
    -- No signing service is set up (no vendor is chosen), and unsigned only where allowed.
    if v_new.invoice_signing = 'remote' and v_old.invoice_signing <> 'remote' then
      perform private.fail('SIGNING_MODE_UNAVAILABLE', 'remote');
    end if;
    if v_new.invoice_signing = 'none' and not v_old.invoice_signing_none_allowed then
      perform private.fail('SIGNING_MODE_UNAVAILABLE', 'none');
    end if;
  end if;

  update public.platform_settings s
    set trial_days = v_new.trial_days,
        grace_days = v_new.grace_days,
        setup_fee_paise = v_new.setup_fee_paise,
        setup_fee_discount_paise = v_new.setup_fee_discount_paise,
        setup_fee_discount_ends_at = v_new.setup_fee_discount_ends_at,
        support_phone = v_new.support_phone,
        support_email = v_new.support_email,
        health_setup_days = v_new.health_setup_days,
        health_inactive_days = v_new.health_inactive_days,
        health_slowing_percent = v_new.health_slowing_percent,
        health_slowing_min_orders = v_new.health_slowing_min_orders,
        db_limit_mb = v_new.db_limit_mb,
        storage_limit_mb = v_new.storage_limit_mb,
        supplier_legal_name = v_new.supplier_legal_name,
        supplier_trade_name = v_new.supplier_trade_name,
        supplier_address_line1 = v_new.supplier_address_line1,
        supplier_address_line2 = v_new.supplier_address_line2,
        supplier_city = v_new.supplier_city,
        supplier_pincode = v_new.supplier_pincode,
        supplier_state_code = v_new.supplier_state_code,
        supplier_gstin = v_new.supplier_gstin,
        supplier_cin = v_new.supplier_cin,
        supplier_phone = v_new.supplier_phone,
        supplier_email = v_new.supplier_email,
        supplier_website = v_new.supplier_website,
        invoice_sac_subscription = v_new.invoice_sac_subscription,
        invoice_sac_setup_fee = v_new.invoice_sac_setup_fee,
        invoice_signing = v_new.invoice_signing
    where s.id = 1
    returning * into v_new;

  -- Audit only what changed.
  for v_key in select jsonb_object_keys(v_patch) loop
    if (to_jsonb(v_old) -> v_key) is distinct from (to_jsonb(v_new) -> v_key) then
      v_before := v_before || jsonb_build_object(v_key, to_jsonb(v_old) -> v_key);
      v_after := v_after || jsonb_build_object(v_key, to_jsonb(v_new) -> v_key);
    end if;
  end loop;
  if v_after <> '{}'::jsonb then
    perform private.audit_platform(
      v_admin, null, 'platform_settings.updated', 'platform_settings', null, v_before, v_after
    );
  end if;

  return to_jsonb(v_new) - 'id' - 'created_at' - 'updated_at';
end;
$function$;
