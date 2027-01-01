-- Kitchen tickets (20270102120000): an accepted order makes its tickets. This trigger and those in the
-- next three files fire at commit, when every dish of the order is in and the transaction has its other
-- locks. What doesn't concern a ticket never gets as far as the function.
-- In a file of its own: see 20270102120050.
create constraint trigger tickets_for_new_order
  after insert on public.orders
  deferrable initially deferred
  for each row when (new.status = 'accepted')
  execute function private.make_tickets();
create constraint trigger tickets_for_approved_order
  after update of status on public.orders
  deferrable initially deferred
  for each row when (old.status = 'pending_approval' and new.status = 'accepted')
  execute function private.make_tickets();
