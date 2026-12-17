-- Leads from ad lead forms (docs/DECISIONS.md SA-116): recording a lead a bridge or Google Ads
-- sends, once per platform and id; the ad_form channel it lands on; the log and who reads it; and
-- details cleared after 30 days. Restaurants here are named sa708-*, mobiles are 98100 708xx.
begin;
select no_plan();

select tests.create_platform_admin('sa708-admin@example.test') as admin \gset
select tests.create_platform_admin('sa708-sales@example.test') as sales \gset
select tests.create_platform_admin('sa708-finance@example.test') as finance \gset
update public.platform_admins set role = 'sales' where user_id = :'sales';
update public.platform_admins set role = 'finance' where user_id = :'finance';
select tests.create_restaurant('sa708-home') as home \gset
select tests.add_member(:'home', 'owner', 'sa708_owner') as owner \gset

-- ─── Grants ─────────────────────────────────────────────────────────────────
select ok(
  has_function_privilege('service_role', 'public.intake_record_lead(text, text, jsonb, boolean)', 'execute')
    and not has_function_privilege('authenticated', 'public.intake_record_lead(text, text, jsonb, boolean)', 'execute')
    and not has_function_privilege('anon', 'public.intake_record_lead(text, text, jsonb, boolean)', 'execute'),
  'only the server records leads from ad forms'
);
select ok(
  has_function_privilege('service_role', 'public.intake_tidy()', 'execute')
    and not has_function_privilege('authenticated', 'public.intake_tidy()', 'execute')
    and not has_function_privilege('anon', 'public.intake_tidy()', 'execute'),
  'and only the server clears their details'
);
select ok((select relrowsecurity from pg_class where oid = 'public.lead_intake'::regclass),
  'the log has row level security');

-- ─── A lead that is added ───────────────────────────────────────────────────
select tests.as_service_role();
select public.intake_record_lead('instagram', ' 1234567890 ', jsonb_build_object(
  'name', '  Asha   Verma ', 'phone', '+91 98100 70801', 'email', ' Asha@Example.TEST ',
  'restaurant_name', ' Sa708 Spice  Court ', 'city', 'Indore',
  'message', E'  Wants a demo.\r\nNext week.  ', 'campaign', ' Diwali  offer ', 'ad', 'Reel 2',
  'form', 'Demo request form'
)) as created \gset
select tests.clear_auth();
select is(
  (select row(r ->> 'result', r ->> 'reason', (r ->> 'lead_id') is not null)::text
   from (select :'created'::jsonb as r) x),
  '(created,,t)',
  'a lead with a name and a mobile is added'
);
select (:'created'::jsonb) ->> 'lead_id' as created_lead \gset
select is(
  (select row(name, restaurant_name, city, phone, email, channel, stage, created_by, ip_hash,
     plan_code)::text
   from public.site_leads where id = :'created_lead'),
  '("Asha Verma","Sa708 Spice Court",Indore,9810070801,asha@example.test,ad_form,new,,,)',
  'tidied, the mobile''s 10 digits, on the ad lead form channel, new, added by no one'
);
select is((select message from public.site_leads where id = :'created_lead'),
  E'Wants a demo.\nNext week.', 'the message keeps its lines');
select is((select source from public.site_leads where id = :'created_lead'),
  '{"platform": "instagram", "campaign": "Diwali offer", "ad": "Reel 2", "form": "Demo request form"}'::jsonb,
  'where it came from: the platform, and the campaign, ad and form, tidied');
select is(
  (select row(status, reason, lead_id = :'created_lead', details)::text
   from public.lead_intake where platform = 'instagram' and external_id = '1234567890'),
  '(created,,t,)',
  'logged as added under its id, tidied, with its lead and no details of its own'
);

-- ─── Sent again ─────────────────────────────────────────────────────────────
select tests.as_service_role();
select is(
  public.intake_record_lead('instagram', '1234567890', '{"name": "Sa708 Other", "phone": "9810070899"}'),
  jsonb_build_object('result', 'duplicate', 'lead_id', :'created_lead'::uuid, 'reason', null),
  'the same lead again is a duplicate, with the first one''s lead'
);
select is((select count(*)::int from public.site_leads where phone in ('9810070801', '9810070899')),
  1, 'and adds nothing');
select is((select count(*)::int from public.lead_intake where external_id = '1234567890'), 1,
  'nor logs it twice');
select is(
  public.intake_record_lead('facebook', '1234567890', '{"name": "Sa708 Ravi", "phone": "09810070802"}')
    ->> 'result',
  'created', 'the same id from another platform is another lead'
);

-- ─── Mobiles ────────────────────────────────────────────────────────────────
select is(
  (select array_agg(public.intake_record_lead('instagram', 'sa708-phone-' || p.n,
     jsonb_build_object('name', 'Sa708 Phone ' || p.n, 'phone', p.phone)) ->> 'reason' order by p.n)
   from (values (1, '+91 98100 70820'), (2, '098100 70821'), (3, '98100-70822'),
     (4, '919810070823'), (5, '+44 98100 70824'), (6, '0091 98100 70825'), (7, '98100 7082'))
     as p(n, phone)),
  array[null, null, null, null, 'phone', 'phone', 'phone'],
  'a mobile is 10 digits, with +91 or a leading 0 dropped'
);
select is(
  (select array_agg(phone order by phone) from public.site_leads where name like 'Sa708 Phone %'),
  array['9810070820', '9810070821', '9810070822', '9810070823'],
  'kept as its 10 digits'
);

-- ─── Not added ──────────────────────────────────────────────────────────────
select is(
  public.intake_record_lead('instagram', 'sa708-noname', jsonb_build_object(
    'phone', '+91 98100-70810', 'email', ' Meera@Example.TEST ', 'restaurant_name', 'Sa708 Dhaba',
    'city', ' Bhopal ', 'message', E'Call after 6.\r\n', 'campaign', 'Diwali')),
  '{"result": "rejected", "lead_id": null, "reason": "name"}'::jsonb,
  'no name: not added'
);
select is(
  (select row(status, reason, lead_id)::text from public.lead_intake
   where platform = 'instagram' and external_id = 'sa708-noname'),
  '(rejected,name,)', 'logged as not added, and why'
);
select is(
  (select details from public.lead_intake where platform = 'instagram' and external_id = 'sa708-noname'),
  '{"phone": "+91 98100-70810", "email": "meera@example.test", "restaurant_name": "Sa708 Dhaba",
    "city": "Bhopal", "message": "Call after 6.", "campaign": "Diwali"}'::jsonb,
  'its cleaned fields are kept, so the team can add it by hand; the empty ones are left out'
);
select is(
  public.intake_record_lead('google', 'sa708-badphone', jsonb_build_object(
    'name', 'Sa708 Meena', 'phone', 'Call +91 (98100) 708-1', 'email', 'not-an-email')),
  '{"result": "rejected", "lead_id": null, "reason": "phone"}'::jsonb,
  'no valid mobile: not added'
);
select is(
  (select details from public.lead_intake where platform = 'google' and external_id = 'sa708-badphone'),
  '{"name": "Sa708 Meena", "phone": "+91 98100 708-1"}'::jsonb,
  'the mobile as given, keeping digits, +, spaces and dashes; a bad email left out'
);
select is(
  public.intake_record_lead('google', 'sa708-neither', '{"name": "  ", "phone": "123"}') ->> 'reason',
  'name', 'no name and no mobile: the name is the reason'
);
select is(
  public.intake_record_lead('google', 'sa708-hidden', jsonb_build_object(
    'name', 'Sa708 ' || chr(8238) || 'Asha', 'phone', '9810070811')) ->> 'reason',
  'name', 'a name that hides or reorders text is not added'
);
select is(
  public.intake_record_lead('google', 'sa708-long', jsonb_build_object(
    'name', repeat('x', 81), 'phone', '9810070812')) ->> 'reason',
  'name', 'nor one over 80 characters'
);
select is(
  (select char_length(details ->> 'name') from public.lead_intake
   where platform = 'google' and external_id = 'sa708-long'),
  80, 'whose name is kept cut to 80'
);
select is(
  (select count(*)::int from public.site_leads
   where phone in ('9810070810', '9810070811', '9810070812') or name = 'Sa708 Meena'),
  0, 'none of them is a lead'
);

-- ─── Optional fields ────────────────────────────────────────────────────────
select public.intake_record_lead('linkedin', 'sa708-bademail', jsonb_build_object(
  'name', 'Sa708 Kiran', 'phone', '9810070813', 'email', 'kiran at example.test'
)) ->> 'lead_id' as bademail_lead \gset
select is(
  (select row(email, restaurant_name, city, message)::text
   from public.site_leads where id = :'bademail_lead'),
  '(,"Not given","Not given",)',
  'a bad email is left out, never a reason; no restaurant or city reads Not given'
);
select is((select source from public.site_leads where id = :'bademail_lead'),
  '{"platform": "linkedin"}'::jsonb, 'the source has the platform alone when nothing else came');
select public.intake_record_lead('tiktok', 'sa708-long-fields', jsonb_build_object(
  'name', 'Sa708 Long', 'phone', '9810070814', 'restaurant_name', repeat('r', 130),
  'city', repeat('c', 70), 'message', repeat('m', 1100), 'campaign', repeat('k', 120),
  'ad', '   ', 'form', repeat('f', 101)
)) ->> 'lead_id' as long_lead \gset
select is(
  (select array[char_length(restaurant_name), char_length(city), char_length(message),
     char_length(source ->> 'campaign'), char_length(source ->> 'form')]
   from public.site_leads where id = :'long_lead'),
  array[120, 60, 1000, 100, 100],
  'long fields are cut to fit'
);
select ok(not ((select source from public.site_leads where id = :'long_lead') ? 'ad'),
  'a blank one is left out');
select is(
  public.intake_record_lead('meta', 'sa708-number',
    '{"name": "Sa708 Number", "phone": 9810070815, "campaign": 7}') ->> 'reason',
  'phone', 'a field that isn''t a string counts as not given'
);
select is((select details from public.lead_intake where platform = 'meta' and external_id = 'sa708-number'),
  '{"name": "Sa708 Number"}'::jsonb, 'and isn''t kept');

-- ─── Test leads ─────────────────────────────────────────────────────────────
select is(
  public.intake_record_lead('google', 'sa708-test', jsonb_build_object(
    'name', 'Sa708 Test', 'phone', '9810070816', 'form', 'Lead form 1'), true),
  '{"result": "test", "lead_id": null, "reason": null}'::jsonb,
  'a test lead is logged, never added'
);
select is(
  (select row(status, reason, lead_id)::text from public.lead_intake
   where platform = 'google' and external_id = 'sa708-test'),
  '(test,,)', 'as a test'
);
select is((select details from public.lead_intake where platform = 'google' and external_id = 'sa708-test'),
  '{"name": "Sa708 Test", "phone": "9810070816", "form": "Lead form 1"}'::jsonb, 'with its details');
select is((select count(*)::int from public.site_leads where phone = '9810070816'), 0, 'and no lead');
select is(
  public.intake_record_lead('google', 'sa708-test-empty', '{}', true),
  '{"result": "test", "lead_id": null, "reason": null}'::jsonb,
  'a test with no name or mobile is still just a test'
);
select is((select details from public.lead_intake where platform = 'google' and external_id = 'sa708-test-empty'),
  '{}'::jsonb, 'with nothing to keep');

-- ─── Refused ────────────────────────────────────────────────────────────────
select throws_ok($$select public.intake_record_lead('Instagram', 'sa708-x', '{}')$$,
  'P0001', 'INVALID_INPUT', 'the platform is a lowercase slug');
select throws_ok($$select public.intake_record_lead('x', 'sa708-x', '{}')$$,
  'P0001', 'INVALID_INPUT', 'of 2 to 30 characters');
select throws_ok($$select public.intake_record_lead('ad-form', 'sa708-x', '{}')$$,
  'P0001', 'INVALID_INPUT', 'letters, digits and underscores only');
select throws_ok($$select public.intake_record_lead(null, 'sa708-x', '{}')$$,
  'P0001', 'INVALID_INPUT', 'and always given');
select throws_ok($$select public.intake_record_lead('google', '  ', '{}')$$,
  'P0001', 'INVALID_INPUT', 'the platform''s id for the lead is given');
select throws_ok(format('select public.intake_record_lead(%L, %L, %L)', 'google', repeat('9', 201), '{}'),
  'P0001', 'INVALID_INPUT', 'in 200 characters at most');
select is(public.intake_record_lead('google', repeat('9', 200), '{}', true) ->> 'result', 'test',
  'which is room enough');
select throws_ok($$select public.intake_record_lead('google', 'sa708-x', '{"name": "X", "budget": "high"}')$$,
  'P0001', 'INVALID_INPUT', 'only the known fields');
select throws_ok($$select public.intake_record_lead('google', 'sa708-x', '[]')$$,
  'P0001', 'INVALID_INPUT', 'the lead is an object');
select throws_ok($$select public.intake_record_lead('google', 'sa708-x', null)$$,
  'P0001', 'INVALID_INPUT', 'and given');
select is((select count(*)::int from public.lead_intake where external_id in ('sa708-x', repeat('9', 201))),
  0, 'none of these is logged');

-- ─── At most 500 an hour from one platform ──────────────────────────────────
select tests.clear_auth();
insert into public.lead_intake (platform, external_id, status, received_at)
select 'sa708rate', 'r' || n, 'test', now() - interval '59 minutes' from generate_series(1, 499) n;
select tests.as_service_role();
select is(public.intake_record_lead('sa708rate', 'r500', '{}', true) ->> 'result', 'test',
  'the 500th in an hour is logged');
select throws_ok($$select public.intake_record_lead('sa708rate', 'r501', '{}', true)$$,
  'P0001', 'RATE_LIMITED', 'the 501st is refused');
select is(public.intake_record_lead('sa708other', 'r501', '{}', true) ->> 'result', 'test',
  'each platform is counted on its own');
select tests.clear_auth();
update public.lead_intake set received_at = now() - interval '61 minutes'
where platform = 'sa708rate' and external_id = 'r1';
select tests.as_service_role();
select is(public.intake_record_lead('sa708rate', 'r501', '{}', true) ->> 'result', 'test',
  'and one more goes in once an earlier one is over an hour old');
select tests.clear_auth();

-- ─── The ad_form channel elsewhere ──────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select is(
  public.platform_list_leads('{"q": "sa708", "channel": "ad_form", "stage": "all"}') ->> 'total',
  '8', 'leads filter by the ad lead form channel'
);
select public.platform_set_acquisition_channel(:'home', 'ad_form');
select is((select acquisition_channel from public.restaurants where id = :'home'), 'ad_form',
  'the team may say a restaurant came from an ad lead form');
select tests.clear_auth();

select tests.create_user('sa708-wizard@example.test') as wizard_owner \gset
select tests.create_user('sa708-self@example.test') as self_owner \gset
select tests.as_service_role();
select public.platform_create_restaurant(jsonb_build_object(
  'name', 'Sa708 Wizard Cafe', 'slug', 'sa708-wizard', 'actor_user_id', :'admin',
  'acquisition_channel', 'ad_form',
  'owner', jsonb_build_object('user_id', :'wizard_owner', 'display_name', 'Asha', 'username', 'owner')
)) ->> 'restaurant_id' as wizard \gset
select public.site_signup_create_restaurant(jsonb_build_object(
  'name', 'Sa708 Signup Cafe', 'slug', 'sa708-signup', 'phone', '+91 98100 70801',
  'fssai_license', '29999999999708', 'storefront_photo_path', 'signups/' || gen_random_uuid() || '.jpg',
  'owner', jsonb_build_object('user_id', :'self_owner', 'display_name', 'Asha', 'username', 'owner')
)) ->> 'restaurant_id' as signup \gset
select tests.clear_auth();
select is(
  array(select acquisition_channel from public.restaurants where id in (:'wizard', :'signup') order by slug),
  array['ad_form', 'ad_form'],
  'the wizard may give it, and a signup takes it from the first lead with its mobile'
);
select is(
  (select row(stage, restaurant_id = :'signup')::text from public.site_leads where id = :'created_lead'),
  '(trial,t)', 'and that lead moves on to Trial, as any lead does'
);
select tests.authenticate_as_platform_admin(:'admin');
select is(
  (select array_agg(r ->> 'slug' order by r ->> 'slug')
   from jsonb_array_elements(
     public.platform_list_restaurants('{"q": "sa708", "channel": "ad_form"}') -> 'rows') r),
  array['sa708-home', 'sa708-signup', 'sa708-wizard'],
  'restaurants filter by it'
);
select tests.clear_auth();

-- The funnel, in April 2020, India time: no other data is that old.
update public.site_leads set created_at = '2020-04-10 10:00+05:30'
where id in (:'created_lead', :'bademail_lead');
insert into public.site_leads (name, restaurant_name, city, phone, source, created_at)
values ('Sa708 Web', 'X', 'Indore', '9810070830', '{"utm_source": "google"}', '2020-04-11 10:00+05:30');
update public.restaurants set created_at = '2020-04-12 10:00+05:30' where id = :'signup';
select tests.authenticate_as_platform_admin(:'admin');
select public.platform_funnel('2020-04-01', '2020-04-30') as fun \gset
select is(
  (select jsonb_object_agg(c ->> 'channel',
     jsonb_build_array((c ->> 'leads')::int, (c ->> 'restaurants')::int))
   from jsonb_array_elements((:'fun'::jsonb) -> 'channels') c
   where (c ->> 'leads')::int + (c ->> 'restaurants')::int > 0),
  '{"website_lead": [1, 0], "ad_form": [2, 1]}'::jsonb,
  'the funnel counts leads from ad forms, and the restaurants that came from them, in their own row'
);
select is(
  (select row(f ->> 'demo_requests',
     (select sum((s ->> 'demo_requests')::int) from jsonb_array_elements(f -> 'sources') s))::text
   from (select :'fun'::jsonb as f) x),
  '(1,1)',
  'demo requests and their sources stay the website''s'
);
select tests.clear_auth();

-- ─── Reading the log ────────────────────────────────────────────────────────
select tests.authenticate_as_platform_admin(:'admin');
select ok((select count(*) from public.lead_intake where platform = 'instagram') >= 2,
  'the team reads the log');
select throws_ok(
  $$insert into public.lead_intake (platform, external_id, status) values ('google', 'sa708-direct', 'test')$$,
  '42501', null, 'but cannot write it'
);
select throws_ok($$update public.lead_intake set details = null$$, '42501', null, 'or change it');
select throws_ok($$select public.intake_record_lead('google', 'sa708-direct', '{}')$$, '42501', null,
  'or record a lead itself');
select throws_ok($$select public.intake_tidy()$$, '42501', null, 'or clear details');
select tests.authenticate_as_platform_admin(:'sales');
select ok((select count(*) from public.lead_intake where external_id like 'sa708-%') > 0,
  'Sales reads it, as it reads leads');
select tests.authenticate_as_platform_admin(:'finance');
select is((select count(*)::int from public.lead_intake), 0, 'Finance does not');
select tests.authenticate_as_platform_admin(:'admin', 'aal1');
select is((select count(*)::int from public.lead_intake), 0, 'password only: nothing');
select tests.authenticate_as(:'owner');
select is((select count(*)::int from public.lead_intake), 0, 'restaurant owners see nothing');
select tests.as_anon();
select throws_ok($$select count(*) from public.lead_intake$$, '42501', null, 'visitors cannot read it');
select throws_ok($$select public.intake_record_lead('google', 'sa708-anon', '{}')$$, '42501', null,
  'or record a lead');
select tests.clear_auth();

-- ─── Details go after 30 days ───────────────────────────────────────────────
update public.lead_intake set received_at = now() - interval '31 days'
where external_id in ('1234567890', 'sa708-noname', 'sa708-badphone');
select tests.as_service_role();
select is(public.intake_tidy(), 2,
  'the daily tidy clears the details of those older than 30 days, and says how many');
select tests.clear_auth();
select is(
  (select array_agg(external_id || ':' || status order by external_id) from public.lead_intake
   where external_id in ('sa708-noname', 'sa708-badphone') and details is null),
  array['sa708-badphone:rejected', 'sa708-noname:rejected'],
  'their rows stay, without details'
);
select ok((select details is not null from public.lead_intake where external_id = 'sa708-hidden'),
  'newer ones keep theirs');
select tests.as_service_role();
select is(public.intake_tidy(), 0, 'and it finds nothing left the second time');
select tests.clear_auth();

-- ─── A lead deleted later ───────────────────────────────────────────────────
delete from public.site_leads where id = :'bademail_lead';
select is(
  (select lead_id from public.lead_intake where platform = 'linkedin' and external_id = 'sa708-bademail'),
  null, 'leaves its row in the log'
);
select tests.as_service_role();
select is(
  public.intake_record_lead('linkedin', 'sa708-bademail', '{"name": "Sa708 Kiran", "phone": "9810070813"}'),
  '{"result": "duplicate", "lead_id": null, "reason": null}'::jsonb,
  'which still makes the same lead a duplicate'
);
select tests.clear_auth();

select * from finish();
rollback;
