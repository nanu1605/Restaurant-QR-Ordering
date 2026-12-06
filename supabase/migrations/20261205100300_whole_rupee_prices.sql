-- Whole-rupee prices (docs/DECISIONS.md SA-104; the owner's choice, 2026-12-04): a plan's prices,
-- a team deal's price and the setup fee and its discount are whole rupees from now on, so the GST
-- on each charge splits into CGST and SGST of exactly 9% each (the plan's issue 9 and section B).
-- Each table refuses a price with paise as it is set or changed, whoever writes it. A price stored
-- with paise before this stays until it is changed: saving the rest of its row, or a payment that
-- uses up a deal's charges, still works. Offer prices are whole rupees already
-- (private.offer_price_paise), platform_set_deal refuses paise in a custom price, and a deal's list
-- price is its plan's; the app's forms check the same first (src/features/platform/schemas.ts).

-- INVALID_INPUT with the column as DETAIL, the field the functions' own checks name. The trigger's
-- arguments are the price columns; a value counts only when it is new or changed.
create function private.refuse_paise_prices()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new jsonb := to_jsonb(new);
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) end;
  v_column text;
begin
  foreach v_column in array tg_argv loop
    if (v_new -> v_column) is distinct from (v_old -> v_column)
       and (v_new ->> v_column)::bigint % 100 <> 0 then
      perform private.fail('INVALID_INPUT', v_column);
    end if;
  end loop;
  return new;
end;
$$;

create trigger whole_rupee_prices
  before insert or update of price_monthly_paise, price_yearly_paise on public.plans
  for each row execute function private.refuse_paise_prices('price_monthly_paise', 'price_yearly_paise');

create trigger whole_rupee_prices
  before insert or update of price_paise on public.subscription_deals
  for each row execute function private.refuse_paise_prices('price_paise');

create trigger whole_rupee_prices
  before insert or update of setup_fee_paise, setup_fee_discount_paise on public.platform_settings
  for each row execute function private.refuse_paise_prices('setup_fee_paise', 'setup_fee_discount_paise');

revoke execute on function private.refuse_paise_prices() from public, anon, authenticated;
