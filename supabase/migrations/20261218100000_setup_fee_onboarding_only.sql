-- The setup fee covers onboarding alone, given online on a Google Meet call, and every
-- restaurant prints its own QR codes (docs/DECISIONS.md W-23): a new setup fee invoice says
-- "<trade name> setup fee (onboarding)". An invoice already issued keeps its description.

-- private.insert_tax_invoice (20261210100100_image_signing_mode.sql): the setup fee's
-- description. The rest is unchanged.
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
    v_description := v_settings.supplier_trade_name || ' setup fee (onboarding)';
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
