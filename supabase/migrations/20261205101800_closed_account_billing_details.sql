-- GST tax invoices, review of the screens (docs/DECISIONS.md SA-105, SA-94): the team (money.record)
-- may add or correct a closed account's billing details. Money can still arrive after an account
-- closes, and its Actions keep Record payment for it (SA-94); a payment recorded by hand needs the
-- billing details first (the owner's rule of 4 Dec 2026), and every account closed before GST
-- invoices began has none, so without this its payment could never be recorded. The details are
-- business records that stay when the personal data goes (W-21.4), so writing them after a close
-- leaves nothing for the removal to take, and an invoice made out without them can then be
-- corrected and reissued. The owner's own save still refuses a closed account (its logins are off
-- anyway). Each change is audited as before. No table changes.

-- public.platform_save_billing_details (20261205100000), without private.refuse_closed. The lock
-- stays: one save at a time, and none racing a close or the removal, which lock the row too.
create or replace function public.platform_save_billing_details(p_restaurant_id uuid, p_details jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('money.record');
  v_saved record;
begin
  perform 1 from public.restaurants r where r.id = p_restaurant_id for no key update;
  if not found then
    perform private.fail('RESTAURANT_NOT_FOUND');
  end if;

  select * into v_saved
  from private.save_billing_details(p_restaurant_id, p_details, v_admin.user_id);
  if v_saved.o_after is not null then
    perform private.audit_platform(
      v_admin, p_restaurant_id, 'billing_details.updated', 'restaurant_billing_details',
      p_restaurant_id, v_saved.o_before, v_saved.o_after
    );
  end if;
  return v_saved.o_details;
end;
$$;
