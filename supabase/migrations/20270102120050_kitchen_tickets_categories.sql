-- Kitchen tickets (20270102120000): each category's station. Written only by admin_save_kitchen_tickets.
--
-- This file and the next four each change one table that is in use, in a transaction of their own. Such
-- a change waits until nobody uses the table, and keeps the next ones out. One transaction for several
-- tables would hold one while it waits for another, and an order on its way may hold them the other way
-- round: a deadlock.
alter table public.menu_categories
  -- Null: the first station.
  add column kitchen_station_id uuid,
  -- False: its dishes are on no ticket.
  add column prints_ticket boolean not null default true,
  add constraint menu_categories_kitchen_station_fkey
    foreign key (restaurant_id, kitchen_station_id)
    references public.kitchen_stations (restaurant_id, id) on delete set null (kitchen_station_id);
