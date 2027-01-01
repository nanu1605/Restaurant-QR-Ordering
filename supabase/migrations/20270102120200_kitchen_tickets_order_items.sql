-- Kitchen tickets (20270102120000): a dish was taken off, all or some of it, or a manager set one back
-- that was ready or served. In a file of its own: see 20270102120050.
create constraint trigger tickets_for_dish_change
  after update of status, quantity on public.order_items
  deferrable initially deferred
  for each row when (
    new.quantity < old.quantity
    or (new.status in ('cancelled', 'removed') and old.status not in ('cancelled', 'removed'))
    or (new.status in ('placed', 'preparing') and old.status in ('ready', 'served'))
  )
  execute function private.make_tickets();
