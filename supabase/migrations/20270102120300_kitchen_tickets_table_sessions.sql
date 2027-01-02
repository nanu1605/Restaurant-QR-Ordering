-- Kitchen tickets (20270102120000): the guests moved to another table.
-- In a file of its own: see 20270102120050.
create constraint trigger tickets_for_table_change
  after update of dining_table_id on public.table_sessions
  deferrable initially deferred
  for each row when (new.status = 'open' and new.dining_table_id <> old.dining_table_id)
  execute function private.make_tickets();
