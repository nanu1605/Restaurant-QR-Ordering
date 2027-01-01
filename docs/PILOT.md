# Running a pilot

Phases 0–6 are the pilot milestone (spec §19): enough to run a real restaurant for free. Phase 7
adds the super-admin panel. This is what works, what a pilot still needs from you, and how a pilot
day goes.

## What the product does today

- **Guests** scan the table QR, browse the menu in English or Hindi (dish and category names
  are written in Hindi automatically; the owner can correct any of them in the menu editor),
  order round after round,
  see each dish move from placed to served, cancel within the window, call a waiter, ask for the
  bill, and get the bill message when the table is billed.
  The first order of a session waits for approval when that setting is on.
- **Waiters and kitchen** work from `/staff`: the table board, the kitchen view (Growth), marking
  dishes served (also through a Wi-Fi drop), adding or removing dishes, guests' calls and bill
  requests, moving guests to another table, and the in-stock switches for dishes and add-ons. On
  Growth and Pro every order can also print a paper ticket (KOT) for each kitchen station by itself.
- **Managers and owners** work from `/admin`: live orders with waiter assignment and approvals,
  billing with discounts and service charge, printing on 80 mm or 58 mm, payments (split on
  Growth), voids with an optional table reopen, Total orders, the dashboard and the reports.
- **Setup** covers the menu, tables and QR codes, waiter profiles, staff logins and settings
  (tax, charges, bill options, ordering rules, business-day start, timezone). The menu can be
  imported from photos of the printed menu, a PDF or a CSV file, checked before it is added.
- **Plans** gate features already (Starter / Growth / Pro), and a lapsed subscription turns the
  restaurant read-only without losing data.
- **You** run the platform from `/super` (with an authenticator app): onboard restaurants, extend
  trials, change plans, record payments received by bank transfer or UPI, suspend a restaurant,
  look at its menu, tables, live board and Total orders read-only, edit the plans and read the
  audit log.

## What a pilot does not have yet

Nothing planned is missing. Charging for MenuMesh (Phase 8) has been open since 21 December 2026; a
pilot stays free for as long as its trial runs, which `/super` can extend.

## Human tasks (only you can do these)

Before the first pilot:

- [x] Choose the product name and buy the domains: MenuMesh, on `menumesh.app`, `menumesh.co` and
      `menumesh.in`.
- [x] Pick the app's domain: `menumesh.in`.
- [x] Serve the app on `https://menumesh.in` and redirect `www.menumesh.in`, `menumesh.app` and
      `menumesh.co` to it.
- [x] Check that production's `NEXT_PUBLIC_APP_URL` is `https://menumesh.in` and its
      `STAFF_EMAIL_DOMAIN` is `menumesh.in` (checked in Vercel before the move; on the server they
      are the GitHub variable `PRODUCTION_APP_URL`, which every **VPS release** builds in, and
      `web.env`'s `STAFF_EMAIL_DOMAIN`). **QR codes and staff logins carry these, so print QR codes
      only after this check.**
- [x] Staging: Supabase project (Mumbai) on `staging.menumesh.in`, GitHub repository variables and
      secrets, Sentry and PostHog; tested on real devices. Its app ran on Vercel until the staging
      night of 1 December 2026 and runs on the shared server since, behind a password.
- [x] Production: a hosted Supabase project (Mumbai) and the Vercel `menumesh` project until the
      move, both retired after it (docs/DECISIONS.md VPS-166); since 2 December 2026 the shared
      server, with separate keys everywhere (`docs/RUNBOOK.md` → One-time setup per environment).
- [x] Production's database: self-hosted on the shared server since 2 December 2026, with nightly
      encrypted backups and WAL archiving (docs/RUNBOOK.md, The shared server (VPS)), instead of
      Supabase Pro.
- [x] An uptime monitor on `/api/health` for staging and production (Resend comes before charging,
      below).
- [x] Buy or borrow an 80 mm and a 58 mm thermal printer and print a test bill from the browser.
      Done by 2026-12-15.
- [x] QR codes for the tables: every restaurant, a pilot included, prints its own from Tables & QR
      (Print QR cards), so we design and print no standees (docs/DECISIONS.md W-23, SA-117).
      Settled 2026-12-18.
- [x] Ask a CA about GST registration for the SaaS business, and about the tax defaults shown to
      restaurants. Done by 2026-12-16.
- [x] Write the Terms of Service and Privacy Policy (India's DPDP Act) and put them in place of
      the `/terms` and `/privacy` placeholders. Done by 2026-12-01.
- [ ] Recruit 2–3 pilot restaurants.
- [x] Read the Hindi customer screens (tap हिन्दी on a menu, add a dish with options, order,
      cancel) and send corrections for anything that reads oddly. The owner approved the Hindi
      copy as written on 2026-10-14.
- [x] Read the Hindi website on staging (`/hi`, then every page, the demo, a demo request and a
      signup with its two emails) and send corrections before the website's Release. Approved
      2026-10-14.
- [x] Read the Hindi WhatsApp messages on `/super` → Dues (WhatsApp, then हिन्दी, on a
      restaurant in each tab) and send corrections; they are in
      `src/features/platform/dues-messages.ts`. The owner approved them as written on 2026-12-15.
- [x] For menu import from photos: an OpenRouter API key with a monthly spend limit, as
      `MENU_IMPORT_FALLBACK_API_KEY` in `web.env` and `web-staging.env`, with
      `MENU_IMPORT_API_KEY` (Command Code) left empty (docs/DECISIONS.md W-22). Set `CRON_SECRET`
      (a long random string) so the daily photo cleanup runs. Without a key, menus import from
      CSV only. Done 2026-12-09: both files carry the OpenRouter key and no Command Code key.
- [x] Make yourself a platform admin on production (on the server, from the one-time link of
      `docs/RUNBOOK.md` → The first platform admin (production)) and enrol an authenticator app on
      the first visit to `/super`.

Before charging anyone (Phase 8):

- [x] Razorpay account, KYC with a registered business, bank account, GST details in the Razorpay
      dashboard (Razorpay's receipts carry them), test and live keys, and the webhook URL and secret.
      Done by 2026-12-16.
- [x] With the test keys on staging (Razorpay can reach its webhook there; locally only
      `pnpm razorpay:event` can): open Subscriptions once in the Razorpay dashboard in test
      mode (it switches the product on), create the Razorpay plans from `/super` → Plans, then
      subscribe as a test restaurant's owner with a test card and try "Charge this now" (success
      and failure) in the Razorpay dashboard. Done 2026-10-13: webhooks processed, grace banner
      shown.
- [x] Register the webhook `https://menumesh.in/api/webhooks/razorpay` for the `subscription.*`
      and `payment_link.paid` events, and set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and
      `RAZORPAY_WEBHOOK_SECRET` (test keys in `web-staging.env`, live keys in `web.env`).
      Staging done 2026-10-13; production 2026-12-10 (docs/RUNBOOK.md "Razorpay live switch",
      steps 5-6).
- [x] Ask Razorpay whether yearly Pro (₹17,990, above the ₹15,000 e-mandate limit) renews
      without asking the owner to approve it each year; test mode can't show a renewal.
      Answered 2026-12-16: no, every charge above ₹15,000 needs the payer's approval, mandate or
      not. So yearly Pro has no autopay and is sold by payment link (DECISIONS SA-115).
- [x] Decide the setup fee: ₹999 with ₹500 off for now (2026-10-13, DECISIONS P11-19), set by
      the release. To end the offer, set the discount to 0 or give the offer a last day in
      `/super` → Platform settings (DECISIONS SA-5).
- [x] Verify `menumesh.in` as a Resend sending domain and set `RESEND_API_KEY` and `EMAIL_FROM`
      (e.g. `MenuMesh <billing@menumesh.in>`) in `web.env` and `web-staging.env`, with
      `CRON_SECRET`, so reminder emails go out from the daily run. Done by 2026-12-01; the
      digest's SPF, DKIM and DMARC pass in Gmail (2026-12-15).
- [x] Create a Cloudflare Turnstile widget for `menumesh.in` (and `staging.menumesh.in`) and set
      `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` in each env file, so the website's "Book a
      demo" form appears; set the support email in `/super` → Platform settings to receive each
      request. Done by 2026-12-04.
- [x] With Turnstile and Resend both set, self-serve signup opens on the website: on staging, sign
      up once with a real address, check the code and welcome emails arrive, and suspend the test
      restaurant from `/super` afterwards. Done by 2026-12-16; the emails then got the brand (B-8).
- [x] Launch the website on production: docs/RUNBOOK.md "Launching the website" (texts,
      production's settings in `web.env`, the support email, DMARC and Search Console, the VPS
      release, the checks after it). Done 2026-12-04.

## Setting a restaurant up

1. Deploy the app and point `NEXT_PUBLIC_APP_URL` at the real domain.
2. Onboard the restaurant at `/super` → Onboard restaurant: details, owner login, tax defaults,
   plan and trial length. Copy the login details from the last step and give them to the owner.
3. As the owner: add the tables, print their QR codes, enter the menu, add the waiter profiles and
   the staff logins, then set the tax, charges, bill options and business-day start. If the owner
   agrees, tick "The owner agrees that MenuMesh may set up the restaurant" in step 2's last screen
   and do the menu, tables, waiters and logins yourself from "Set up in admin panel"; the tax,
   bill numbering, UPI and business-day settings stay the owner's.
4. Install the staff app on each tablet: open the site in Chrome, choose **Install app** (or Add
   to Home screen) and sign in. It opens on the right panel and keeps the screen on.
5. Print a test bill from Settings → Bill on the restaurant's own printer, with the paper size set
   in the printer driver and headers and footers turned off.
6. If the kitchen wants paper tickets (Growth and Pro), set up its printer:
   - In Settings → Kitchen tickets, switch them on, add a station for each place that cooks (one is
     enough for a small kitchen), choose each menu category's station, and Save. Choose No ticket for
     what the kitchen doesn't make.
   - On the device beside the printer, log in with a kitchen login and open **Printer**. It asks one
     thing at a time and ends with a test ticket. With a USB or network printer that device is a
     Windows PC with Chrome, and the page shows how to make the desktop shortcut that prints without
     asking. With a Bluetooth printer it is an Android phone or tablet, or a PC, already paired.
   - Check the test ticket: nothing cut off at the sides, the note in Hindi readable, and that it
     came without a print window. Then press **Start** and leave the page open.
   - Order from a phone and see the ticket come by itself, then cancel a dish: CANCELLED comes out.
   - Press **Stop**, order once more and wait a minute: the board and Live orders must say that a ticket
     hasn't printed. Press **Start**, and it comes. With a Bluetooth printer also switch the printer off
     once: the page must say Printer problem, and print when it is on again. A printer installed in
     Windows gives no such sign. Windows keeps the tickets and prints them once it is on.
   - On a PC, restart it once and check that the page opens by itself and prints on.
   - Two kitchens need two devices: one page prints on one printer. Use only one device for each
     station, or a reprint can show a wrong quantity.
7. Walk one table through the whole flow before service: scan, order, approve, serve, bill, print,
   record payment. Send that bill to your own phone too, with **WhatsApp** on the bill page, and
   open its link.

## A pilot day

- **Before service:** switch the waiters on duty, check the in-stock switches, open the kitchen
  view on the kitchen tablet and Live orders at the counter, and see that the kitchen printer's page
  says Ready.
- **During service:** approve first orders, assign waiters to tables, keep an eye on the dishes
  waiting, bill and print at the table's request.
- **After service:** check Total orders against the cash and UPI collected, then look at the
  dashboard and Reports → Sales for the day.
- **Weekly:** Reports → Dishes for what sells, Tables for turnover, Waiters for who is carrying the
  floor, and Activity for removals and discounts.

## What to ask the restaurant

- Did any guest struggle with the QR, the menu or the cancel window?
- Did the kitchen see orders in time, and did the waiters mark dishes served?
- Did the bill match what the staff expected, and did the printer behave?
- Did every kitchen ticket come, and could the cooks read it from where they stand?
- What did the owner look at the next morning?
