import 'server-only';

import { cache } from 'react';

import { createClient } from '@/lib/supabase/server';
import type { Tables } from '@/types/database';

import type { KitchenSetup } from './kitchen';

export type RestaurantSettings = Pick<
  Tables<'restaurants'>,
  | 'id'
  | 'name'
  | 'slug'
  | 'legal_name'
  | 'address_line'
  | 'city'
  | 'state'
  | 'pincode'
  | 'phone'
  | 'email'
  | 'logo_path'
  | 'accent_color'
  | 'gstin'
  | 'fssai_license'
  | 'gst_mode'
  | 'gst_rate_bps'
  | 'prices_include_tax'
  | 'service_charge_enabled'
  | 'service_charge_bps'
  | 'packing_charge_paise'
  | 'invoice_prefix'
  | 'bill_footer_text'
  | 'paper_width'
  | 'show_upi_qr_on_bill'
  | 'upi_vpa'
  | 'upi_payee_name'
  | 'require_first_order_approval'
  | 'customer_cancel_window_seconds'
  | 'max_tables_per_waiter'
  | 'staff_can_remove_served_items'
  | 'print_waiter_on_bill'
  | 'reopen_window_minutes'
  | 'business_day_start_hour'
  | 'timezone'
  | 'updated_at'
>;

const COLUMNS =
  'id, name, slug, legal_name, address_line, city, state, pincode, phone, email, logo_path, accent_color, gstin, fssai_license, gst_mode, gst_rate_bps, prices_include_tax, service_charge_enabled, service_charge_bps, packing_charge_paise, invoice_prefix, bill_footer_text, paper_width, show_upi_qr_on_bill, upi_vpa, upi_payee_name, require_first_order_approval, customer_cancel_window_seconds, max_tables_per_waiter, staff_can_remove_served_items, print_waiter_on_bill, reopen_window_minutes, business_day_start_hour, timezone, updated_at';

/** The signed-in member's restaurant settings (RLS-scoped), once per request. */
export const getRestaurantSettings = cache(
  async (restaurantId: string): Promise<RestaurantSettings> => {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('restaurants')
      .select(COLUMNS)
      .eq('id', restaurantId)
      .single();
    if (error) throw new Error(`Could not load restaurant settings: ${error.message}`);
    return data;
  },
);

/** The Kitchen tickets tab: the switch, the stations, and each menu category's (P11-24). */
export async function getKitchenSetup(restaurantId: string): Promise<KitchenSetup> {
  const supabase = await createClient();
  const [restaurant, stations, categories] = await Promise.all([
    supabase.from('restaurants').select('kitchen_tickets_enabled').eq('id', restaurantId).single(),
    supabase
      .from('kitchen_stations')
      .select('id, name')
      .eq('restaurant_id', restaurantId)
      // As the database finds the first one.
      .order('sort_order')
      .order('created_at')
      .order('id'),
    supabase
      .from('menu_categories')
      .select('id, name, is_active, kitchen_station_id, prints_ticket')
      .eq('restaurant_id', restaurantId)
      .order('is_active', { ascending: false })
      .order('sort_order')
      .order('created_at'),
  ]);
  for (const { error } of [restaurant, stations, categories]) {
    if (error) throw new Error(`Could not load the kitchen tickets settings: ${error.message}`);
  }
  return {
    enabled: restaurant.data!.kitchen_tickets_enabled,
    stations: stations.data!,
    categories: categories.data!.map((category) => ({
      id: category.id,
      name: category.name,
      isActive: category.is_active,
      stationId: category.kitchen_station_id,
      printsTicket: category.prints_ticket,
    })),
  };
}
