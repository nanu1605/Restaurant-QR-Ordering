-- Kitchen tickets (20270102120000): voiding a takeaway order's bill calls the order off, unless it is
-- opened again or was handed over (private.ticket_dishes). Its dishes keep their status, since the void
-- bill still lists them. A dine-in bill comes after the food, so voiding one is nothing to the kitchen.
-- In a file of its own: see 20270102120050.
create constraint trigger tickets_for_void_bill
  after update of status on public.bills
  deferrable initially deferred
  for each row when (
    new.order_type = 'takeaway' and new.status = 'void' and old.status <> 'void'
  )
  execute function private.make_tickets();
