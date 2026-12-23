-- Every bill gets a private web link, /t/<share_code>/bill (spec §9.2, §9.3 customer_get_bill;
-- docs/DECISIONS.md P11-20): staff send it from the restaurant's own WhatsApp, the guest can save
-- it from the orders page, and whoever opens it sees the customer copy for 30 days.

-- ─── The code ───────────────────────────────────────────────────────────────
-- The same shape as dining_tables.qr_token: 16 random base62 characters (about 95 bits). The
-- default runs once a row, so the bills made before this get a code each too.
alter table public.bills
  add column share_code text not null default private.random_base62(16) unique
    check (share_code ~ '^[A-Za-z0-9]{16}$');

-- ─── Document ───────────────────────────────────────────────────────────────
-- As in 20260917100200_bill_payments_and_void, plus the code: admin_get_bill gives it to staff and
-- customer_get_session to the phone that ordered.
create or replace function private.bill_document(p_bill public.bills)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_bill.id,
    'is_sample', false,
    'session_id', p_bill.session_id,
    'invoice_number', p_bill.invoice_number,
    'document_type', p_bill.document_type,
    'status', p_bill.status,
    'payment_status', p_bill.payment_status,
    'table_label', p_bill.table_label_snapshot,
    'waiter_name', p_bill.waiter_name_snapshot,
    'generated_at', p_bill.generated_at,
    'generated_by_name', (
      select m.display_name from public.restaurant_members m
      where m.restaurant_id = p_bill.restaurant_id and m.user_id = p_bill.generated_by
    ),
    'lines', p_bill.line_items,
    'restaurant', p_bill.restaurant_snapshot,
    'gst_mode', p_bill.gst_mode,
    'gst_rate_bps', p_bill.gst_rate_bps,
    'prices_include_tax', p_bill.prices_include_tax,
    'subtotal_paise', p_bill.subtotal_paise,
    'discount_type', p_bill.discount_type,
    'discount_value', p_bill.discount_value,
    'discount_paise', p_bill.discount_paise,
    'discount_reason', p_bill.discount_reason,
    'service_charge_bps', p_bill.service_charge_bps,
    'service_charge_paise', p_bill.service_charge_paise,
    'taxable_paise', p_bill.taxable_paise,
    'cgst_paise', p_bill.cgst_paise,
    'sgst_paise', p_bill.sgst_paise,
    'total_tax_paise', p_bill.total_tax_paise,
    'round_off_paise', p_bill.round_off_paise,
    'grand_total_paise', p_bill.grand_total_paise,
    'print_count', p_bill.print_count,
    'paid_at', p_bill.paid_at,
    'void_reason', p_bill.void_reason,
    'voided_at', p_bill.voided_at,
    'voided_by_name', (
      select m.display_name from public.restaurant_members m
      where m.restaurant_id = p_bill.restaurant_id and m.user_id = p_bill.voided_by
    ),
    'share_code', p_bill.share_code
  );
$$;

-- ─── The bill behind a link ─────────────────────────────────────────────────
-- Null, and never an error (an old link must not fill the database's log), for a code that isn't
-- one, a bill made more than 30 days ago and a closed restaurant. The name and logo are the bill's
-- own, the accent colour is today's. The bill is the customer copy customer_get_session returns
-- (20261013100000_customer_bill); of a voided one nothing but `cancelled` leaves the database.
create function public.customer_get_bill(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'restaurant', jsonb_build_object(
      'name', b.restaurant_snapshot -> 'name',
      'logo_path', b.restaurant_snapshot -> 'logo_path',
      'accent_color', r.accent_color
    ),
    'timezone', r.timezone,
    'valid_until', b.generated_at + interval '30 days',
    'cancelled', b.status = 'void',
    'bill', case when b.status <> 'void' then
      (private.bill_document(b) - 'session_id') || jsonb_build_object(
        'id', null, 'generated_by_name', null, 'voided_by_name', null,
        'discount_reason', null, 'void_reason', null, 'print_count', 0
      )
    end,
    'print', case when b.status <> 'void' then
      private.bill_print_settings(r) || jsonb_build_object('upi', null)
    end
  )
  from public.bills b
  join public.restaurants r on r.id = b.restaurant_id
  where b.share_code = p_code
    and b.generated_at + interval '30 days' > now()
    and r.status <> 'closed';
$$;

revoke execute on function public.customer_get_bill(text) from public, anon, authenticated;
grant execute on function public.customer_get_bill(text) to service_role;
