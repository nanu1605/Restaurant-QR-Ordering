-- GST tax invoices signed with the director's signature image, part 2 (docs/DECISIONS.md SA-113):
-- the signing mode image, beside pc_batch, remote and none. A document issued in it keeps the
-- signature image version that was current (tax_invoices.signature_image_id and
-- tax_credit_notes.signature_image_id, set exactly when the mode is image), and its PDF is drawn
-- with that image in the signature box (src/features/invoices/pdf): the copy as drawn is final, so
-- it is the copy the restaurant receives and its email goes once it is stored, as for none. Image
-- can be chosen only once an image is uploaded (SIGNATURE_IMAGE_MISSING), and none stays where
-- the local seed allows it. Nothing waits to be signed: To sign, the batch, Health's and Home's
-- counts and the digest read pc_batch and remote only, as they did.

-- ─── The setting ────────────────────────────────────────────────────────────
alter table public.platform_settings
  drop constraint platform_settings_invoice_signing_check,
  add constraint platform_settings_invoice_signing_check
    check (invoice_signing in ('pc_batch', 'image', 'remote', 'none')),
  add constraint platform_settings_invoice_signing_image_check
    check (invoice_signing <> 'image' or invoice_signature_image_id is not null);

-- ─── The documents ──────────────────────────────────────────────────────────
-- The image a document was signed with, as its copy keeps everything else (SA-103): drawn again,
-- it never takes a newer one. Never deleted while a document names it (8 years and more, SA-103).
alter table public.tax_invoices
  add column signature_image_id uuid
    references public.invoice_signature_images (id) on delete restrict,
  drop constraint tax_invoices_signing_mode_check,
  add constraint tax_invoices_signing_mode_check
    check (signing_mode in ('pc_batch', 'image', 'remote', 'none')),
  add constraint tax_invoices_signature_image
    check ((signing_mode = 'image') = (signature_image_id is not null));

alter table public.tax_credit_notes
  add column signature_image_id uuid
    references public.invoice_signature_images (id) on delete restrict,
  drop constraint tax_credit_notes_signing_mode_check,
  add constraint tax_credit_notes_signing_mode_check
    check (signing_mode in ('pc_batch', 'image', 'remote', 'none')),
  add constraint tax_credit_notes_signature_image
    check ((signing_mode = 'image') = (signature_image_id is not null));

-- ─── The copy the restaurant receives ───────────────────────────────────────
-- private.tax_document_deliverable (20261205100900_tax_document_files_emails.sql): the copy as
-- drawn for a document that isn't signed (none) and for one signed with the image as it is drawn
-- (image); else the signed one (pc_batch, remote). Every reader goes through it: storing the drawn
-- copy queues the email, the owner's download, the email's attachment, the register, the archive
-- and the data export.
create or replace function private.tax_document_deliverable(p_signing_mode text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case when p_signing_mode in ('none', 'image') then 'unsigned' else 'signed' end;
$$;

-- ─── Redefined from their live definitions ──────────────────────────────────
-- public.platform_update_settings (20261205100100_supplier_settings.sql): signing takes image,
-- refused until an image is uploaded. The rest is unchanged.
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
    if v_new.invoice_signing is null
       or v_new.invoice_signing not in ('pc_batch', 'image', 'remote', 'none') then
      perform private.fail('INVALID_INPUT', 'invoice_signing');
    end if;
    -- No signing service is set up (no vendor is chosen), and unsigned only where allowed.
    if v_new.invoice_signing = 'remote' and v_old.invoice_signing <> 'remote' then
      perform private.fail('SIGNING_MODE_UNAVAILABLE', 'remote');
    end if;
    if v_new.invoice_signing = 'none' and not v_old.invoice_signing_none_allowed then
      perform private.fail('SIGNING_MODE_UNAVAILABLE', 'none');
    end if;
    -- The director's signature image only once one is uploaded (SA-113).
    if v_new.invoice_signing = 'image' and v_old.invoice_signature_image_id is null then
      perform private.fail('SIGNATURE_IMAGE_MISSING', 'invoice_signing');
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

-- private.insert_tax_invoice (20261205100400_credit_notes_refunds.sql): an invoice issued in image
-- keeps the current image. The rest is unchanged.
create or replace function private.insert_tax_invoice(
  p_payment public.subscription_payments,
  p_actor uuid,
  p_replaces uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_settings public.platform_settings;
  v_details public.restaurant_billing_details;
  v_restaurant public.restaurants;
  v_id uuid;
  v_legal_name text;
  v_trade_name text;
  v_gstin text;
  v_address_line1 text;
  v_address_line2 text;
  v_city text;
  v_pincode text;
  v_state_code text;
  v_is_sez boolean;
  v_source text;
  v_reasons text[] := '{}';
  v_place text;
  v_intra boolean;
  v_split record;
  v_gross bigint;
  v_discount bigint;
  v_plan_name text;
  v_cycle public.billing_cycle;
  v_first date;
  v_last date;
  v_description text;
  v_number record;
begin
  if p_payment.before_tax_invoices then
    perform private.fail('INVALID_INPUT', 'before_tax_invoices');
  end if;
  if p_payment.gst_bps <> private.fee_gst_bps() then
    perform private.fail('INVALID_INPUT', 'gst_bps');
  end if;
  select * into v_settings from public.platform_settings s where s.id = 1;

  -- The recipient.
  select * into v_details
  from public.restaurant_billing_details d
  where d.restaurant_id = p_payment.restaurant_id;
  if found then
    v_source := 'billing_details';
    v_legal_name := v_details.legal_name;
    v_trade_name := v_details.trade_name;
    v_gstin := v_details.gstin;
    v_address_line1 := v_details.address_line1;
    v_address_line2 := v_details.address_line2;
    v_city := v_details.city;
    v_pincode := v_details.pincode;
    v_state_code := coalesce(left(v_details.gstin, 2), v_details.state_code);
    v_is_sez := v_details.is_sez;
  else
    select * into v_restaurant from public.restaurants r where r.id = p_payment.restaurant_id;
    v_source := 'restaurant_profile';
    v_reasons := array['no_billing_details'];
    -- The legal name, else the name; either may need letters replaced to print.
    v_legal_name := coalesce(
      private.tidy_line(v_restaurant.legal_name), private.tidy_line(v_restaurant.name));
    if not private.printable_ascii(concat_ws(' ', v_legal_name,
      private.tidy_line(v_restaurant.address_line), private.tidy_line(v_restaurant.city)
    )) then
      v_reasons := array_append(v_reasons, 'text_replaced');
    end if;
    v_legal_name := btrim(left(private.printable_fold(v_legal_name), 160));
    -- The name as the trade name only as it is (the plan's issue 4), never with letters replaced.
    v_trade_name := case when private.printable_ascii(v_restaurant.name) then
      nullif(btrim(left(private.tidy_line(v_restaurant.name), 160)), v_legal_name) end;
    v_gstin := case when private.gstin_valid(v_restaurant.gstin) then v_restaurant.gstin end;
    v_address_line1 := private.printable_fold(v_restaurant.address_line);
    v_city := private.printable_fold(v_restaurant.city);
    v_pincode := v_restaurant.pincode;
    v_state_code := coalesce(
      left(v_gstin, 2), private.gst_state_code_from_name(v_restaurant.state),
      v_settings.supplier_state_code);
    v_is_sez := false;
  end if;

  -- The place of supply and the tax (SA-104).
  v_place := coalesce(left(v_gstin, 2), v_state_code, v_settings.supplier_state_code);
  v_intra := v_place = v_settings.supplier_state_code and not v_is_sez;
  select * into v_split from private.tax_split(p_payment.amount_paise, v_intra);
  if v_split.taxable_paise <> p_payment.base_paise then
    perform private.fail('INVALID_INPUT', 'base_paise');
  end if;
  -- The list price and its discount only when they come to the taxable value.
  if p_payment.list_price_paise is not null
     and p_payment.list_price_paise - coalesce(p_payment.discount_paise, 0) = v_split.taxable_paise then
    v_gross := p_payment.list_price_paise;
    v_discount := coalesce(p_payment.discount_paise, 0);
  else
    v_gross := v_split.taxable_paise;
    v_discount := 0;
  end if;

  -- The line: the period's first and last days in India, its end being the next day's start. The
  -- cycle only for an autopay charge, which pays for exactly one: a link or a payment recorded
  -- by hand may pay for several months, which its days say.
  if p_payment.purpose = 'setup_fee' then
    v_description := v_settings.supplier_trade_name || ' setup fee (onboarding and printed QR codes)';
  else
    select private.printable_fold(p.name) into v_plan_name
    from public.plans p where p.id = p_payment.plan_id;
    v_cycle := case when p_payment.source = 'razorpay' then p_payment.billing_cycle end;
    if p_payment.period_start is not null and p_payment.period_end is not null then
      v_first := (p_payment.period_start at time zone 'Asia/Kolkata')::date;
      v_last := greatest(
        v_first, ((p_payment.period_end - interval '1 day') at time zone 'Asia/Kolkata')::date
      );
    end if;
    v_description := v_settings.supplier_trade_name
      || coalesce(' ' || v_plan_name || ' plan', '') || ' subscription'
      || coalesce(' (' || v_cycle::text || ')', '')
      || coalesce(', ' || to_char(v_first, 'FMDD Mon YYYY') || ' to ' || to_char(v_last, 'FMDD Mon YYYY'), '');
  end if;

  -- Last, the number: it holds the series until this transaction ends.
  select * into v_number from private.next_tax_document_number('invoice');
  insert into public.tax_invoices (
    number, financial_year, seq, issued_at, issue_date, restaurant_id, payment_id,
    replaces_invoice_id,
    supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
    supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin,
    supplier_cin, supplier_phone, supplier_email, supplier_website,
    recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
    recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code,
    recipient_state_name, recipient_is_sez, recipient_source,
    place_of_supply_code, place_of_supply_name, supply_type,
    purpose, description, plan_name, billing_cycle, period_first_day, period_last_day, sac,
    gross_paise, discount_paise, taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise,
    total_paise, payment_source, payment_mode, razorpay_payment_id,
    signing_mode, signature_image_id, review_reasons, needs_review, created_by
  )
  values (
    v_number.o_number, v_number.o_financial_year, v_number.o_seq, v_number.o_issued_at,
    (v_number.o_issued_at at time zone 'Asia/Kolkata')::date, p_payment.restaurant_id, p_payment.id,
    p_replaces,
    v_settings.supplier_legal_name, v_settings.supplier_trade_name,
    v_settings.supplier_address_line1, v_settings.supplier_address_line2,
    v_settings.supplier_city, v_settings.supplier_pincode, v_settings.supplier_state_code,
    (select s.name from public.gst_states s where s.code = v_settings.supplier_state_code),
    v_settings.supplier_gstin, v_settings.supplier_cin, v_settings.supplier_phone,
    v_settings.supplier_email, v_settings.supplier_website,
    v_legal_name, v_trade_name, v_gstin, v_address_line1, v_address_line2, v_city, v_pincode,
    v_state_code, (select s.name from public.gst_states s where s.code = v_state_code),
    v_is_sez, v_source,
    v_place, (select s.name from public.gst_states s where s.code = v_place),
    case when v_intra then 'intra' else 'inter' end,
    p_payment.purpose, v_description, v_plan_name, v_cycle, v_first, v_last,
    case when p_payment.purpose = 'setup_fee' then v_settings.invoice_sac_setup_fee
      else v_settings.invoice_sac_subscription end,
    v_gross, v_discount, v_split.taxable_paise, p_payment.gst_bps, v_split.cgst_paise,
    v_split.sgst_paise, v_split.igst_paise, p_payment.amount_paise,
    p_payment.source, p_payment.manual_mode, p_payment.razorpay_payment_id,
    v_settings.invoice_signing,
    case when v_settings.invoice_signing = 'image' then v_settings.invoice_signature_image_id end,
    v_reasons, cardinality(v_reasons) > 0, p_actor
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- private.insert_credit_note (20261205100400_credit_notes_refunds.sql): a credit note issued in
-- image keeps the current image, read with the mode. The rest is unchanged.
create or replace function private.insert_credit_note(
  p_invoice public.tax_invoices,
  p_reason text,
  p_refund_id uuid,
  p_taxable_paise bigint,
  p_cgst_paise bigint,
  p_sgst_paise bigint,
  p_igst_paise bigint,
  p_actor uuid,
  p_request_id uuid,
  p_at timestamptz default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_signing text;
  v_signature_image_id uuid;
  v_number record;
  v_id uuid;
begin
  select s.invoice_signing, s.invoice_signature_image_id into v_signing, v_signature_image_id
  from public.platform_settings s where s.id = 1;
  -- Last, the number: it holds the series until this transaction ends.
  select * into v_number from private.next_tax_document_number('credit_note', p_at);
  insert into public.tax_credit_notes (
    number, financial_year, seq, issued_at, issue_date, restaurant_id, payment_id, invoice_id,
    invoice_number, invoice_financial_year, invoice_issue_date, reason, refund_id,
    supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
    supplier_city, supplier_pincode, supplier_state_code, supplier_state_name, supplier_gstin,
    supplier_cin, supplier_phone, supplier_email, supplier_website,
    recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
    recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code,
    recipient_state_name, recipient_is_sez, recipient_source,
    place_of_supply_code, place_of_supply_name, supply_type,
    purpose, description, sac,
    taxable_paise, rate_bps, cgst_paise, sgst_paise, igst_paise, total_paise,
    signing_mode, signature_image_id, review_reasons, needs_review, created_by, client_request_id
  )
  values (
    v_number.o_number, v_number.o_financial_year, v_number.o_seq, v_number.o_issued_at,
    (v_number.o_issued_at at time zone 'Asia/Kolkata')::date, p_invoice.restaurant_id,
    p_invoice.payment_id, p_invoice.id,
    p_invoice.number, p_invoice.financial_year, p_invoice.issue_date, p_reason, p_refund_id,
    p_invoice.supplier_legal_name, p_invoice.supplier_trade_name,
    p_invoice.supplier_address_line1, p_invoice.supplier_address_line2, p_invoice.supplier_city,
    p_invoice.supplier_pincode, p_invoice.supplier_state_code, p_invoice.supplier_state_name,
    p_invoice.supplier_gstin, p_invoice.supplier_cin, p_invoice.supplier_phone,
    p_invoice.supplier_email, p_invoice.supplier_website,
    p_invoice.recipient_legal_name, p_invoice.recipient_trade_name, p_invoice.recipient_gstin,
    p_invoice.recipient_address_line1, p_invoice.recipient_address_line2, p_invoice.recipient_city,
    p_invoice.recipient_pincode, p_invoice.recipient_state_code, p_invoice.recipient_state_name,
    p_invoice.recipient_is_sez, p_invoice.recipient_source,
    p_invoice.place_of_supply_code, p_invoice.place_of_supply_name, p_invoice.supply_type,
    p_invoice.purpose, p_invoice.description, p_invoice.sac,
    p_taxable_paise, p_invoice.rate_bps, p_cgst_paise, p_sgst_paise, p_igst_paise,
    p_taxable_paise + p_cgst_paise + p_sgst_paise + p_igst_paise,
    v_signing, case when v_signing = 'image' then v_signature_image_id end,
    p_invoice.review_reasons, p_invoice.needs_review, p_actor, p_request_id
  )
  returning id into v_id;
  return v_id;
end;
$$;
