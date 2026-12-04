-- Razorpay payments the webhook missed (docs/DECISIONS.md SA-111; the plan's commit 10 and issue
-- 15): Record from Razorpay through the webhook's own path, with no MM invoice for money taken
-- before tax invoices began; the check from stored events (paid_count against the payments
-- recorded, an hour on, never a false alarm for payments recorded before this release); the daily
-- check's three functions and its flags, resolved when the payment is recorded; who reads them.
-- Restaurants here are named sa689-*; the shared local database may hold other tests' events and
-- links, so results are narrowed to this file's ids.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_platform_admin('sa689-admin@example.test') as admin \gset
select tests.create_platform_admin('sa689-finance@example.test') as finance \gset
select tests.create_platform_admin('sa689-sales@example.test') as sales \gset
select tests.create_platform_admin('sa689-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';

-- An autopay restaurant whose mandate is set up, with billing details in Madhya Pradesh.
select tests.create_restaurant('sa689-auto') as auto \gset
select tests.add_member(:'auto', 'owner', 'sa689owner') as owner \gset
select tests.add_member(:'auto', 'manager', 'sa689mgr') as manager \gset
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city,
  state_code, pincode)
values (:'auto', 'Sa689 Foods', '1 MG Road', 'Indore', '23', '452001');
update public.restaurant_subscriptions
set razorpay_subscription_id = 'sub_Sa689auto', razorpay_status = 'authenticated',
  razorpay_event_at = now() - interval '10 days'
where restaurant_id = :'auto';
-- A restaurant paying by payment links.
select tests.create_restaurant('sa689-link') as link \gset
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city,
  state_code, pincode)
values (:'link', 'Sa689 Links', '2 MG Road', 'Indore', '23', '452001');
-- A restaurant whose second charge the webhook missed.
select tests.create_restaurant('sa689-gap') as gap \gset
update public.restaurant_subscriptions
set razorpay_subscription_id = 'sub_Sa689gap', razorpay_status = 'active'
where restaurant_id = :'gap';

-- Tax invoices began 30 days ago here.
update public.platform_settings set tax_invoices_from = now() - interval '30 days' where id = 1;
select date_trunc('second', now()) as t0 \gset

-- The events Record from Razorpay builds (src/features/platform/razorpay-recovery.ts): the
-- subscription as Razorpay gives it, with the paid cycle's start and end from its invoice, and the
-- payment without the payer's details; dated at the payment's own time.
create function pg_temp.charged(p_sub text, p_payment text, p_amount bigint, p_paid timestamptz,
  p_restaurant uuid, p_paid_count integer default 1, p_status text default 'captured')
returns jsonb language sql as $$
  select jsonb_build_object(
    'entity', 'event', 'event', 'subscription.charged',
    'contains', jsonb_build_array('subscription', 'payment'),
    'created_at', floor(extract(epoch from p_paid))::bigint,
    'payload', jsonb_build_object(
      'subscription', jsonb_build_object('entity', jsonb_build_object(
        'id', p_sub, 'entity', 'subscription', 'plan_id', 'plan_Sa689', 'customer_id', 'cust_Sa689',
        'status', 'active', 'paid_count', p_paid_count,
        'current_start', floor(extract(epoch from p_paid))::bigint,
        'current_end', floor(extract(epoch from p_paid + interval '1 month'))::bigint,
        'notes', case when p_restaurant is null then '{}'::jsonb
          else jsonb_build_object('restaurant_id', p_restaurant, 'plan_code', 'growth',
            'billing_cycle', 'monthly') end)),
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', p_payment, 'entity', 'payment', 'amount', p_amount, 'currency', 'INR',
        'status', p_status, 'captured', p_status in ('captured', 'refunded'),
        'order_id', 'order_' || substr(p_payment, 5), 'invoice_id', 'inv_' || substr(p_payment, 5),
        'method', 'card', 'created_at', floor(extract(epoch from p_paid))::bigint))));
$$;
create function pg_temp.link_paid(p_link text, p_notes jsonb, p_payment text, p_amount bigint,
  p_paid timestamptz)
returns jsonb language sql as $$
  select jsonb_build_object(
    'entity', 'event', 'event', 'payment_link.paid',
    'contains', jsonb_build_array('payment_link', 'payment'),
    'created_at', floor(extract(epoch from p_paid))::bigint,
    'payload', jsonb_build_object(
      'payment_link', jsonb_build_object('entity', jsonb_build_object(
        'id', p_link, 'entity', 'payment_link', 'amount', p_amount, 'amount_paid', p_amount,
        'status', 'paid', 'order_id', 'order_' || substr(p_link, 7), 'notes', p_notes)),
      'payment', jsonb_build_object('entity', jsonb_build_object(
        'id', p_payment, 'entity', 'payment', 'amount', p_amount, 'currency', 'INR',
        'status', 'captured', 'captured', true, 'order_id', 'order_' || substr(p_link, 7),
        'invoice_id', null, 'method', 'upi', 'created_at', floor(extract(epoch from p_paid))::bigint))));
$$;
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
create function pg_temp.recover(p_payment text, p_event jsonb) returns text language sql as $$
  select pg_temp.refusal(format('select public.platform_record_razorpay_payment(%L, %L::jsonb)',
    p_payment, p_event));
$$;

-- ─── 1. Record from Razorpay: who and what ──────────────────────────────────
select pg_temp.charged('sub_Sa689auto', 'pay_Sa689auto1', 106082, :'t0'::timestamptz - interval '5 days',
  :'auto') as auto_event \gset

select tests.authenticate_as_platform_admin(:'sales');
select is(pg_temp.recover('pay_Sa689auto1', :'auto_event'), 'FORBIDDEN',
  'Sales can''t record a payment from Razorpay');
select tests.authenticate_as_platform_admin(:'support');
select is(pg_temp.recover('pay_Sa689auto1', :'auto_event'), 'FORBIDDEN', 'nor Support');
select tests.authenticate_as_platform_admin(:'finance');
select is(
  array[
    pg_temp.recover('order_Sa689', :'auto_event'),
    pg_temp.recover('pay_Sa689auto1', jsonb_set(:'auto_event'::jsonb, '{event}', '"payment.captured"')),
    pg_temp.recover('pay_Sa689auto2', :'auto_event'),
    pg_temp.recover('pay_Sa689auto1', jsonb_set(:'auto_event'::jsonb, '{created_at}', '1')),
    pg_temp.recover('pay_Sa689auto1',
      jsonb_set(:'auto_event'::jsonb, '{payload,payment,entity,currency}', '"USD"'))
  ],
  array['INVALID_INPUT payment_id', 'INVALID_INPUT event', 'INVALID_INPUT payment',
    'INVALID_INPUT payment.created_at', 'INVALID_INPUT payment.currency'],
  'it takes a payment id, a charge or a paid link, that payment, in rupees, dated at its own time'
);
select is(
  array[
    pg_temp.recover('pay_Sa689auth', pg_temp.charged('sub_Sa689auto', 'pay_Sa689auth', 106082,
      :'t0'::timestamptz - interval '5 days', :'auto', 1, 'authorized')),
    pg_temp.recover('pay_Sa689fail', pg_temp.charged('sub_Sa689auto', 'pay_Sa689fail', 106082,
      :'t0'::timestamptz - interval '5 days', :'auto', 1, 'failed'))
  ],
  array['RAZORPAY_PAYMENT_NOT_CAPTURED authorized', 'RAZORPAY_PAYMENT_NOT_CAPTURED failed'],
  'a payment Razorpay never captured is refused, with its status'
);

-- ─── 2. An autopay charge ───────────────────────────────────────────────────
select public.platform_record_razorpay_payment('pay_Sa689auto1', :'auto_event') as recovered \gset
select tests.clear_auth();
select is(
  (:'recovered'::jsonb - 'payment_id' - 'invoice_number'),
  jsonb_build_object('result', 'applied', 'restaurant_id', :'auto'::uuid, 'amount_paise', 106082,
    'paid_at', :'t0'::timestamptz - interval '5 days', 'before_tax_invoices', false,
    'invoice', 'issued', 'refunded_paise', 0),
  'recorded and applied, with its tax invoice'
);
select :'recovered'::jsonb ->> 'payment_id' as auto_pay \gset
select is(
  (select row(p.restaurant_id, p.source, p.amount_paise, p.razorpay_subscription_id,
     p.razorpay_invoice_id, p.razorpay_order_id, p.method, p.paid_at, p.period_start, p.period_end,
     p.before_tax_invoices)::text
   from public.subscription_payments p where p.id = :'auto_pay'),
  row(:'auto'::uuid, 'razorpay', 106082, 'sub_Sa689auto', 'inv_Sa689auto1', 'order_Sa689auto1',
    'card', :'t0'::timestamptz - interval '5 days', :'t0'::timestamptz - interval '5 days',
    :'t0'::timestamptz - interval '5 days' + interval '1 month', false)::text,
  'the payment as the webhook would have recorded it: paid when Razorpay took it, for the cycle '
    || 'its invoice billed'
);
select is(
  (select row(i.number, i.total_paise, i.payment_source)::text
   from public.tax_invoices i where i.payment_id = :'auto_pay'),
  row(:'recovered'::jsonb ->> 'invoice_number', 106082, 'razorpay')::text,
  'its MM invoice is the one the result names'
);
select is(
  (select row(e.event_type, e.processed_at is not null, e.processing_error)::text
   from public.webhook_events e where e.provider = 'razorpay' and e.event_id = 'recovered:pay_Sa689auto1'),
  row('subscription.charged', true, null::text)::text,
  'the event is kept, as recovered'
);
select is(
  (select row(s.status, s.razorpay_status, s.current_period_end, s.razorpay_event_at)::text
   from public.restaurant_subscriptions s where s.restaurant_id = :'auto'),
  row('active', 'active', :'t0'::timestamptz - interval '5 days' + interval '1 month',
    :'t0'::timestamptz - interval '5 days')::text,
  'and applied as the charge''s own event: active, paid to the end of the cycle'
);
select is(
  (select row(a.actor_type, a.actor_user_id, a.entity_type, a.after - 'invoice_number')::text
   from public.audit_logs a
   where a.action = 'subscription.payment_recovered' and a.entity_id = :'auto_pay'),
  row('platform_admin', :'finance'::uuid, 'subscription_payment', jsonb_build_object(
    'razorpay_payment_id', 'pay_Sa689auto1', 'event', 'subscription.charged', 'result', 'applied',
    'amount_paise', 106082, 'paid_at', :'t0'::timestamptz - interval '5 days',
    'before_tax_invoices', false))::text,
  'audited as the team member who recorded it'
);
select tests.authenticate_as_platform_admin(:'finance');
select is(pg_temp.recover('pay_Sa689auto1', :'auto_event'), 'PAYMENT_ALREADY_RECORDED',
  'once: the same payment again is refused');
select tests.clear_auth();
-- The real event, later: the payment is recorded already, so nothing is added.
select isnt(public.razorpay_record_webhook('evt_Sa689real', :'auto_event'), 'failed',
  'Razorpay''s own event, arriving later, goes through');
select is(
  (select array[count(*), (select count(*) from public.tax_invoices i where i.payment_id = :'auto_pay')]
   from public.subscription_payments p where p.razorpay_payment_id = 'pay_Sa689auto1'),
  array[1, 1]::bigint[],
  'and adds no payment and no invoice'
);

-- ─── 3. A payment link ──────────────────────────────────────────────────────
select pg_temp.link_paid('plink_Sa689l3', jsonb_build_object('restaurant_id', :'link',
  'purpose', 'setup_fee', 'list_price_paise', '99900', 'discount_paise', '50000'),
  'pay_Sa689link1', 58882, :'t0'::timestamptz - interval '2 days') as link_event \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_record_razorpay_payment('pay_Sa689link1', :'link_event') as link_recovered \gset
select tests.clear_auth();
select is(
  array[:'link_recovered'::jsonb ->> 'result', :'link_recovered'::jsonb ->> 'invoice'],
  array['applied', 'issued'],
  'a setup fee paid by link is recorded, with its invoice'
);
select is(
  (select row(i.gross_paise, i.discount_paise, i.taxable_paise, i.cgst_paise, i.sgst_paise)::text
   from public.tax_invoices i
   where i.payment_id = (:'link_recovered'::jsonb ->> 'payment_id')::uuid),
  row(99900, 50000, 49900, 4491, 4491)::text,
  'with the fee and its discount from the link''s notes, as the webhook gives them'
);
select is(public.razorpay_record_webhook('evt_Sa689linkreal', :'link_event'), 'duplicate_payment',
  'Razorpay''s own event, later, finds the payment recorded');

-- ─── 4. Money taken before tax invoices began ───────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_record_razorpay_payment('pay_Sa689early', pg_temp.charged('sub_Sa689auto',
  'pay_Sa689early', 106082, :'t0'::timestamptz - interval '40 days', :'auto')) as early \gset
select tests.clear_auth();
select is(
  array[:'early'::jsonb ->> 'result', :'early'::jsonb ->> 'before_tax_invoices',
    :'early'::jsonb ->> 'invoice', :'early'::jsonb ->> 'invoice_number'],
  array['stale', 'true', 'none', null],
  'a payment Razorpay took before tax invoices began is recorded with no MM invoice (and, older '
    || 'than what the subscription already knows, changes nothing else)'
);
select is(
  (select array[p.before_tax_invoices::text,
     (select count(*) from public.tax_invoices i where i.payment_id = p.id)::text,
     (select count(*) from public.tax_document_pending d where d.payment_id = p.id)::text]
   from public.subscription_payments p where p.razorpay_payment_id = 'pay_Sa689early'),
  array['true', '0', '0'],
  'marked before tax invoices: no invoice, nothing pending'
);
select is(coalesce(current_setting('tableorder.before_tax_invoices', true), ''), '',
  'and the setting that marked it is off again');
select is(
  (select a.after ->> 'before_tax_invoices' from public.audit_logs a
   where a.action = 'subscription.payment_recovered'
     and a.entity_id = (:'early'::jsonb ->> 'payment_id')::uuid),
  'true', 'the audit row says so'
);

-- ─── 5. Refused, and nothing kept ───────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  pg_temp.recover('pay_Sa689other', pg_temp.charged('sub_Sa689other', 'pay_Sa689other', 106082,
    :'t0'::timestamptz - interval '1 day', null)),
  'RAZORPAY_PAYMENT_NOT_OURS',
  'a charge on a subscription that names no MenuMesh restaurant isn''t recorded here'
);
select is(
  pg_temp.recover('pay_Sa689zero', pg_temp.charged('sub_Sa689auto', 'pay_Sa689zero', 0,
    :'t0'::timestamptz - interval '1 day', :'auto')),
  'RAZORPAY_RECOVERY_FAILED INVALID_INPUT (payment.amount)',
  'any other failure of the event is refused with its code'
);
select tests.clear_auth();
select is(
  (select count(*) from public.webhook_events e
   where e.event_id in ('recovered:pay_Sa689other', 'recovered:pay_Sa689zero'))
  + (select count(*) from public.subscription_payments p
     where p.razorpay_payment_id in ('pay_Sa689other', 'pay_Sa689zero')),
  0::bigint,
  'and leaves no event and no payment, so it can be tried again'
);

-- ─── 6. A refund that came before its payment ───────────────────────────────
select is(
  public.razorpay_record_webhook('evt_Sa689refund', jsonb_build_object(
    'event', 'refund.processed', 'created_at', floor(extract(epoch from :'t0'::timestamptz - interval '1 day'))::bigint,
    'payload', jsonb_build_object('refund', jsonb_build_object('entity', jsonb_build_object(
      'id', 'rfnd_Sa689one', 'payment_id', 'pay_Sa689sub1', 'amount', 10000, 'currency', 'INR'))))),
  'unmatched',
  'Razorpay''s refund of a payment not recorded yet waits'
);
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_record_razorpay_payment('pay_Sa689sub1', pg_temp.link_paid('plink_Sa689sub',
  jsonb_build_object('restaurant_id', :'link', 'purpose', 'subscription', 'months', '1'),
  'pay_Sa689sub1', 106082, :'t0'::timestamptz - interval '3 days')) as with_refund \gset
select tests.clear_auth();
select is(
  (select array[(:'with_refund'::jsonb ->> 'refunded_paise')::bigint, count(c.id)]
   from public.subscription_refunds r
   left join public.tax_credit_notes c on c.refund_id = r.id
   where r.razorpay_refund_id = 'rfnd_Sa689one'
     and r.payment_id = (:'with_refund'::jsonb ->> 'payment_id')::uuid),
  array[10000, 1]::bigint[],
  'recording the payment links the refund and credits it'
);

-- ─── 7. The daily check's flags ─────────────────────────────────────────────
select tests.as_service_role();
select (public.razorpay_flag_unrecorded('[]'::jsonb) ->> 'open')::int as open_before \gset
select is(
  public.razorpay_flag_unrecorded(jsonb_build_array(
    jsonb_build_object('razorpay_payment_id', 'pay_Sa689flag1', 'kind', 'autopay',
      'restaurant_id', :'auto', 'razorpay_subscription_id', 'sub_Sa689auto',
      'razorpay_invoice_id', 'inv_Sa689flag1', 'razorpay_payment_link_id', null,
      'amount_paise', 106082, 'paid_at', floor(extract(epoch from :'t0'::timestamptz - interval '2 days'))::bigint),
    jsonb_build_object('razorpay_payment_id', 'pay_Sa689flag2', 'kind', 'payment_link',
      'restaurant_id', :'link', 'razorpay_subscription_id', null, 'razorpay_invoice_id', null,
      'razorpay_payment_link_id', 'plink_Sa689two', 'amount_paise', 58882, 'paid_at', null),
    -- Recorded already: never flagged.
    jsonb_build_object('razorpay_payment_id', 'pay_Sa689auto1', 'kind', 'autopay',
      'restaurant_id', :'auto', 'razorpay_subscription_id', 'sub_Sa689auto',
      'razorpay_invoice_id', 'inv_Sa689auto1', 'razorpay_payment_link_id', null,
      'amount_paise', 106082, 'paid_at', null)
  )),
  jsonb_build_object('flagged', 2, 'open', :open_before + 2),
  'two payments Razorpay took and nobody recorded are flagged, not the one recorded'
);
select is(
  public.razorpay_flag_unrecorded(jsonb_build_array(jsonb_build_object(
    'razorpay_payment_id', 'pay_Sa689flag1', 'kind', 'autopay', 'restaurant_id', :'auto',
    'razorpay_subscription_id', 'sub_Sa689auto', 'razorpay_invoice_id', 'inv_Sa689flag1',
    'razorpay_payment_link_id', null, 'amount_paise', 106082, 'paid_at', null))) ->> 'flagged',
  '0',
  'found again the next night, it stays one flag'
);
select is(
  (select row(u.restaurant_id, u.kind, u.razorpay_subscription_id, u.razorpay_invoice_id,
     u.amount_paise, u.paid_at, u.resolved_at)::text
   from public.razorpay_unrecorded_payments u where u.razorpay_payment_id = 'pay_Sa689flag1'),
  row(:'auto'::uuid, 'autopay', 'sub_Sa689auto', 'inv_Sa689flag1', 106082,
    :'t0'::timestamptz - interval '2 days', null::timestamptz)::text,
  'with whose it is, how it came, how much and when'
);
select is(
  array[
    pg_temp.refusal($$select public.razorpay_flag_unrecorded('[{"razorpay_payment_id": "pay_Sa689x",
      "kind": "card", "amount_paise": 100}]')$$),
    pg_temp.refusal($$select public.razorpay_flag_unrecorded('[{"razorpay_payment_id": "pay_Sa689x",
      "kind": "autopay", "amount_paise": 100, "razorpay_subscription_id": "sub_Sa689x",
      "email": "a@b.test"}]')$$),
    pg_temp.refusal($$select public.razorpay_flag_unrecorded('{}')$$)
  ],
  array['INVALID_INPUT kind', 'INVALID_INPUT email', 'INVALID_INPUT found'],
  'it takes only what a flag holds'
);
select throws_ok(
  $$select public.razorpay_flag_unrecorded('[{"razorpay_payment_id": "pay_Sa689x",
    "kind": "autopay", "amount_paise": 100}]')$$,
  '23514', null, 'an autopay flag names its subscription'
);
select tests.clear_auth();

-- Recorded from Razorpay: its flag is resolved.
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_record_razorpay_payment('pay_Sa689flag1', pg_temp.charged('sub_Sa689auto',
  'pay_Sa689flag1', 106082, :'t0'::timestamptz - interval '2 days', :'auto'));
select tests.clear_auth();
select is(
  (select u.resolved_at from public.razorpay_unrecorded_payments u
   where u.razorpay_payment_id = 'pay_Sa689flag1'),
  now(),
  'recording the payment resolves its flag'
);
-- A flag whose payment was recorded without the trigger: the next check resolves it.
alter table public.subscription_payments disable trigger resolve_razorpay_unrecorded;
select set_config('tableorder.before_tax_invoices', 'on', true);
insert into public.subscription_payments (restaurant_id, source, amount_paise, razorpay_payment_id)
values (:'link', 'payment_link', 58882, 'pay_Sa689flag2');
select set_config('tableorder.before_tax_invoices', '', true);
alter table public.subscription_payments enable trigger resolve_razorpay_unrecorded;
select tests.as_service_role();
select is(
  (public.razorpay_flag_unrecorded('[]'::jsonb) ->> 'open')::int, :open_before,
  'and the next check resolves a flag whose payment was recorded meanwhile'
);
select tests.clear_auth();

-- ─── 8. Payment links to check ──────────────────────────────────────────────
insert into public.audit_logs (restaurant_id, actor_type, actor_label, action, entity_type, after, created_at)
values
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689l1"}', now()),
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689l2"}', now() - interval '50 days'),
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689l3"}', now() - interval '3 days'),
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689two"}', now() - interval '3 days'),
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689l5"}', now() - interval '4 days'),
  (:'link', 'platform_admin', 'Platform admin', 'subscription.payment_link_sent',
    'restaurant_subscription', '{"payment_link_id": "plink_Sa689l5"}', now() - interval '2 days');
select tests.as_service_role();
select is(
  (select jsonb_agg(l order by l ->> 'id')
   from jsonb_array_elements(public.razorpay_payment_links_to_check(now() - interval '45 days', 1000)) as l
   where l ->> 'id' like 'plink_Sa689%'),
  jsonb_build_array(
    jsonb_build_object('id', 'plink_Sa689l1', 'restaurant_id', :'link'),
    jsonb_build_object('id', 'plink_Sa689l5', 'restaurant_id', :'link')),
  'links sent in the last 45 days, once each, but for one paid and recorded and one flagged'
);
select is(
  (select array_agg(l ->> 'id')
   from jsonb_array_elements(public.razorpay_payment_links_to_check(now() - interval '45 days', 1)) as l),
  array['plink_Sa689l1'],
  'newest first, at most the limit'
);
select is(
  pg_temp.refusal($$select public.razorpay_payment_links_to_check(now(), 0)$$),
  'INVALID_INPUT limit', 'the limit is 1 to 1,000'
);
select tests.clear_auth();

-- ─── 9. Subscriptions to check ──────────────────────────────────────────────
-- A charge recorded before this release: no subscription id on the payment, only its event.
select set_config('tableorder.before_tax_invoices', 'on', true);
insert into public.subscription_payments (restaurant_id, source, amount_paise, razorpay_payment_id,
  created_at)
values (:'gap', 'razorpay', 106082, 'pay_Sa689gap1', now() - interval '35 days');
select set_config('tableorder.before_tax_invoices', '', true);
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processed_at)
values
  ('razorpay', 'evt_Sa689gap1', 'subscription.charged',
    pg_temp.charged('sub_Sa689gap', 'pay_Sa689gap1', 106082, now() - interval '35 days', :'gap', 1),
    now() - interval '35 days', now() - interval '35 days');
select is(
  (select array_agg(p.razorpay_subscription_id is null) from public.subscription_payments p
   where p.razorpay_payment_id = 'pay_Sa689gap1'),
  array[true],
  'a payment recorded before this release has no subscription id of its own'
);
select tests.as_service_role();
-- sub_Sa689auto has three payments recorded above (sections 2, 4 and 7).
select is(
  public.razorpay_check_subscriptions(jsonb_build_array(
    jsonb_build_object('id', 'sub_Sa689auto', 'paid_count', 4, 'restaurant_id', :'auto'),
    jsonb_build_object('id', 'sub_Sa689gap', 'paid_count', 1, 'restaurant_id', null),
    jsonb_build_object('id', 'sub_Sa689stranger', 'paid_count', 5, 'restaurant_id', null),
    jsonb_build_object('id', 'sub_Sa689fresh', 'paid_count', 0, 'restaurant_id', :'link')
  )),
  jsonb_build_array(jsonb_build_object('id', 'sub_Sa689auto', 'restaurant_id', :'auto',
    'paid_count', 4, 'recorded', 3)),
  'only a MenuMesh subscription with more charges than recorded payments: not one whose charge '
    || 'before this release is matched by its event, nor one not MenuMesh''s, nor one never charged'
);
select is(
  public.razorpay_check_subscriptions(jsonb_build_array(
    jsonb_build_object('id', 'sub_Sa689gap', 'paid_count', 2))),
  jsonb_build_array(jsonb_build_object('id', 'sub_Sa689gap', 'restaurant_id', :'gap',
    'paid_count', 2, 'recorded', 1)),
  'and the subscription whose second charge was missed'
);
select is(
  array[
    pg_temp.refusal($$select public.razorpay_check_subscriptions('[{"id": "sub_Sa689x"}]')$$),
    pg_temp.refusal($$select public.razorpay_check_subscriptions('[{"id": "x", "paid_count": 1}]')$$)
  ],
  array['INVALID_INPUT subscriptions', 'INVALID_INPUT subscriptions'],
  'each comes with its id and paid_count'
);
select tests.clear_auth();

-- ─── 10. The check from stored events (Home) ────────────────────────────────
-- The second charge's event came half an hour ago and failed; the payment is not recorded.
insert into public.webhook_events (provider, event_id, event_type, payload, received_at,
  processing_error)
values ('razorpay', 'evt_Sa689gap2', 'subscription.charged',
  pg_temp.charged('sub_Sa689gap', 'pay_Sa689gap2', 106082, now() - interval '30 minutes', :'gap', 2),
  now() - interval '30 minutes', 'SUBSCRIPTION_NOT_FOUND');
-- Others: no paid_count; not MenuMesh's; a subscription recorded in full.
insert into public.webhook_events (provider, event_id, event_type, payload, received_at, processed_at)
values
  ('razorpay', 'evt_Sa689nocount', 'subscription.activated',
    pg_temp.charged('sub_Sa689nocount', 'pay_Sa689nocount', 106082, now() - interval '3 hours', :'gap')
      #- '{payload,subscription,entity,paid_count}',
    now() - interval '3 hours', now() - interval '3 hours'),
  ('razorpay', 'evt_Sa689stranger', 'subscription.activated',
    pg_temp.charged('sub_Sa689stranger', 'pay_Sa689stranger', 106082, now() - interval '3 hours',
      null, 4),
    now() - interval '3 hours', now() - interval '3 hours');
create function pg_temp.gaps(p_at timestamptz) returns text[] language sql as $$
  select coalesce(array_agg(row(g.razorpay_subscription_id, g.restaurant_id, g.paid_count,
      g.recorded)::text order by g.razorpay_subscription_id), '{}')
  from private.razorpay_paid_count_gaps(p_at) as g
  where g.razorpay_subscription_id like 'sub_Sa689%';
$$;
select is(pg_temp.gaps(now()), '{}'::text[],
  'a charge Razorpay reported half an hour ago isn''t flagged yet: its payment may still come');
select is(
  pg_temp.gaps(now() + interval '31 minutes'),
  array[row('sub_Sa689gap', :'gap'::uuid, 2, 1)::text],
  'an hour after it, Razorpay''s 2 charges against 1 payment recorded is: no alarm for the '
    || 'payment recorded before this release, nor for events without a count or not MenuMesh''s'
);
select ok(
  (private.tax_document_health() ->> 'razorpay_paid_count_gaps')::int
    = (select count(*) from private.razorpay_paid_count_gaps()),
  'Health counts the subscriptions it flags'
);
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_record_razorpay_payment('pay_Sa689gap2', pg_temp.charged('sub_Sa689gap',
  'pay_Sa689gap2', 106082, :'t0'::timestamptz - interval '30 minutes', :'gap', 2));
select tests.clear_auth();
select is(pg_temp.gaps(now() + interval '2 hours'), '{}'::text[],
  'recorded from Razorpay, the gap closes');

-- ─── 11. Health ─────────────────────────────────────────────────────────────
select is(
  (select array_agg(k order by k) from jsonb_object_keys(private.tax_document_health()) as k
   where k like 'razorpay%'),
  array['razorpay_paid_count_gaps', 'razorpay_unrecorded'],
  'Health counts unrecorded Razorpay payments and paid_count gaps'
);
select tests.as_service_role();
select public.razorpay_flag_unrecorded(jsonb_build_array(jsonb_build_object(
  'razorpay_payment_id', 'pay_Sa689flag9', 'kind', 'payment_link', 'restaurant_id', :'link',
  'razorpay_subscription_id', null, 'razorpay_invoice_id', null,
  'razorpay_payment_link_id', 'plink_Sa689nine', 'amount_paise', 58882, 'paid_at', null)));
select tests.clear_auth();
select is(
  (private.tax_document_health() ->> 'razorpay_unrecorded')::int, :open_before + 1,
  'an open flag is counted'
);

-- ─── 12. Who reads the flags ────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'finance');
select is(
  (select count(*) from public.razorpay_unrecorded_payments where razorpay_payment_id like 'pay_Sa689%'),
  3::bigint, 'Finance reads the flags'
);
select tests.authenticate_as_platform_admin(:'admin');
select is(
  (select count(*) from public.razorpay_unrecorded_payments where razorpay_payment_id like 'pay_Sa689%'),
  3::bigint, 'and an Admin'
);
select tests.authenticate_as_platform_admin(:'sales');
select is((select count(*) from public.razorpay_unrecorded_payments), 0::bigint, 'Sales doesn''t');
select tests.authenticate_as_platform_admin(:'support');
select is((select count(*) from public.razorpay_unrecorded_payments), 0::bigint, 'nor Support');
select tests.authenticate_as(:'owner');
select is((select count(*) from public.razorpay_unrecorded_payments), 0::bigint,
  'nor the restaurant''s owner: the flags are the team''s');
select tests.authenticate_as(:'manager');
select is((select count(*) from public.razorpay_unrecorded_payments), 0::bigint, 'nor its manager');
select throws_ok(
  $$insert into public.razorpay_unrecorded_payments (razorpay_payment_id, kind, razorpay_payment_link_id,
    amount_paise) values ('pay_Sa689own', 'payment_link', 'plink_Sa689own', 100)$$,
  '42501', null, 'no one writes them directly'
);
select tests.as_service_role();
select throws_ok(
  $$update public.razorpay_unrecorded_payments set resolved_at = now()$$,
  '42501', null, 'the server neither: only the functions and the trigger'
);
select tests.as_anon();
select throws_ok('select * from public.razorpay_unrecorded_payments', '42501', null,
  'anon reads nothing');
select tests.clear_auth();

-- ─── 13. A charge of an autopay the restaurant has left ────────────────────
-- It moved from Growth to Pro: the Pro autopay is its own now, and the old one's last Growth
-- charge is recorded from Razorpay afterwards. The payment and its invoice are Growth's, the plan
-- the old autopay's notes name, not the restaurant's plan now.
select tests.create_restaurant('sa689-moved') as moved \gset
insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city,
  state_code, pincode)
values (:'moved', 'Sa689 Moved', '3 MG Road', 'Indore', '23', '452001');
select id as growth from public.plans where code = 'growth' \gset
select id as pro from public.plans where code = 'pro' \gset
update public.restaurant_subscriptions
set plan_id = :'pro', billing_cycle = 'monthly', status = 'active', source = 'razorpay',
  razorpay_subscription_id = 'sub_Sa689new', razorpay_status = 'active',
  razorpay_event_at = now() - interval '1 day'
where restaurant_id = :'moved';
select tests.authenticate_as_platform_admin(:'finance');
select public.platform_record_razorpay_payment('pay_Sa689old1', pg_temp.charged('sub_Sa689old',
  'pay_Sa689old1', 106082, :'t0'::timestamptz - interval '5 days', :'moved')) as moved_old \gset
select tests.clear_auth();
select is(
  (select row(:'moved_old'::jsonb ->> 'result', p.plan_id, p.billing_cycle, p.deal_id,
     p.list_price_paise, i.plan_name, i.taxable_paise,
     i.description like '%Growth plan subscription (monthly), %')::text
   from public.subscription_payments p join public.tax_invoices i on i.payment_id = p.id
   where p.razorpay_payment_id = 'pay_Sa689old1'),
  row('not_current', :'growth'::uuid, 'monthly', null::uuid, null::bigint, 'Growth', 89900,
    true)::text,
  'a charge of the autopay it left is for the plan that autopay was on, on the payment and its '
    || 'invoice, with no deal of the autopay it has now'
);
-- The autopay it has now: stamped from its subscription as before (its notes aside).
select isnt(public.razorpay_record_webhook('evt_Sa689new1', pg_temp.charged('sub_Sa689new',
  'pay_Sa689new1', 212282, now() - interval '1 hour', :'moved', 2)), 'failed',
  'a charge of the autopay it has now goes through');
select is(
  (select row(p.plan_id, i.plan_name, i.taxable_paise)::text
   from public.subscription_payments p join public.tax_invoices i on i.payment_id = p.id
   where p.razorpay_payment_id = 'pay_Sa689new1'),
  row(:'pro'::uuid, 'Pro', 179900)::text,
  'and is the plan the restaurant is on now, as before'
);
-- A late event of the old autopay whose notes name no plan: the Razorpay plan it ran on does.
update public.plans set razorpay_plan_id_monthly = 'plan_Sa689growthm' where id = :'growth';
select isnt(public.razorpay_record_webhook('evt_Sa689old2', jsonb_set(
  pg_temp.charged('sub_Sa689old', 'pay_Sa689old2', 106082, now() - interval '2 days', :'moved')
    #- '{payload,subscription,entity,notes,plan_code}'
    #- '{payload,subscription,entity,notes,billing_cycle}',
  '{payload,subscription,entity,plan_id}', '"plan_Sa689growthm"')), 'failed',
  'a late charge of the old autopay goes through');
select is(
  (select row(p.plan_id, p.billing_cycle, i.plan_name)::text
   from public.subscription_payments p join public.tax_invoices i on i.payment_id = p.id
   where p.razorpay_payment_id = 'pay_Sa689old2'),
  row(:'growth'::uuid, 'monthly', 'Growth')::text,
  'with notes that name no plan, the Razorpay plan it ran on names it'
);
select is(coalesce(current_setting('tableorder.razorpay_charge', true), ''), '',
  'and the setting that carried the plan is cleared after each event');
select is(
  (select row(c.plan_id, c.billing_cycle)::text
   from private.razorpay_charged_plan('{"plan_id": "plan_Sa689nowhere", "notes": []}') as c),
  row(null::uuid, null::text)::text,
  'an autopay whose notes and Razorpay plan name nothing MenuMesh knows: no plan of its own'
);

-- ─── The functions stay where they belong ───────────────────────────────────
select ok(
  not has_function_privilege('authenticated', 'public.razorpay_check_subscriptions(jsonb)', 'execute')
  and not has_function_privilege('authenticated',
    'public.razorpay_payment_links_to_check(timestamptz, integer)', 'execute')
  and not has_function_privilege('authenticated', 'public.razorpay_flag_unrecorded(jsonb)', 'execute')
  and has_function_privilege('service_role', 'public.razorpay_check_subscriptions(jsonb)', 'execute')
  and has_function_privilege('service_role',
    'public.razorpay_payment_links_to_check(timestamptz, integer)', 'execute')
  and has_function_privilege('service_role', 'public.razorpay_flag_unrecorded(jsonb)', 'execute'),
  'the nightly job''s functions are the server''s only'
);
select ok(
  has_function_privilege('authenticated', 'public.platform_record_razorpay_payment(text, jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.platform_record_razorpay_payment(text, jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'private.razorpay_paid_count_gaps(timestamptz)', 'execute')
  and not has_function_privilege('service_role', 'private.razorpay_paid_count_gaps(timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.razorpay_recorded(text[], text[])', 'execute')
  and not has_function_privilege('authenticated', 'private.razorpay_subscription_charges()', 'execute')
  and not has_function_privilege('authenticated', 'private.resolve_razorpay_unrecorded()', 'execute'),
  'Record from Razorpay is the team''s (the database checks money.record); the rest stays inside'
);

select * from finish();
rollback;
