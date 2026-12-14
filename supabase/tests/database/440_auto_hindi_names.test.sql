-- Automatic Hindi names (docs/DECISIONS.md HN-5 to HN-8): names never tried are
-- leased first, an automatic name is cleared by a rename, and guests get it
-- when the owner gave no Hindi name. Leasing and settling, and who may call
-- them: 691_hindi_names_lease.
begin;

create extension if not exists pgtap with schema extensions;

select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_restaurant('hi-440-a') as rest_a \gset
select tests.add_member(:'rest_a', 'manager', 'a_manager') as a_manager \gset
update public.restaurants set require_first_order_approval = false where id = :'rest_a';

select tests.create_ordering_fixture(:'rest_a', 'HI440A00000TABLE') as fx \gset
select
  :'fx'::jsonb ->> 'starters' as starters,
  :'fx'::jsonb ->> 'simple' as paneer,
  :'fx'::jsonb ->> 'variant_item' as butter_chicken
\gset

-- ─── Leasing ────────────────────────────────────────────────────────────────
select tests.as_service_role();
update public.menu_items set name_hi = 'बटर चिकन' where id = :'butter_chicken';

-- The categories, which go before the dishes, were tried just now; every dish
-- but one 13 hours ago.
update public.menu_categories set name_hi_auto_tried_at = now() where restaurant_id = :'rest_a';
update public.menu_items set name_hi_auto_tried_at = now() - interval '13 hours'
where restaurant_id = :'rest_a';
update public.menu_items set name_hi_auto_tried_at = null where id = :'paneer';
select is(
  (select array_agg(id) from public.menu_hindi_names_lease(:'rest_a', 1)),
  array[:'paneer'::uuid], 'never-tried names come first, and the limit holds'
);

-- ─── Storing ────────────────────────────────────────────────────────────────
-- A fill's batch, settled: the automatic names the checks below start from.
select public.menu_hindi_names_settle(jsonb_build_array(
  jsonb_build_object('kind', 'item', 'id', :'paneer', 'name', 'Paneer Tikka', 'name_hi', ' पनीर टिक्का '),
  jsonb_build_object('kind', 'category', 'id', :'starters', 'name', 'Starters', 'name_hi', 'स्टार्टर्स')
));

-- ─── Renames clear it ───────────────────────────────────────────────────────
select tests.authenticate_as(:'a_manager');
select public.admin_update_menu_item(:'paneer', '{"price_paise": 29000}');
select public.admin_update_category(:'starters', '{"is_active": true}');
select is(
  (select name_hi_auto from public.menu_items where id = :'paneer'),
  'पनीर टिक्का', 'a price change keeps the automatic name'
);
select is(
  (select name_hi_auto from public.menu_categories where id = :'starters'),
  'स्टार्टर्स', 'so does a visibility change'
);

select tests.as_service_role();
select public.customer_get_table('HI440A00000TABLE') as menu \gset
select is(
  (select c ->> 'name_hi' from jsonb_array_elements(:'menu'::jsonb -> 'menu') c
   where c ->> 'id' = :'starters'),
  'स्टार्टर्स', 'guests get the automatic category name'
);
select is(
  (select i ->> 'name_hi'
   from jsonb_array_elements(:'menu'::jsonb -> 'menu') c, jsonb_array_elements(c -> 'items') i
   where i ->> 'id' = :'paneer'),
  'पनीर टिक्का', 'and the automatic dish name'
);

update public.menu_items set name_hi_auto = 'बटर चिकन (ऑटो)' where id = :'butter_chicken';
select public.customer_get_table('HI440A00000TABLE') as menu \gset
select is(
  (select i ->> 'name_hi'
   from jsonb_array_elements(:'menu'::jsonb -> 'menu') c, jsonb_array_elements(c -> 'items') i
   where i ->> 'id' = :'butter_chicken'),
  'बटर चिकन', 'the owner''s Hindi name wins'
);

select public.customer_place_order(
  'HI440A00000TABLE', gen_random_uuid()::text, 'k' || replace(gen_random_uuid()::text, '-', ''),
  jsonb_build_array(tests.line(:'paneer'))
);
select is(
  (select i ->> 'name_hi'
   from jsonb_array_elements(public.customer_get_session('HI440A00000TABLE') -> 'session' -> 'rounds') r,
        jsonb_array_elements(r -> 'items') i),
  'पनीर टिक्का', 'the orders page gets the automatic name'
);

select tests.authenticate_as(:'a_manager');
select public.admin_save_menu_item(jsonb_build_object(
  'id', :'paneer', 'category_id', :'starters', 'name', 'Paneer Tikka Masala',
  'food_type', 'veg', 'price_paise', 29000
));
select public.admin_update_category(:'starters', '{"name": "Snacks"}');
select is(
  (select name_hi_auto_tried_at from public.menu_items where id = :'paneer'), null,
  'a renamed dish counts as never tried'
);
select is(
  (select name_hi_auto from public.menu_items where id = :'paneer'), null,
  'renaming a dish clears its automatic name'
);
select is(
  (select name_hi_auto from public.menu_categories where id = :'starters'), null,
  'and renaming a category'
);

select * from finish();
rollback;
