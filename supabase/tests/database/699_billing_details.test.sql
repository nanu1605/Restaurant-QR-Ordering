-- Billing details for GST invoices (docs/DECISIONS.md SA-105): the GST state codes, the GSTIN
-- check with its check character, the checks on every field, who saves and who reads a
-- restaurant's details, the audit rows, closed accounts (the owner's save refused, the team's
-- allowed: money can still arrive), and that the details stay after a closed account's personal
-- data goes. Restaurants here are named sa699-*.
begin;
select no_plan();

-- ─── Fixtures ───────────────────────────────────────────────────────────────
select tests.create_restaurant('sa699-cafe') as cafe \gset
select tests.create_restaurant('sa699-other') as other \gset
select tests.add_member(:'cafe', 'owner', 'sa699owner') as owner \gset
select tests.add_member(:'cafe', 'manager', 'sa699mgr') as manager \gset
select tests.add_member(:'other', 'owner', 'sa699other') as other_owner \gset
select tests.create_platform_admin('sa699-admin@example.test') as admin \gset
select tests.create_platform_admin('sa699-finance@example.test') as finance \gset
select tests.create_platform_admin('sa699-sales@example.test') as sales \gset
select tests.create_platform_admin('sa699-support@example.test') as support \gset
update public.platform_admins set role = 'finance' where user_id = :'finance';
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'support' where user_id = :'support';
-- Something else in the restaurant's log, which its manager keeps reading.
insert into public.audit_logs (restaurant_id, actor_type, actor_user_id, actor_role, actor_label,
  action, entity_type, entity_id)
values (:'cafe', 'staff', :'owner', 'owner', 'Sa699owner', 'settings.updated', 'restaurant', :'cafe');

-- What the forms send; each refusal below changes one field of it.
select '{"legal_name": "Sa699 Foods LLP", "trade_name": "Sa699 Cafe",
  "gstin": "27AAPFU0939F1ZV", "address_line1": "1 Mall Road", "address_line2": "Camp",
  "city": "Pune", "state_code": "27", "pincode": "411001", "is_sez": false}'::jsonb as details \gset
-- GSTINs with the right check character for an unknown code and for an old one.
select '99AAPFU0939F1Z' || private.gstin_check_character('99AAPFU0939F1Z') as gstin_99,
  '28AAPFU0939F1Z' || private.gstin_check_character('28AAPFU0939F1Z') as gstin_28 \gset

-- ─── GST state codes ────────────────────────────────────────────────────────
select is((select count(*)::int from public.gst_states), 39, '01 to 38, and 97');
select is(
  (select array_agg(code order by code) from public.gst_states where not selectable),
  array['25', '28'], 'only the old codes 25 and 28 are never offered'
);
select is(
  (select name from public.gst_states where code = '23'), 'Madhya Pradesh', 'MenuMesh''s state'
);
select ok((select bool_and(private.printable_line(name)) from public.gst_states),
  'every name prints');
select is(
  (select array_agg(name order by code) from public.gst_states where code in ('25', '28', '37')),
  array['Daman and Diu', 'Andhra Pradesh', 'Andhra Pradesh'],
  'the old codes print plain names: the code beside the name tells 28 from 37'
);
select throws_ok(
  $$insert into public.gst_states (code, name, kind, selectable) values ('98', 'Gujarat', 'state', true)$$,
  '23505', null, 'the names offered are unique'
);
-- A state as written in a restaurant's free-text address: the same cases as
-- tests/unit/billing-details.test.ts.
select is(
  array[
    private.gst_state_code_from_name('Madhya Pradesh'),
    private.gst_state_code_from_name('  madhya   pradesh. '),
    private.gst_state_code_from_name('MP'),
    private.gst_state_code_from_name('Jammu & Kashmir'),
    private.gst_state_code_from_name('Orissa'),
    private.gst_state_code_from_name('Andaman & Nicobar Islands'),
    private.gst_state_code_from_name('Daman and Diu'),
    private.gst_state_code_from_name('Andhra Pradesh'),
    private.gst_state_code_from_name(E'Gujarat\n')
  ],
  array['23', '23', '23', '01', '21', '35', '26', '37', '24'],
  'a free-text state names its code: case, spaces, "&" and the usual short forms don''t matter'
);
select is(
  array[
    private.gst_state_code_from_name('मध्य प्रदेश'),
    private.gst_state_code_from_name('Atlantis'),
    private.gst_state_code_from_name(''),
    private.gst_state_code_from_name(null)
  ],
  array[null, null, null, null]::text[],
  'and none for one it doesn''t name'
);
-- private.gstin_valid writes the codes out: they must be the table's.
select is(
  (select array_agg(c order by c)
   from (select lpad(n::text, 2, '0') as c from generate_series(0, 99) as n) as codes
   where private.gstin_valid(c || 'AAPFU0939F1Z' || private.gstin_check_character(c || 'AAPFU0939F1Z'))),
  (select array_agg(code order by code) from public.gst_states),
  'a GSTIN''s state code is one of the table''s, 25 and 28 included'
);

-- ─── The GSTIN check ────────────────────────────────────────────────────────
-- The same cases as tests/unit/billing-details.test.ts.
select is(private.gstin_check_character('27AAPFU0939F1Z'), 'V', 'the worked example''s check character');
select is(private.gstin_check_character('23AAHCJ6800H1Z'), 'S', 'MenuMesh''s check character');
select ok(private.gstin_valid('27AAPFU0939F1ZV'), 'the worked example passes');
select ok(private.gstin_valid('23AAHCJ6800H1ZS'), 'MenuMesh''s own GSTIN passes');
select ok(not private.gstin_valid('27AAPFU0939F1ZW'), 'a wrong check character fails');
select ok(not private.gstin_valid('23AAHCJ6800H1ZT'), 'and on MenuMesh''s too');
select ok(not private.gstin_valid(:'gstin_99'),
  'an unknown state code fails, with its right check character');
select ok(
  not private.gstin_valid('00AAPFU0939F1Z' || private.gstin_check_character('00AAPFU0939F1Z')),
  'and 00'
);
select ok(not private.gstin_valid('27aapfu0939f1zv'), 'lower case fails: the savers upper-case it');
select ok(not private.gstin_valid('27AAPFU0939F1ZV1'), 'sixteen characters fail');
select ok(not private.gstin_valid('27AAPFU0939F0ZV'), 'entity number 0 fails the pattern');
select ok(not private.gstin_valid('27AAPFU0939F1YV'), 'a 14th character other than Z fails');
select ok(not private.gstin_valid(null), 'null is not a GSTIN');
select is(private.gstin_check_character('27AAPFU0939F1'), null, 'no check character for 13');

-- ─── The owner saves ────────────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select public.admin_save_billing_details(jsonb_build_object(
  'legal_name', '  Sa699   Foods  LLP ', 'trade_name', 'Sa699 Cafe', 'gstin', ' 27aapfu0939f1zv ',
  'address_line1', '1 Mall Road', 'address_line2', ' ', 'city', 'Pune', 'state_code', '27',
  'pincode', '411 001', 'is_sez', false
)) as saved \gset
select is(
  :'saved'::jsonb - array['created_at', 'updated_at'],
  jsonb_build_object('restaurant_id', :'cafe'::uuid, 'legal_name', 'Sa699 Foods LLP',
    'trade_name', 'Sa699 Cafe', 'gstin', '27AAPFU0939F1ZV', 'address_line1', '1 Mall Road',
    'address_line2', null, 'city', 'Pune', 'state_code', '27', 'pincode', '411001',
    'is_sez', false),
  'saved, tidied: spaces, the GSTIN upper case, the PIN code without its space, blanks empty'
);
select is(
  (select row(restaurant_id, actor_type, actor_user_id, actor_role, entity_type, entity_id,
     before, after)::text
   from public.audit_logs where action = 'billing_details.updated' and restaurant_id = :'cafe'),
  row(:'cafe'::uuid, 'staff', :'owner'::uuid, 'owner', 'restaurant_billing_details', :'cafe'::uuid,
    null::jsonb, '{"legal_name": "Sa699 Foods LLP", "trade_name": "Sa699 Cafe",
      "gstin": "27AAPFU0939F1ZV", "address_line1": "1 Mall Road", "address_line2": null,
      "city": "Pune", "state_code": "27", "pincode": "411001", "is_sez": false}'::jsonb)::text,
  'the first save is audited as the owner, with every field'
);
select tests.clear_auth();
select is((select updated_by from public.restaurant_billing_details where restaurant_id = :'cafe'),
  :'owner'::uuid, 'who saved it');

select tests.authenticate_as(:'owner');
select public.admin_save_billing_details(:'details'::jsonb || '{"address_line2": "Camp Area"}');
select is(
  (select row(before, after)::text from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'cafe' and before is not null),
  row('{"address_line2": null}'::jsonb, '{"address_line2": "Camp Area"}'::jsonb)::text,
  'a later save audits only what changed'
);
select public.admin_save_billing_details(:'details'::jsonb || '{"address_line2": "Camp Area"}');
select is(
  (select count(*)::int from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'cafe'),
  2, 'nothing changed, nothing audited'
);
select is(
  public.admin_save_billing_details(
    :'details'::jsonb - 'trade_name' - 'address_line2' - 'is_sez' - 'gstin' || '{"state_code": "23"}'
  ) - array['restaurant_id', 'created_at', 'updated_at', 'legal_name', 'address_line1', 'city', 'pincode'],
  '{"trade_name": null, "address_line2": null, "is_sez": false, "gstin": null, "state_code": "23"}'::jsonb,
  'a missing key is empty: an unregistered restaurant in Madhya Pradesh'
);

-- ─── Refused values ─────────────────────────────────────────────────────────
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"legal_name": "  "}'), 'P0001', 'INVALID_INPUT', 'a legal name');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb - 'legal_name'), 'P0001', 'INVALID_INPUT', 'a legal name, always');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('legal_name', repeat('a', 161))), 'P0001', 'INVALID_INPUT',
  'of 160 characters at most');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"legal_name": "आशा फूड्स"}'), 'P0001', 'INVALID_INPUT',
  'Devanagari is refused: the invoice prints English letters only');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"trade_name": "Café 🌸"}'), 'P0001', 'INVALID_INPUT',
  'an accent or emoji too');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('address_line1', '1 Mall' || chr(27) || '[31m Road')),
  'P0001', 'INVALID_INPUT', 'a control character too');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"address_line2": "Near the ghāṭ"}'), 'P0001', 'INVALID_INPUT',
  'in every printed field');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"city": "  "}'), 'P0001', 'INVALID_INPUT', 'a city');
-- White space of any kind is no value: a tab or a line break alone is refused, as spaces are.
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('legal_name', E'\t')), 'P0001', 'INVALID_INPUT',
  'a legal name that is only a tab');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('address_line1', E'\n')), 'P0001', 'INVALID_INPUT',
  'an address that is only a line break');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('city', E' \r\n\t ')), 'P0001', 'INVALID_INPUT',
  'a city of white space');
-- The details saved last, with tabs and line breaks around and inside them: the same details, so
-- nothing changes (and nothing is audited).
select is(
  (select row(d ->> 'legal_name', d ->> 'trade_name', d ->> 'address_line1', d ->> 'city')::text
   from public.admin_save_billing_details(:'details'::jsonb - 'address_line2' - 'is_sez' - 'gstin'
     || jsonb_build_object('state_code', '23', 'legal_name', E'\tSa699 Foods\nLLP\n',
       'trade_name', E'\t', 'address_line1', E'1 Mall\tRoad ', 'city', E'\nPune')) as d),
  row('Sa699 Foods LLP', null::text, '1 Mall Road', 'Pune')::text,
  'tabs and line breaks are tidied like spaces: one line, nothing at either end'
);
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"gstin": "27AAPFU0939F1ZW"}'), 'P0001', 'GSTIN_INVALID',
  'a wrong check character');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || jsonb_build_object('gstin', :'gstin_99')),
  'P0001', 'GSTIN_INVALID', 'an unknown state code in the GSTIN');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"gstin": "27AAPFU0939F1Z"}'), 'P0001', 'GSTIN_INVALID', 'a short GSTIN');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"state_code": "23"}'), 'P0001', 'GSTIN_STATE_MISMATCH',
  'the state is the GSTIN''s own');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"state_code": "99"}'), 'P0001', 'INVALID_INPUT', 'a known state code');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb - 'gstin' || '{"state_code": "28"}'), 'P0001', 'INVALID_INPUT',
  'an old code only with a GSTIN that has it');
select is(
  public.admin_save_billing_details(:'details'::jsonb || jsonb_build_object(
    'gstin', :'gstin_28', 'state_code', '28')) ->> 'state_code',
  '28', 'which is accepted'
);
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"pincode": "011001"}'), 'P0001', 'INVALID_INPUT', 'a 6-digit PIN code');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb - 'gstin' || '{"is_sez": true}'), 'P0001', 'SEZ_NEEDS_GSTIN',
  'an SEZ unit has a GSTIN');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"is_sez": "yes"}'), 'P0001', 'INVALID_INPUT', 'SEZ is true or false');
select throws_ok(format('select public.admin_save_billing_details(%L)',
  :'details'::jsonb || '{"phone": "9876500699"}'), 'P0001', 'INVALID_INPUT', 'unknown keys');
select throws_ok('select public.admin_save_billing_details(''[]'')', 'P0001', 'INVALID_INPUT',
  'the details are an object');
select is(
  public.admin_save_billing_details(:'details'::jsonb || '{"is_sez": true}') ->> 'is_sez', 'true',
  'an SEZ unit with its GSTIN'
);
select throws_ok(format('update public.restaurant_billing_details set city = %L', 'Mumbai'),
  '42501', null, 'no direct writes, even for the owner');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L)',
  :'other', 'X', 'Y', 'Z', '23', '452001'), '42501', null, 'nor inserts');
select tests.clear_auth();

-- The table holds the same rules for any other writer.
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L)',
  :'other', 'Café', '1 Road', 'Indore', '23', '452001'), '23514', null, 'the table refuses non-ASCII');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L, %L)',
  :'other', 'Other', '27AAPFU0939F1ZW', '1 Road', 'Indore', '27', '452001'), '23514', null,
  'a GSTIN with a wrong check character');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, gstin, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L, %L)',
  :'other', 'Other', '27AAPFU0939F1ZV', '1 Road', 'Indore', '23', '452001'), '23514', null,
  'a state other than the GSTIN''s');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode, is_sez) values (%L, %L, %L, %L, %L, %L, true)',
  :'other', 'Other', '1 Road', 'Indore', '23', '452001'), '23514', null, 'an SEZ without a GSTIN');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L)',
  :'other', ' ', '1 Road', 'Indore', '23', '452001'), '23514', null, 'a blank legal name');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L)',
  :'other', 'Other', ' 1 Road', 'Indore', '23', '452001'), '23514', null,
  'a space at the start of a printed field');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, trade_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L, %L)',
  :'other', 'Other', 'Other ', '1 Road', 'Indore', '23', '452001'), '23514', null,
  'or at its end');
select throws_ok(format(
  'insert into public.restaurant_billing_details (restaurant_id, legal_name, address_line1, city, state_code, pincode) values (%L, %L, %L, %L, %L, %L)',
  :'other', 'Other', '1 Road', E'In\tdore', '23', '452001'), '23514', null, 'or a tab inside it');

-- ─── Who saves ──────────────────────────────────────────────────────────────
select tests.authenticate_as(:'manager');
select throws_ok(format('select public.admin_save_billing_details(%L)', :'details'),
  'P0001', 'FORBIDDEN', 'a manager cannot');
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok(format('select public.admin_save_billing_details(%L)', :'details'),
  'P0001', 'FORBIDDEN', 'the owner''s function is the owner''s');
select tests.authenticate_as(:'other_owner');
select is(public.admin_save_billing_details(:'details'::jsonb || '{"legal_name": "Other Foods"}')
  ->> 'restaurant_id', :'other', 'another owner saves their own restaurant''s');
select tests.clear_auth();
select is(
  (select legal_name from public.restaurant_billing_details where restaurant_id = :'cafe'),
  'Sa699 Foods LLP', 'and leaves this one''s alone'
);
select tests.as_anon();
select throws_ok(format('select public.admin_save_billing_details(%L)', :'details'),
  '42501', null, 'anon cannot call it');
select tests.clear_auth();

-- The team, with money.record.
select tests.authenticate_as_platform_admin(:'finance');
select is(
  public.platform_save_billing_details(:'cafe', :'details'::jsonb || '{"city": "Pune City"}')
    ->> 'city',
  'Pune City', 'Finance saves a restaurant''s details'
);
select is(
  (select row(restaurant_id, actor_type, actor_user_id, entity_type, before, after)::text
   from public.audit_logs
   where action = 'billing_details.updated' and actor_user_id = :'finance'),
  row(:'cafe'::uuid, 'platform_admin', :'finance'::uuid, 'restaurant_billing_details',
    '{"city": "Pune", "is_sez": true}'::jsonb, '{"city": "Pune City", "is_sez": false}'::jsonb)::text,
  'audited as the team member, with what changed'
);
select throws_ok(format('select public.platform_save_billing_details(%L, %L)',
  gen_random_uuid(), :'details'), 'P0001', 'RESTAURANT_NOT_FOUND', 'a restaurant that exists');
select throws_ok(format('select public.platform_save_billing_details(%L, %L)',
  :'cafe', :'details'::jsonb || '{"gstin": "27AAPFU0939F1ZW"}'), 'P0001', 'GSTIN_INVALID',
  'with the same checks');
select tests.authenticate_as_platform_admin(:'admin');
select lives_ok(format('select public.platform_save_billing_details(%L, %L)', :'cafe', :'details'),
  'an Admin may');
select tests.authenticate_as_platform_admin(:'sales');
select throws_ok(format('select public.platform_save_billing_details(%L, %L)', :'cafe', :'details'),
  'P0001', 'FORBIDDEN', 'Sales may not');
select tests.authenticate_as_platform_admin(:'support');
select throws_ok(format('select public.platform_save_billing_details(%L, %L)', :'cafe', :'details'),
  'P0001', 'FORBIDDEN', 'nor Support');
select tests.authenticate_as_platform_admin(:'finance', 'aal1');
select throws_ok(format('select public.platform_save_billing_details(%L, %L)', :'cafe', :'details'),
  'P0001', 'MFA_REQUIRED', 'the second factor first');
select tests.authenticate_as(:'owner');
select throws_ok(format('select public.platform_save_billing_details(%L, %L)', :'cafe', :'details'),
  'P0001', 'FORBIDDEN', 'an owner uses their own function');
select tests.clear_auth();

-- ─── Who reads ──────────────────────────────────────────────────────────────
select tests.authenticate_as(:'owner');
select is(
  (select array_agg(restaurant_id) from public.restaurant_billing_details),
  array[:'cafe'::uuid], 'the owner reads their restaurant''s, not another''s'
);
select is((select count(*)::int from public.gst_states), 39, 'and the state codes');
select is(
  (select count(*)::int from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'cafe'),
  7, 'and the changes in the audit log'
);
select tests.authenticate_as(:'manager');
select is((select count(*)::int from public.restaurant_billing_details), 0, 'a manager reads none');
select is(
  (select count(*)::int from public.audit_logs where entity_type = 'restaurant_billing_details'),
  0, 'nor their changes in the audit log'
);
select ok(
  (select count(*) from public.audit_logs where restaurant_id = :'cafe') > 0,
  'though the rest of the log stays theirs'
);
select tests.authenticate_as(:'other_owner');
select is(
  (select array_agg(restaurant_id) from public.restaurant_billing_details),
  array[:'other'::uuid], 'another owner reads only theirs'
);
select tests.authenticate_as_platform_admin(:'finance');
select is((select count(*)::int from public.restaurant_billing_details
  where restaurant_id in (:'cafe', :'other')), 2, 'Finance reads them (money.view)');
select tests.authenticate_as_platform_admin(:'admin');
select is((select count(*)::int from public.restaurant_billing_details
  where restaurant_id in (:'cafe', :'other')), 2, 'so does an Admin');
select tests.authenticate_as_platform_admin(:'sales');
select is((select count(*)::int from public.restaurant_billing_details), 0, 'Sales reads none');
select tests.authenticate_as_platform_admin(:'support');
select is((select count(*)::int from public.restaurant_billing_details), 0, 'nor Support');
select tests.authenticate_as_platform_admin(:'admin', 'aal1');
select is((select count(*)::int from public.restaurant_billing_details), 0,
  'nor anyone without the second factor');
select tests.as_anon();
select throws_ok('select count(*) from public.restaurant_billing_details', '42501', null,
  'anon reads nothing');
select throws_ok('select count(*) from public.gst_states', '42501', null, 'not even the states');
select tests.clear_auth();

-- A support session acts as a manager: none of this.
select tests.authenticate_as(:'owner');
select public.admin_allow_support_access(1);
select tests.authenticate_as_platform_admin(:'support');
select public.platform_start_support_session(:'cafe', 'Priya');
select is((select count(*)::int from public.restaurant_billing_details), 0,
  'a support session reads no billing details');
select is(
  (select count(*)::int from public.audit_logs where entity_type = 'restaurant_billing_details'),
  0, 'nor their changes'
);
select throws_ok(format('select public.admin_save_billing_details(%L)', :'details'),
  'P0001', 'FORBIDDEN', 'and saves none');
select public.platform_end_support_session();
select tests.clear_auth();

-- ─── Closed accounts ────────────────────────────────────────────────────────
-- A tab left open: the owner's login still on, the account closed meanwhile.
update public.restaurants set status = 'closed', suspended_reason = 'Account closed'
where id = :'other';
select tests.authenticate_as(:'other_owner');
select throws_ok(format('select public.admin_save_billing_details(%L)', :'details'),
  'P0001', 'RESTAURANT_CLOSED', 'a closed account''s owner cannot save');
-- The team still can: money can arrive after closing, and its payment needs them (SA-94).
select tests.authenticate_as_platform_admin(:'finance');
select is(
  public.platform_save_billing_details(:'other',
    :'details'::jsonb || '{"legal_name": "Other Foods LLP"}') ->> 'legal_name',
  'Other Foods LLP', 'the team corrects a closed account''s details'
);
select is(
  (select row(actor_type, actor_user_id, before, after)::text from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'other'
     and actor_user_id = :'finance'),
  row('platform_admin', :'finance'::uuid, '{"legal_name": "Other Foods"}'::jsonb,
    '{"legal_name": "Other Foods LLP"}'::jsonb)::text,
  'audited as any other change'
);
select tests.clear_auth();
update public.restaurants set status = 'active', suspended_reason = null where id = :'other';

-- The details stay when the personal data goes (W-21.4), as do their audit rows.
select to_jsonb(d) - 'updated_at' as kept from public.restaurant_billing_details d
where d.restaurant_id = :'cafe' \gset
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_close_restaurant(:'cafe', 'sa699-cafe', 'Test close');
select tests.clear_auth();
update public.restaurant_closures set removal_due_at = now() - interval '1 minute'
where restaurant_id = :'cafe';
select tests.as_service_role();
select is(public.closed_restaurant_remove_personal_data(:'cafe') ->> 'removed', 'true',
  'the personal data goes');
select tests.clear_auth();
select is((select count(*)::int from auth.users where id = :'owner'), 0, 'with the owner''s login');
select is(
  (select to_jsonb(d) - 'updated_at' from public.restaurant_billing_details d
   where d.restaurant_id = :'cafe'),
  :'kept'::jsonb, 'the billing details stay as they were'
);
select is(
  (select after ->> 'gstin' from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'cafe' and before is null),
  '27AAPFU0939F1ZV', 'and so does their first audit row''s GSTIN'
);
-- Once the personal data is gone, money can still come: the team still corrects them.
select tests.authenticate_as_platform_admin(:'finance');
select is(
  public.platform_save_billing_details(:'cafe', :'details'::jsonb || '{"city": "Pune Camp"}')
    ->> 'city',
  'Pune Camp', 'the team corrects them after the removal too'
);
select is(
  (select row(actor_user_id, before, after)::text from public.audit_logs
   where action = 'billing_details.updated' and restaurant_id = :'cafe'
     and after ->> 'city' = 'Pune Camp'),
  row(:'finance'::uuid, '{"city": "Pune"}'::jsonb, '{"city": "Pune Camp"}'::jsonb)::text,
  'audited, with what changed'
);
select tests.clear_auth();

select * from finish();
rollback;
