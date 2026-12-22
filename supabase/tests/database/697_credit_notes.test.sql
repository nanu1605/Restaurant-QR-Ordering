-- Refunds and credit notes (docs/DECISIONS.md SA-110; the plan's issues 3, 10 and 18): the
-- cumulative split; a refund recorded by hand, at most what is left of its payment; Razorpay's
-- refund events, once each, with IGST; a refund that arrives before its payment, and one while its
-- invoice is pending; refunds of payments before tax invoices; correcting and reissuing an invoice,
-- and crediting one issued in error, all or nothing; the 30 November time limit; nothing changes a
-- refund or a credit note; refund events of a closed account; who reads them; Health. Numbers are
-- only compared with each other: other tests and e2e runs share the series. Restaurants here are
-- named sa697-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa697-admin@example.test') as admin \gset
select tests.create_platform_admin('sa697-sales@example.test') as sales \gset
select tests.create_platform_admin('sa697-support@example.test') as support \gset
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

select '23AABCS1697K1Z' || private.gstin_check_character('23AABCS1697K1Z') as gstin_mp,
  '27AAPFU0939F1ZV' as gstin_mh \gset

-- Registered in Madhya Pradesh, as MenuMesh is: CGST and SGST.
select tests.create_restaurant('sa697-mp') as mp \gset
select tests.add_member(:'mp', 'owner', 'sa697owner') as owner \gset
select tests.add_member(:'mp', 'manager', 'sa697mgr') as manager \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode
) values (:'mp', 'Sa697 Foods Private Limited', :'gstin_mp', '12 MG Road', 'Indore', '23', '452001');
-- Registered in Maharashtra: IGST.
select tests.create_restaurant('sa697-mh') as mh \gset
select tests.add_member(:'mh', 'owner', 'sa697mhowner') as mh_owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode
) values (:'mh', 'Sa697 Pune LLP', :'gstin_mh', '1 FC Road', 'Pune', '27', '411004');

-- Tax invoices began well before every day used here.
update public.platform_settings set tax_invoices_from = now() - interval '400 days' where id = 1;
select invoice_signing as signing from public.platform_settings where id = 1 \gset

-- Razorpay's events, as 360 and 695 build them.
create function pg_temp.fee_paid(p_restaurant uuid, p_payment text) returns jsonb language sql as $$
  select jsonb_build_object(
    'event', 'payment_link.paid',
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'payment_link', jsonb_build_object('entity', jsonb_build_object(
        'id', 'plink_Sa697', 'amount', 58882,
        'notes', jsonb_build_object('restaurant_id', p_restaurant, 'purpose', 'setup_fee',
          'list_price_paise', '99900', 'discount_paise', '50000'))),
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', p_payment, 'amount', 58882, 'email', 'payer@sa697.test', 'contact', '+919800000697'))));
$$;
create function pg_temp.refund(p_event text, p_refund text, p_payment text, p_amount bigint)
returns jsonb language sql as $$
  select jsonb_build_object(
    'event', p_event,
    'created_at', extract(epoch from now())::bigint,
    'payload', jsonb_build_object(
      'refund', jsonb_build_object('entity', jsonb_build_object(
        'id', p_refund, 'entity', 'refund', 'amount', p_amount, 'currency', 'INR',
        'payment_id', p_payment,
        'status', case p_event when 'refund.failed' then 'failed' else 'processed' end)),
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', p_payment, 'entity', 'payment', 'amount_refunded', p_amount,
        'email', 'payer@sa697.test', 'contact', '+919800000697'))));
$$;
-- A payment's invoice now: the last of any corrected ones.
create function pg_temp.invoice(p_payment uuid) returns public.tax_invoices language sql as $$
  select * from public.tax_invoices i
  where i.payment_id = p_payment
    and not exists (select 1 from public.tax_invoices n where n.replaces_invoice_id = i.id);
$$;
create function pg_temp.note(p_refund uuid) returns public.tax_credit_notes language sql as $$
  select * from public.tax_credit_notes where refund_id = p_refund;
$$;
create function pg_temp.parts(p_note public.tax_credit_notes) returns text language sql as $$
  select row(p_note.taxable_paise, p_note.cgst_paise, p_note.sgst_paise, p_note.igst_paise,
    p_note.total_paise)::text;
$$;
-- A refund recorded by hand, as the team's form sends it.
create function pg_temp.refund_by_hand(p_payment uuid, p_amount bigint, p_more jsonb default '{}')
returns jsonb language sql as $$
  select public.platform_record_refund(p_payment, jsonb_build_object(
    'amount_paise', p_amount, 'mode', 'upi', 'reason', 'Sa697 refund',
    'client_request_id', gen_random_uuid()) || p_more);
$$;
create function pg_temp.refusal(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'done';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;
-- The credit notes a run of refunds of one payment gets: each split(all so far) less
-- split(all before it), the plan's issue 10.
create function pg_temp.notes(p_refunds bigint[], p_intra boolean) returns text[] language sql as $$
  select array_agg(row(a.taxable_paise - b.taxable_paise, a.cgst_paise - b.cgst_paise,
      a.sgst_paise - b.sgst_paise, a.igst_paise - b.igst_paise)::text order by r.n)
  from unnest(p_refunds) with ordinality as r(amount, n),
    lateral (select coalesce(sum(x), 0)::bigint as before
             from unnest(p_refunds[1:r.n - 1]) as x) as c,
    lateral private.tax_split(c.before + r.amount, p_intra) as a,
    lateral private.tax_split(c.before, p_intra) as b;
$$;

-- ─── 1. The cumulative split ────────────────────────────────────────────────
-- The same cases as tests/unit/credit-notes.test.ts.
select is(
  pg_temp.notes(array[30000, 28882]::bigint[], true),
  array['(25424,2288,2288,0)', '(24476,2203,2203,0)'],
  'a 300 refund of the setup fee''s 588.82: 254.24 + 22.88 + 22.88, then the rest takes exactly '
    || 'what is left'
);
select is(
  pg_temp.notes(array[30000, 28882]::bigint[], false),
  array['(25424,0,0,4576)', '(24476,0,0,4406)'],
  'the same refunds of an IGST invoice'
);
select is(
  pg_temp.notes(array[1, 999, 50000, 55082]::bigint[], true),
  array['(1,0,0,0)', '(846,76,77,0)', '(42373,3814,3813,0)', '(46680,4201,4201,0)'],
  'Growth''s 1060.82 refunded in four parts of odd sizes'
);
select is(
  (select row(sum(split_part(btrim(n, '()'), ',', 1)::bigint), sum(split_part(btrim(n, '()'), ',', 2)::bigint),
     sum(split_part(btrim(n, '()'), ',', 3)::bigint), sum(split_part(btrim(n, '()'), ',', 4)::bigint))::text
   from unnest(pg_temp.notes(array[1, 999, 50000, 55082]::bigint[], true)) as n),
  (select row(taxable_paise, cgst_paise, sgst_paise, igst_paise)::text from private.tax_split(106082, true)),
  'and the four add up to the invoice exactly'
);
select is(
  (select count(*) from generate_series(3, 30000, 37) as t,
     lateral unnest(pg_temp.notes(array[t / 3, t / 3, t - 2 * (t / 3)]::bigint[], t % 2 = 0)) as n
   where n ~ '-'),
  0::bigint,
  'no part of a credit note is ever below nothing'
);

-- ─── 2. A refund recorded by hand ───────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'mp', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi', 'list_price_paise', 99900, 'discount_paise', 50000,
  'received_on', ((now() at time zone 'Asia/Kolkata')::date - 2)::text
)) ->> 'payment_id' as fee_pay \gset
select gen_random_uuid() as req1 \gset
select public.platform_record_refund(:'fee_pay', jsonb_build_object(
  'amount_paise', 30000, 'mode', 'upi', 'reason', '  Onboarding not begun:   part refund ',
  'client_request_id', :'req1'
)) as refund1 \gset
select tests.clear_auth();
select (:'refund1'::jsonb) ->> 'refund_id' as refund1_id \gset
select (pg_temp.invoice(:'fee_pay')).id as fee_invoice \gset

select is(
  (:'refund1'::jsonb) - 'refund_id' - 'credit_note_id',
  jsonb_build_object('credit_note', 'issued', 'credit_note_number', (pg_temp.note(:'refund1_id')).number,
    'hold', null),
  'a refund recorded by hand gets its credit note at once'
);
select is(
  (select row(r.source, r.payment_id, r.restaurant_id, r.amount_paise, r.manual_mode, r.reason,
     r.refunded_at, r.recorded_by, r.client_request_id, r.razorpay_refund_id)::text
   from public.subscription_refunds r where r.id = :'refund1_id'),
  row('manual', :'fee_pay'::uuid, :'mp'::uuid, 30000, 'upi', 'Onboarding not begun: part refund',
    ((now() at time zone 'Asia/Kolkata')::date::timestamp at time zone 'Asia/Kolkata'), :'admin'::uuid,
    :'req1'::uuid, null::text)::text,
  'the refund: how much, how, why (tidied), today in India, who, the request'
);
select is(
  pg_temp.parts(pg_temp.note(:'refund1_id')),
  '(25424,2288,2288,0,30000)',
  'its credit note: 254.24 + CGST 22.88 + SGST 22.88 = 300.00'
);
select is(
  (select row(c.reason, c.invoice_id, c.payment_id, c.restaurant_id, c.invoice_number,
     c.invoice_issue_date, c.invoice_financial_year, c.supply_type, c.rate_bps, c.sac, c.purpose,
     c.description, c.signing_mode, c.review_reasons, c.needs_review, c.created_by,
     c.client_request_id)::text
   from pg_temp.note(:'refund1_id') c),
  (select row('refund', i.id, i.payment_id, i.restaurant_id, i.number, i.issue_date,
     i.financial_year, i.supply_type, i.rate_bps, i.sac, i.purpose, i.description, :'signing',
     i.review_reasons, i.needs_review, :'admin'::uuid, null::uuid)::text
   from public.tax_invoices i where i.id = :'fee_invoice'),
  'against the payment''s invoice, naming its number and date, with its treatment, SAC and line'
);
select is(
  (select row(c.supplier_legal_name, c.supplier_trade_name, c.supplier_address_line1,
     c.supplier_address_line2, c.supplier_city, c.supplier_pincode, c.supplier_state_code,
     c.supplier_state_name, c.supplier_gstin, c.supplier_cin, c.supplier_phone, c.supplier_email,
     c.supplier_website, c.recipient_legal_name, c.recipient_trade_name, c.recipient_gstin,
     c.recipient_address_line1, c.recipient_address_line2, c.recipient_city, c.recipient_pincode,
     c.recipient_state_code, c.recipient_state_name, c.recipient_is_sez, c.recipient_source,
     c.place_of_supply_code, c.place_of_supply_name, c.reverse_charge)::text
   from pg_temp.note(:'refund1_id') c),
  (select row(i.supplier_legal_name, i.supplier_trade_name, i.supplier_address_line1,
     i.supplier_address_line2, i.supplier_city, i.supplier_pincode, i.supplier_state_code,
     i.supplier_state_name, i.supplier_gstin, i.supplier_cin, i.supplier_phone, i.supplier_email,
     i.supplier_website, i.recipient_legal_name, i.recipient_trade_name, i.recipient_gstin,
     i.recipient_address_line1, i.recipient_address_line2, i.recipient_city, i.recipient_pincode,
     i.recipient_state_code, i.recipient_state_name, i.recipient_is_sez, i.recipient_source,
     i.place_of_supply_code, i.place_of_supply_name, i.reverse_charge)::text
   from public.tax_invoices i where i.id = :'fee_invoice'),
  'the supplier, the recipient and the place of supply are the invoice''s'
);
select is((pg_temp.note(:'refund1_id')).layout_version, 3,
  'it is printed with the layout that has the company''s mark and watermark (SA-118, SA-119)');
select ok(
  (select number ~ '^CN/[0-9]{4}-[0-9]{2}/[0-9]{5}$' and char_length(number) = 16
     and financial_year = private.financial_year(issued_at, 'Asia/Kolkata')
     and issue_date = (issued_at at time zone 'Asia/Kolkata')::date
     and issued_at > (select i.issued_at from public.tax_invoices i where i.id = :'fee_invoice')
     and seq = (select k.last_seq from public.tax_document_counters k
                where k.kind = 'credit_note' and k.financial_year = c.financial_year)
   from pg_temp.note(:'refund1_id') as c),
  'its number is the latest of the year''s CN series, 16 characters, dated in India after the invoice'
);
select is(
  (select row(a.actor_type, a.actor_user_id, a.restaurant_id, a.entity_type, a.reason,
     a.after ->> 'amount_paise', a.after ->> 'mode', a.after ->> 'credit_note',
     a.after ->> 'credit_note_number')::text
   from public.audit_logs a
   where a.action = 'subscription.refund_recorded' and a.entity_id = :'refund1_id'),
  row('platform_admin', :'admin'::uuid, :'mp'::uuid, 'subscription_refund',
    'Onboarding not begun: part refund', '30000', 'upi', 'issued',
    (pg_temp.note(:'refund1_id')).number)::text,
  'the team''s audit row, with why'
);

-- The same request again: what it recorded, and nothing new.
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_record_refund(:'fee_pay', jsonb_build_object(
    'amount_paise', 30000, 'mode', 'upi', 'reason', 'Onboarding not begun: part refund',
    'client_request_id', :'req1')),
  :'refund1'::jsonb,
  'the same request again returns what it recorded'
);
select is(
  pg_temp.refusal(format($f$select public.platform_record_refund(%L, %L::jsonb)$f$, :'mp',
    jsonb_build_object('amount_paise', 100, 'mode', 'upi', 'reason', 'x', 'client_request_id', :'req1'))),
  'NOT_FOUND payment',
  'a payment that doesn''t exist'
);
select tests.clear_auth();
select is(
  (select array[count(r.id), count(c.id)] from public.subscription_refunds r
   left join public.tax_credit_notes c on c.refund_id = r.id where r.payment_id = :'fee_pay'),
  array[1, 1]::bigint[],
  'one refund, one credit note'
);

-- What is left: never more.
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 28883)', :'fee_pay')),
  'REFUND_EXCEEDS_PAYMENT 28882',
  'more than is left of the payment is refused, saying what is left'
);
select pg_temp.refund_by_hand(:'fee_pay', 28882) ->> 'refund_id' as refund2_id \gset
select is(
  pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 1)', :'fee_pay')),
  'REFUND_EXCEEDS_PAYMENT 0',
  'and nothing once it is all refunded'
);
select tests.clear_auth();
select is(
  pg_temp.parts(pg_temp.note(:'refund2_id')),
  '(24476,2203,2203,0,28882)',
  'the rest takes exactly what the first left of the invoice'
);
select is(
  (select row(sum(c.taxable_paise), sum(c.cgst_paise), sum(c.sgst_paise), sum(c.igst_paise),
     sum(c.total_paise))::text
   from public.tax_credit_notes c where c.invoice_id = :'fee_invoice'),
  (select row(taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise)::text
   from public.tax_invoices where id = :'fee_invoice'),
  'refunds of the whole payment credit exactly its invoice'
);
select is(
  (select max(seq) - min(seq) from public.tax_credit_notes where invoice_id = :'fee_invoice'), 1,
  'each credit note takes the next number'
);

-- What a refund recorded by hand says.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'mp', jsonb_build_object(
  'amount_paise', 58882, 'mode', 'upi',
  'received_on', ((now() at time zone 'Asia/Kolkata')::date - 2)::text
)) ->> 'payment_id' as check_pay \gset
select is(
  array[
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100, %L)', :'check_pay',
      jsonb_build_object('refunded_on', ((now() at time zone 'Asia/Kolkata')::date + 1)::text))),
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100, %L)', :'check_pay',
      jsonb_build_object('refunded_on', ((now() at time zone 'Asia/Kolkata')::date - 3)::text))),
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100, %L)', :'check_pay',
      jsonb_build_object('reason', '   '))),
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100, %L)', :'check_pay',
      jsonb_build_object('mode', 'card'))),
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 0)', :'check_pay')),
    pg_temp.refusal(format($f$select public.platform_record_refund(%L, %L::jsonb)$f$, :'check_pay',
      jsonb_build_object('amount_paise', 100, 'mode', 'upi', 'reason', 'x'))),
    pg_temp.refusal(format($f$select public.platform_record_refund(%L, %L::jsonb)$f$, :'check_pay',
      jsonb_build_object('amount_paise', 100, 'mode', 'upi', 'reason', 'x', 'client_request_id', :'req1'))),
    pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100, %L)', :'check_pay',
      jsonb_build_object('note', 'x')))
  ],
  array['INVALID_INPUT refunded_on', 'INVALID_INPUT refunded_on', 'REASON_REQUIRED',
    'INVALID_INPUT mode', 'INVALID_INPUT amount_paise', 'INVALID_INPUT client_request_id',
    'INVALID_INPUT client_request_id', 'INVALID_INPUT note'],
  'refused: tomorrow, a day before the money came in, no reason, an unknown mode, nothing, no '
    || 'request id, another payment''s request id, an unknown key'
);
select is(
  pg_temp.refund_by_hand(:'check_pay', 100, jsonb_build_object(
    'refunded_on', ((now() at time zone 'Asia/Kolkata')::date - 2)::text)) ->> 'credit_note',
  'issued',
  'the day the money came in is fine'
);
select tests.clear_auth();

-- ─── 3. Refunds in several parts, to exactly the invoice ────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'bank_transfer', 'billing_cycle', 'monthly',
  'period_start', '2026-12-04', 'period_end', '2027-01-03'
)) ->> 'payment_id' as parts_pay \gset
select pg_temp.refund_by_hand(:'parts_pay', 1) ->> 'credit_note' as part1 \gset
select pg_temp.refund_by_hand(:'parts_pay', 999) ->> 'credit_note' as part2 \gset
select pg_temp.refund_by_hand(:'parts_pay', 50000) ->> 'credit_note' as part3 \gset
select pg_temp.refund_by_hand(:'parts_pay', 55082) ->> 'credit_note' as part4 \gset
select tests.clear_auth();
select is(array[:'part1', :'part2', :'part3', :'part4'], array['issued', 'issued', 'issued', 'issued'],
  'four refunds, four credit notes');
select is(
  (select array_agg(pg_temp.parts(c) order by c.seq)
   from public.tax_credit_notes c where c.payment_id = :'parts_pay'),
  array['(1,0,0,0,1)', '(846,76,77,0,999)', '(42373,3814,3813,0,50000)', '(46680,4201,4201,0,55082)'],
  'each the split of all so far less the split of those before: every part at least nothing, each '
    || 'total its refund, CGST and SGST at most a paisa apart'
);
select is(
  (select row(sum(c.taxable_paise), sum(c.cgst_paise), sum(c.sgst_paise), sum(c.igst_paise),
     sum(c.total_paise))::text
   from public.tax_credit_notes c where c.payment_id = :'parts_pay'),
  (select row(i.taxable_paise, i.cgst_paise, i.sgst_paise, i.igst_paise, i.total_paise)::text
   from pg_temp.invoice(:'parts_pay') i),
  'together exactly the invoice: 899.00 + 80.91 + 80.91'
);

-- ─── 4. Razorpay's refund events, IGST ──────────────────────────────────────
select tests.as_service_role();
select is(public.razorpay_record_webhook('evt_sa697_1', pg_temp.fee_paid(:'mh', 'pay_Sa697mh')),
  'applied', 'a paid link from Maharashtra');
select is(
  public.razorpay_record_webhook('evt_sa697_2',
    pg_temp.refund('refund.processed', 'rfnd_Sa697mh1', 'pay_Sa697mh', 30000)),
  'applied',
  'its refund is applied'
);
select is(
  public.razorpay_record_webhook('evt_sa697_2',
    pg_temp.refund('refund.processed', 'rfnd_Sa697mh1', 'pay_Sa697mh', 30000)),
  'duplicate',
  'the same event again is a duplicate'
);
select is(
  public.razorpay_record_webhook('evt_sa697_2b',
    pg_temp.refund('refund.processed', 'rfnd_Sa697mh1', 'pay_Sa697mh', 30000)),
  'duplicate_refund',
  'the same refund in another event changes nothing'
);
select is(
  public.razorpay_record_webhook('evt_sa697_3',
    pg_temp.refund('refund.processed', 'rfnd_Sa697mh2', 'pay_Sa697mh', 28882)),
  'applied',
  'a second refund, of the rest'
);
select is(
  public.razorpay_record_webhook('evt_sa697_4',
    pg_temp.refund('refund.failed', 'rfnd_Sa697mh3', 'pay_Sa697mh', 100)),
  'ignored',
  'a refund that failed is ignored'
);
select tests.clear_auth();
select id as mh_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa697mh' \gset
select is(
  (select array_agg(row(r.razorpay_refund_id, r.source, r.restaurant_id, r.refunded_at is not null,
     pg_temp.parts(c), c.supply_type)::text order by r.razorpay_refund_id)
   from public.subscription_refunds r join public.tax_credit_notes c on c.refund_id = r.id
   where r.payment_id = :'mh_pay'),
  array[
    row('rfnd_Sa697mh1', 'razorpay', :'mh'::uuid, true, '(25424,0,0,4576,30000)', 'inter')::text,
    row('rfnd_Sa697mh2', 'razorpay', :'mh'::uuid, true, '(24476,0,0,4406,28882)', 'inter')::text
  ],
  'each refund once, with its IGST credit note; the failed one is no refund'
);
select is(
  (select row(sum(c.taxable_paise), sum(c.igst_paise), sum(c.total_paise))::text
   from public.tax_credit_notes c where c.payment_id = :'mh_pay'),
  (select row(i.taxable_paise, i.igst_paise, i.total_paise)::text from pg_temp.invoice(:'mh_pay') i),
  'together exactly the IGST invoice'
);
select is(
  (select array_agg(row(a.actor_type, a.actor_label, a.restaurant_id, a.entity_type,
     a.after ->> 'razorpay_refund_id')::text order by a.after ->> 'razorpay_refund_id')
   from public.audit_logs a
   where a.action in ('subscription.refund_received', 'subscription.refund_failed')
     and a.after ->> 'razorpay_payment_id' = 'pay_Sa697mh'),
  array[
    row('system', 'Razorpay', :'mh'::uuid, 'subscription_refund', 'rfnd_Sa697mh1')::text,
    row('system', 'Razorpay', :'mh'::uuid, 'subscription_refund', 'rfnd_Sa697mh2')::text,
    row('system', 'Razorpay', :'mh'::uuid, 'subscription_refund', 'rfnd_Sa697mh3')::text
  ],
  'Razorpay''s refunds and the failed one are in the audit log'
);
select is(
  (select after ->> 'amount_paise' from public.audit_logs where action = 'subscription.refund_failed'
     and after ->> 'razorpay_refund_id' = 'rfnd_Sa697mh3'),
  '100',
  'the failed one with its amount'
);
-- A payment made through Razorpay is refunded there, never by hand.
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.refusal(format('select pg_temp.refund_by_hand(%L, 100)', :'mh_pay')),
  'REFUND_IN_RAZORPAY',
  'a refund by hand of a Razorpay payment is refused'
);
select tests.clear_auth();
-- Events with odd parts fail, and are kept for the team.
select tests.as_service_role();
select is(
  array[
    public.razorpay_record_webhook('evt_sa697_bad1', jsonb_build_object('event', 'refund.processed',
      'payload', jsonb_build_object('refund', jsonb_build_object('entity', 'x')))),
    public.razorpay_record_webhook('evt_sa697_bad2',
      jsonb_set(pg_temp.refund('refund.processed', 'rfnd_Sa697bad2', 'pay_Sa697mh', 100),
        '{payload,refund,entity,currency}', '"USD"')),
    public.razorpay_record_webhook('evt_sa697_bad3',
      jsonb_set(pg_temp.refund('refund.processed', 'rfnd_Sa697bad3', 'pay_Sa697mh', 100),
        '{payload,refund,entity,id}', '"refund_1"')),
    public.razorpay_record_webhook('evt_sa697_bad4',
      pg_temp.refund('refund.processed', 'rfnd_Sa697bad4', 'pay_Sa697mh', 1))
  ],
  array['failed', 'failed', 'failed', 'failed'],
  'refused: no refund, another currency, an odd refund id, more than the payment'
);
select tests.clear_auth();
select is(
  (select array_agg(processing_error order by event_id) from public.webhook_events
   where event_id like 'evt_sa697_bad%'),
  array['INVALID_INPUT (payload.refund)', 'INVALID_INPUT (refund.currency)', 'INVALID_INPUT (refund.id)',
    'REFUND_EXCEEDS_PAYMENT (0)'],
  'each saying why'
);

-- ─── 5. A refund before its payment ─────────────────────────────────────────
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa697_5',
    pg_temp.refund('refund.processed', 'rfnd_Sa697early', 'pay_Sa697late', 58882)),
  'unmatched',
  'a refund whose payment isn''t recorded yet is kept, unmatched'
);
select tests.clear_auth();
select id as early_refund from public.subscription_refunds where razorpay_refund_id = 'rfnd_Sa697early' \gset
select is(
  (select row(payment_id, restaurant_id, amount_paise, source, razorpay_payment_id)::text
   from public.subscription_refunds where id = :'early_refund'),
  '(,,58882,razorpay,pay_Sa697late)',
  'with no payment or restaurant yet'
);
select is(
  (select count(*)::int from public.tax_document_pending where refund_id = :'early_refund')
    + (select count(*)::int from public.tax_credit_notes where refund_id = :'early_refund'),
  0,
  'and no credit note or pending row: it waits for its payment'
);
select is(
  (private.webhook_restaurant_ids(pg_temp.refund('refund.processed', 'rfnd_x', 'pay_Sa697late', 1)))[4],
  null,
  'no restaurant for its event yet'
);
select tests.as_service_role();
select is(public.razorpay_record_webhook('evt_sa697_6', pg_temp.fee_paid(:'mp', 'pay_Sa697late')),
  'applied', 'then the payment arrives');
select tests.clear_auth();
select id as late_pay from public.subscription_payments where razorpay_payment_id = 'pay_Sa697late' \gset
select is(
  (select row(r.payment_id, r.restaurant_id, c.invoice_id, pg_temp.parts(c))::text
   from public.subscription_refunds r join public.tax_credit_notes c on c.refund_id = r.id
   where r.id = :'early_refund'),
  row(:'late_pay'::uuid, :'mp'::uuid, (pg_temp.invoice(:'late_pay')).id, '(49900,4491,4491,0,58882)')::text,
  'the refund that waited is linked to it and credited against its invoice'
);
select ok(
  (select c.issued_at > i.issued_at from pg_temp.note(:'early_refund') c, pg_temp.invoice(:'late_pay') i),
  'after the invoice'
);
select is(
  (select row(a.restaurant_id, a.after ->> 'payment_id')::text from public.audit_logs a
   where a.action = 'subscription.refund_received' and a.entity_id = :'early_refund'),
  row(:'mp'::uuid, :'late_pay')::text,
  'and audited with its restaurant once linked'
);
select is(
  (private.webhook_restaurant_ids(pg_temp.refund('refund.processed', 'rfnd_x', 'pay_Sa697late', 1)))[4],
  :'mp',
  'its event''s restaurant is now found through the payment it refunds'
);
select is(
  (select provolatile from pg_proc where oid = 'private.webhook_restaurant_ids(jsonb)'::regprocedure),
  's',
  'which makes the lookup stable, not immutable'
);

-- The authentication charge's refund never matches: kept, harmless.
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa697_auth',
    pg_temp.refund('refund.processed', 'rfnd_Sa697auth', 'pay_Sa697auth', 500)),
  'unmatched',
  'the authentication charge''s refund is kept, unmatched'
);
select tests.clear_auth();
-- Health counts unmatched refunds over Rs 10 a day after they came, nothing smaller or newer.
select (private.tax_document_health() ->> 'unmatched_refunds')::int as unmatched_before \gset
insert into public.subscription_refunds (source, razorpay_refund_id, razorpay_payment_id, amount_paise,
  refunded_at, created_at)
values
  ('razorpay', 'rfnd_Sa697small', 'pay_Sa697small', 1000, now() - interval '3 days', now() - interval '3 days'),
  ('razorpay', 'rfnd_Sa697lost', 'pay_Sa697lost', 1001, now() - interval '2 days', now() - interval '2 days'),
  ('razorpay', 'rfnd_Sa697new', 'pay_Sa697new', 50000, now() - interval '1 hour', now() - interval '23 hours');
select is(
  (private.tax_document_health() ->> 'unmatched_refunds')::int - :unmatched_before, 1,
  'Health flags an unmatched refund over Rs 10 more than a day old, not Rs 10 or a newer one'
);
-- Refunds that waited never cost their payment: one that would come to more than it stays
-- unmatched, for the team, and the payment is recorded and invoiced all the same.
select tests.as_service_role();
select public.razorpay_record_webhook('evt_sa697_over1',
  pg_temp.refund('refund.processed', 'rfnd_Sa697over1', 'pay_Sa697over', 50000));
select public.razorpay_record_webhook('evt_sa697_over2',
  pg_temp.refund('refund.processed', 'rfnd_Sa697over2', 'pay_Sa697over', 50000));
select is(public.razorpay_record_webhook('evt_sa697_over3', pg_temp.fee_paid(:'mp', 'pay_Sa697over')),
  'applied', 'a payment whose waiting refunds come to more than it is recorded all the same');
select tests.clear_auth();
select is(
  (select array[
     count(*) filter (where r.payment_id is not null and c.total_paise = r.amount_paise),
     count(*) filter (where r.payment_id is null and c.id is null),
     (select count(*) from public.tax_invoices i join public.subscription_payments p on p.id = i.payment_id
      where p.razorpay_payment_id = 'pay_Sa697over')]
   from public.subscription_refunds r left join public.tax_credit_notes c on c.refund_id = r.id
   where r.razorpay_payment_id = 'pay_Sa697over'),
  array[1, 1, 1]::bigint[],
  'with its invoice; one refund linked and credited, the one too many left unmatched'
);

-- ─── 6. A refund while its invoice is pending ───────────────────────────────
-- The invoice is refused (a check added for the test), then issued: the credit note waits for it.
alter table public.tax_invoices add constraint sa697_refused check (false) not valid;
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'mp', '{"amount_paise": 58882, "mode": "cash"}') ->> 'payment_id'
  as wait_pay \gset
select pg_temp.refund_by_hand(:'wait_pay', 8882) as wait_result \gset
select tests.clear_auth();
alter table public.tax_invoices drop constraint sa697_refused;
select (:'wait_result'::jsonb) ->> 'refund_id' as wait_refund \gset
select is(
  (select array_agg(row(kind, error, hold, resolved_at)::text order by kind desc)
   from public.tax_document_pending where payment_id = :'wait_pay'),
  array['(invoice,"SQLSTATE 23514 (sa697_refused)",,)', '(credit_note,INVOICE_PENDING,,)'],
  'the invoice is pending, and so is the refund''s credit note, waiting for it'
);
select is(
  (:'wait_result'::jsonb) ->> 'credit_note', 'pending',
  'the refund is recorded all the same'
);
select ok((private.tax_document_health() ->> 'credit_notes_pending')::int >= 1,
  'Health counts the credit note waiting');
select private.issue_tax_invoice(:'wait_pay') as wait_invoice \gset
select is(
  (select row(c.invoice_id, c.total_paise, d.resolved_at is not null, d.credit_note_id = c.id)::text
   from pg_temp.note(:'wait_refund') c
   join public.tax_document_pending d on d.refund_id = c.refund_id),
  row(:'wait_invoice'::uuid, 8882, true, true)::text,
  'issuing the invoice issues the credit note that waited, and resolves its pending row'
);
-- A credit note refused after its number was taken (a check added for the test): the refund
-- stays, a pending row says why, and the series doesn't move; tried again, it is issued.
select private.financial_year(clock_timestamp(), 'Asia/Kolkata') as cn_fy \gset
select coalesce((select last_seq from public.tax_document_counters
  where kind = 'credit_note' and financial_year = :'cn_fy'), 0) as cn_seq_before \gset
alter table public.tax_credit_notes add constraint sa697_cn_refused check (false) not valid;
select tests.authenticate_as_platform_admin(:'admin');
select pg_temp.refund_by_hand(:'wait_pay', 1000) as cn_fail \gset
select tests.clear_auth();
alter table public.tax_credit_notes drop constraint sa697_cn_refused;
select (:'cn_fail'::jsonb) ->> 'refund_id' as cn_fail_refund \gset
select is(
  (select row((:'cn_fail'::jsonb) ->> 'credit_note', d.error, d.hold, d.resolved_at,
     coalesce((select last_seq from public.tax_document_counters
       where kind = 'credit_note' and financial_year = :'cn_fy'), 0),
     (select count(*) from public.subscription_refunds where id = :'cn_fail_refund'))::text
   from public.tax_document_pending d where d.refund_id = :'cn_fail_refund'),
  row('pending', 'SQLSTATE 23514 (sa697_cn_refused)', null::text, null::timestamptz,
    :cn_seq_before, 1)::text,
  'a credit note that can''t be issued: the refund stays, a pending row says why, no number is used'
);
select is(
  private.try_issue_credit_note(:'cn_fail_refund'), 'issued', 'tried again, it is issued'
);
select is(
  (select row(c.total_paise, d.resolved_at is not null, d.credit_note_id = c.id)::text
   from pg_temp.note(:'cn_fail_refund') c join public.tax_document_pending d on d.refund_id = c.refund_id),
  row(1000, true, true)::text,
  'and its pending row resolved'
);

-- ─── 7. A payment from before tax invoices ──────────────────────────────────
select set_config('tableorder.before_tax_invoices', 'on', true);
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'mp', 'manual', 58882, 'cash', 'setup_fee')
returning id as old_pay \gset
select set_config('tableorder.before_tax_invoices', '', true);
select tests.authenticate_as_platform_admin(:'admin');
select pg_temp.refund_by_hand(:'old_pay', 58882) as old_result \gset
select tests.clear_auth();
select (:'old_result'::jsonb) ->> 'refund_id' as old_refund \gset
select is(
  (:'old_result'::jsonb) - 'refund_id',
  '{"hold": "no_tax_invoice", "credit_note": "held", "credit_note_id": null, "credit_note_number": null}'::jsonb,
  'a refund of a payment with no MM invoice is recorded, with no credit note'
);
select is(
  (select row(error, hold, attempts, resolved_at)::text from public.tax_document_pending
   where refund_id = :'old_refund'),
  '(NO_TAX_INVOICE,no_tax_invoice,1,)',
  'held for the team and the CA'
);
select private.issue_waiting_credit_notes(:'old_pay');
select is(
  (select attempts from public.tax_document_pending where refund_id = :'old_refund'), 1,
  'and never tried again'
);
select ok((private.tax_document_health() ->> 'refunds_held')::int >= 1, 'Health counts it');
-- The same for Razorpay's refund of a payment from before the release: no document, ever.
select set_config('tableorder.before_tax_invoices', 'on', true);
insert into public.subscription_payments (restaurant_id, source, amount_paise, razorpay_payment_id, purpose)
values (:'mp', 'razorpay', 58882, 'pay_Sa697pre', 'setup_fee')
returning id as pre_pay \gset
select set_config('tableorder.before_tax_invoices', '', true);
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa697_pre',
    pg_temp.refund('refund.processed', 'rfnd_Sa697pre', 'pay_Sa697pre', 58882)),
  'applied',
  'Razorpay''s refund of a payment from before tax invoices is applied'
);
select tests.clear_auth();
select is(
  (select row(r.payment_id, c.id, d.hold)::text
   from public.subscription_refunds r
   left join public.tax_credit_notes c on c.refund_id = r.id
   left join public.tax_document_pending d on d.refund_id = r.id and d.resolved_at is null
   where r.razorpay_refund_id = 'rfnd_Sa697pre'),
  row(:'pre_pay'::uuid, null::uuid, 'no_tax_invoice')::text,
  'and held, with no credit note'
);

-- ─── 8. Correct and reissue ─────────────────────────────────────────────────
select tests.create_restaurant('sa697-fix') as fix \gset
select tests.add_member(:'fix', 'owner', 'sa697fixowner') as fix_owner \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'fix', 'Sa697 Fix Foods', '4 Palasia', 'Indore', '23', '452001');
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'fix', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2026-12-04', 'period_end', '2027-01-03'
)) ->> 'payment_id' as fix_pay \gset
select tests.clear_auth();
select (pg_temp.invoice(:'fix_pay')).id as fix_invoice \gset
-- The restaurant's GSTIN was missing: it is registered in Maharashtra.
update public.restaurant_billing_details
set legal_name = 'Sa697 Fix Foods LLP', gstin = :'gstin_mh', address_line1 = '9 FC Road', city = 'Pune',
    state_code = '27', pincode = '411004'
where restaurant_id = :'fix';

select gen_random_uuid() as req_fix \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_reissue_tax_invoice(:'fix_invoice', jsonb_build_object(
  'client_request_id', :'req_fix', 'reason', 'The GSTIN was missing'
)) as reissued \gset
select tests.clear_auth();
select (:'reissued'::jsonb) ->> 'credit_note_id' as fix_note \gset
select (:'reissued'::jsonb) ->> 'invoice_id' as fix_new \gset
select is(
  (select row(c.reason, c.invoice_id, c.refund_id, pg_temp.parts(c), c.supply_type, c.recipient_gstin,
     c.client_request_id, c.created_by)::text
   from public.tax_credit_notes c where c.id = :'fix_note'),
  row('reissue', :'fix_invoice'::uuid, null::uuid, '(89900,8091,8091,0,106082)', 'intra', null::text,
    :'req_fix'::uuid, :'admin'::uuid)::text,
  'a credit note for all of the invoice, as it was issued'
);
select is(
  (select row(i.replaces_invoice_id, i.payment_id, i.recipient_legal_name, i.recipient_gstin,
     i.place_of_supply_code, i.supply_type, i.taxable_paise, i.igst_paise, i.total_paise,
     i.recipient_source, i.created_by)::text
   from public.tax_invoices i where i.id = :'fix_new'),
  row(:'fix_invoice'::uuid, :'fix_pay'::uuid, 'Sa697 Fix Foods LLP', :'gstin_mh', '27', 'inter',
    89900, 16182, 106082, 'billing_details', :'admin'::uuid)::text,
  'and a new invoice for the same payment, from the billing details of now, naming the one it replaces'
);
select is(
  :'reissued'::jsonb,
  jsonb_build_object('credit_note_id', :'fix_note', 'credit_note_number',
    (select number from public.tax_credit_notes where id = :'fix_note'),
    'invoice_id', :'fix_new', 'invoice_number', (select number from public.tax_invoices where id = :'fix_new')),
  'both are returned'
);
select ok(
  (select c.issued_at < i.issued_at from public.tax_credit_notes c, public.tax_invoices i
   where c.id = :'fix_note' and i.id = :'fix_new'),
  'the credit note first, then the new invoice'
);
select is(
  (select row(a.actor_user_id, a.restaurant_id, a.entity_type, a.entity_id, a.reason,
     a.after ->> 'credit_note_number', a.after ->> 'new_invoice_number')::text
   from public.audit_logs a where a.action = 'tax_invoice.reissued' and a.entity_id = :'fix_invoice'),
  row(:'admin'::uuid, :'fix'::uuid, 'tax_invoice', :'fix_invoice'::uuid, 'The GSTIN was missing',
    (select number from public.tax_credit_notes where id = :'fix_note'),
    (select number from public.tax_invoices where id = :'fix_new'))::text,
  'audited, with why'
);
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_reissue_tax_invoice(:'fix_invoice', jsonb_build_object(
    'client_request_id', :'req_fix', 'reason', 'The GSTIN was missing')),
  :'reissued'::jsonb,
  'the same request again returns what it issued'
);
select is(
  (select count(*)::int from public.tax_invoices where payment_id = :'fix_pay'), 2,
  'and issues nothing new'
);
select is(
  array[
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fix_invoice',
      jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Again'))),
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fee_invoice',
      jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Wrong name'))),
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fix_new',
      jsonb_build_object('client_request_id', :'req_fix', 'reason', 'Again'))),
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fix_new',
      jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', ' '))),
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fix_new',
      jsonb_build_object('reason', 'Again'))),
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$,
      gen_random_uuid(), jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Again')))
  ],
  array['INVOICE_REPLACED', 'INVOICE_ALREADY_CREDITED', 'INVALID_INPUT client_request_id',
    'REASON_REQUIRED', 'INVALID_INPUT client_request_id', 'NOT_FOUND invoice'],
  'refused: an invoice already replaced, one with a credit note, another invoice''s request, no '
    || 'reason, no request id, no invoice'
);
select tests.clear_auth();

-- Without billing details there is nothing to correct it from.
select tests.create_restaurant('sa697-bare') as bare \gset
insert into public.subscription_payments (restaurant_id, source, amount_paise, manual_mode, purpose)
values (:'bare', 'manual', 58882, 'cash', 'setup_fee')
returning id as bare_pay \gset
select private.financial_year(clock_timestamp(), 'Asia/Kolkata') as fy \gset
select coalesce((select last_seq from public.tax_document_counters
  where kind = 'credit_note' and financial_year = :'fy'), 0) as cn_before \gset
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$,
    (pg_temp.invoice(:'bare_pay')).id,
    jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Name'))),
  'BILLING_DETAILS_REQUIRED',
  'no reissue without billing details'
);
select tests.clear_auth();
-- All or nothing: the new invoice refused after the credit note took its number takes it back.
alter table public.tax_invoices add constraint sa697_refused check (false) not valid;
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok(
  format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$, :'fix_new',
    jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Again')),
  '23514', 'new row for relation "tax_invoices" violates check constraint "sa697_refused"',
  'a new invoice that can''t be issued fails the reissue'
);
select tests.clear_auth();
alter table public.tax_invoices drop constraint sa697_refused;
select is(
  (select row(
     coalesce((select last_seq from public.tax_document_counters
       where kind = 'credit_note' and financial_year = :'fy'), 0),
     (select count(*) from public.tax_credit_notes where invoice_id in (:'fix_new', (pg_temp.invoice(:'bare_pay')).id)))::text),
  row(:cn_before, 0)::text,
  'with no credit note issued and no number used'
);
-- A refund after the reissue is credited against the new invoice.
select tests.authenticate_as_platform_admin(:'admin');
select pg_temp.refund_by_hand(:'fix_pay', 6082) ->> 'refund_id' as fix_refund \gset
select tests.clear_auth();
select is(
  (select row(c.invoice_id, pg_temp.parts(c), c.supply_type, c.recipient_gstin)::text
   from pg_temp.note(:'fix_refund') c),
  row(:'fix_new'::uuid, '(5154,0,0,928,6082)', 'inter', :'gstin_mh')::text,
  'a refund after the reissue is credited against the new invoice'
);

-- ─── 9. An invoice issued in error ──────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-01-04', 'period_end', '2027-02-03'
)) ->> 'payment_id' as err_pay \gset
select pg_temp.refund_by_hand(:'err_pay', 6082) ->> 'refund_id' as err_refund \gset
select (pg_temp.invoice(:'err_pay')).id as err_invoice \gset
select gen_random_uuid() as req_err \gset
select public.platform_credit_tax_invoice_in_error(:'err_invoice', jsonb_build_object(
  'client_request_id', :'req_err', 'reason', 'Recorded for the wrong restaurant'
)) as in_error \gset
select tests.clear_auth();
select (:'in_error'::jsonb) ->> 'credit_note_id' as err_note \gset
select is(
  (select row(c.reason, c.invoice_id, pg_temp.parts(c), c.client_request_id)::text
   from public.tax_credit_notes c where c.id = :'err_note'),
  row('invoice_error', :'err_invoice'::uuid, '(84746,7627,7627,0,100000)', :'req_err'::uuid)::text,
  'a credit note for all its refund didn''t credit'
);
select is(
  (select row(sum(c.taxable_paise), sum(c.cgst_paise), sum(c.sgst_paise), sum(c.total_paise))::text
   from public.tax_credit_notes c where c.invoice_id = :'err_invoice'),
  '(89900,8091,8091,106082)',
  'with the refund''s, exactly the invoice'
);
select is(
  (select row(a.entity_type, a.reason, a.after ->> 'credit_note_number')::text
   from public.audit_logs a where a.action = 'tax_invoice.credited_in_error' and a.entity_id = :'err_invoice'),
  row('tax_invoice', 'Recorded for the wrong restaurant',
    (select number from public.tax_credit_notes where id = :'err_note'))::text,
  'audited, with why'
);
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_credit_tax_invoice_in_error(:'err_invoice', jsonb_build_object(
    'client_request_id', :'req_err', 'reason', 'Recorded for the wrong restaurant')),
  :'in_error'::jsonb,
  'the same request again returns what it issued'
);
select is(
  array[
    pg_temp.refusal(format($f$select public.platform_credit_tax_invoice_in_error(%L, %L::jsonb)$f$,
      :'err_invoice', jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Again'))),
    pg_temp.refusal(format($f$select public.platform_credit_tax_invoice_in_error(%L, %L::jsonb)$f$,
      :'fix_invoice', jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Again'))),
    pg_temp.refusal(format($f$select public.platform_credit_tax_invoice_in_error(%L, %L::jsonb)$f$,
      :'fix_new', jsonb_build_object('client_request_id', :'req_fix', 'reason', 'Again')))
  ],
  array['INVOICE_FULLY_CREDITED', 'INVOICE_REPLACED', 'INVALID_INPUT client_request_id'],
  'refused: nothing left to credit, an invoice replaced, a request of another kind'
);
select pg_temp.refund_by_hand(:'err_pay', 1000) as err_late \gset
select tests.clear_auth();
select is(
  ((:'err_late'::jsonb) ->> 'credit_note') || ' ' || ((:'err_late'::jsonb) ->> 'hold'),
  'held fully_credited',
  'a refund of an invoice credited in full is recorded, and held'
);

-- ─── 10. The 30 November time limit ─────────────────────────────────────────
select is(
  array[private.credit_note_last_day('2026-27'), private.credit_note_last_day('2025-26')],
  array['2027-11-30', '2026-11-30']::date[],
  'credit notes against an invoice of 2026-27 until 30 November 2027'
);
-- A refund whose credit note wasn't tried yet (the trigger off, as only the table's owner can),
-- tried at a given instant.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-02-04', 'period_end', '2027-03-03'
)) ->> 'payment_id' as limit_pay \gset
select tests.clear_auth();
alter table public.subscription_refunds disable trigger issue_credit_note;
insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at, manual_mode, reason,
  client_request_id, recorded_by)
values ('manual', :'limit_pay', 10000, now(), 'upi', 'Late refund', gen_random_uuid(), :'admin')
returning id as limit_refund \gset
alter table public.subscription_refunds enable trigger issue_credit_note;
select private.credit_note_last_day((pg_temp.invoice(:'limit_pay')).financial_year) as last_day \gset
select is(
  private.try_issue_credit_note(:'limit_refund', (:'last_day'::date + 1)::timestamp at time zone 'Asia/Kolkata'),
  'held',
  'from 1 December after the invoice''s year (India), no credit note'
);
select is(
  (select row(error, hold, resolved_at)::text from public.tax_document_pending where refund_id = :'limit_refund'),
  row('CREDIT_NOTE_TIME_LIMIT (' || :'last_day' || ')', 'time_limit', null::timestamptz)::text,
  'but a row held for the CA, naming the last day'
);
select ok((private.tax_document_health() ->> 'refunds_withheld')::int >= 1, 'Health counts it');
select private.issue_credit_note(:'limit_refund',
  (:'last_day'::date + interval '23 hours 59 minutes 59 seconds') at time zone 'Asia/Kolkata') as limit_note \gset
select is(
  (select row(c.issue_date, d.resolved_at is not null, d.credit_note_id = c.id)::text
   from public.tax_credit_notes c join public.tax_document_pending d on d.refund_id = c.refund_id
   where c.id = :'limit_note'),
  row(:'last_day'::date, true, true)::text,
  'the last second of 30 November still takes one, and resolves the held row'
);
-- An invoice of 2024-25 (a copy, as the payment's corrected invoice): its year has ended, so it
-- isn't reissued, and its time ran out on 30 November 2025, so by the clock now nothing more is
-- credited against it.
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_manual_payment(:'mp', jsonb_build_object(
  'amount_paise', 106082, 'mode', 'upi', 'billing_cycle', 'monthly',
  'period_start', '2027-03-04', 'period_end', '2027-04-03'
)) ->> 'payment_id' as old_fy_pay \gset
select tests.clear_auth();
insert into public.tax_invoices
select (jsonb_populate_record(i, jsonb_build_object(
  'id', gen_random_uuid(), 'financial_year', '2024-25', 'seq', 99990, 'number', 'MM/2024-25/99990',
  'issued_at', '2024-06-01 10:00+05:30', 'issue_date', '2024-06-01', 'replaces_invoice_id', i.id))).*
from public.tax_invoices i where i.payment_id = :'old_fy_pay'
returning id as old_fy_invoice \gset
select tests.authenticate_as_platform_admin(:'admin');
select is(
  array[
    pg_temp.refusal(format($f$select public.platform_reissue_tax_invoice(%L, %L::jsonb)$f$,
      :'old_fy_invoice', jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Late'))),
    pg_temp.refusal(format($f$select public.platform_credit_tax_invoice_in_error(%L, %L::jsonb)$f$,
      :'old_fy_invoice', jsonb_build_object('client_request_id', gen_random_uuid(), 'reason', 'Late'))),
    pg_temp.refund_by_hand(:'old_fy_pay', 10000) ->> 'hold'
  ],
  array['REISSUE_YEAR_CLOSED 2024-25', 'CREDIT_NOTE_TIME_LIMIT 2025-11-30', 'time_limit'],
  'past its year and the time limit: no reissue, no credit for an error, and a refund is '
    || 'recorded but held'
);
select tests.clear_auth();
select throws_ok(
  format($f$insert into public.tax_credit_notes
    select (jsonb_populate_record(c, jsonb_build_object('id', gen_random_uuid(), 'seq', 99990,
      'number', 'CN/' || c.financial_year || '/99990', 'refund_id', null, 'reason', 'invoice_error',
      'client_request_id', gen_random_uuid(), 'invoice_financial_year', '2024-25',
      'invoice_number', 'MM/2024-25/99990'))).*
    from public.tax_credit_notes c where c.id = %L$f$, :'err_note'),
  '23514', 'new row for relation "tax_credit_notes" violates check constraint "tax_credit_notes_dates"',
  'the table itself refuses a credit note past the time limit'
);

-- ─── 11. Nothing changes a refund or a credit note ──────────────────────────
select throws_ok(
  format('update public.tax_credit_notes set total_paise = 1 where id = %L', :'err_note'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'a credit note is never changed'
);
select throws_ok(
  format('delete from public.tax_credit_notes where id = %L', :'err_note'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor deleted'
);
select throws_ok(
  'truncate public.tax_credit_notes, public.tax_document_pending, public.tax_document_files, '
    || 'public.tax_document_emails',
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor truncated'
);
select throws_ok(
  format('update public.subscription_refunds set amount_paise = 1 where id = %L', :'refund1_id'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'a refund is never changed'
);
select throws_ok(
  format('update public.subscription_refunds set payment_id = %L where id = %L', :'mh_pay', :'early_refund'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor linked to another payment once linked'
);
select throws_ok(
  format('delete from public.subscription_refunds where id = %L', :'refund1_id'),
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor deleted'
);
select throws_ok(
  'truncate public.subscription_refunds, public.tax_credit_notes, public.tax_document_pending, '
    || 'public.tax_document_files, public.tax_document_emails',
  'P0001', 'TAX_DOCUMENT_IMMUTABLE', 'nor truncated'
);
select id as lost_refund from public.subscription_refunds where razorpay_refund_id = 'rfnd_Sa697lost' \gset
select throws_ok(
  format('update public.subscription_refunds set payment_id = %L where id = %L', :'mh_pay', :'lost_refund'),
  'P0001', 'INVALID_INPUT', 'a Razorpay refund is linked only to the payment Razorpay names'
);
select throws_ok(
  format($f$insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at,
    manual_mode, reason, client_request_id) values ('manual', %L, 100, now(), 'upi', 'x', gen_random_uuid())$f$,
    :'mh_pay'),
  'P0001', 'INVALID_INPUT', 'and one made by hand only to a payment recorded by hand'
);
select throws_ok(
  format($f$insert into public.subscription_refunds (source, payment_id, amount_paise, refunded_at,
    manual_mode, reason, client_request_id) values ('manual', %L, 100, now(), 'upi', 'x', gen_random_uuid())$f$,
    :'fee_pay'),
  'P0001', 'REFUND_EXCEEDS_PAYMENT', 'whoever writes one, a payment''s refunds never come to more than it'
);
select throws_ok(
  format('delete from public.subscription_payments where id = %L', :'fee_pay'),
  '23503', null, 'a refunded payment stays'
);
select tests.as_service_role();
select throws_ok(
  format('update public.subscription_refunds set reason = %L where id = %L', 'x', :'refund1_id'),
  '42501', null, 'the server reads refunds and never writes them'
);
select throws_ok(
  format('delete from public.tax_credit_notes where id = %L', :'err_note'),
  '42501', null, 'nor credit notes'
);
select tests.clear_auth();

-- ─── 12. A closed account's refunds ─────────────────────────────────────────
-- Money can be given back after an account is closed; once its personal data is removed, its
-- refund events keep no payer, found through the payment they refund (the plan's issue 18).
select tests.create_restaurant('sa697-gone') as gone \gset
insert into public.restaurant_billing_details (
  restaurant_id, legal_name, address_line1, city, state_code, pincode
) values (:'gone', 'Sa697 Gone Foods', '2 Rajwada', 'Indore', '23', '452002');
select tests.as_service_role();
select public.razorpay_record_webhook('evt_sa697_g1', pg_temp.fee_paid(:'gone', 'pay_Sa697gone'));
select tests.clear_auth();
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_setup_fee(:'gone', '{"amount_paise": 58882, "mode": "cash"}') ->> 'payment_id'
  as gone_cash \gset
select public.platform_close_restaurant(:'gone', 'sa697-gone', 'Closing for the test');
select is(
  pg_temp.refund_by_hand(:'gone_cash', 8882) ->> 'credit_note', 'issued',
  'a closed account''s refund by hand is recorded and credited'
);
select tests.clear_auth();
select tests.as_service_role();
select is(
  public.razorpay_record_webhook('evt_sa697_g2',
    pg_temp.refund('refund.processed', 'rfnd_Sa697gone1', 'pay_Sa697gone', 10000)),
  'applied',
  'and so is Razorpay''s'
);
select tests.clear_auth();
select is(
  (select count(*)::int from public.tax_credit_notes c join public.subscription_refunds r on r.id = c.refund_id
   where r.razorpay_refund_id = 'rfnd_Sa697gone1'), 1,
  'with its credit note'
);
update public.restaurant_closures set removal_due_at = now() - interval '1 minute' where restaurant_id = :'gone';
select tests.as_service_role();
select public.closed_restaurant_remove_personal_data(:'gone');
select is(
  public.razorpay_record_webhook('evt_sa697_g3',
    pg_temp.refund('refund.processed', 'rfnd_Sa697gone2', 'pay_Sa697gone', 10000)),
  'applied',
  'a refund after the removal is applied too'
);
select tests.clear_auth();
select is(
  (select array_agg(payload #> '{payload,payment,entity}' ?| array['email', 'contact'] order by event_id)
   from public.webhook_events where event_id in ('evt_sa697_g2', 'evt_sa697_g3')),
  array[false, false],
  'its refund events keep no payer, before the removal or after it'
);
select is(
  (select count(*)::int from public.subscription_refunds where restaurant_id = :'gone'), 3,
  'and its refunds stay'
);

-- ─── 13. Who reads them ─────────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select is(
  (select array[array_agg(distinct r.restaurant_id), (select array_agg(distinct c.restaurant_id)
     from public.tax_credit_notes c)] from public.subscription_refunds r),
  array[array[:'mp'::uuid], array[:'mp'::uuid]],
  'an owner reads their restaurant''s refunds and credit notes only'
);
select ok(
  (select count(*) > 0 from public.audit_logs where restaurant_id = :'mp'
     and entity_type in ('subscription_refund', 'tax_invoice')),
  'and their audit rows'
);
select tests.authenticate_as(:'mh_owner');
select is(
  (select count(*)::int from public.subscription_refunds where restaurant_id = :'mp')
    + (select count(*)::int from public.tax_credit_notes where restaurant_id = :'mp'),
  0,
  'not another restaurant''s'
);
select tests.authenticate_as(:'manager');
select is(
  array[(select count(*)::int from public.subscription_refunds),
    (select count(*)::int from public.tax_credit_notes),
    (select count(*)::int from public.audit_logs where restaurant_id = :'mp'
       and entity_type in ('subscription_refund', 'tax_invoice'))],
  array[0, 0, 0],
  'a manager reads none of them, nor their audit rows'
);
select tests.authenticate_as_platform_admin(:'sales');
select is(
  (select count(*)::int from public.subscription_refunds) + (select count(*)::int from public.tax_credit_notes),
  0, 'Sales reads none'
);
select tests.authenticate_as_platform_admin(:'support');
select is(
  (select count(*)::int from public.subscription_refunds) + (select count(*)::int from public.tax_credit_notes),
  0, 'nor does Support'
);
select tests.authenticate_as_platform_admin(:'admin');
select ok(
  (select count(*) >= 4 from public.subscription_refunds where payment_id is null)
    and (select count(*) > 0 from public.tax_credit_notes where restaurant_id = :'mh'),
  'the team with money.view reads them all, unmatched refunds too'
);
select tests.as_anon();
select throws_ok('select * from public.subscription_refunds', '42501', null, 'anon reads no refunds');
select throws_ok('select * from public.tax_credit_notes', '42501', null, 'nor credit notes');
select tests.clear_auth();

-- ─── 14. Health ─────────────────────────────────────────────────────────────
select is(
  (select array_agg(k order by k) from jsonb_object_keys(private.tax_document_health()) as k),
  array['credit_notes_pending', 'emails_failing', 'needs_review', 'oldest_email_failing_at',
    'oldest_needs_review_at', 'oldest_pdf_waiting_at', 'oldest_pending_at', 'oldest_to_sign_at',
    'pdfs_waiting', 'pending', 'razorpay_paid_count_gaps', 'razorpay_unrecorded',
    'razorpay_unrecorded_refunds', 'refunds_held', 'refunds_held_recent', 'refunds_unissued',
    'refunds_withheld', 'remote_to_sign', 'series', 'signing_overdue', 'to_sign', 'unissued',
    'unmatched_refunds'],
  'Health says how invoices, credit notes and refunds stand, which wait for a PDF or to be signed, '
    || 'whose emails need the team, which invoices to review, and Razorpay payments and refunds '
    || 'not recorded'
);
select (private.tax_document_health() ->> 'refunds_unissued')::int as unissued_before \gset
alter table public.subscription_refunds disable trigger issue_credit_note;
select tests.authenticate_as_platform_admin(:'admin');
select pg_temp.refund_by_hand(:'limit_pay', 100);
select tests.clear_auth();
alter table public.subscription_refunds enable trigger issue_credit_note;
select is(
  (private.tax_document_health() ->> 'refunds_unissued')::int - :unissued_before, 1,
  'a matched refund with neither a credit note nor a pending row is counted'
);
select ok(
  (select bool_and(s ->> 'kind' in ('invoice', 'credit_note'))
     and bool_or(s ->> 'kind' = 'credit_note')
   from jsonb_array_elements(private.tax_document_health() -> 'series') as s),
  'and the year''s CN series with the MM one'
);

-- ─── The functions stay inside the database ─────────────────────────────────
select ok(
  not has_function_privilege('authenticated', 'private.issue_credit_note(uuid, timestamptz)', 'execute')
  and not has_function_privilege('service_role', 'private.issue_credit_note(uuid, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.try_issue_credit_note(uuid, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.apply_razorpay_refund(jsonb, jsonb, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.credit_note_last_day(text)', 'execute'),
  'issuing credit notes and applying refunds are the database''s own'
);
select ok(
  has_function_privilege('authenticated', 'public.platform_record_refund(uuid, jsonb)', 'execute')
  and has_function_privilege('authenticated', 'public.platform_reissue_tax_invoice(uuid, jsonb)', 'execute')
  and has_function_privilege('authenticated', 'public.platform_credit_tax_invoice_in_error(uuid, jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.platform_record_refund(uuid, jsonb)', 'execute'),
  'the team''s three, for signed-in users, which check money.record'
);

select * from finish();
rollback;
