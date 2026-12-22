-- GST tax invoices (docs/DECISIONS.md SA-101 to SA-105): one for every payment recorded, by each
-- way a payment comes in; what an invoice keeps of the supplier and the recipient; the place of
-- supply and the tax; the gross and discount lines; printable text; the number's shape and the
-- year's cap; one invoice a payment; nothing changes one; who reads them; the rest of what
-- Razorpay says about a payment and the day one recorded by hand was received; a pending row,
-- with the payment kept, when issuing fails; the health summary. Numbers are only compared with
-- each other: other tests and e2e runs share the series. Restaurants here are named sa695-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa695-admin@example.test') as admin \gset
select tests.create_platform_admin('sa695-sales@example.test') as sales \gset
select tests.create_platform_admin('sa695-support@example.test') as support \gset
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

-- GSTINs with their right check characters: a Madhya Pradesh one and a Maharashtra one.
select '23AABCS1695K1Z' || private.gstin_check_character('23AABCS1695K1Z') as gstin_mp,
  '27AAPFU0939F1ZV' as gstin_mh \gset

-- Registered in Madhya Pradesh, as MenuMesh is.
select tests.create_restaurant('sa695-mp') as mp \gset
select tests.add_member(:'mp', 'owner', 'sa695owner') as owner \gset
select tests.add_member(:'mp', 'manager', 'sa695mgr') as manager \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, trade_name, gstin, address_line1, address_line2, city, state_code, pincode
) values (:'mp', 'Sa695 Foods Private Limited', 'Sa695 Cafe', :'gstin_mp', '12 MG Road', 'Near the clock tower',
  'Indore', '23', '452001');
-- Registered in Maharashtra.
select tests.create_restaurant('sa695-mh') as mh \gset
select tests.add_member(:'mh', 'owner', 'sa695mhowner') as mh_owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode
) values (:'mh', 'Sa695 Pune LLP', :'gstin_mh', '1 FC Road', 'Pune', '27', '411004');
-- An SEZ unit in Madhya Pradesh.
select tests.create_restaurant('sa695-sez') as sez \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode, is_sez
) values (:'sez', 'Sa695 SEZ Kitchens', '23AABCS1696K1Z' || private.gstin_check_character('23AABCS1696K1Z'),
  'Plot 4, IT SEZ', 'Indore', '23', '452010', true);
-- Unregistered, with an address in Gujarat.
select tests.create_restaurant('sa695-b2c') as b2c \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'b2c', 'Station Dhaba', '3 Station Road', 'Vadodara', '24', '390001');
-- No billing details: a Hindi name and an accented legal name in the profile, no GSTIN.
select tests.create_restaurant('sa695-bare') as bare \gset
update public.restaurants
set name = E'भोजनालय Rajwada', legal_name = E'Rajwada Café – Foods',
    address_line = '5 Rajwada', city = 'Indore', pincode = '452002'
where id = :'bare';
-- No billing details, but a valid GSTIN in Maharashtra in the profile.
select tests.create_restaurant('sa695-profile') as profile \gset
update public.restaurants set legal_name = 'Profile Foods', gstin = :'gstin_mh' where id = :'profile';

-- What the settings say now, to compare the copies with.
select row(supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
    supplier_city, supplier_pincode, supplier_state_code, supplier_gstin, supplier_cin, supplier_phone,
    supplier_email, supplier_website, supplier_bank_account_name, supplier_bank_name,
    supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc)::text as supplier,
  invoice_signing as signing
from public.platform_settings where id = 1 \gset

-- Tax invoices began well before every day used here, whenever this database was migrated; the
-- section on money received before them moves the start.
update public.platform_settings set tax_invoices_from = now() - interval '400 days' where id = 1;

-- Razorpay's events, as 360 builds them.
create function pg_temp.charged(p_sub text, p_payment jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'event', 'subscription.charged',
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'subscription', jsonb_build_object('entity', jsonb_build_object(
        'id', p_sub, 'status', 'active',
        'current_start', extract(epoch from now())::bigint,
        'current_end', extract(epoch from now() + interval '30 days')::bigint)),
      'payment', jsonb_build_object('entity', p_payment)));
$$;
create function pg_temp.link_paid(p_restaurant uuid, p_notes jsonb, p_payment jsonb, p_created bigint)
returns jsonb language sql as $$
  select jsonb_build_object(
    'event', 'payment_link.paid',
    'created_at', p_created,
    'payload', jsonb_build_object(
      'payment_link', jsonb_build_object('entity', jsonb_build_object(
        'id', 'plink_Sa695', 'amount', p_payment -> 'amount',
        'notes', jsonb_build_object('restaurant_id', p_restaurant) || p_notes)),
      'payment', jsonb_build_object('entity', p_payment)));
$$;
create function pg_temp.invoice(p_payment uuid) returns public.tax_invoices language sql as $$
  select * from public.tax_invoices where payment_id = p_payment;
$$;

-- ─── 1. A payment recorded by hand ──────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'bank_transfer', 'billing_cycle', 'monthly',
  'period_start', '2026-12-04', 'period_end', '2027-01-03',
  'received_on', ((now() at time zone 'Asia/Kolkata')::date - 2)::text
)) ->> 'payment_id' as manual_pay \gset
select tests.clear_auth();

select isnt((pg_temp.invoice(:'manual_pay')).id, null, 'a payment recorded by hand has its invoice');
select is(
  (select row(i.restaurant_id, i.purpose, i.payment_source, i.payment_mode, i.razorpay_payment_id,
     i.total_paise, i.taxable_paise, i.cgst_paise, i.sgst_paise, i.igst_paise, i.gross_paise,
     i.discount_paise, i.rate_bps, i.supply_type, i.sac, i.created_by, i.signing_mode)::text
   from pg_temp.invoice(:'manual_pay') i),
  row(:'mp'::uuid, 'subscription', 'manual', 'bank_transfer', null::text, 106082, 89900, 8091, 8091, 0,
    89900, 0, 1800, 'intra', '998313', :'admin'::uuid, :'signing')::text,
  'Growth for a month in Madhya Pradesh: 899.00 + CGST 80.91 + SGST 80.91, the SAC, who recorded it'
);
select is(
  (select row(i.description, i.plan_name, i.billing_cycle, i.period_first_day, i.period_last_day)::text
   from pg_temp.invoice(:'manual_pay') i),
  row('MenuMesh Growth plan subscription, 4 Dec 2026 to 3 Jan 2027', 'Growth', null::text,
    '2026-12-04'::date, '2027-01-03'::date)::text,
  'the line names the plan and the period''s first and last days: a payment by hand may pay for '
    || 'any stretch, so no cycle'
);
select is(
  (select paid_at from public.subscription_payments where id = :'manual_pay'),
  (((now() at time zone 'Asia/Kolkata')::date - 2)::timestamp at time zone 'Asia/Kolkata'),
  'the day it was received is the payment''s paid_at (India)'
);

-- The copies: the supplier as Settings say, the recipient as its billing details say.
select is(
  (select row(supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
     supplier_city, supplier_pincode, supplier_state_code, supplier_gstin, supplier_cin, supplier_phone,
     supplier_email, supplier_website, supplier_bank_account_name, supplier_bank_name,
     supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc)::text
   from pg_temp.invoice(:'manual_pay')),
  :'supplier',
  'the supplier is copied from Platform settings, its bank account too'
);
select is((pg_temp.invoice(:'manual_pay')).layout_version, 3,
  'it is printed with the layout that has the company''s mark, watermark and account (SA-118, SA-119)');
select is(
  (select row(recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
     recipient_address_line2, recipient_city, recipient_pincode, recipient_state_code,
     recipient_state_name, recipient_is_sez, recipient_source, place_of_supply_code,
     place_of_supply_name, needs_review, review_reasons)::text
   from pg_temp.invoice(:'manual_pay')),
  row('Sa695 Foods Private Limited', 'Sa695 Cafe', :'gstin_mp', '12 MG Road', 'Near the clock tower',
    'Indore', '452001', '23', 'Madhya Pradesh', false, 'billing_details', '23', 'Madhya Pradesh',
    false, '{}'::text[])::text,
  'the recipient is copied from the billing details, the place of supply is the GSTIN''s state'
);
select is(
  (select row(supplier_state_name, reverse_charge)::text from pg_temp.invoice(:'manual_pay')),
  '("Madhya Pradesh",f)',
  'the supplier''s state by name; no reverse charge'
);

-- The number: MM/<year>/<five digits>, 16 characters, the year and date in India. This
-- transaction holds the series from its first invoice to its end, so the counter is its own.
select ok(
  (select number ~ '^MM/[0-9]{4}-[0-9]{2}/[0-9]{5}$' and char_length(number) = 16
     and financial_year = private.financial_year(issued_at, 'Asia/Kolkata')
     and issue_date = (issued_at at time zone 'Asia/Kolkata')::date
     and seq = (select c.last_seq from public.tax_document_counters c
                where c.kind = 'invoice' and c.financial_year = i.financial_year)
   from pg_temp.invoice(:'manual_pay') as i),
  'its number is the latest of the year''s MM series, 16 characters, dated in India'
);

-- ─── 2. A setup fee recorded by hand, with the launch discount ──────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'mp', '{
  "amount_paise": 58882, "mode": "upi", "list_price_paise": 99900, "discount_paise": 50000
}') ->> 'payment_id' as fee_pay \gset
-- An amount typed by hand that isn't the discounted fee with GST: the taxable value only.
select public.platform_record_setup_fee(:'mp', '{
  "amount_paise": 50000, "mode": "cash", "list_price_paise": 99900, "discount_paise": 50000
}') ->> 'payment_id' as odd_pay \gset
select tests.clear_auth();
select is(
  (select row(purpose, description, plan_name, billing_cycle, period_first_day, gross_paise,
     discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise, sac)::text
   from pg_temp.invoice(:'fee_pay')),
  row('setup_fee', 'MenuMesh setup fee (onboarding)', null::text, null::text,
    null::date, 99900, 50000, 49900, 4491, 4491, 0, 58882, '998313')::text,
  'a setup fee of 999 less 500: the gross and the discount, then 499.00 + 44.91 + 44.91'
);
select is(
  (select array[gross_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise]
   from pg_temp.invoice(:'odd_pay')),
  array[42373, 0, 42373, 3813, 3814]::bigint[],
  'a total typed by hand: no discount line, and the paisa left over goes to SGST'
);
select is(
  (pg_temp.invoice(:'odd_pay')).seq - (pg_temp.invoice(:'manual_pay')).seq, 2,
  'each invoice takes the next number'
);

-- ─── 3. Autopay: subscription.charged ───────────────────────────────────────
select tests.as_service_role();
select public.razorpay_save_subscription(:'mh', jsonb_build_object(
  'id', 'sub_Sa695mh', 'status', 'authenticated',
  'notes', jsonb_build_object('restaurant_id', :'mh', 'plan_code', 'growth', 'billing_cycle', 'monthly')
));
select is(
  public.razorpay_record_webhook('evt_sa695_1', pg_temp.charged('sub_Sa695mh', jsonb_build_object(
    'id', 'pay_Sa695mh1', 'amount', 106082, 'status', 'captured', 'method', 'upi',
    'invoice_id', 'inv_Sa695mh1', 'order_id', 'order_Sa695mh1',
    'created_at', extract(epoch from '2026-12-01 09:30+05:30'::timestamptz)::bigint))),
  'applied',
  'a charge is applied'
);
select tests.clear_auth();
select id as charge_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa695mh1' \gset
select is(
  (select row(i.recipient_gstin, i.place_of_supply_code, i.place_of_supply_name, i.supply_type,
     i.taxable_paise, i.cgst_paise, i.sgst_paise, i.igst_paise, i.payment_source, i.razorpay_payment_id,
     i.created_by)::text
   from pg_temp.invoice(:'charge_pay') i),
  row(:'gstin_mh', '27', 'Maharashtra', 'inter', 89900, 0, 0, 16182, 'razorpay', 'pay_Sa695mh1',
    null::uuid)::text,
  'a charge for a Maharashtra GSTIN: IGST 161.82, the Razorpay payment id'
);
select is(
  (select row(razorpay_subscription_id, razorpay_invoice_id, razorpay_order_id, method, paid_at)::text
   from public.subscription_payments where id = :'charge_pay'),
  row('sub_Sa695mh', 'inv_Sa695mh1', 'order_Sa695mh1', 'upi', '2026-12-01 09:30+05:30'::timestamptz)::text,
  'the payment keeps its Razorpay subscription, invoice and order, its method and its own time'
);
select is(
  (select row(i.billing_cycle, i.description like 'MenuMesh Growth plan subscription (monthly), % to %')::text
   from pg_temp.invoice(:'charge_pay') i),
  '(monthly,t)',
  'an autopay charge pays for exactly one cycle, which its line names'
);

-- The same payment again, as another event: nothing new, and nothing it keeps changes.
select tests.as_service_role();
select public.razorpay_record_webhook('evt_sa695_1', pg_temp.charged('sub_Sa695mh', jsonb_build_object(
  'id', 'pay_Sa695mh1', 'amount', 106082)));
select public.razorpay_record_webhook('evt_sa695_2', pg_temp.charged('sub_Sa695mh', jsonb_build_object(
  'id', 'pay_Sa695mh1', 'amount', 106082, 'method', 'card',
  'created_at', extract(epoch from '2026-12-02 09:30+05:30'::timestamptz)::bigint)));
select tests.clear_auth();
select is(
  (select count(*)::int from public.tax_invoices where payment_id = :'charge_pay'), 1,
  'a repeated event, or another with the same payment, issues no second invoice'
);
select is(
  (select row(method, paid_at)::text from public.subscription_payments where id = :'charge_pay'),
  row('upi', '2026-12-01 09:30+05:30'::timestamptz)::text,
  'and keeps the payment''s first particulars'
);
select is(
  private.issue_tax_invoice(:'charge_pay'), (pg_temp.invoice(:'charge_pay')).id,
  'issuing again returns the invoice it has'
);

-- An SEZ unit in Madhya Pradesh pays IGST.
select tests.as_service_role();
select public.razorpay_save_subscription(:'sez', jsonb_build_object(
  'id', 'sub_Sa695sez', 'status', 'authenticated',
  'notes', jsonb_build_object('restaurant_id', :'sez', 'plan_code', 'growth', 'billing_cycle', 'monthly')
));
select public.razorpay_record_webhook('evt_sa695_3', pg_temp.charged('sub_Sa695sez', jsonb_build_object(
  'id', 'pay_Sa695sez', 'amount', 106082, 'method', 'Net Banking!')));
select tests.clear_auth();
select id as sez_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa695sez' \gset
select is(
  (select row(recipient_is_sez, place_of_supply_code, supply_type, cgst_paise, sgst_paise, igst_paise)::text
   from pg_temp.invoice(:'sez_pay')),
  '(t,23,inter,0,0,16182)',
  'an SEZ unit inside Madhya Pradesh: never CGST and SGST, always IGST'
);
select is(
  (select row(method, paid_at is not null)::text from public.subscription_payments where id = :'sez_pay'),
  '(,t)',
  'a method of an odd shape is left out, and the payment is still recorded, with the event''s time'
);
-- A later event for the same payment fills in what the first lacked, and keeps what it gave.
select paid_at as sez_paid_at from public.subscription_payments where id = :'sez_pay' \gset
select tests.as_service_role();
select public.razorpay_record_webhook('evt_sa695_3b', pg_temp.charged('sub_Sa695sez', jsonb_build_object(
  'id', 'pay_Sa695sez', 'amount', 106082, 'method', 'netbanking', 'invoice_id', 'inv_Sa695sez',
  'order_id', 'order_Sa695sez',
  'created_at', extract(epoch from '2026-12-02 09:30+05:30'::timestamptz)::bigint)));
select tests.clear_auth();
select is(
  (select row(razorpay_subscription_id, razorpay_invoice_id, razorpay_order_id, method,
     paid_at = :'sez_paid_at'::timestamptz)::text
   from public.subscription_payments where id = :'sez_pay'),
  '(sub_Sa695sez,inv_Sa695sez,order_Sa695sez,netbanking,t)',
  'a later event fills in the invoice, order and method the first lacked, and keeps its time'
);
select is(
  (select count(*)::int from public.tax_invoices where payment_id = :'sez_pay'), 1,
  'and issues nothing new'
);

-- ─── 4. A payment link: setup fee with the discount, unregistered in Gujarat ─
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa695_4', pg_temp.link_paid(:'b2c',
    '{"purpose": "setup_fee", "list_price_paise": "99900", "discount_paise": "50000"}',
    '{"id": "pay_Sa695link", "amount": 58882, "order_id": "order_Sa695link"}',
    extract(epoch from '2026-12-03 18:00+05:30'::timestamptz)::bigint)),
  'applied',
  'a paid link is applied'
);
select tests.clear_auth();
select id as link_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa695link' \gset
select is(
  (select row(recipient_gstin, recipient_state_code, place_of_supply_code, place_of_supply_name,
     supply_type, gross_paise, discount_paise, taxable_paise, igst_paise, payment_source)::text
   from pg_temp.invoice(:'link_pay')),
  row(null::text, '24', '24', 'Gujarat', 'inter', 99900, 50000, 49900, 8982, 'payment_link')::text,
  'unregistered: the billing state is the place of supply; IGST, with the discount line'
);
select is(
  (select row(razorpay_subscription_id, razorpay_order_id, paid_at)::text
   from public.subscription_payments where id = :'link_pay'),
  row(null::text, 'order_Sa695link', '2026-12-03 18:00+05:30'::timestamptz)::text,
  'a link''s payment: no subscription, its order, and the event''s time when the payment has none'
);

-- ─── 5. Inserted directly: no billing details, a profile in Hindi ───────────
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'bare', 'manual', 58882, 'cash', 'setup_fee')
returning id as bare_pay \gset
select is(
  (select row(recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
     recipient_city, recipient_pincode, recipient_state_code, place_of_supply_code, supply_type,
     recipient_source, needs_review, review_reasons)::text
   from pg_temp.invoice(:'bare_pay')),
  row('Rajwada Cafe - Foods', null::text, null::text, '5 Rajwada', 'Indore', '452002', '23', '23',
    'intra', 'restaurant_profile', true, '{no_billing_details,text_replaced}'::text[])::text,
  'no billing details: the profile, made printable, Madhya Pradesh, and marked for review; the '
    || 'Hindi name is no trade name, which is printed only as it is'
);
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'profile', 'manual', 58882, 'cash', 'setup_fee')
returning id as profile_pay \gset
select is(
  (select row(recipient_legal_name, recipient_trade_name, recipient_gstin, recipient_address_line1,
     recipient_state_code, place_of_supply_code, supply_type, igst_paise, review_reasons)::text
   from pg_temp.invoice(:'profile_pay')),
  row('Profile Foods', 'Sa695-Profile', :'gstin_mh', null::text, '27', '27', 'inter', 8982,
    '{no_billing_details}'::text[])::text,
  'a valid GSTIN in the profile is the recipient''s and sets the place of supply'
);
-- Billing details saved later change no invoice already issued.
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode)
values (:'bare', 'Rajwada Foods', '5 Rajwada', 'Indore', '23', '452002');
select is(
  (select recipient_legal_name from pg_temp.invoice(:'bare_pay')), 'Rajwada Cafe - Foods',
  'an invoice keeps the recipient it was issued to'
);
-- An address on record in Gujarat, without a GSTIN: its state is the place of supply (IGST Act
-- s.12(2)(b)(i)), so the invoice doesn't name Vadodara in Madhya Pradesh.
select tests.create_restaurant('sa695-vadodara') as vadodara \gset
update public.restaurants
set legal_name = 'Vadodara Foods', address_line = '7 Alkapuri', city = 'Vadodara', state = ' gujarat ',
    pincode = '390007'
where id = :'vadodara';
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'vadodara', 'manual', 58882, 'cash', 'setup_fee')
returning id as vadodara_pay \gset
select is(
  (select row(recipient_city, recipient_pincode, recipient_state_code, recipient_state_name,
     place_of_supply_code, supply_type, cgst_paise, sgst_paise, igst_paise, review_reasons)::text
   from pg_temp.invoice(:'vadodara_pay')),
  row('Vadodara', '390007', '24', 'Gujarat', '24', 'inter', 0, 0, 8982, '{no_billing_details}'::text[])::text,
  'no billing details, an address in Gujarat: its state, and IGST'
);
-- Tabs and line breaks in the profile, and a state no one knows: one-line text, Madhya Pradesh.
select tests.create_restaurant('sa695-tabs') as tabs \gset
update public.restaurants
set name = E'\tTabs\nCafe\n', address_line = E' 9 MG Road\t', city = E'Indore\r\n', state = 'Atlantis'
where id = :'tabs';
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'tabs', 'manual', 58882, 'cash', 'setup_fee')
returning id as tabs_pay \gset
select is(
  (select row(recipient_legal_name, recipient_trade_name, recipient_address_line1, recipient_city,
     place_of_supply_code, supply_type, review_reasons)::text
   from pg_temp.invoice(:'tabs_pay')),
  row('Tabs Cafe', null::text, '9 MG Road', 'Indore', '23', 'intra', '{no_billing_details}'::text[])::text,
  'white space tidied to one line, the name the legal name, and the supplier''s state'
);

-- Every invoice so far: printable, whole, and in number order.
select ok(
  (select bool_and(private.printable_ascii(concat_ws(' ', recipient_legal_name, recipient_trade_name,
     recipient_address_line1, recipient_city, description, supplier_legal_name)))
   from public.tax_invoices where restaurant_id in (:'mp', :'mh', :'sez', :'b2c', :'bare', :'profile')),
  'every printed field is printable ASCII'
);
select is(
  (select count(*)::int from public.tax_invoices
   where restaurant_id in (:'mp', :'mh', :'sez', :'b2c', :'bare', :'profile')),
  8,
  'eight payments, eight invoices'
);
select ok(
  (select max(seq) - min(seq) + 1 = count(*) and bool_and(issued_at <= now() + interval '1 minute')
   from public.tax_invoices where restaurant_id in (:'mp', :'mh', :'sez', :'b2c', :'bare', :'profile')),
  'their numbers are consecutive'
);
select is(
  (select count(*)::int from (
     select issued_at < lag(issued_at) over (order by seq) as earlier
     from public.tax_invoices where restaurant_id in (:'mp', :'mh', :'sez', :'b2c', :'bare', :'profile')
   ) as x where earlier),
  0,
  'and a later number never has an earlier time'
);

-- ─── A payment before tax invoices gets none ────────────────────────────────
-- Only a transaction that says so records one, as the load script and the functions for money
-- received before tax invoices do; a payment can't say it for itself.
select throws_ok(
  format($f$insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode,
    before_tax_invoices) values (%L, 'manual', 106082, 'upi', true)$f$, :'mp'),
  'P0001', 'INVALID_INPUT', 'a payment marked as before tax invoices by itself is refused'
);
select set_config('tableorder.before_tax_invoices', 'on', true);
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode)
values (:'mp', 'manual', 106082, 'upi')
returning id as old_pay \gset
select set_config('tableorder.before_tax_invoices', '', true);
select is(
  (select before_tax_invoices from public.subscription_payments where id = :'old_pay'), true,
  'a transaction that says so records its payments as before tax invoices'
);
select is(
  (select count(*)::int from public.tax_invoices where payment_id = :'old_pay')
    + (select count(*)::int from public.tax_document_pending where payment_id = :'old_pay'),
  0,
  'a payment marked as before tax invoices gets neither an invoice nor a pending row'
);
select throws_ok(
  format('select private.issue_tax_invoice(%L)', :'old_pay'),
  'P0001', 'INVALID_INPUT', 'nor one asked for'
);
select throws_ok(
  format('update public.subscription_payments set before_tax_invoices = false where id = %L', :'old_pay'),
  'P0001', 'INVALID_INPUT', 'the mark never changes: not to issue one late'
);
select throws_ok(
  format('update public.subscription_payments set before_tax_invoices = true where id = %L', :'manual_pay'),
  'P0001', 'INVALID_INPUT', 'nor to hide a payment from the health check'
);
select lives_ok(
  format('update public.subscription_payments set before_tax_invoices = false, notes = %L where id = %L',
    'Sa695 note', :'manual_pay'),
  'writing the mark it has is no change'
);
select is(
  (select row(a.attmissingval::text, pg_get_expr(d.adbin, d.adrelid))::text
   from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'public.subscription_payments'::regclass and a.attname = 'before_tax_invoices'),
  '({t},false)',
  'payments recorded before this release read as before tax invoices; new ones are not'
);

-- ─── Settings changed later: only new invoices ──────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_update_settings('{"invoice_sac_subscription": "998314",
  "supplier_legal_name": "JAINAV INFOTECH PVT LTD", "supplier_bank_account_name": "JAINAV INFOTECH",
  "supplier_bank_name": "Sample Bank", "supplier_bank_branch": "Sample Branch",
  "supplier_bank_account_number": "000123456789", "supplier_bank_ifsc": "SAMP0000001"}');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-01-04', 'period_end', '2027-02-03'
)) ->> 'payment_id' as later_pay \gset
select tests.clear_auth();
select is(
  (select array[(pg_temp.invoice(:'manual_pay')).sac, (pg_temp.invoice(:'later_pay')).sac,
     (pg_temp.invoice(:'fee_pay')).sac]),
  array['998313', '998314', '998313'],
  'a new SAC is on new invoices only'
);
select is(
  (select array[(pg_temp.invoice(:'manual_pay')).supplier_legal_name,
     (pg_temp.invoice(:'later_pay')).supplier_legal_name]),
  array['JAINAV INFOTECH PRIVATE LIMITED', 'JAINAV INFOTECH PVT LTD'],
  'and so is a changed supplier name'
);
select is(
  (select row(supplier_bank_account_name, supplier_bank_name, supplier_bank_branch,
     supplier_bank_account_number, supplier_bank_ifsc)::text from pg_temp.invoice(:'later_pay')),
  row('JAINAV INFOTECH', 'Sample Bank', 'Sample Branch', '000123456789', 'SAMP0000001')::text,
  'a new invoice copies the bank account saved before it'
);
select is(
  (select row(supplier_legal_name, supplier_trade_name, supplier_address_line1, supplier_address_line2,
     supplier_city, supplier_pincode, supplier_state_code, supplier_gstin, supplier_cin, supplier_phone,
     supplier_email, supplier_website, supplier_bank_account_name, supplier_bank_name,
     supplier_bank_branch, supplier_bank_account_number, supplier_bank_ifsc)::text
   from pg_temp.invoice(:'manual_pay')),
  :'supplier', 'and one issued earlier keeps what it was issued with'
);

-- ─── Nothing changes an invoice ─────────────────────────────────────────────
select throws_ok(
  format('update public.tax_invoices set total_paise = 1 where id = %L', (pg_temp.invoice(:'manual_pay')).id),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'an invoice is never changed, by the database''s own roles either'
);
select throws_ok(
  format('delete from public.tax_invoices where id = %L', (pg_temp.invoice(:'manual_pay')).id),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor deleted'
);
select throws_ok(
  'truncate public.tax_invoices, public.tax_document_pending, public.tax_credit_notes, '
    || 'public.tax_document_files, public.tax_document_emails',
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor truncated'
);
select throws_ok(
  format('delete from public.subscription_payments where id = %L', :'manual_pay'),
  '23503', null, 'its payment stays'
);
select throws_ok(
  format('delete from public.restaurants where id = %L', :'mp'),
  '23503', null, 'and so does its restaurant'
);
select tests.as_service_role();
select throws_ok(
  format('update public.tax_invoices set total_paise = 1 where id = %L', (pg_temp.invoice(:'manual_pay')).id),
  '42501', null, 'the server reads invoices and never writes them'
);
select throws_ok(
  'select * from public.tax_document_counters',
  '42501', null, 'nor reads the counters'
);
select tests.clear_auth();

-- The table's own checks, on a copy of an issued invoice with one thing wrong. Each copy is a
-- corrected invoice of its own (replacing the original) at a serial the year won't reach here,
-- so the one change is what is refused; the name of the check says which.
create function pg_temp.copy_with(p_invoice uuid, p_change text) returns text language sql as $$
  select format($f$
    insert into public.tax_invoices
    select (jsonb_populate_record(i, jsonb_build_object(
      'id', gen_random_uuid(), 'seq', 99990, 'number', 'MM/' || i.financial_year || '/99990',
      'replaces_invoice_id', i.id) || %s)).*
    from public.tax_invoices i where i.id = %L
  $f$, p_change, p_invoice);
$$;
select (pg_temp.invoice(:'sez_pay')).id as sez_invoice \gset
select throws_ok(
  pg_temp.copy_with(:'sez_invoice', '''{"number": "MM/2026-27/9999"}''::jsonb'),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_number_check"',
  'a number of another shape is refused'
);
select throws_ok(
  pg_temp.copy_with(:'sez_invoice',
    '''{"supply_type": "intra", "cgst_paise": 8091, "sgst_paise": 8091, "igst_paise": 0}''::jsonb'),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_supply_type"',
  'never CGST and SGST for an SEZ recipient'
);
select throws_ok(
  pg_temp.copy_with(:'sez_invoice', format('jsonb_build_object(%L, %L)', 'recipient_legal_name', E'Café')),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_printable"',
  'nor anything the font can''t print'
);
select throws_ok(
  pg_temp.copy_with(:'sez_invoice', '''{"igst_paise": 16181}''::jsonb'),
  '23514', 'new row for relation "tax_invoices" violates check constraint "tax_invoices_total"',
  'and the parts add up to what was paid'
);
select throws_ok(
  pg_temp.copy_with(:'sez_invoice', format('jsonb_build_object(%L, null)', 'replaces_invoice_id')),
  '23505', null, 'one invoice a payment'
);

-- ─── Who reads them ─────────────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select is(
  (select array_agg(distinct restaurant_id) from public.tax_invoices), array[:'mp'::uuid],
  'an owner reads their restaurant''s invoices only'
);
select tests.authenticate_as(:'mh_owner');
select is(
  (select count(*)::int from public.tax_invoices where restaurant_id = :'mp'), 0,
  'not another restaurant''s'
);
select tests.authenticate_as(:'manager');
select is((select count(*)::int from public.tax_invoices), 0, 'a manager reads none');
select tests.authenticate_as_platform_admin(:'admin');
select is(
  (select count(*)::int from public.tax_invoices
   where restaurant_id in (:'mp', :'mh', :'sez', :'b2c', :'bare', :'profile')),
  9, 'the team with money.view reads them all'
);
select tests.authenticate_as_platform_admin(:'sales');
select is((select count(*)::int from public.tax_invoices), 0, 'Sales reads none');
select tests.authenticate_as_platform_admin(:'support');
select is((select count(*)::int from public.tax_invoices), 0, 'nor does Support');
select throws_ok('select * from public.tax_document_counters', '42501', null, 'no one reads the counters');
select tests.as_anon();
select throws_ok('select * from public.tax_invoices', '42501', null, 'anon reads nothing');
select tests.clear_auth();

-- ─── Recording the same payment twice ───────────────────────────────────────
select gen_random_uuid() as request \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'mh', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi', 'client_request_id', :'request'
)) ->> 'payment_id' as once_pay \gset
select throws_ok(
  format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mh',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi', 'client_request_id', :'request')),
  'P0001', 'PAYMENT_ALREADY_RECORDED', 'the same request again records nothing'
);
select throws_ok(
  format($f$select public.platform_record_manual_payment(%L, %L::jsonb)$f$, :'mh',
    jsonb_build_object('amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
      'period_start', '2027-01-04', 'period_end', '2027-02-03', 'client_request_id', :'request')),
  'P0001', 'PAYMENT_ALREADY_RECORDED', 'whichever form sends it'
);
select tests.clear_auth();
select is(
  (select count(*)::int from public.subscription_payments where client_request_id = :'request')
    + (select count(*)::int from public.tax_invoices i
       join public.subscription_payments p on p.id = i.payment_id where p.client_request_id = :'request'),
  2,
  'one payment, one invoice'
);

-- ─── Issuing fails: the payment stays, a pending row waits ──────────────────
-- The year the next number would be in (by the clock, as issuing reads it).
select private.financial_year(clock_timestamp(), 'Asia/Kolkata') as fy \gset
select coalesce((select last_seq from public.tax_document_counters
  where kind = 'invoice' and financial_year = :'fy'), 0) as seq_now \gset
insert into public.tax_document_counters (kind, financial_year, last_seq)
values ('invoice', :'fy', 99999)
on conflict (kind, financial_year) do update set last_seq = 99999;
select throws_ok(
  'select private.next_tax_document_number(''invoice'')',
  'P0001', 'SERIES_FULL', 'the year''s series ends at 99,999'
);
select is(
  (select s ->> 'near_full' from jsonb_array_elements(private.tax_document_health() -> 'series') as s
   where s ->> 'kind' = 'invoice'),
  'true',
  'and Health warns before it'
);

select row(current_period_end)::text as period_before
from public.restaurant_subscriptions where restaurant_id = :'b2c' \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'b2c', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', ((now() at time zone 'Asia/Kolkata')::date)::text,
  'period_end', ((now() at time zone 'Asia/Kolkata')::date + 29)::text
)) as full_result \gset
select tests.clear_auth();
select (:'full_result'::jsonb) ->> 'payment_id' as full_pay \gset
select is(
  (:'full_result'::jsonb) ->> 'status', 'active',
  'the payment is recorded and pays for its month all the same'
);
select is(
  (select row(p.amount_paise, (select count(*) from public.tax_invoices i where i.payment_id = p.id))::text
   from public.subscription_payments p where p.id = :'full_pay'),
  '(106082,0)',
  'without an invoice'
);
select is(
  (select row(kind, restaurant_id, error, attempts, resolved_at)::text
   from public.tax_document_pending where payment_id = :'full_pay'),
  row('invoice', :'b2c'::uuid, 'SERIES_FULL (MM/' || :'fy' || ')', 1, null::timestamptz)::text,
  'but with a pending row that says why'
);

-- A charge too: the webhook is still applied, and pays its period.
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa695_5', jsonb_set(
    pg_temp.charged('sub_Sa695mh', jsonb_build_object('id', 'pay_Sa695full', 'amount', 106082)),
    '{payload,subscription,entity,current_end}',
    to_jsonb(extract(epoch from now() + interval '60 days')::bigint))),
  'applied',
  'a charge with a full series is still applied'
);
select tests.clear_auth();
select id as full_charge from public.subscription_payments where razorpay_payment_id = 'pay_Sa695full' \gset
select is(
  (select row(s.status, s.razorpay_status, s.current_period_end > now() + interval '59 days',
     (select count(*) from public.tax_document_pending d
      where d.payment_id = :'full_charge' and d.resolved_at is null))::text
   from public.restaurant_subscriptions s where s.restaurant_id = :'mh'),
  '(active,active,t,1)',
  'the subscription is active and paid to the charge''s end, and the invoice waits'
);
select is(
  private.tax_document_health() ->> 'unissued', '0',
  'every new payment has an invoice or a pending row'
);
select ok(
  (private.tax_document_health() ->> 'pending')::int >= 2,
  'Health counts the pending ones'
);

-- The series has room again: issuing resolves the pending row.
update public.tax_document_counters set last_seq = :seq_now
where kind = 'invoice' and financial_year = :'fy' and :seq_now > 0;
delete from public.tax_document_counters
where kind = 'invoice' and financial_year = :'fy' and :seq_now = 0;
select private.issue_tax_invoice(:'full_pay') as full_invoice \gset
select is(
  (select row(resolved_at is not null, invoice_id)::text
   from public.tax_document_pending where payment_id = :'full_pay'),
  row(true, :'full_invoice'::uuid)::text,
  'once issued, the pending row is resolved with its invoice'
);
select is(
  (select row(number, seq)::text from public.tax_invoices where id = :'full_invoice'),
  row('MM/' || :'fy' || '/' || lpad((:'seq_now'::int + 1)::text, 5, '0'), :'seq_now'::int + 1)::text,
  'with the number the full series left free'
);
select is(
  (select row(recipient_legal_name, place_of_supply_code, supply_type, created_by)::text
   from public.tax_invoices where id = :'full_invoice'),
  '("Station Dhaba",24,inter,)',
  'made out as it would have been, issued by no one'
);

-- Another kind of failure: a payment at a GST rate the invoice doesn't know.
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, gst_bps)
values (:'mp', 'manual', 106082, 'upi', 500)
returning id as rate_pay \gset
select is(
  (select error from public.tax_document_pending where payment_id = :'rate_pay'),
  'INVALID_INPUT (gst_bps)',
  'is kept as a pending row too'
);

-- With neither (the trigger off, as only the table's owner can): Health finds it.
alter table public.subscription_payments disable trigger issue_tax_invoice;
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode)
values (:'mp', 'manual', 106082, 'upi');
alter table public.subscription_payments enable trigger issue_tax_invoice;
select is(
  private.tax_document_health() ->> 'unissued', '1',
  'a new payment with neither an invoice nor a pending row is counted'
);

-- Pending rows are read as invoices are.
select tests.authenticate_as(:'owner');
select is(
  (select array_agg(payment_id) from public.tax_document_pending), array[:'rate_pay'::uuid],
  'an owner reads their restaurant''s pending invoices'
);
select tests.authenticate_as(:'manager');
select is((select count(*)::int from public.tax_document_pending), 0, 'a manager reads none');
select tests.authenticate_as_platform_admin(:'sales');
select is((select count(*)::int from public.tax_document_pending), 0, 'nor does Sales');
select tests.authenticate_as_platform_admin(:'admin');
select ok((select count(*) >= 3 from public.tax_document_pending), 'the team with money.view reads them');
select tests.clear_auth();

-- A failure after the number was taken: the insert itself is refused (a check added for the
-- test). The number goes back with the failed block, the pending row names the check and no
-- more (not the row it refused), and the next try takes that same number.
select coalesce((select last_seq from public.tax_document_counters
  where kind = 'invoice' and financial_year = :'fy'), 0) as seq_before \gset
alter table public.tax_invoices add constraint sa695_refused check (false) not valid;
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode)
values (:'sez', 'manual', 106082, 'upi')
returning id as refused_pay \gset
select is(
  (select row(d.error, (select count(*) from public.tax_invoices i where i.payment_id = :'refused_pay'),
     coalesce((select c.last_seq from public.tax_document_counters c
       where c.kind = 'invoice' and c.financial_year = :'fy'), 0))::text
   from public.tax_document_pending d where d.payment_id = :'refused_pay'),
  row('SQLSTATE 23514 (sa695_refused)', 0, :seq_before)::text,
  'a refused insert: a pending row naming the check, no invoice, and the number not used'
);
alter table public.tax_invoices drop constraint sa695_refused;
select private.issue_tax_invoice(:'refused_pay') as refused_invoice \gset
select is(
  (select row(i.seq, d.resolved_at is not null, d.invoice_id = i.id)::text
   from public.tax_invoices i join public.tax_document_pending d on d.payment_id = i.payment_id
   where i.id = :'refused_invoice'),
  row(:seq_before + 1, true, true)::text,
  'the next try takes the next number and resolves the pending row'
);

-- ─── The received-on day ────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok(
  format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi',
      'received_on', ((now() at time zone 'Asia/Kolkata')::date + 1)::text)),
  'P0001', 'INVALID_INPUT', 'money isn''t received tomorrow'
);
select throws_ok(
  format($f$select public.platform_record_manual_payment(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
      'period_start', '2027-01-04', 'period_end', '2027-02-03',
      'received_on', ((now() at time zone 'Asia/Kolkata')::date - 366)::text)),
  'P0001', 'INVALID_INPUT', 'nor more than a year ago'
);
select throws_ok(
  format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi', 'client_request_id', 'not-a-uuid')),
  'P0001', 'INVALID_INPUT', 'a request id is a uuid'
);
select public.platform_record_setup_fee(:'mp', '{"amount_paise": 58882, "mode": "upi"}') ->> 'payment_id'
  as today_pay \gset
select tests.clear_auth();
select is(
  (select paid_at from public.subscription_payments where id = :'today_pay'),
  ((now() at time zone 'Asia/Kolkata')::date::timestamp at time zone 'Asia/Kolkata'),
  'left out, it is today in India'
);
select is(
  (select after ->> 'received_on' from public.audit_logs
   where action = 'subscription.payment_recorded' and entity_id = :'today_pay'),
  ((now() at time zone 'Asia/Kolkata')::date)::text,
  'and the audit row says so'
);

-- ─── Money received before tax invoices began ───────────────────────────────
-- Its invoice was made by hand (the MMH series): recorded only as invoiced by hand, then with no
-- MM invoice. From the first day on, every payment has an MM invoice.
update public.platform_settings set tax_invoices_from = now() - interval '10 days' where id = 1;
select ((now() - interval '10 days') at time zone 'Asia/Kolkata')::date as first_day \gset
create function pg_temp.refusal(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'recorded';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.refusal(format($f$select public.platform_record_manual_payment(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
      'period_start', '2027-01-04', 'period_end', '2027-02-03',
      'received_on', (:'first_day'::date - 1)::text))),
  'RECEIVED_BEFORE_TAX_INVOICES ' || :'first_day',
  'money received the day before tax invoices began is refused, naming the first day'
);
select is(
  pg_temp.refusal(format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi',
      'received_on', (:'first_day'::date - 30)::text, 'invoiced_by_hand', false))),
  'RECEIVED_BEFORE_TAX_INVOICES ' || :'first_day',
  'a setup fee too, unless it says it was invoiced by hand'
);
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-01-04', 'period_end', '2027-02-03',
  'received_on', (:'first_day'::date - 1)::text, 'invoiced_by_hand', true
)) ->> 'payment_id' as hand_pay \gset
select public.platform_record_setup_fee(:'mp', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi', 'received_on', (:'first_day'::date - 30)::text,
  'invoiced_by_hand', true
)) ->> 'payment_id' as hand_fee \gset
select is(
  pg_temp.refusal(format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi', 'invoiced_by_hand', true))),
  'INVALID_INPUT invoiced_by_hand',
  'money received after the first day is never invoiced by hand'
);
select is(
  pg_temp.refusal(format($f$select public.platform_record_setup_fee(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 58882, 'mode', 'upi', 'received_on', :'first_day',
      'invoiced_by_hand', 'yes'))),
  'INVALID_INPUT invoiced_by_hand',
  'invoiced by hand is true or false'
);
-- On the first day itself either is right: payments that morning may have been invoiced by hand.
select public.platform_record_setup_fee(:'mp', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi', 'received_on', :'first_day', 'invoiced_by_hand', true
)) ->> 'payment_id' as first_hand \gset
select public.platform_record_setup_fee(:'mp', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi', 'received_on', :'first_day'
)) ->> 'payment_id' as first_mm \gset
select tests.clear_auth();
select is(
  (select array_agg(row(p.before_tax_invoices,
     (select count(*) from public.tax_invoices i where i.payment_id = p.id)
       + (select count(*) from public.tax_document_pending d where d.payment_id = p.id),
     (p.paid_at at time zone 'Asia/Kolkata')::date - :'first_day'::date)::text
     order by p.paid_at, p.before_tax_invoices desc)
   from public.subscription_payments p where p.id in (:'hand_pay', :'hand_fee', :'first_hand', :'first_mm')),
  array['(t,0,-30)', '(t,0,-1)', '(t,0,0)', '(f,1,0)'],
  'invoiced by hand: recorded as before tax invoices, on the day received, with no MM invoice; '
    || 'otherwise an MM invoice'
);
select is(
  (select array_agg(after ->> 'invoiced_by_hand' order by created_at, after ->> 'invoiced_by_hand' desc)
   from public.audit_logs
   where action = 'subscription.payment_recorded' and entity_id in (:'hand_pay', :'first_mm')),
  array['true', 'false'],
  'the audit row says how it was invoiced'
);
select is(
  coalesce(current_setting('tableorder.before_tax_invoices', true), ''), '',
  'and the setting that marked them is off again'
);

-- A failed event received before tax invoices began and run again: its payment is recorded as
-- before tax invoices. One received since: an MM invoice.
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processing_error)
values
  ('razorpay', 'evt_sa695_old', 'payment_link.paid', pg_temp.link_paid(:'b2c',
    '{"purpose": "setup_fee", "list_price_paise": "99900", "discount_paise": "50000"}',
    '{"id": "pay_Sa695old", "amount": 58882}',
    extract(epoch from now() - interval '20 days')::bigint), now() - interval '20 days',
    'RESTAURANT_NOT_FOUND'),
  ('razorpay', 'evt_sa695_new', 'payment_link.paid', pg_temp.link_paid(:'b2c',
    '{"purpose": "setup_fee", "list_price_paise": "99900", "discount_paise": "50000"}',
    '{"id": "pay_Sa695new", "amount": 58882}',
    extract(epoch from now() - interval '2 days')::bigint), now() - interval '2 days',
    'RESTAURANT_NOT_FOUND');
select tests.authenticate_as_platform_admin(:'admin');
select is(
  array[
    public.platform_reprocess_webhook((select id from public.webhook_events where event_id = 'evt_sa695_old')),
    public.platform_reprocess_webhook((select id from public.webhook_events where event_id = 'evt_sa695_new'))
  ],
  array['{"error": null, "result": "applied"}', '{"error": null, "result": "applied"}']::jsonb[],
  'both events are applied when run again'
);
select tests.clear_auth();
select is(
  (select array_agg(row(p.razorpay_payment_id, p.before_tax_invoices,
     (select count(*) from public.tax_invoices i where i.payment_id = p.id))::text
     order by p.razorpay_payment_id desc)
   from public.subscription_payments p where p.razorpay_payment_id in ('pay_Sa695old', 'pay_Sa695new')),
  array['(pay_Sa695old,t,0)', '(pay_Sa695new,f,1)'],
  'the one received before tax invoices began gets no MM invoice; the later one does'
);
select is(
  (select array_agg(a.after ->> 'before_tax_invoices' order by e.event_id desc)
   from public.audit_logs a join public.webhook_events e on e.id = a.entity_id
   where a.action = 'webhook.reprocessed' and e.event_id in ('evt_sa695_old', 'evt_sa695_new')),
  array['true', 'false'],
  'and the audit rows say which'
);

-- ─── The functions stay inside the database ─────────────────────────────────
select ok(
  not has_function_privilege('authenticated', 'private.issue_tax_invoice(uuid, uuid)', 'execute')
  and not has_function_privilege('service_role', 'private.issue_tax_invoice(uuid, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'private.next_tax_document_number(text, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.tax_split(bigint, boolean)', 'execute')
  and not has_function_privilege('authenticated', 'private.tax_document_health()', 'execute'),
  'issuing, numbering, the split and Health are the database''s own'
);

select * from finish();
rollback;
