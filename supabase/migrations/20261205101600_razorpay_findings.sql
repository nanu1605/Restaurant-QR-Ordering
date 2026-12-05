-- GST tax invoices, the team's screens in the Money group (docs/DECISIONS.md SA-111): what the
-- Razorpay check page reads. Razorpay retries a webhook for a day and then gives up, so the nightly
-- check and the charge counts Razorpay sends find money it moved that MenuMesh hasn't recorded;
-- this lists what they found and nobody has recorded or dismissed yet, for the team members who see
-- money (money.view), a page of 50 at a time, oldest first, with each kind's count. Recording and
-- dismissing stay with the functions that already do them (platform_record_razorpay_payment,
-- platform_record_razorpay_refund, platform_dismiss_razorpay_finding; money.record). Only reads; no
-- table changes.

-- p_filters: kind, one of
--   unrecorded_payment  payments Razorpay took that the nightly check flagged (an autopay charge, or
--                       a payment through a link) and nobody has recorded or dismissed;
--   unrecorded_refund   refunds Razorpay made of payments MenuMesh recorded, flagged the same way;
--   unmatched_refund    Razorpay refunds stored with no payment to match (its payment not recorded,
--                       the autopay set-up charge's, or another product's), not dismissed;
--   paid_count_gap      autopay subscriptions whose paid_count runs ahead of the payments recorded
--                       for them (private.razorpay_paid_count_gaps, which counts dismissals);
-- and page. Returns {kind, page, page_size, total, counts {each kind}, rows [{kind, razorpay_id (the
-- pay_, rfnd_ or sub_ id a dismissal names), restaurant_id, restaurant_name, restaurant_slug (null
-- when MenuMesh doesn't know whose it is), flag_kind (autopay or payment_link, for a payment),
-- razorpay_subscription_id, razorpay_invoice_id, razorpay_payment_link_id, razorpay_payment_id (a
-- refund's payment), amount_paise, at (when Razorpay took or gave back the money; a gap's: since
-- when it shows), found_at (when the check found it, or the refund was stored), paid_count and
-- recorded (a gap's)}]}.
create function public.platform_list_razorpay_findings(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_kind text;
  v_page int;
  v_page_size constant int := 50;
  v_counts jsonb;
  v_rows jsonb;
  v_total bigint;
begin
  perform private.require_platform_permission('money.view');
  perform private.assert_keys(v_filters, array['kind', 'page']);
  v_kind := coalesce(private.json_text(v_filters, 'kind'), 'unrecorded_payment');
  if v_kind not in ('unrecorded_payment', 'unrecorded_refund', 'unmatched_refund', 'paid_count_gap')
  then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  v_page := case
    when coalesce(jsonb_typeof(v_filters -> 'page'), 'null') = 'null' then 1
    else private.json_int(v_filters, 'page')
  end;
  if v_page < 1 or v_page > 10000 then
    perform private.fail('INVALID_INPUT', 'page');
  end if;

  with gaps as materialized (
    select g.razorpay_subscription_id, g.restaurant_id, g.paid_count, g.recorded, g.since
    from private.razorpay_paid_count_gaps() as g
  ),
  findings as (
    select 'unrecorded_payment' as kind, u.razorpay_payment_id as razorpay_id, u.restaurant_id,
      u.kind as flag_kind, u.razorpay_subscription_id, u.razorpay_invoice_id,
      u.razorpay_payment_link_id, null::text as razorpay_payment_id, u.amount_paise,
      u.paid_at as at, u.found_at, null::integer as paid_count, null::integer as recorded
    from public.razorpay_unrecorded_payments u
    where u.resolved_at is null
    union all
    select 'unrecorded_refund', u.razorpay_refund_id, u.restaurant_id, null, null, null, null,
      u.razorpay_payment_id, u.amount_paise, u.refunded_at, u.found_at, null, null
    from public.razorpay_unrecorded_refunds u
    where u.resolved_at is null
    union all
    select 'unmatched_refund', r.razorpay_refund_id, null, null, null, null, null,
      r.razorpay_payment_id, r.amount_paise, r.refunded_at, r.created_at, null, null
    from public.subscription_refunds r
    where r.payment_id is null
      and not exists (
        select 1 from public.razorpay_dismissals d
        where d.kind = 'unmatched_refund' and d.razorpay_id = r.razorpay_refund_id)
    union all
    select 'paid_count_gap', g.razorpay_subscription_id, g.restaurant_id, null,
      g.razorpay_subscription_id, null, null, null, null, g.since, g.since, g.paid_count, g.recorded
    from gaps g
  ),
  listed as (
    select f.*
    from findings f
    where f.kind = v_kind
  ),
  page as (
    select l.*
    from listed l
    order by coalesce(l.at, l.found_at), l.razorpay_id
    limit v_page_size offset (v_page - 1) * v_page_size
  )
  select
    (select count(*) from listed),
    (
      select jsonb_build_object(
        'unrecorded_payment', count(*) filter (where f.kind = 'unrecorded_payment'),
        'unrecorded_refund', count(*) filter (where f.kind = 'unrecorded_refund'),
        'unmatched_refund', count(*) filter (where f.kind = 'unmatched_refund'),
        'paid_count_gap', count(*) filter (where f.kind = 'paid_count_gap'))
      from findings f
    ),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', p.kind,
        'razorpay_id', p.razorpay_id,
        'restaurant_id', p.restaurant_id,
        'restaurant_name', r.name,
        'restaurant_slug', r.slug,
        'flag_kind', p.flag_kind,
        'razorpay_subscription_id', p.razorpay_subscription_id,
        'razorpay_invoice_id', p.razorpay_invoice_id,
        'razorpay_payment_link_id', p.razorpay_payment_link_id,
        'razorpay_payment_id', p.razorpay_payment_id,
        'amount_paise', p.amount_paise,
        'at', p.at,
        'found_at', p.found_at,
        'paid_count', p.paid_count,
        'recorded', p.recorded
      ) order by coalesce(p.at, p.found_at), p.razorpay_id)
      from page p
      left join public.restaurants r on r.id = p.restaurant_id
    ), '[]'::jsonb)
  into v_total, v_counts, v_rows;

  return jsonb_build_object(
    'kind', v_kind,
    'page', v_page,
    'page_size', v_page_size,
    'total', v_total,
    'counts', v_counts,
    'rows', v_rows
  );
end;
$$;

revoke execute on function public.platform_list_razorpay_findings(jsonb) from public, anon;
grant execute on function public.platform_list_razorpay_findings(jsonb) to authenticated;
