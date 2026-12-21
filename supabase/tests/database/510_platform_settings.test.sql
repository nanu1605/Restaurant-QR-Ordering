-- Platform settings screen and the permission check (docs/SUPER_ADMIN_PLAN.md
-- 12a; docs/DECISIONS.md SA-2, SA-4, SA-5), and the invoices' supplier, bank
-- account, SACs and signing (14a; SA-106, SA-108, SA-118).
begin;
select no_plan();

select tests.create_platform_admin('platform@admin.test') as admin \gset
select tests.create_restaurant('alpha') as rest_a \gset
select tests.add_member(:'rest_a', 'owner', 'a_owner') as a_owner \gset
select tests.create_user('nobody@example.test') as nobody \gset

select has_column('public', 'platform_settings', 'setup_fee_discount_ends_at', 'the offer can have an end');
select col_is_null('public', 'platform_settings', 'setup_fee_discount_ends_at', 'no end by default');

-- The migration filled in the supplier from the legal pages (14a).
select ok(
  (select num_nulls(supplier_legal_name, supplier_trade_name, supplier_address_line1,
     supplier_city, supplier_pincode, supplier_state_code, supplier_gstin, supplier_cin,
     supplier_phone, supplier_email, supplier_website) = 0
   from public.platform_settings),
  'the supplier''s particulars are all there'
);
select col_not_null('public', 'platform_settings', c, c || ' is required')
from unnest(array['supplier_legal_name', 'supplier_trade_name', 'supplier_address_line1',
  'supplier_city', 'supplier_pincode', 'supplier_state_code', 'supplier_gstin', 'supplier_cin',
  'supplier_phone', 'supplier_email', 'supplier_website', 'invoice_sac_subscription',
  'invoice_sac_setup_fee', 'invoice_signing', 'invoice_signing_none_allowed']) as c;
select col_default_is('public', 'platform_settings', 'invoice_signing', 'pc_batch',
  'invoices are signed in PC batches unless chosen otherwise');
select col_default_is('public', 'platform_settings', 'invoice_signing_none_allowed', 'false',
  'and unsigned invoices are off unless the local seed turns them on');

-- Known starting point, whatever earlier runs or the e2e screen left behind.
update public.platform_settings
set trial_days = 14, grace_days = 7, setup_fee_paise = 99900, setup_fee_discount_paise = 50000,
    setup_fee_discount_ends_at = null, support_phone = null, support_email = 'help@old.test',
    supplier_legal_name = 'JAINAV INFOTECH PRIVATE LIMITED', supplier_trade_name = 'MenuMesh',
    supplier_address_line1 = '8A Brejeshwary Annex', supplier_address_line2 = 'Near Bangali Square',
    supplier_city = 'Indore', supplier_pincode = '452016', supplier_state_code = '23',
    supplier_gstin = '23AAHCJ6800H1ZS', supplier_cin = 'U62099MP2026PTC087972',
    supplier_phone = '+91 92441 17127', supplier_email = 'support@menumesh.in',
    supplier_website = 'menumesh.in', supplier_bank_account_name = null, supplier_bank_name = null,
    supplier_bank_branch = null, supplier_bank_account_number = null, supplier_bank_ifsc = null,
    invoice_sac_subscription = '998313',
    invoice_sac_setup_fee = '998313', invoice_signing = 'pc_batch',
    invoice_signing_none_allowed = false, invoice_signature_image_id = null
where id = 1;
-- What the invoice settings add to the row (14a, the signature image, SA-113, and the bank account,
-- SA-118), left out where a check is about the others, as is when tax invoices began
-- (tax_invoices_from, set once by its migration).
select array['supplier_legal_name', 'supplier_trade_name', 'supplier_address_line1',
  'supplier_address_line2', 'supplier_city', 'supplier_pincode', 'supplier_state_code',
  'supplier_gstin', 'supplier_cin', 'supplier_phone', 'supplier_email', 'supplier_website',
  'supplier_bank_account_name', 'supplier_bank_name', 'supplier_bank_branch',
  'supplier_bank_account_number', 'supplier_bank_ifsc',
  'invoice_sac_subscription', 'invoice_sac_setup_fee', 'invoice_signing',
  'invoice_signing_none_allowed', 'invoice_signature_image_id']::text[] as invoice_keys \gset

-- ─── Updating ───────────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_update_settings('{
  "trial_days": 21, "grace_days": 5, "setup_fee_paise": 149900,
  "setup_fee_discount_paise": 0, "setup_fee_discount_ends_at": "2026-12-31T18:30:00Z",
  "support_phone": " +91 98765  43210 ", "support_email": "help@menumesh.test"
}') as updated \gset
select is(
  -- The health thresholds (stop 12d) are 560's, the plan limits (14d) 670's.
  :'updated'::jsonb - array['health_setup_days', 'health_inactive_days', 'health_slowing_percent', 'health_slowing_min_orders']
    - array['db_limit_mb', 'storage_limit_mb'] - :'invoice_keys'::text[] - 'tax_invoices_from',
  '{"trial_days": 21, "grace_days": 5, "setup_fee_paise": 149900, "setup_fee_discount_paise": 0,
    "setup_fee_discount_ends_at": "2026-12-31T18:30:00+00:00", "support_phone": "+91 98765 43210",
    "support_email": "help@menumesh.test"}'::jsonb,
  'every setting changes; text is tidied'
);
select is(
  (select row(restaurant_id, actor_type, actor_user_id, entity_type, before, after)::text
   from public.audit_logs where action = 'platform_settings.updated' and created_at = now()),
  row(
    null::uuid, 'platform_admin', :'admin'::uuid, 'platform_settings',
    '{"trial_days": 14, "grace_days": 7, "setup_fee_paise": 99900, "setup_fee_discount_paise": 50000,
      "setup_fee_discount_ends_at": null, "support_phone": null, "support_email": "help@old.test"}'::jsonb,
    '{"trial_days": 21, "grace_days": 5, "setup_fee_paise": 149900, "setup_fee_discount_paise": 0,
      "setup_fee_discount_ends_at": "2026-12-31T18:30:00+00:00", "support_phone": "+91 98765 43210",
      "support_email": "help@menumesh.test"}'::jsonb
  )::text,
  'one platform-level audit row with before and after'
);

select public.platform_update_settings('{"trial_days": 21, "grace_days": 6}');
select is(
  (select row(before, after)::text from public.audit_logs
   where action = 'platform_settings.updated' and created_at = now()
     and not after ? 'support_email'),
  row('{"grace_days": 5}'::jsonb, '{"grace_days": 6}'::jsonb)::text,
  'the audit row holds only what changed'
);
select is(
  (select count(*) from public.audit_logs where action = 'platform_settings.updated' and created_at = now()),
  2::bigint, 'two saves that changed something'
);
select public.platform_update_settings('{"trial_days": 21}');
select is(
  (select count(*) from public.audit_logs where action = 'platform_settings.updated' and created_at = now()),
  2::bigint, 'nothing changed, nothing audited'
);
select is(
  public.platform_update_settings('{"support_phone": " ", "support_email": null, "setup_fee_discount_ends_at": null}')
    - array['trial_days', 'grace_days', 'setup_fee_paise', 'setup_fee_discount_paise']
    - array['health_setup_days', 'health_inactive_days', 'health_slowing_percent', 'health_slowing_min_orders']
    - array['db_limit_mb', 'storage_limit_mb'] - :'invoice_keys'::text[] - 'tax_invoices_from',
  '{"support_phone": null, "support_email": null, "setup_fee_discount_ends_at": null}'::jsonb,
  'blank or null clears the contacts and the end'
);
select is(
  public.platform_update_settings('{"setup_fee_discount_paise": 50000, "setup_fee_discount_ends_at": "2020-01-01T00:00:00Z"}')
    ->> 'setup_fee_discount_ends_at',
  '2020-01-01T00:00:00+00:00',
  'a past end is allowed: it ends the offer now'
);

-- ─── Refused values ─────────────────────────────────────────────────────────
select throws_ok($$ select public.platform_update_settings('{"trial_days": 0}') $$,
  'P0001', 'INVALID_INPUT', 'trial days at least 1');
select throws_ok($$ select public.platform_update_settings('{"trial_days": 366}') $$,
  'P0001', 'INVALID_INPUT', 'trial days at most 365');
select throws_ok($$ select public.platform_update_settings('{"grace_days": -1}') $$,
  'P0001', 'INVALID_INPUT', 'grace days at least 0');
select throws_ok($$ select public.platform_update_settings('{"grace_days": 91}') $$,
  'P0001', 'INVALID_INPUT', 'grace days at most 90');
select throws_ok($$ select public.platform_update_settings('{"grace_days": "7"}') $$,
  'P0001', 'INVALID_INPUT', 'numbers are JSON numbers');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_paise": 99, "setup_fee_discount_paise": 0}') $$,
  'P0001', 'INVALID_INPUT', 'the fee is at least ₹1');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_paise": 100000001}') $$,
  'P0001', 'INVALID_INPUT', 'the fee is at most ₹10,00,000');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_paise": 149900}') $$,
  'P0001', 'INVALID_INPUT', 'the discount stays below the fee');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_paise": -1}') $$,
  'P0001', 'INVALID_INPUT', 'no negative discount');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_paise": 50000}') $$,
  'P0001', 'INVALID_INPUT', 'lowering only the fee cannot leave the discount above it');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_ends_at": "next week"}') $$,
  'P0001', 'INVALID_INPUT', 'the end is a real time');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_ends_at": "2026-01-01 10:00 Foo/Bar"}') $$,
  'P0001', 'INVALID_INPUT', 'an unknown time zone is refused');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_ends_at": "2026-01-01T10:00:00+99:00"}') $$,
  'P0001', 'INVALID_INPUT', 'an impossible offset is refused');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_ends_at": "infinity"}') $$,
  'P0001', 'INVALID_INPUT', 'the end is a real day, not infinity');
select throws_ok($$ select public.platform_update_settings('{"setup_fee_discount_ends_at": "99999-01-01"}') $$,
  'P0001', 'INVALID_INPUT', 'the end is not centuries away');
select throws_ok($$ select public.platform_update_settings('{"support_email": "not-an-email"}') $$,
  'P0001', 'INVALID_INPUT', 'the email looks like one');
select throws_ok($$ select public.platform_update_settings('{"support_phone": "123456789012345678901"}') $$,
  'P0001', 'INVALID_INPUT', 'the phone is at most 20 characters');
select throws_ok($$ select public.platform_update_settings('{"id": 2}') $$,
  'P0001', 'INVALID_INPUT', 'unknown keys are refused');
select throws_ok($$ select public.platform_update_settings('[]') $$,
  'P0001', 'INVALID_INPUT', 'the patch is an object');
select throws_ok(
  $$ update public.platform_settings set trial_days = 30 $$, '42501', null,
  'no direct writes, even for platform admins'
);

-- ─── Invoices: the supplier, the SACs and signing (14a) ─────────────────────
-- The refusal's code and the field it names, or 'saved'.
create function pg_temp.settings_error(p_patch jsonb)
returns text
language plpgsql
as $$
declare
  v_detail text;
begin
  perform public.platform_update_settings(p_patch);
  return 'saved';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlerrm || coalesce(' ' || nullif(v_detail, ''), '');
end;
$$;

select public.platform_update_settings('{
  "supplier_legal_name": "  JAINAV   INFOTECH PRIVATE LIMITED ", "supplier_trade_name": "MenuMesh",
  "supplier_address_line1": "8A Brejeshwary Annex", "supplier_address_line2": " ",
  "supplier_city": "Indore", "supplier_pincode": "452 016", "supplier_state_code": "23",
  "supplier_gstin": " 23aahcj6800h1zs", "supplier_cin": "u62099mp2026ptc087972",
  "supplier_phone": " +91 92441  17127 ", "supplier_email": "support@menumesh.in",
  "supplier_website": "MenuMesh.in", "invoice_sac_subscription": "998314",
  "invoice_sac_setup_fee": " 998313 ", "invoice_signing": "pc_batch"
}') as invoices \gset
select is(
  (select jsonb_object_agg(k, v) from jsonb_each(:'invoices'::jsonb) as e(k, v)
   where k = any (:'invoice_keys'::text[])),
  '{"supplier_legal_name": "JAINAV INFOTECH PRIVATE LIMITED", "supplier_trade_name": "MenuMesh",
    "supplier_address_line1": "8A Brejeshwary Annex", "supplier_address_line2": null,
    "supplier_city": "Indore", "supplier_pincode": "452016", "supplier_state_code": "23",
    "supplier_gstin": "23AAHCJ6800H1ZS", "supplier_cin": "U62099MP2026PTC087972",
    "supplier_phone": "+91 92441 17127", "supplier_email": "support@menumesh.in",
    "supplier_website": "menumesh.in", "supplier_bank_account_name": null,
    "supplier_bank_name": null, "supplier_bank_branch": null, "supplier_bank_account_number": null,
    "supplier_bank_ifsc": null, "invoice_sac_subscription": "998314",
    "invoice_sac_setup_fee": "998313", "invoice_signing": "pc_batch",
    "invoice_signing_none_allowed": false, "invoice_signature_image_id": null}'::jsonb,
  'the invoice settings save, tidied: spaces, GSTIN and CIN upper case, the website lower case'
);
select is(
  (select row(before, after)::text from public.audit_logs
   where action = 'platform_settings.updated' and created_at = now()
     and after ? 'invoice_sac_subscription'),
  row('{"supplier_address_line2": "Near Bangali Square", "invoice_sac_subscription": "998313"}'::jsonb,
    '{"supplier_address_line2": null, "invoice_sac_subscription": "998314"}'::jsonb)::text,
  'audited like every setting: only what changed'
);
select is(
  pg_temp.settings_error('{"supplier_gstin": "27AAPFU0939F1ZV", "supplier_state_code": "27"}'),
  'saved', 'a GSTIN in another state comes with that state'
);
select is(
  pg_temp.settings_error('{"supplier_gstin": "23AAHCJ6800H1ZS"}'),
  'GSTIN_STATE_MISMATCH supplier_state_code', 'and not without it'
);
select is(pg_temp.settings_error('{"supplier_state_code": "23"}'),
  'GSTIN_STATE_MISMATCH supplier_state_code', 'nor the state without the GSTIN');
select public.platform_update_settings(
  '{"supplier_gstin": "23AAHCJ6800H1ZS", "supplier_state_code": "23"}');

select is(
  array[
    pg_temp.settings_error('{"supplier_legal_name": "  "}'),
    pg_temp.settings_error(jsonb_build_object('supplier_legal_name', E'\n')),
    pg_temp.settings_error(jsonb_build_object('supplier_city', E'\t\r\n')),
    pg_temp.settings_error('{"supplier_legal_name": null}'),
    pg_temp.settings_error(jsonb_build_object('supplier_legal_name', repeat('A', 161))),
    pg_temp.settings_error('{"supplier_legal_name": "जैनव इन्फोटेक"}'),
    pg_temp.settings_error('{"supplier_trade_name": "MenuMesh ™"}'),
    pg_temp.settings_error('{"supplier_address_line1": ""}'),
    pg_temp.settings_error('{"supplier_address_line2": "Near Bangālī Square"}'),
    pg_temp.settings_error('{"supplier_city": "इंदौर"}'),
    pg_temp.settings_error('{"supplier_pincode": "45201"}'),
    pg_temp.settings_error('{"supplier_state_code": "25"}'),
    pg_temp.settings_error('{"supplier_state_code": "99"}'),
    pg_temp.settings_error('{"supplier_gstin": "23AAHCJ6800H1ZT"}'),
    pg_temp.settings_error('{"supplier_gstin": null}'),
    pg_temp.settings_error('{"supplier_cin": "U62099MP2026PTC08797"}'),
    pg_temp.settings_error('{"supplier_cin": "X62099MP2026PTC087972"}'),
    pg_temp.settings_error('{"supplier_phone": "call us"}'),
    pg_temp.settings_error('{"supplier_phone": "+91 92441 17127 9999 99"}'),
    pg_temp.settings_error('{"supplier_email": "support"}'),
    pg_temp.settings_error('{"supplier_website": "https://menumesh.in"}'),
    pg_temp.settings_error('{"supplier_website": "menumesh"}'),
    pg_temp.settings_error('{"invoice_sac_subscription": "123456"}'),
    pg_temp.settings_error('{"invoice_sac_setup_fee": "99831"}'),
    pg_temp.settings_error('{"invoice_sac_setup_fee": 998313}'),
    pg_temp.settings_error('{"invoice_signing": "paper"}'),
    pg_temp.settings_error('{"invoice_signing_none_allowed": true}')
  ],
  array[
    'INVALID_INPUT supplier_legal_name', 'INVALID_INPUT supplier_legal_name',
    'INVALID_INPUT supplier_city', 'INVALID_INPUT supplier_legal_name',
    'INVALID_INPUT supplier_legal_name', 'INVALID_INPUT supplier_legal_name',
    'INVALID_INPUT supplier_trade_name', 'INVALID_INPUT supplier_address_line1',
    'INVALID_INPUT supplier_address_line2', 'INVALID_INPUT supplier_city',
    'INVALID_INPUT supplier_pincode', 'INVALID_INPUT supplier_state_code',
    'INVALID_INPUT supplier_state_code', 'GSTIN_INVALID supplier_gstin',
    'GSTIN_INVALID supplier_gstin', 'INVALID_INPUT supplier_cin', 'INVALID_INPUT supplier_cin',
    'INVALID_INPUT supplier_phone', 'INVALID_INPUT supplier_phone',
    'INVALID_INPUT supplier_email', 'INVALID_INPUT supplier_website',
    'INVALID_INPUT supplier_website', 'INVALID_INPUT invoice_sac_subscription',
    'INVALID_INPUT invoice_sac_setup_fee', 'INVALID_INPUT invoice_sac_setup_fee',
    'INVALID_INPUT invoice_signing', 'INVALID_INPUT invoice_signing_none_allowed'
  ],
  'each particular is checked as its column is, a tab or a line break alone is no value; the '
    || 'unsigned switch is not a setting'
);
select is(
  public.platform_update_settings(jsonb_build_object(
    'supplier_trade_name', E'\tMenuMesh\n', 'supplier_address_line2', E'Near\tBangali\r\nSquare '))
    - array(select k from jsonb_object_keys(:'invoices'::jsonb) as k
            where k not in ('supplier_trade_name', 'supplier_address_line2')),
  '{"supplier_trade_name": "MenuMesh", "supplier_address_line2": "Near Bangali Square"}'::jsonb,
  'tabs and line breaks are tidied like spaces: one line, nothing at either end'
);

-- ─── The bank account invoices print (SA-118) ───────────────────────────────
-- The whole account or none; made-up details throughout.
select is(
  array[
    pg_temp.settings_error('{"supplier_bank_name": "Sample Bank"}'),
    pg_temp.settings_error('{"supplier_bank_branch": "Sample Branch"}'),
    pg_temp.settings_error('{"supplier_bank_account_name": "JAINAV INFOTECH PRIVATE LIMITED",
      "supplier_bank_account_number": "000123456789", "supplier_bank_ifsc": "SAMP0000001"}'),
    pg_temp.settings_error('{"supplier_bank_account_name": "JAINAV INFOTECH PRIVATE LIMITED",
      "supplier_bank_name": "Sample Bank", "supplier_bank_ifsc": "SAMP0000001"}'),
    pg_temp.settings_error('{"supplier_bank_account_name": "JAINAV INFOTECH PRIVATE LIMITED",
      "supplier_bank_name": "Sample Bank", "supplier_bank_account_number": "000123456789"}')
  ],
  array['INVALID_INPUT supplier_bank_account_name', 'INVALID_INPUT supplier_bank_account_name',
    'INVALID_INPUT supplier_bank_name', 'INVALID_INPUT supplier_bank_account_number',
    'INVALID_INPUT supplier_bank_ifsc'],
  'a part of a bank account is refused, naming what is missing'
);
select public.platform_update_settings('{
  "supplier_bank_account_name": "  JAINAV   INFOTECH PRIVATE LIMITED ",
  "supplier_bank_name": " Sample  Bank", "supplier_bank_branch": "Sample Branch, Indore ",
  "supplier_bank_account_number": " 0001 2345 6789 ", "supplier_bank_ifsc": " samp0000001 "
}') as banked \gset
select is(
  (select jsonb_object_agg(k, v) from jsonb_each(:'banked'::jsonb) as e(k, v)
   where k like 'supplier\_bank\_%'),
  '{"supplier_bank_account_name": "JAINAV INFOTECH PRIVATE LIMITED",
    "supplier_bank_name": "Sample Bank", "supplier_bank_branch": "Sample Branch, Indore",
    "supplier_bank_account_number": "000123456789", "supplier_bank_ifsc": "SAMP0000001"}'::jsonb,
  'the whole account saves, tidied: spaces, the number''s and the IFSC''s too, the IFSC upper case'
);
select is(
  (select row(actor_user_id, before, after)::text from public.audit_logs
   where action = 'platform_settings.updated' and created_at = now()
     and after ? 'supplier_bank_account_number'),
  row(:'admin'::uuid,
    '{"supplier_bank_account_name": null, "supplier_bank_name": null, "supplier_bank_branch": null,
      "supplier_bank_account_number": null, "supplier_bank_ifsc": null}'::jsonb,
    '{"supplier_bank_account_name": "JAINAV INFOTECH PRIVATE LIMITED",
      "supplier_bank_name": "Sample Bank", "supplier_bank_branch": "Sample Branch, Indore",
      "supplier_bank_account_number": "000123456789", "supplier_bank_ifsc": "SAMP0000001"}'::jsonb
  )::text,
  'and who set which account is audited'
);
select is(
  array[
    pg_temp.settings_error(jsonb_build_object('supplier_bank_account_name', repeat('A', 161))),
    pg_temp.settings_error('{"supplier_bank_account_name": "जैनव इन्फोटेक"}'),
    pg_temp.settings_error(jsonb_build_object('supplier_bank_name', repeat('A', 101))),
    pg_temp.settings_error('{"supplier_bank_name": "बैंक"}'),
    pg_temp.settings_error(jsonb_build_object('supplier_bank_branch', repeat('A', 101))),
    pg_temp.settings_error('{"supplier_bank_branch": "इंदौर"}'),
    pg_temp.settings_error('{"supplier_bank_account_number": "12345678"}'),
    pg_temp.settings_error('{"supplier_bank_account_number": "1234567890123456789"}'),
    pg_temp.settings_error('{"supplier_bank_account_number": "00012345678X"}'),
    pg_temp.settings_error('{"supplier_bank_account_number": 123456789}'),
    pg_temp.settings_error('{"supplier_bank_ifsc": "SAMP1000001"}'),
    pg_temp.settings_error('{"supplier_bank_ifsc": "SAMP000001"}'),
    pg_temp.settings_error('{"supplier_bank_ifsc": "SAM00000001"}')
  ],
  array['INVALID_INPUT supplier_bank_account_name', 'INVALID_INPUT supplier_bank_account_name',
    'INVALID_INPUT supplier_bank_name', 'INVALID_INPUT supplier_bank_name',
    'INVALID_INPUT supplier_bank_branch', 'INVALID_INPUT supplier_bank_branch',
    'INVALID_INPUT supplier_bank_account_number', 'INVALID_INPUT supplier_bank_account_number',
    'INVALID_INPUT supplier_bank_account_number', 'INVALID_INPUT supplier_bank_account_number',
    'INVALID_INPUT supplier_bank_ifsc', 'INVALID_INPUT supplier_bank_ifsc',
    'INVALID_INPUT supplier_bank_ifsc'],
  'each part is checked as its column is'
);
select is(
  array[
    pg_temp.settings_error('{"supplier_bank_account_number": ""}'),
    pg_temp.settings_error('{"supplier_bank_ifsc": null}'),
    pg_temp.settings_error('{"supplier_bank_account_number": "000987654321"}'),
    pg_temp.settings_error('{"supplier_bank_branch": " "}'),
    pg_temp.settings_error('{"grace_days": 5}')
  ],
  array['INVALID_INPUT supplier_bank_account_number', 'INVALID_INPUT supplier_bank_ifsc', 'saved',
    'saved', 'saved'],
  'one part can be changed, only the branch emptied, and other settings save beside it'
);
select tests.clear_auth();
select throws_ok(
  $$ update public.platform_settings set supplier_bank_ifsc = null $$, '23514', null,
  'the table keeps the account whole for any other writer'
);
select throws_ok(
  $$ update public.platform_settings set supplier_bank_account_number = '0009 8765 4321' $$,
  '23514', null, 'and its number digits alone');
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.settings_error('{"supplier_bank_account_name": null, "supplier_bank_name": "",
    "supplier_bank_branch": null, "supplier_bank_account_number": " ", "supplier_bank_ifsc": ""}'),
  'saved', 'all of it can be emptied together'
);
select is(
  (select num_nulls(supplier_bank_account_name, supplier_bank_name, supplier_bank_branch,
     supplier_bank_account_number, supplier_bank_ifsc) from public.platform_settings where id = 1),
  5, 'which leaves none'
);

-- ─── Whole-rupee fees (SA-104) ──────────────────────────────────────────────
-- A new or changed fee or discount is whole rupees, so CGST and SGST on it are equal halves.
select public.platform_update_settings('{"setup_fee_paise": 99900, "setup_fee_discount_paise": 50000}');
select is(
  array[
    pg_temp.settings_error('{"setup_fee_paise": 99950}'),
    pg_temp.settings_error('{"setup_fee_discount_paise": 50050}'),
    pg_temp.settings_error('{"setup_fee_paise": 149999, "setup_fee_discount_paise": 50000}')
  ],
  array['INVALID_INPUT setup_fee_paise', 'INVALID_INPUT setup_fee_discount_paise',
    'INVALID_INPUT setup_fee_paise'],
  'a fee or a discount with paise is refused'
);
-- One stored with paise before the rule (written past it here, as only its owner can) stays
-- until it is changed: the form sends every setting each time, and the rest still saves.
select tests.clear_auth();
alter table public.platform_settings disable trigger whole_rupee_prices;
update public.platform_settings set setup_fee_paise = 99950 where id = 1;
alter table public.platform_settings enable trigger whole_rupee_prices;
select tests.authenticate_as_platform_admin(:'admin');
select is(
  pg_temp.settings_error(
    '{"setup_fee_paise": 99950, "setup_fee_discount_paise": 50000, "grace_days": 6}'),
  'saved', 'a fee stored with paise stays while the other settings are saved'
);
select is(pg_temp.settings_error('{"setup_fee_paise": 99960}'), 'INVALID_INPUT setup_fee_paise',
  'but a change to it is whole rupees');
select is(pg_temp.settings_error('{"setup_fee_paise": 99900}'), 'saved', 'as the change back is');
select tests.clear_auth();
select throws_ok($$ update public.platform_settings set setup_fee_discount_paise = 40050 $$,
  'P0001', 'INVALID_INPUT', 'and the table holds the rule for any other writer');
select tests.authenticate_as_platform_admin(:'admin');

-- Signing: no signing service is set up, and unsigned invoices only where the seed allows them.
select is(pg_temp.settings_error('{"invoice_signing": "remote"}'),
  'SIGNING_MODE_UNAVAILABLE remote', 'no signing service yet');
select is(pg_temp.settings_error('{"invoice_signing": "none"}'),
  'SIGNING_MODE_UNAVAILABLE none', 'and never unsigned where it isn''t allowed (staging, production)');
select tests.clear_auth();
update public.platform_settings set invoice_signing_none_allowed = true where id = 1;
select tests.authenticate_as_platform_admin(:'admin');
select is(public.platform_update_settings('{"invoice_signing": "none"}') ->> 'invoice_signing',
  'none', 'where the local seed allows it, unsigned can be chosen');
select is(
  (select row(before, after)::text from public.audit_logs
   where action = 'platform_settings.updated' and created_at = now()
     and after ? 'invoice_signing'),
  row('{"invoice_signing": "pc_batch"}'::jsonb, '{"invoice_signing": "none"}'::jsonb)::text,
  'and the choice is audited'
);
select is(public.platform_update_settings('{"invoice_signing": "pc_batch"}') ->> 'invoice_signing',
  'pc_batch', 'and changed back');
select tests.clear_auth();
update public.platform_settings set invoice_signing = 'none' where id = 1;
select throws_ok(
  $$ update public.platform_settings set invoice_signing_none_allowed = false $$, '23514', null,
  'unsigned can''t be switched off while it is the choice'
);
update public.platform_settings set invoice_signing = 'pc_batch', invoice_signing_none_allowed = false
where id = 1;
select throws_ok($$ update public.platform_settings set invoice_signing = 'none' $$, '23514', null,
  'nor chosen by any other writer where it isn''t allowed');
select throws_ok($$ update public.platform_settings set supplier_gstin = '23AAHCJ6800H1ZT' $$,
  '23514', null, 'the table holds the GSTIN check');
select throws_ok($$ update public.platform_settings set supplier_state_code = '27' $$,
  '23514', null, 'and the state that goes with it');
select throws_ok($$ update public.platform_settings set supplier_city = 'Indore ✓' $$,
  '23514', null, 'and printable ASCII');
select throws_ok($$ update public.platform_settings set supplier_city = 'Indore ' $$,
  '23514', null, 'with no space at either end');
select throws_ok($$ update public.platform_settings set supplier_legal_name = ' ' $$,
  '23514', null, 'and never blank');
select throws_ok($$ update public.platform_settings set supplier_cin = null $$,
  '23502', null, 'and every particular but the second address line');

-- ─── Who can call it ────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin', 'aal1');
select throws_ok($$ select public.platform_update_settings('{}') $$,
  'P0001', 'MFA_REQUIRED', 'a platform admin needs the second factor');
select tests.authenticate_as(:'a_owner');
select throws_ok($$ select public.platform_update_settings('{}') $$,
  'P0001', 'FORBIDDEN', 'an owner cannot');
select tests.authenticate_as(:'nobody');
select throws_ok($$ select public.platform_update_settings('{}') $$,
  'P0001', 'FORBIDDEN', 'a plain user cannot');
select tests.clear_auth();
set local role anon;
select throws_ok($$ select public.platform_update_settings('{}') $$,
  '42501', null, 'anon cannot');
reset role;

-- ─── The permission check ───────────────────────────────────────────────────
-- Called as postgres with an admin's claims: it is not executable by API roles.
select tests.authenticate_as_platform_admin(:'admin');
select set_config('role', 'none', true);
select is(
  (private.require_platform_permission('settings.manage')).user_id, :'admin'::uuid,
  'every platform admin holds every permission until roles (13g)'
);
select throws_ok($$ select private.require_platform_permission('settings.mange') $$,
  'P0001', 'unknown platform permission: settings.mange', 'a misspelt permission is a bug');
select tests.authenticate_as_platform_admin(:'admin', 'aal1');
select set_config('role', 'none', true);
select throws_ok($$ select private.require_platform_permission('settings.manage') $$,
  'P0001', 'MFA_REQUIRED', 'the second-factor rule still applies');
select tests.authenticate_as_platform_admin(:'admin');
select throws_ok($$ select private.require_platform_permission('settings.manage') $$,
  '42501', null, 'API roles cannot call the check directly');

select tests.clear_auth();
select * from finish();
rollback;
