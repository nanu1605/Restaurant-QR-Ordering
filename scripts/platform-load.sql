-- Local load data for the super-admin pages (docs/SUPER_ADMIN_PLAN.md §4.6,
-- docs/DECISIONS.md SA-26): 300 restaurants named load-001 to load-300 with
-- subscriptions in every state, their payments, up to 18 months of daily
-- usage, the last 35 days of accepted orders, a year of nightly snapshots and
-- 500 leads, and onboarding steps and support requests (13b). The snapshots
-- move MRR every way revenue analytics counts (13f). The same seed gives the same data. Run by `pnpm seed:platform-load`,
-- which queries the local stack only and removes the previous load first.
do $$
begin
  perform setseed(0.42);

  -- One row per restaurant: its state (n % 10) and its usage profile (n % 5).
  create temp table load_r on commit drop as
  select
    x.*,
    case
      when x.kind = 'trial' then now() - make_interval(days => 1 + x.n % 13)
      else now() - make_interval(days => 40 + floor(random() * 500)::int)
    end as created_at,
    -- Accepted orders on an ordinary day.
    4 + floor(random() * 12)::int as daily
  from (
    select
      n,
      gen_random_uuid() as id,
      'load-' || lpad(n::text, 3, '0') as slug,
      case n % 10
        when 0 then 'paid_manual' when 1 then 'paid_manual' when 2 then 'paid_razorpay'
        when 3 then 'paid_razorpay' when 4 then 'paid_yearly' when 5 then 'trial'
        when 6 then 'trial' when 7 then 'payment_failed' when 8 then 'lapsed' else 'cancelled'
      end as kind,
      case
        when n % 10 in (5, 6) and n % 3 = 0 then 'never'
        else (array['never', 'inactive', 'slowing', 'active', 'active'])[1 + n % 5]
      end as profile,
      1 + n % 8 as place,
      (array['starter', 'growth', 'pro'])[1 + n % 3] as plan_code
    from generate_series(1, 300) as n
  ) as x;

  -- MRR movements for revenue analytics (13f), each on its own day: monthly
  -- payers that moved up or down a plan, a month away and back, or a failed
  -- charge paid again within days; cancelled restaurants leave over the year,
  -- a third of them after failed charges.
  alter table load_r
    add column churn_day date,
    add column step_day date,
    add column step_plan text,
    add column gap_from date,
    add column failed_from date;
  update load_r set
    churn_day = case when kind = 'cancelled'
      then greatest(current_date - (40 + n * 7 % 250), created_at::date + 30) end,
    step_day = greatest(current_date - (20 + n * 11 % 300), created_at::date + 30),
    step_plan = case
      when kind in ('paid_manual', 'paid_razorpay') and n % 7 = 0 and plan_code <> 'starter'
        then case plan_code when 'pro' then 'growth' else 'starter' end
      when kind in ('paid_manual', 'paid_razorpay') and n % 7 = 1 and plan_code <> 'pro'
        then case plan_code when 'starter' then 'growth' else 'pro' end
    end,
    gap_from = case when kind = 'paid_manual' and n % 7 = 2
      then greatest(current_date - (60 + n * 13 % 250), created_at::date + 30) end,
    failed_from = case when kind = 'paid_razorpay' and n % 7 = 3
      then greatest(current_date - (30 + n * 17 % 250), created_at::date + 30) end;

  insert into public.restaurants (
    id, name, slug, city, state, phone, acquisition_channel, created_at
  )
  select
    r.id,
    'Load Kitchen ' || lpad(r.n::text, 3, '0'),
    r.slug,
    (array['Indore', 'Bhopal', 'Pune', 'Jaipur', 'Lucknow', 'Surat', 'Nagpur', 'Kochi'])[r.place],
    (array['Madhya Pradesh', 'Madhya Pradesh', 'Maharashtra', 'Rajasthan', 'Uttar Pradesh',
           'Gujarat', 'Maharashtra', 'Kerala'])[r.place],
    (array['9', '8', '7', '6'])[1 + r.n % 4] || lpad((r.n * 7919 % 1000000000)::text, 9, '0'),
    (array['website', 'website_lead', 'field_visit', 'referral', 'phone', 'whatsapp', 'social',
           'other', null])[1 + r.n % 9],
    r.created_at
  from load_r r;

  insert into public.restaurant_subscriptions (
    restaurant_id, plan_id, status, source, billing_cycle, trial_ends_at, current_period_start,
    current_period_end, grace_until, cancel_at_period_end, razorpay_subscription_id, razorpay_status
  )
  select
    r.id, p.id,
    case r.kind
      when 'trial' then 'trialing' when 'lapsed' then 'trialing'
      when 'payment_failed' then 'past_due' when 'cancelled' then 'cancelled' else 'active'
    end::public.subscription_status,
    case
      when r.kind in ('paid_razorpay', 'payment_failed') then 'razorpay'
      when r.kind in ('paid_manual', 'paid_yearly', 'cancelled') then 'manual'
    end::public.subscription_source,
    case
      when r.kind = 'paid_yearly' then 'yearly'
      when r.kind in ('trial', 'lapsed') then null
      else 'monthly'
    end::public.billing_cycle,
    case
      when r.kind = 'trial' then now() + make_interval(days => 1 + r.n % 14)
      when r.kind = 'lapsed' then now() - make_interval(days => 3 + r.n % 60)
      else r.created_at + interval '14 days'
    end,
    case when r.kind like 'paid%' then now() - make_interval(days => r.n % 28) end,
    case
      when r.kind = 'paid_yearly' then now() + make_interval(days => 365 - r.n % 300)
      when r.kind like 'paid%' then now() + make_interval(days => 30 - r.n % 28)
      when r.kind = 'payment_failed' then now() - make_interval(days => 1 + r.n % 3)
      when r.kind = 'cancelled' then now() - make_interval(days => 10 + r.n % 90)
    end,
    case when r.kind = 'payment_failed' then now() + make_interval(days => 1 + r.n % 6) end,
    false,
    case when r.kind in ('paid_razorpay', 'payment_failed') then 'sub_load' || r.n end,
    case r.kind when 'paid_razorpay' then 'active' when 'payment_failed' then 'pending' end
  from load_r r
  join public.plans p on p.code = r.plan_code;

  -- Monthly (or yearly) payments from two weeks after joining, and a setup fee
  -- from every other paying restaurant. All of it is history from before tax invoices, so none
  -- is issued for it (docs/DECISIONS.md SA-101): thousands of invoices would hold the series.
  -- Only a transaction that says so may record such payments (private.guard_before_tax_invoices).
  perform set_config('tableorder.before_tax_invoices', 'on', true);
  insert into public.subscription_payments (
    restaurant_id, source, amount_paise, razorpay_payment_id, manual_mode, period_start,
    period_end, created_at, before_tax_invoices
  )
  select
    r.id,
    case when r.kind in ('paid_razorpay', 'payment_failed') then 'razorpay' else 'manual' end
      ::public.subscription_payment_source,
    private.fee_with_gst(case when r.kind = 'paid_yearly' then p.price_yearly_paise
      else p.price_monthly_paise end),
    case when r.kind in ('paid_razorpay', 'payment_failed')
      then 'pay_load' || r.n || '_' || k end,
    case when r.kind not in ('paid_razorpay', 'payment_failed')
      then 'upi' end::public.manual_payment_mode,
    s.start,
    s.start + case when r.kind = 'paid_yearly' then interval '365 days' else interval '30 days' end,
    s.start,
    true
  from load_r r
  join public.plans p on p.code = r.plan_code
  cross join lateral (
    select row_number() over () as k, g as start
    from generate_series(
      r.created_at + interval '14 days',
      case when r.kind = 'cancelled' then r.churn_day::timestamptz else now() end,
      case when r.kind = 'paid_yearly' then interval '365 days' else interval '30 days' end
    ) as g
  ) as s
  where r.kind like 'paid%' or r.kind in ('payment_failed', 'cancelled');

  -- Setup fees: most with the ₹500 launch offer on ₹999, some at the full fee,
  -- some without the fee recorded (paid before 12b).
  insert into public.subscription_payments (
    restaurant_id, source, amount_paise, manual_mode, purpose, list_price_paise, discount_paise,
    created_at, before_tax_invoices
  )
  select r.id, 'manual',
         private.fee_with_gst(case when r.n % 8 = 2 then 99900 else 49900 end), 'upi', 'setup_fee',
         case when r.n % 8 <> 6 then 99900 end,
         case when r.n % 8 = 2 then 0 when r.n % 8 <> 6 then 50000 end,
         r.created_at + interval '14 days',
         true
  from load_r r
  where r.n % 2 = 0 and (r.kind like 'paid%' or r.kind in ('payment_failed', 'cancelled'));
  perform set_config('tableorder.before_tax_invoices', '', true);

  -- Why the cancelled restaurants turned autopay off, ten days before leaving.
  update public.restaurant_subscriptions s set
    cancel_reason = x.reason,
    cancel_reason_detail = case when x.reason = 'other' then 'Load: opening a second place' end
  from (
    select r.id,
           (array['too_expensive', 'not_using', 'missing_feature', 'closing', 'switching',
             'other', 'too_expensive', 'not_using'])[1 + r.n / 10 % 8] as reason
    from load_r r where r.kind = 'cancelled'
  ) as x
  where s.restaurant_id = x.id;
  insert into public.audit_logs (
    restaurant_id, actor_type, actor_label, action, entity_type, after, created_at
  )
  select r.id, 'staff', 'Owner', 'subscription.cancel_reason', 'restaurant_subscription',
         jsonb_build_object('reason', s.cancel_reason, 'detail', s.cancel_reason_detail),
         (r.churn_day - 10 + time '13:00') at time zone 'Asia/Kolkata'
  from load_r r
  join public.restaurant_subscriptions s on s.restaurant_id = r.id
  where r.kind = 'cancelled';

  -- Daily usage since joining, shaped by the profile: never started has none,
  -- inactive stopped 12 days ago, slowing dropped in the last week.
  -- Bills, payments (cash, UPI and card), table time, discounts and the
  -- feature counts for usage analytics (13e) follow the orders.
  insert into public.metrics_usage_daily (
    restaurant_id, business_day, orders, customer_orders, staff_orders, items, bills, gmv_paise,
    sessions_billed, avg_session_minutes, discount_paise, tax_paise, paid_cash_paise,
    paid_upi_paise, paid_card_paise, service_requests, waiter_bills, split_bills, addon_orders,
    hindi_orders, hourly_orders
  )
  select
    u.id, u.day, u.orders, u.orders * 2 / 3, u.orders - u.orders * 2 / 3, u.orders * 3,
    u.orders / 2, u.gmv, u.orders / 2, case when u.orders >= 2 then 35 + u.n % 40 end,
    case when u.n % 4 = 0 then u.gmv * 3 / 100 else 0 end, u.gmv * 5 / 105,
    u.gmv * 40 / 100, u.gmv * 45 / 100, u.gmv - u.gmv * 40 / 100 - u.gmv * 45 / 100,
    case when u.n % 3 = 0 then u.orders / 5 else 0 end,
    case when u.n % 2 = 0 then u.orders / 2 else 0 end,
    case when u.n % 5 = 3 then (u.orders + 9) / 10 else 0 end,
    case when u.n % 3 = 1 then u.orders / 4 else 0 end,
    case when u.n % 4 = 1 then u.orders / 5 else 0 end,
    -- A third at lunch (1 pm), the rest at dinner (8 pm).
    array_fill(0, array[13]) || (u.orders / 3) || array_fill(0, array[6])
      || (u.orders - u.orders / 3) || array_fill(0, array[3])
  from (
    select x.*, x.orders * (25000 + floor(random() * 35000)::bigint) as gmv
    from (
      select
        r.id, r.n, d.day::date as day,
        case
          when r.profile = 'never' then 0
          when r.profile = 'inactive' and d.day >= current_date - 12 then 0
          when r.profile = 'slowing' and d.day >= current_date - 7 then floor(random() * 2)::int
          else floor(random() * r.daily * 2)::int
        end as orders
      from load_r r
      cross join lateral generate_series(r.created_at::date, current_date - 1, interval '1 day') as d(day)
    ) as x
    where x.orders > 0
  ) as u;

  -- UPI QR on bills for a third (Growth, which has it).
  update public.restaurants r set show_upi_qr_on_bill = true, upi_vpa = 'load@upi'
  from load_r l
  where l.id = r.id and l.n % 3 = 1;

  -- The last 35 days of usage as accepted orders, at midday India time, in one
  -- session per restaurant.
  insert into public.dining_tables (restaurant_id, label, qr_token, sort_order, created_at)
  select r.id, '1', 'LOAD' || lpad(r.n::text, 12, '0'), 1, r.created_at + interval '1 hour'
  from load_r r;
  insert into public.table_sessions (
    restaurant_id, dining_table_id, table_label_snapshot, status, is_approved, opened_at
  )
  select t.restaurant_id, t.id, t.label, 'open', true, now() - interval '36 days'
  from public.dining_tables t
  join load_r r on r.id = t.restaurant_id;
  insert into public.orders (
    restaurant_id, session_id, round_number, status, placed_via, idempotency_key, created_at
  )
  select
    m.restaurant_id, s.id,
    row_number() over (partition by s.id order by m.business_day, g),
    'accepted', 'customer', 'load-' || gen_random_uuid(),
    (m.business_day + time '12:00') at time zone 'Asia/Kolkata'
      + make_interval(mins => floor(random() * 600)::int)
  from public.metrics_usage_daily m
  join load_r r on r.id = m.restaurant_id
  join public.table_sessions s on s.restaurant_id = m.restaurant_id
  cross join generate_series(1, m.orders) as g
  where m.business_day >= current_date - 35;

  -- A year of nightly snapshots for Home's MRR chart, the lapses in the
  -- activity and revenue's movements: a 14-day trial, then each kind's path.
  insert into public.metrics_subscription_daily (
    day, restaurant_id, state, plan_id, billing_cycle, source, mrr_paise
  )
  select
    d.day, r.id, st.state, p.id,
    case when st.state in ('paid', 'payment_failed') then
      (case when r.kind = 'paid_yearly' then 'yearly' else 'monthly' end)::public.billing_cycle end,
    case when st.state in ('paid', 'payment_failed') then
      (case when r.kind in ('paid_razorpay', 'payment_failed') then 'razorpay' else 'manual' end)
        ::public.subscription_source end,
    case when st.state = 'paid' then
      case when r.kind = 'paid_yearly' then round(p.price_yearly_paise / 12.0)::bigint
        else p.price_monthly_paise end
    else 0 end
  from load_r r
  cross join lateral generate_series(
    greatest(r.created_at::date, current_date - 365), current_date - 1, interval '1 day'
  ) as g(day)
  cross join lateral (select g.day::date as day) as d
  cross join lateral (
    select case
      when r.kind = 'lapsed' and d.day >= current_date - (3 + r.n % 60) then 'read_only'
      when d.day < r.created_at::date + 14 or r.kind in ('trial', 'lapsed') then 'trial'
      when r.kind = 'cancelled' and d.day >= r.churn_day then
        case when r.n % 3 = 1 then 'read_only' else 'cancelled' end
      when r.kind = 'cancelled' and r.n % 3 = 1 and d.day >= r.churn_day - 5 then 'payment_failed'
      when r.kind = 'payment_failed' and d.day >= current_date - 3 then 'payment_failed'
      when d.day >= r.gap_from and d.day < r.gap_from + 20 then 'cancelled'
      when d.day >= r.failed_from and d.day < r.failed_from + 4 then 'payment_failed'
      else 'paid'
    end as state
  ) as st
  join public.plans p
    on p.code = case when d.day < r.step_day and r.step_plan is not null
      then r.step_plan else r.plan_code end
  on conflict (day, restaurant_id) do nothing;

  -- Leads in every stage and channel, new ones only in the last two days (13d).
  insert into public.site_leads (name, restaurant_name, city, phone, channel, stage, lost_reason,
    follow_up_at, created_at)
  select 'Load lead ' || n, 'Load Cafe ' || n,
         (array['Indore', 'Pune', 'Jaipur', 'Kochi'])[1 + n % 4],
         '9' || lpad((n * 104729 % 1000000000)::text, 9, '0'),
         (array['website_lead', 'website_lead', 'website_lead', 'field_visit', 'referral', 'phone',
           'whatsapp'])[1 + n / 7 % 7],
         s.stage,
         case when s.stage = 'lost' then (array['price', 'no_response', 'other_system'])[1 + n % 3] end,
         case when s.stage in ('contacted', 'demo_scheduled', 'demo_done')
           then now() + make_interval(days => n % 9 - 3) end,
         now() - make_interval(days => n % 200)
  from generate_series(1, 500) as n
  cross join lateral (
    select case when n % 200 < 2 then 'new'
      else (array['contacted', 'demo_scheduled', 'demo_done', 'trial', 'won', 'lost', 'lost'])[1 + n % 7]
    end as stage
  ) as s;

  -- Tags on a third of them, and notes on some (13a).
  insert into public.platform_tags (name, colour) values
    ('Load pilot', 'orange'), ('Load Indore', 'teal'), ('Load VIP', 'green')
  on conflict do nothing;
  insert into public.restaurant_tags (restaurant_id, tag_id)
  select r.id, t.id
  from load_r r
  join public.platform_tags t
    on t.name = (array['Load pilot', 'Load Indore', 'Load VIP'])[1 + (r.n / 3) % 3]
  where r.n % 3 = 0;
  insert into public.restaurant_notes (restaurant_id, body, pinned, created_at)
  select r.id, 'Load note ' || k || ' on ' || r.slug, k = 1,
         now() - make_interval(days => k * 7 + r.n % 7)
  from load_r r
  cross join generate_series(1, 5) as k
  where r.n % 5 = 3;

  -- Onboarding (SA-41): most have a menu, QR codes and a first bill, half a
  -- waiter; the rest stop at a step. Steps come hours apart, so a trial of a
  -- day has them done too, none of them in the future.
  insert into public.menu_categories (restaurant_id, name, created_at)
  select r.id, 'Mains', r.created_at + interval '2 hours' from load_r r where r.n % 7 <> 0;
  insert into public.menu_items (restaurant_id, category_id, name, price_paise, food_type, created_at)
  select c.restaurant_id, c.id, 'Dish ' || k, 15000 + k * 1000, 'veg',
         c.created_at + make_interval(mins => k)
  from public.menu_categories c
  join load_r r on r.id = c.restaurant_id
  cross join generate_series(1, 6) as k;
  insert into public.audit_logs (restaurant_id, actor_type, actor_label, action, created_at)
  select r.id, 'staff', 'Owner', 'table.qr_sheet_printed', r.created_at + interval '3 hours'
  from load_r r where r.n % 4 <> 0;
  insert into public.waiters (restaurant_id, full_name, created_at)
  select r.id, 'Load waiter', r.created_at + interval '4 hours' from load_r r where r.n % 2 = 0;
  insert into public.bills (
    restaurant_id, session_id, invoice_number, financial_year, invoice_seq, document_type,
    table_label_snapshot, line_items, restaurant_snapshot, gst_mode, gst_rate_bps,
    prices_include_tax, subtotal_paise, taxable_paise, grand_total_paise, generated_at
  )
  select s.restaurant_id, s.id, 'LOAD/' || r.n, '2026-27', 1, 'bill', '1', '[]', '{}', 'none', 0,
         false, 32000, 32000, 32000, r.created_at + interval '5 hours'
  from public.table_sessions s
  join load_r r on r.id = s.restaurant_id
  where r.profile <> 'never' and r.n % 6 <> 1;

  -- Support requests (SA-43): every status, some waiting more than a day.
  insert into public.support_requests (
    restaurant_id, created_by_name, created_by_role, topic, message, contact_method, contact,
    context, status, priority, created_at, updated_at, resolved_at
  )
  select r.id, 'Load owner', 'owner',
         (array['billing', 'menu', 'printing', 'orders_tables', 'staff', 'other'])[1 + (r.n / 6) % 6],
         'Load request on ' || r.slug || ': the bill printer prints blank pages after the update.',
         (array['call', 'whatsapp', 'email'])[1 + (r.n / 6) % 3],
         case when (r.n / 6) % 3 = 2 then 'owner' || r.n || '@load.test' else '9000000' || lpad(r.n::text, 3, '0') end,
         jsonb_build_object('page', '/admin/billing', 'browser', 'Chrome on Android'),
         (array['open', 'in_progress', 'waiting', 'resolved', 'resolved'])[1 + r.n % 5],
         (array['normal', 'high', 'normal', 'low'])[1 + (r.n / 6) % 4],
         now() - make_interval(hours => 2 + (r.n * 7) % 120),
         now() - make_interval(hours => 1 + (r.n * 7) % 60),
         case when r.n % 5 in (3, 4) then now() - make_interval(hours => 1 + (r.n * 7) % 60) end
  from load_r r
  where r.n % 6 = 2;
end
$$;
