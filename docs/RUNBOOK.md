# Runbook

How MenuMesh is deployed and kept running. Decisions behind it: `docs/DECISIONS.md` (Phase 10, and
Self-hosting on the VPS for the web image and the shared server).

## Environments

| Environment | App                         | Database                              | Deploys                           |
| ----------- | --------------------------- | ------------------------------------- | --------------------------------- |
| Local       | http://localhost:3000       | Supabase CLI (Docker), with seed      | `pnpm dev`                        |
| Staging     | https://staging.menumesh.in | Supabase project, hosted, Mumbai      | automatically, after CI on `main` |
| Production  | https://menumesh.in         | Supabase on the shared server, Mumbai | the owner, on the server          |

Each environment has its own Supabase, keys and secrets. Nothing is shared. The seed (demo
restaurant, demo logins) exists only locally and in CI: deploys never push it. Both web apps run on
one shared server in Mumbai, staging behind a password (The shared server (VPS)). Staging's
database, Storage and Auth stay on its hosted Supabase project for good; production's are that
server's own Supabase stack on `https://api.menumesh.in`. Staging deploys through the VPS workflows
and production by `sudo app-deploy` on the server (Deploying). Until the move, staging's night on
1 December 2026 and production's on 2 December, both ran on Vercel with hosted Supabase projects;
the Vercel parts retired after the 14 days of the way back (The shared server (VPS), The server
rehearsal and the cut-over, parts 5 and 6; docs/DECISIONS.md VPS-166).

## Deploying

Both environments deploy on the shared server, and every step, the deploy windows and the rollback
by hand are in The shared server (VPS), Deploys on the VPS. A deploy is always: migrations, then the
web container switched, then the smoke tests. `app-deploy` runs the migrations before it switches
anything, and a failed migration switches nothing, so new code never reaches a database that lacks
its migrations.

- **Staging:** every merge to `main` that passes CI builds staging's image (**VPS build**) and
  deploys it on the server (**VPS deploy staging**), whose smoke job then tests staging with its
  password.
- **Production:** the owner runs Actions → **VPS release** (a new version, optionally a commit of
  `main`, and `production` in the confirm box; only the repository owner can run it, and it refuses
  a commit whose CI on `main` failed), then `sudo app-deploy` on the server with the two references
  its summary prints, then the smoke tests from this machine (Deploys on the VPS, Production).
- The smoke tests check that the live site reports the commit just deployed (`/api/health` →
  `version`).
- A deploy replaces the web container, so no older build keeps running: each build has new server
  action ids (docs/DECISIONS.md VPS-10). A page opened before it (staff tablets, guests' phones) is
  refused its next server action and refreshes onto the new build; until then its polls and the
  live board's direct Supabase reads run the old browser code against the new build, so keep the
  JSON of `/t/<token>/session` and `/super/alerts`, and the tables the board reads, additive, like
  migrations (VPS-11). The kitchen printer's page calls its four ticket functions itself, so those
  too: nobody taps it, and it finds the new build by itself, within 15 minutes, and prints on
  (docs/DECISIONS.md P11-24).
- **Once, after the release that brings takeaway** (docs/DECISIONS.md P11-22): every kitchen and staff
  screen opened before it has to be reloaded before the first takeaway order. Until someone taps a
  dish there, such a page runs the older code, which shows tables only: the order is stored and the
  guest has a token, but the kitchen doesn't see it. Tell each restaurant as the release goes out.
- The worker panel, the live board (`/admin/live`) and guests' phones refresh by themselves on their
  next tap: the guest's cart and the kitchen's dish moves are kept, and anything else is tapped
  again (a guest's second Place order reuses the first order's key, so a reply lost in the deploy
  doesn't give a second order). Admin, super, the website and login show "A new version is ready"
  with a **Refresh** button that cannot be closed: the tap that met the newer build stays pending
  behind it and the page keeps what was typed, so copy anything typed first, then press Refresh. The
  toast also says that anything just changed was not saved, and nothing will be until Refresh: from
  that first tap the page's buttons, switches, menu items, drag handles and selects stop taking taps
  and dim, so that nothing looks saved that was not (links, typed text, tabs, the buttons that only
  open a menu or a sheet, such as the panel's navigation on a phone, and the toast's Refresh keep
  working; a keyboard or a screen reader can still press a control, which is never sent either). A
  link on the page, or Back, loads the new build in full too, typed text lost as with Refresh, and a
  link to a place on the same page scrolls there. A page that refreshes its own data on a timer (a
  download being prepared on `/admin/settings`, a support board in `/super`) reloads by itself at
  its next tick, whatever was typed. A tab refreshes itself at most once in 2 minutes, so a broken
  deploy can't loop it; it then asks instead (docs/DECISIONS.md VPS-8).

### One-time setup per environment

1. **Supabase:** staging's is a hosted project in Mumbai (`ap-south-1`), in its own free
   organization (a Pro organization bills every extra project's compute), which stays staging's
   database, Storage and Auth for good. In its Authentication: sign-ups and anonymous sign-ins
   off, minimum password length 8, TOTP on, Site URL = the app URL, and the sign-up and sign-in
   rate limit raised to 1000 per 5 minutes (every staff login comes from the app's servers, so they
   share IPs). Its session pooler login is the server's `STAGING_DB_*` in `.env`, which
   `migrate-staging` uses, and its CA certificate is in `config/migrate/` (First install, step 5;
   Secrets (VPS)). Production's is the server's own stack, whose Auth `compose.yml` sets up the
   same way and gives the visitor's address instead (docs/DECISIONS.md VPS-4, VPS-34).
2. **The server:** both web apps, production's Supabase, the schedulers and the backups run on the
   shared server, set up once for both environments (The shared server (VPS), First install), each
   environment's settings in its own env file (Environment variables, below).
3. **GitHub** → Settings → Secrets and variables → Actions (repository level: a free plan's
   private repository has no environment secrets): the secret `SENTRY_AUTH_TOKEN` (the build
   uploads source maps with it), and the VPS workflows' other secrets and variables (Secrets
   (VPS), GitHub).
4. **Sentry and PostHog** (once, shared by both environments): a Sentry project for Next.js
   with IP addresses not stored and the data scrubber on, and an organization token for
   `SENTRY_AUTH_TOKEN`; a PostHog project with client IP data discarded. Both talk to their own
   domains, so a browser with an ad blocker sends them nothing: allow the app's domain in the
   blocker on restaurant tablets if their usage should count. The website uses the same project
   without cookies (docs/DECISIONS.md W-13). Staging shares the project too (PostHog's free plan
   has one), so keep it out of the numbers: in PostHog, Settings → Project → Filter out internal
   and test users, add the event property `$host` equals `menumesh.in`, turn on Enable this
   filter on all new insights, then Turn on for existing insights. Every event, from the browser
   or the server, carries `$host`. Staging events still show in Activity.
5. **Backups:** production's are the server's (First install, steps 1 to 3 and 18; Backups and
   restore (VPS)); staging's hosted project has none (Backups and restore).
6. **Uptime:** a monitor on `https://<app>/api/health` every minute, alerting by email or phone.
   It answers 200 with `"db":"ok"`, or 503 when the database can't be reached.

### Environment variables

| Variable                                        | Staging                         | Production                 |
| ----------------------------------------------- | ------------------------------- | -------------------------- |
| `NEXT_PUBLIC_APP_URL`                           | `https://staging.menumesh.in`   | `https://menumesh.in`      |
| `NEXT_PUBLIC_SUPABASE_URL`, keys                | the hosted staging project      | the server's own stack     |
| `STAFF_EMAIL_DOMAIN`                            | `staging.menumesh.in`           | `menumesh.in`              |
| `CUSTOMER_COOKIE_SECRET`                        | 32+ random bytes                | different 32+ random bytes |
| `RAZORPAY_KEY_ID`, `_SECRET`, `_WEBHOOK_SECRET` | test keys                       | live keys                  |
| `CRON_SECRET`                                   | random                          | different random           |
| `RESEND_API_KEY`, `EMAIL_FROM`                  | optional                        | required before charging   |
| `TURNSTILE_SITE_KEY`, `_SECRET_KEY`             | optional                        | required for the demo form |
| `MENU_IMPORT_API_KEY`, `_FALLBACK_API_KEY`      | optional                        | as needed                  |
| `NEXT_PUBLIC_SENTRY_DSN`                        | the project's DSN               | the same DSN               |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT`                | `staging`                       | `production`               |
| `SENTRY_ORG`, `SENTRY_PROJECT`                  | for readable stack traces       | same                       |
| `SENTRY_READ_TOKEN`                             | optional, for System health     | same                       |
| `RESEND_WEBHOOK_SECRET`                         | optional, bounce reports        | its own webhook's secret   |
| `META_LEADS_*` (three), `GOOGLE_LEADS_KEY`      | optional, for test leads        | after the privacy update   |
| `LEADS_WEBHOOK_SECRET`                          | empty: no bridge                | empty: no bridge           |
| `NEXT_PUBLIC_POSTHOG_KEY`, `_HOST`              | the project key and region host | same                       |

On the server, staging's values are in `env/web-staging.env` and production's in `env/web.env`
(Secrets (VPS); each template in `deploy/vps/env/` explains its lines). `compose.yml` sets two from
`.env` itself: `CRON_SECRET` (`.env`'s `STAGING_CRON_SECRET` for staging) and production's
`SUPABASE_SECRET_KEY`. A changed value reaches the app only by `up -d` of its service (Secrets
(VPS), Rotation). The `NEXT_PUBLIC_*` values are built into each image by **VPS build**, the
addresses, keys and projects from the GitHub variables (Secrets (VPS), GitHub), and so are
`SENTRY_ORG` and `SENTRY_PROJECT`, for the source maps (the env files hold them too, for System
health): change one there, then build and deploy again. Generate a secret with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

Two server-only variables are production's alone, set by `compose.yml` for its `web`:
`SUPABASE_INTERNAL_URL` and `SUPABASE_FORWARD_CLIENT_IP` (docs/DECISIONS.md VPS-20 and VPS-4; see
The web image below).

### The web image (Docker)

The web app builds as a Docker image, which the shared server runs for both environments
(docs/DECISIONS.md, Self-hosting on the VPS): GitHub Actions builds it (**VPS build**, **VPS
release**) and `app-deploy` deploys it (The shared server (VPS), Deploys on the VPS). This section
is how the image is built and how to check it on this machine.

`Dockerfile` builds the Next.js standalone server on Node 24 (Debian 13), run as the non-root `node`
user on port 3000. It makes one image per environment, because `NEXT_PUBLIC_*` values are built in
(VPS-13): staging and production are separate builds of one commit, an image can't be promoted from
one to the other, and a rollback needs the previous production image kept. Build arguments (a
missing required one fails the build with `error: build argument NAME is required`):

| Argument                               | Needed   | Value                                                              |
| -------------------------------------- | -------- | ------------------------------------------------------------------ |
| `NEXT_PUBLIC_APP_URL`                  | required | the environment's address, no trailing slash                       |
| `NEXT_PUBLIC_SUPABASE_URL`             | required | staging: the hosted project; production: `https://api.menumesh.in` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | required | the project's publishable key                                      |
| `NEXT_PUBLIC_BUILD_SHA`                | required | the commit; `/api/health` and `/api/live` report it                |
| `DEPLOYMENT_ID`                        | required | one per build, not per commit                                      |
| `NEXT_PUBLIC_SENTRY_DSN`               | optional | the project's DSN                                                  |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT`       | optional | `staging` or `production`; required with a DSN                     |
| `NEXT_PUBLIC_POSTHOG_KEY`, `_HOST`     | optional | the project key and region host                                    |
| `SENTRY_ORG`, `SENTRY_PROJECT`         | optional | for the source map upload, and at run time for System health       |
| `SENTRY_RELEASE`                       | optional | defaults to the commit                                             |

`NEXT_PUBLIC_SUPABASE_URL` is never the internal address (VPS-20). `DEPLOYMENT_ID` takes letters,
digits, `-` and `_` only (`next build` refuses a dot, so the Dockerfile stops the build first), and
is made as `<commit 12>-<run id>-<attempt>`, as **VPS build** makes it. The Dockerfile sets
`NEXT_OUTPUT=standalone` itself. The one secret is `sentry_auth_token`, a BuildKit secret
(`--secret id=sentry_auth_token,env=SENTRY_AUTH_TOKEN`) and never an argument, because arguments
show in `docker history`; without it no source maps are made or uploaded. Env files cannot reach
the build (`.dockerignore` is an allowlist, and the build stops if one gets in). The build log
shows two `[site] plans not loaded for the home page` traces: the build has no
`SUPABASE_SECRET_KEY` by design, so they are harmless.

- **Runtime variables:** the container takes the server-only variables of Environment variables,
  as listed in `src/lib/env.server.ts` and explained in `.env.example`. Of the build
  arguments, `SENTRY_ORG` and `SENTRY_PROJECT` are runtime variables too: with `SENTRY_READ_TOKEN`
  they are what System health reads for Sentry's issues, and without them its Sentry card says
  "Not set up". Two are for the VPS: `SUPABASE_INTERNAL_URL` (the address the server calls Supabase
  on, `http://api-gw:8000`, on production's web only; VPS-20) and `SUPABASE_FORWARD_CLIENT_IP`
  (`true` only where Auth is the VPS's own, with the Auth settings of VPS-4). `NEXT_PUBLIC_*` set at
  run time do nothing. The image sets `PORT=3000`, `HOSTNAME=0.0.0.0` (do not override it) and
  `KEEP_ALIVE_TIMEOUT=130000`: keep the proxy's idle upstream time under 130 s (Caddy's is 2
  minutes). Leave `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` unset (VPS-10): each build gets new action
  ids, and open pages move onto it by a refresh (VPS-8).
- **What the shared server gives the image** (VPS-24; the kit in `deploy/vps/` does all of it, as
  The shared server (VPS) describes):
  - Stop with a 25 s grace period: node is process 1 and gets `SIGTERM`, requests and `after()` work
    finish, and what still runs at 25 s is killed, exit 137 (VPS-22). A stop that finds work in
    flight takes as long as the work, exit 143: with a pooled keep-alive client an idle stop
    measured 0.6 s, one with a 9 s request in flight 7.8 s and one with an open upgrade request that
    nothing answers 0.6 s (VPS-16). That holds only while the container runs the image's own `CMD`,
    which loads a preload (`/usr/local/lib/menumesh-drain.cjs`) that ends connections as the server
    closes: the answers still in flight, the idle ones and the sockets an upgrade request left. A
    compose `command:` replaces it, and every stop under traffic then runs the full 25 s and ends in
    the kill.
  - A stop with job work in flight takes seconds, not as long as the work (VPS-25): at `SIGTERM` the
    jobs claim nothing more, an export being built goes back to the queue, model calls are aborted
    and an email being sent is finished. Two things in an export cannot be aborted, and the stop
    waits for both: building the file in hand in memory (2.6 s measured for a file of 60,000 rows,
    about 6 s for the largest at the memory cap) and the upload of its ZIP. What a kill cuts off is
    taken up again by its lease: an export within 90 s, Hindi names within 5 minutes, emails within
    a minute. This depends on the server adding its own `SIGTERM` listener before the app starts (a
    unit test and `pnpm docker:check` watch for that), so the rehearsal runs `docker stop` with an
    export building. Expect exit 143 within seconds, and the row `queued` again with `attempts` 0,
    or `ready` with one file if the stop came during the upload; never left `building`, never
    `attempts` 1. A pilot restaurant's export builds in 2 to 6 s, mostly reading, so to land the
    stop inside a build use one of 10 s or more: a throwaway restaurant with a very large menu,
    deleted afterwards. Then `docker kill` with an export building (once its lease has run out, or
    `lease_until` is set to the past, the minute job builds it: the row ends `ready` with `attempts`
    1). Both were tried on the local image (DECISIONS, Tests (VPS Stop A2)).
  - The scheduler's every-minute line (VPS-29, VPS-38): `GET /api/cron/jobs` on `http://web:3000`
    with the `CRON_SECRET` bearer, which curl reads from its standard input, and 25 s to answer
    (the route answers at once), then a heartbeat ping when the call succeeds. `scheduler-staging`
    calls `http://web-staging:3000` under staging's own secret. Never through Cloudflare. The
    rehearsal checked the job's shell: crond passes its environment, and `cron-call` reads the
    values from a file anyway.
  - 1536m of memory for `web` and 768m for `web-staging`, with `NODE_OPTIONS=--max-old-space-size`
    at about 65% of it (1000 and 500). The data export's size limit follows the heap: Node's limit
    in the container is 1096 MiB on `web` and 548 MiB on `web-staging`, so `web` allows the 512 MiB
    cap, about 37,800 bills, and `web-staging` 274 MiB, about 20,200 (VPS-6). A container without
    that setting, or with less memory, lowers it.
  - Named volumes on `/app/.next/static` (earlier builds' scripts and styles, VPS-21) and
    `/app/.next/cache` (the image optimiser's cache, capped at 500 MB, VPS-18). The image needs no
    capability or privilege: `cap_drop: ALL` and `no-new-privileges`. The container refuses to start
    without this build's static files: if it cannot add them to the volume it exits 1 with an
    `error: … static files are missing or cut short` line (a read-only volume that already holds
    them unchanged is fine). So a static volume created or seeded before the first start must be
    owned by uid 1000: seed it with `docker run --user 1000:1000`, or `chown -R 1000:1000` it. A
    volume seeded as root, or a full disk, makes the new container exit, which `app-deploy` sees as
    one that never turns healthy. A fresh named volume copies the image folder's owner and needs
    nothing.
  - `api.menumesh.in` must resolve to a public address inside the web containers: `next/image`
    fetches photos from it and refuses private addresses, so an alias to a Docker or loopback
    address would answer 400 for every dish photo (VPS-18).
  - Caddy and Cloudflare must pass `x-nextjs-action-not-found` and `x-nextjs-deployment-id` and
    never cache HTML or RSC (VPS-7).
  - The Caddy site file refuses `Upgrade` requests to the web container (a header matcher and a
    400): the app serves no WebSockets, and an upgrade request that nothing answers keeps its
    connection open for as long as the client waits, up to Cloudflare's 100 s. The image's preload
    already ends such sockets when a stop begins, so this is defence in depth (VPS-16, VPS-24).
  - Docker's health check calls `/api/health`, which reaches the database: the deploy waits up to
    120 s for healthy, and a database outage turns the container unhealthy without restarting it
    (VPS-17).
  - The daily cron and digest routes can outlast Cloudflare's 100 s (their `maxDuration`, 300 and
    60, was Vercel's limit; the standalone server ignores it), so the scheduler calls the web
    container directly, not through Cloudflare (VPS-22).
- **Deploys on the server:** a deploy replaces the container, so the live screens refresh on their
  next tap and the other pages offer Refresh (VPS-8), and until then their polls and the board's
  direct Supabase reads run the old browser code against the new build: keep their JSON and the
  tables the board reads additive, like migrations (VPS-11). Production deploys are run by the
  owner on the server, `sudo app-deploy menumesh production <prod-ref> <migrate-ref>`; staging
  deploys from GitHub after a merge to `main` (VPS-23). How, and when not to deploy: The shared
  server (VPS), Deploys on the VPS.
- **Checking an image here** (Docker Desktop, `pnpm db:start`, and `.env.local` pointing at the
  local stack):
  - `pnpm docker:build [--tag menumesh-web:local] [--deployment-id <id>]` builds it with the local
    Supabase address and key and the commit; a local build's deployment ID is unique to the build,
    so two builds can be swapped like a deploy.
  - `pnpm docker:run [--tag menumesh-web:local] [--internal-url]` starts `menumesh-web` on
    `http://localhost:3100` (this machine only) under the shared server's limits, with the volumes
    `menumesh-web-static` and `menumesh-web-cache`, and waits up to 90 s for healthy. Of
    `.env.local`, only `SUPABASE_SECRET_KEY`, `CUSTOMER_COOKIE_SECRET` and `STAFF_EMAIL_DOMAIN`
    reach it, by name through Docker's environment: the other keys stay out, so it cannot send
    email, charge Razorpay or report to Sentry. Its `CRON_SECRET` is its own,
    `local-only-cron-secret` (in `scripts/docker-local.mts`), so the minute job can be called by
    hand with `Authorization: Bearer local-only-cron-secret`. A second container,
    `menumesh-web-bridge`, forwards the Supabase port to the host's Supabase. Run it again with
    another `--tag` to swap images as a deploy does: the earlier build's scripts stay served from
    the volume. With `--internal-url` the server calls Supabase on `http://api-gw:8000`, as on the
    VPS, and the public address is out of its reach.
  - `pnpm docker:check` ticks each of 12 checks (14 with `--internal-url`) and exits 1 on any
    failure: healthy; `/` answers 200; `/api/live` names this build and `/api/health` reaches the
    database; pages carry this build's deployment ID; only `menumesh.in` is indexable; the minute
    job answers 401 without its secret and 200 with it; the logs hold no
    `[jobs] no SIGTERM listener` warning (a stop would run job work to the kill, VPS-25); log out
    redirects to a relative address; the prerendered files and `sw.js` are in the image; sharp
    resizes an image and its disk cache works; this build's scripts are served for a year; the app
    runs as `node` with only `.next/cache` and `.next/static` writable. If the build's last step
    (loading sharp) fails, libvips is missing from the standalone output (VPS-18).
  - Then a Playwright subset, which reuses the container on port 3100 instead of building:
    `SMOKE_URL=http://localhost:3100 EXPECTED_VERSION=$(git rev-parse HEAD) pnpm smoke`;
    `pnpm e2e --project=desktop --no-deps` on `tests/e2e/smoke.spec.ts`, `auth.spec.ts`,
    `seo.spec.ts`, `fonts.spec.ts`, `theme.spec.ts` and `admin-tables.spec.ts`; and
    `pnpm e2e --project=mobile --no-deps tests/e2e/customer-ordering.spec.ts`. Specs that need the
    mock APIs are left out: the mock server binds 127.0.0.1 on the host. With `--internal-url`,
    `auth.spec.ts`, `staff-board.spec.ts` and the export download test of
    `super-close-account.spec.ts` (`-g 'an owner downloads a ZIP'`) prove sign-in, the board and the
    export link.
  - `pnpm docker:stop` removes both containers and both volumes.
- **Updating the pins:** the base image's tag and digest move together
  (`docker buildx imagetools inspect <tag>` shows the digest), monthly and on advisories, once a
  release is 14 days old; the pnpm image's tag and digest move whenever `packageManager` changes
  (`--pm-on-fail=error` makes a mismatch fail the build). The BuildKit frontend on the Dockerfile's
  first line (`# syntax=docker/dockerfile:1.27.1@sha256:…`) is pinned the same way: bump it by hand
  together with the Node digest, to a release at least 14 days old (1.10 or later, for the secret
  mount's `env=`; VPS-14). The floating `:1` is refused by the pin test.

## Database migrations

- Every schema change is a new file in `supabase/migrations`, tested locally and in CI first.
- Old code keeps running against the new schema: the release before, for the minutes between the
  migrations and the switch of the web container, and again after a rollback by hand, which undoes
  no migration (The shared server (VPS), Deploys on the VPS); and pages opened before a deploy,
  until their next tap (Deploying). So migrations stay backward-compatible for one release: add
  columns, tables and functions freely; rename or drop only once the release before no longer uses
  the old name.
- There are no down migrations. To undo, write a new migration; but after a recovery past a bad
  release on the shared server, a rewind or a night from before it, make its harmful migration
  harmless in its own file instead (Backups and restore (VPS), Disaster recovery, step 7).
- To see what a staging deploy would apply to hosted staging:
  `pnpm exec supabase link --project-ref <staging's ref>` then
  `pnpm exec supabase db push --dry-run`.
- **Once per environment after the super-admin metrics migration** (stop 12b,
  `20261015100100_metrics_snapshots.sql`): fill past days' usage in that project's Supabase SQL
  editor, a month at a time from the first order to yesterday, for example
  `select public.platform_metrics_backfill_usage('2026-10-01', '2026-10-31');`. It recounts each
  day, so running a range twice is harmless. (Locally, `pnpm metrics:backfill` does the same
  against the stack in `.env.local`; never point `.env.local` at staging or production for it.)
  Subscription history can't be backfilled: it starts with the first nightly snapshot (03:00
  India time).
- **Once per environment after the usage analytics migration** (stop 13e,
  `20261023100000_usage.sql`): run the same usage backfill again over the days already stored,
  so they get the feature counts (waiter bills, split bills, add-ons) that days stored before had
  at zero. Orders from the Hindi menu can't be recovered: orders record it from this release on.
  Where 12b's backfill hasn't run yet, running it once after this release does both.

## Rolling back

- **App:** production's previous image deployed again on the server (The shared server (VPS),
  Deploys on the VPS, Rolling back by hand): `deploys.log` names it, and one still on the server
  needs no token. It keeps the database as it is, which is fine, since migrations stay
  backward-compatible for one release (Database migrations). The rollback replaces the container,
  so the bad build stops answering at once, and open pages meet the earlier build at their next
  tap, as after any deploy (the live screens refresh by themselves, other pages through a Refresh
  button: Deploying; docs/DECISIONS.md VPS-8).
  When going back to `v1.7.0` or older, kitchen tickets stop printing (docs/DECISIONS.md P11-24): it
  has no printer page, and no warning. The database goes on making tickets that nobody prints, which
  is harmless: a newer build's daily job deletes them after 30 days. Tell the restaurants that use
  them to cook from the kitchen view or the board until it is back.
  One exception when going back to `v1.6.0` or older: it doesn't know shares (docs/DECISIONS.md
  P11-23). A bill with only some of its shares received says Unpaid there, and its payment box asks for
  the whole total, which the database refuses: only the rest is due. Receive the rest before going
  back, or void that bill, reopen the table and bill it again, or wait for a newer build. Bills with
  nothing received, and paid ones, work as before.
  Another when going back to `v1.5.0` or older: it has no takeaway (docs/DECISIONS.md P11-22).
  Orders with a token stay in the database, but that build lists them only under Billing, as
  "Takeaway 23"; the boards and the kitchen don't show them. Their bills have the right total, with
  the packing charge in it but no line that says so. Restaurants that use takeaway have to finish
  those orders from Billing until a newer build is back.
  Two more when going back to `v1.4.2` or older. It has no page for bill links
  (docs/DECISIONS.md P11-20): those already sent say "Page not found" until a newer build is back.
  And it can't draw MenuMesh's own tax invoices and credit notes issued since, whose layout is newer
  (SA-119). They are issued and numbered as usual, but their PDFs, downloads and emails wait until a
  newer build is back. To send new ones meanwhile, in the older build's layout, run these as
  production's SQL (Incidents), with 2 for `v1.4.0` to `v1.4.2`, or 1 for `v1.3.1` and older, and
  again with 3 once the newer build is live:

  ```sql
  alter table public.tax_invoices alter column layout_version set default 2;
  alter table public.tax_credit_notes alter column layout_version set default 2;
  ```

- **Database:** a forward-fix migration through a normal release. Restoring a backup is for lost
  data, not bad code (Backups and restore (VPS)).

## Incidents

The SQL editor named below is hosted staging's, in its Supabase dashboard. Production's stack on
the server has none (no Studio: docs/DECISIONS.md VPS-34), so production's SQL goes through `psql`
in `db`, as The first platform admin (production) runs it:
`sudo app-compose menumesh exec -T db psql -U supabase_admin -d postgres -c "<SQL>"`.

- **Live updates stop (Realtime down):** boards refetch every 30 seconds on their own and show
  "Reconnecting…"; staff can refresh. Guests' order pages poll every 10 seconds anyway.
- **A tablet loses Wi-Fi:** dish moves are kept on the tablet and sent when it is back; other
  actions are disabled until then.
- **Staging's database paused** (Supabase's free plan pauses the hosted staging project after 7
  days without use): staging and its deploys fail. Supabase → the project → **Restore project**.
- **Health 503 with `Invalid API key`** in the web container's lines (Deploys on the VPS, The
  journal): its `SUPABASE_SECRET_KEY` belongs to another Supabase project. Put in the project's own
  key, then `up -d` its service (Secrets (VPS), Rotation): a `restart` keeps the old value.
- **A daily cron step failed:** `cron_runs` has one row per step with `ok` and the error in
  `detail` (SQL editor: `select * from cron_runs order by started_at desc limit 20;`). Each step
  is independent; the next night's run repeats it. If `metrics snapshot` failed, the day's
  subscription snapshot and platform counts are missing: the same day, run
  `select public.platform_metrics_snapshot('<yesterday>');` in the SQL editor (it states the day
  as of now, close enough on the morning after; signups older than a week can no longer be
  counted). A failed `usage snapshot` needs nothing: the next night recounts the last four days.
  Home's Needs attention lists a failed step until a later run of it works.
- **The daily digest didn't arrive** (08:45 India time, `/api/cron/digest`): `cron_runs` rows
  with `job = 'digest'` say what happened (`skipped` when Resend isn't set up). Run it by hand
  with `curl -H "Authorization: Bearer <CRON_SECRET>" https://<domain>/api/cron/digest`; it goes
  out once a day, so a second run answers "already sent".
- **A download stays on Preparing** (Settings, or the restaurant's Account tab; VPS-26): exports
  wait in a queue that builds one at a time. What waits, in the SQL editor:
  ```sql
  select id, restaurant_id, status, attempts, lease_until, last_error, created_at
  from restaurant_exports where status in ('queued', 'building') order by created_at;
  ```
  `queued` is waiting its turn: a build takes seconds, so a queue clears fast. `building` with a
  `lease_until` in the future is running. A `lease_until` in the past means the build was cut off (a
  deploy, a crash): the next claim, from the minute job or the next request, queues it again within
  a minute, and `attempts` counts the cuts. Three cuts (`last_error` says "the build was cut off")
  usually mean the server ran out of memory: look at the web container's restarts. A request still
  queued or building 15 minutes after it was made shows as failed on the card, and the owner may ask
  again. To build what waits now, run the minute job (below). To give up on one:
  ```sql
  update restaurant_exports set status = 'failed', lease_until = null, finished_at = now(),
    last_error = 'stopped by hand' where id = '<id>';
  ```
- **Hindi names are missing** (guests see the typed name, which is safe; HN-8, VPS-27): they are
  written after a menu edit, by the daily run and by the minute job, and only where a menu reader
  key (`MENU_IMPORT_API_KEY` or the fallback key) is set. How many wait:
  `select count(*) from menu_items where name_hi is null and name_hi_auto is null;`, and the same on
  `menu_categories`. A name leased in the last 5 minutes (`name_hi_auto_lease_until` in the future)
  is being worked on, and one tried in the last 12 hours (`name_hi_auto_tried_at`) waits until the
  12 hours pass, which includes a name the model could not write. When every reader is down, a batch
  is no try (no connection, a 401, 402, 404, 408, 429 or 5xx, or a 403 without OpenRouter's fields
  for a refusal of what was asked, VPS-27): the logs say `[hindi-names] every provider is down`,
  the minute job then leaves the names alone for 30 minutes when its run wrote none (it logs
  `[hindi-names] the minute job leaves the names alone until <time>` once), and they are written
  within about 30 minutes of a reader answering again (a lasting outage is usually the key). A
  reader that hangs still makes it a try: the logs say
  `[hindi-names] <reader> did not answer in time`, and its names wait 12 hours unless they are
  cleared as below. To try a restaurant's names at once, clear `name_hi_auto_tried_at` and
  `name_hi_auto_lease_until` on its rows that have neither `name_hi` nor `name_hi_auto` (after a
  reader that hung, on every restaurant's such rows), then run the minute job. Until the time in
  that pause line, the minute job still answers that it started `hindi_names` but leaves the names
  alone: restart the web container first, which ends the pause, or edit the restaurant's menu
  instead (save a dish), whose fill does not pause. A reader that refuses one restaurant's batch
  for what it says, with a 403 that carries none of those fields (another provider's, or a shape
  OpenRouter does not document), is taken for an outage too: each `every provider is down` line
  follows the same `[hindi-names] <reader> answered 403: <message>` line, and the names still
  leased just after it are that batch's:
  ```sql
  select restaurant_id, count(*) from menu_items
  where name_hi_auto_lease_until > now() group by restaurant_id;
  ```
  and the same on `menu_categories`. To leave that restaurant's waiting names alone, stamp them as
  tried a week ahead, on both tables (the fills pass over a name until 12 hours after its time):
  ```sql
  update menu_items set name_hi_auto_tried_at = now() + interval '7 days',
    name_hi_auto_lease_until = null
  where restaurant_id = '<id>' and name_hi is null and name_hi_auto is null;
  ```
  A rename starts a name again, and clearing `name_hi_auto_tried_at` as above tries them at once.
- **Announcement emails stopped part way** (SA-83, VPS-28): the minute job sends the rest within a
  minute, so look at why it stopped. The `[announcements]` lines in the logs say: Resend unavailable
  (the minute job's run ends and the next minute tries again; a save's or the daily run goes on past
  one such answer and ends at the third since an email last went, and where no minute job runs, as
  locally, the rest waits for the next save or the 03:00 run), a pair refused, or "three emails
  refused in a row, so none goes for 30 minutes: check EMAIL_FROM". A refused pair is in
  `announcement_email_failures` (with Resend's answer and `tries`) and is left alone for 20 hours,
  and `email_log` (`/super` → Health) shows every send. After fixing `EMAIL_FROM` or the sending
  domain, clear the refusals with `delete from public.announcement_email_failures;` and run the
  minute job.
- **Run the minute job by hand** (VPS-29), for exports, Hindi names, announcement emails or GST
  tax invoices and credit notes that wait:
  `curl -H "Authorization: Bearer <CRON_SECRET>" "https://<domain>/api/cron/jobs"`. It answers at
  once, `{"ok":true,"started":[…]}`, with the kinds it started (an empty list means nothing waits,
  or this server can't do it: no menu reader key, no Resend; tax documents run without Resend too,
  their emails waiting), and the work goes on after the answer: watch the logs for
  `[closure] export ready`, `[hindi-names]`, `[announcements] emails` and `[tax-documents]`.
  While the Hindi names are paused (above), `hindi_names` is still listed, but nothing is written or
  logged until the pause ends. `?kinds=data_exports` (or `hindi_names`, `announcement_emails`,
  `tax_documents`, several with commas) keeps it to those kinds; a wrong secret is 401, an unknown
  kind 400, and `{"ok":false}` with 500 means it could not ask the database. It writes no
  `cron_runs` rows, so System health doesn't show it: the scheduler's heartbeat monitor is its
  alarm.
- **Database or server down:** the health monitor alerts. Tell pilot restaurants to switch to
  paper order pads and bill by hand until it is back; nothing already recorded is lost. For
  production, hostwatch's alerts and the journal say what is wrong (The shared server (VPS), Logs
  and alerts (VPS)), and a server that cannot run is recovered as Backups and restore (VPS),
  Disaster recovery, has it; for staging's database, check status.supabase.com.
- **A Razorpay webhook failed:** `/super` → **Webhooks** shows it; **Reprocess** runs it again.
  Razorpay also retries on its own for a day.
- **Create … plan in Razorpay says `401: {"error":"Unauthorized"}`:** Subscriptions isn't
  switched on in that mode yet, while the other APIs already work. Open **Payments →
  Subscriptions** in the Razorpay dashboard once, in the same mode as the keys, and try again.
  `Authentication failed` instead means the key id and secret aren't one pair: regenerate the
  key and set both.
- **A Razorpay payment not recorded** (the restaurant paid and Razorpay shows it captured, but
  `/super` has no payment): if `/super` → **Webhooks** lists its event as failed, **Reprocess** it.
  If no event came (Razorpay retries a delivery for 24 hours, reports failures to the alert email,
  support@menumesh.in, and disables a webhook that keeps failing), `/super` → Money →
  **Razorpay check** → **Record by ID** with its `pay_…` id, or **Record from Razorpay** on the
  finding the nightly check listed: it is recorded as its event would have been, its tax invoice is
  issued, and any refunds of it still to record are listed, each with its own button. Then check
  that the Live webhook is enabled in the Razorpay Dashboard and that its secret is `web.env`'s
  (Razorpay live switch, steps 5 and 6). Details: GST invoices, The Razorpay check.
- **A lead from an ad's lead form is missing** (not in `/super/leads`): Leads from ad lead forms,
  The Ad form log.
- **Invoice emails not delivered** (Home's "Invoice and credit note emails not delivered"): GST
  invoices, Email failures and Send again.
- **Signing overdue** (Home's "Invoices and credit notes to sign" marked Overdue, the digest's "the
  oldest overdue"): the director signs a batch (GST invoices, Signing in PC batches), whose refused
  files say why. A document waits from its issue: more than 2 days is overdue, and Rule 47's 30 days
  is the outer limit. Restaurants see "Being signed" meanwhile, and their emails wait.
- **A page says "Something went wrong" with an error code** (the app's own error page, VPS-9): the
  code is the error's digest and matches the server's log line for it. **Try again** fetches the
  page again and **Refresh** reloads it. A page that says "A new version is ready" is not an
  error: see Deploying.
- **A few 500s, each logged twice in the web container's lines (Deploys on the VPS, The journal)
  as `Error: The router state header was sent but could not be parsed.`** (VPS-168): a scanner's
  requests carrying Next.js's client-navigation headers, `RSC: 1` with a `Next-Router-State-Tree`
  that doesn't parse. Next.js answers them with its plain 21-byte `Internal Server Error` instead
  of the page or the 404, and Sentry gets the error; nothing else is served, and pages opened in a
  browser send a header that parses. Nothing to do.
- **`[http] no connection to <host> in time; sending again (2 of 3)` in a web container's lines**
  (VPS-169): a request whose TCP or TLS handshake didn't finish in fetch's 10 s, sent again on a
  new connection. Nothing had left, so nothing goes twice. A few an hour came from the lossy route
  to Cloudflare-fronted hosts seen since 2026-12-19: Resend, OpenRouter, Turnstile and hosted
  staging's database. While the second or third try works there is nothing to do. When all three
  fail, the caller's own error follows: `[health] health_check failed`,
  `[cron/jobs] jobs_waiting failed`, or an email logged as failed on `/super` → **Health**. Many of
  those mean the route itself is down, and the server team checks the host's connections to that
  host.
- **`[http] connection to <host> dropped before the answer; sending again (2 of 3)`** (VPS-170;
  `3 of 3` when a stall came first): the connection closed or was reset (`UND_ERR_SOCKET`,
  `ECONNRESET`) before any answer, perhaps after the request went out, and the request went again
  once. Only a request that may go twice does: a read (GET or HEAD, the health check's and the
  minute job's database calls among them) or one with an `Idempotency-Key` (every email, as Resend
  sends one per key). A Turnstile check, a menu reader's call and any other write without a key go
  once, so their caller's error follows at once, as it does after a second drop in one call. While
  the second try works there is nothing to do.
- **Both `[http]` lines together are the gauge of the network loss**, now that the tries hide it
  from the callers, whose errors come only once the tries run out. Count both, a host at a time,
  in the web container's lines (Deploys on the VPS, The journal); `web-staging`'s show staging's
  database host. On 20 and 21 December staging logged about 7 stalls an hour there, and about one
  drop an hour, which nothing sent again before VPS-170. supabase-js also tries a failed database
  read again by itself and logs nothing, so the count is a floor. A count that climbs means the
  route got worse, and the server team checks the host's connections to that host.
- **Errors:** Sentry (errors only, no personal data). The server's `console.error` lines for
  unexpected database errors arrive there too.
- **System health** (`/super` → **Health**, Admin and Support; SA-86 to SA-92): scheduled jobs
  (a job missed when nothing ran for 26 hours, a step that didn't finish), webhooks, every email
  sent (find one address's emails there, e.g. "did my reset code go out?"), Sentry's issues of
  the day, database and storage size, menu imports this month, and the commit each environment
  runs. Failures also show on Home. To see how full the database and storage are, enter limits in
  Platform settings (in MB): no Supabase plan sets them for production on the server, so set the
  size at which System health should warn, or leave them empty.
  - Sentry's issues need `SENTRY_READ_TOKEN`: in Sentry, Settings → Auth Tokens (personal) or
    an internal integration, with the **event:read** scope only. Set it, with `SENTRY_ORG` and
    `SENTRY_PROJECT`, in `web.env` and `web-staging.env`, then `up -d web` and `web-staging`
    (Secrets (VPS), Rotation).
  - Bounce reports: in Resend, Webhooks → Add endpoint
    `https://<domain>/api/webhooks/resend` with the events `email.bounced`,
    `email.complained`, `email.failed` and `email.suppressed`; copy its signing secret
    (`whsec_…`) into `RESEND_WEBHOOK_SECRET` in that environment's env file, then `up -d` its
    service (Secrets (VPS), Rotation). Staging and production each have their own endpoint and
    secret.

## Onboarding a restaurant

Follow `docs/PILOT.md` → "Setting a restaurant up": onboard at `/super`, hand over the owner
login, then the owner adds tables, prints QR codes (only once production is live on
`menumesh.in`: the codes carry `NEXT_PUBLIC_APP_URL`), enters the menu and installs the staff
app on each tablet.

## Closing an account

An owner asks through Get help; only a team member with Admin closes it (`/super` → the
restaurant → **Account**; SA-93 to SA-100).

1. **A copy first, if they want one.** Prepare a download on the Account tab and copy its link for
   them (24 hours, and anyone with the link can open it). It works during the hold too, but they
   can't log in once it closes, so they can't do it themselves after that. One asked for just
   before a deploy or a restart carries on by itself a minute or two later (the queue builds it
   again, VPS-26); if it stays on Preparing, see Incidents. If the download fails every time, look
   for `[closure] export failed … too big to build in memory` in Sentry or the logs: the restaurant
   is past what one in-memory build allows (docs/DECISIONS.md SA-93 and VPS-6, about 37,800 bills
   on the VPS's `web` and about 20,200 on staging, where the limit follows the web container's
   heap). Tell the owner the copy needs a developer.
2. **Close account:** a reason and the typed restaurant code. Anything that could still charge is
   cancelled first: if Razorpay refuses, nothing closes and it says so; try again in a minute. If
   it says autopay changed while closing, the owner set it up just then: close again. A refund for
   paid time is separate, in Razorpay. If it says no email went out, tell the owner yourself: they
   will only see "Wrong email or password".
3. **Reopen account** on the same tab until the end of the date it shows. Logins and QR codes
   return; autopay doesn't, so the owner sets it up again. One that was suspended goes back to
   suspended.
4. **After 30 days** the nightly job removes personal data (the list is SA-97), for good, and any
   download link stops working with it. If its `closed account removal` step fails, Home's
   scheduled jobs group says which restaurant and it tries again the next night.

Bills, payments and orders stay, with no end date until the CA's answers (SA-98), and so do
MenuMesh's tax invoices and credit notes (SA-103). Money that arrives after closing: GST invoices, A
closed account's late money. A returning owner is onboarded by the team: their GSTIN and FSSAI
number still refuse a self-signup trial.

## Support requests

Restaurants ask from **Get help** in the admin panel. Each request emails the support address in
`/super/settings` (set it, or only the inbox and the alerts bell show them) and lands in
`/super/support`. Take it (**Assignee**), set **In progress**, reach them the way they asked (the
Call, WhatsApp or email link on the request), and **Resolved** when done; use **Waiting on
restaurant** while they owe an answer. Internal notes are the team's only. Requests open or in
progress for more than a day show on Home under Needs attention.

## Support sessions

To fix a restaurant's setup with them on the phone: ask the owner to open **Settings → MenuMesh
support access** and allow 1, 4 or 24 hours. On the restaurant's page in `/super`, **Actions →
Start support session**, give the name they will see, and you are in its admin panel as a
manager until the window ends; the banner has **End session**. Bills, payments, live service,
Get help and the tax, invoice and UPI settings are refused; menu, tables and QR codes, waiters,
waiter and kitchen logins and the restaurant's details work. Everything you change is listed for
the owner. Tell them any password you set for a login. When onboarding on the Google Meet call,
tick the owner's agreement on the wizard's last step instead: the session starts as soon as the
restaurant is created. A team account that is also a restaurant login can't start sessions.

## Failed subscription payments

- Razorpay retries the autopay charge. Meanwhile the restaurant has 7 days' grace (a banner for
  the owner, a reminder email each day); then ordering pauses at the next business-day start.
  Billing open tables always works.
- To help an owner pay: `/super` → the restaurant → **Actions** → **Send payment link** (months
  of the plan), or **Record payment** for money received by bank transfer or UPI, with the day it
  was received. Both need the restaurant's billing details first, as each payment's GST tax invoice
  is made out to them (GST invoices). Its Billing tab shows the links sent and whether each was
  paid.
- When a paid webhook arrives, the restaurant is active again at once.

## GST invoices

MenuMesh issues a GST tax invoice for every payment a restaurant makes and a credit note for every
refund (docs/DECISIONS.md SA-101 to SA-113, SA-118): numbered `MM/2026-27/00001` and
`CN/2026-27/00001`, drawn as a PDF with the director's signature image in its signature box (or, if
PC batches are ever chosen again, signed on the PC), then emailed to the restaurant and downloadable
on its Subscription page. Admin and Finance see the pages below (money.view); signing, recording and
sending need money.record, which both have; Sales and Support see none of them.

- Money → **GST register** (`/super/money/register`): every document by month, with its status,
  email and flags, and the files for the CA.
- Money → **To sign** (`/super/money/signing`): the signing batch, used only with PC batches.
- Money → **Pending and held** (`/super/money/pending`): what isn't issued yet, and why.
- Money → **Razorpay check** (`/super/money/razorpay`): money Razorpay took or gave back that
  MenuMesh didn't record.
- A restaurant's **Billing** tab: its billing details, each invoice's downloads, email and
  **Manage** menu, and its credit notes.
- Platform settings → **Invoices** (Admin): MenuMesh's particulars as printed, the company's bank
  details, the two SACs, how documents are signed and the director's signature image.

Home's Needs attention (Razorpay money not recorded; GST invoices and credit notes; Invoices and
credit notes not issued; Invoices made out without billing details) and the daily digest say what
waits, each row with an **Open** link to its page. The tax documents job, the minute job's
`tax_documents` kind (`/api/cron/jobs`, every minute from the scheduler), issues again what failed
to issue, draws the PDFs and sends the emails; Incidents, Run the minute job by hand, starts it at
once.

### Signing in PC batches

The fallback (docs/DECISIONS.md SA-113): production signs with the director's signature image
(Signing modes, below), so nothing waits here. Only if signing is ever set back to PC batches, each
day something waits (Home's "Invoices and credit notes to sign"), on the owner's PC, with the
director's USB-token DSC:

1. Money → **To sign** → **Download batch**: the oldest 50 waiting, as a ZIP of their unsigned PDFs
   (`MM-2026-27-00001.pdf`, …) and `manifest.csv` (each file's number, kind, day, total and
   SHA-256). With more than 50 waiting, one batch after another, oldest first.
2. Unzip it into a folder directly under the user folder, never in Desktop, Documents or any
   OneDrive folder, which sync to the cloud.
3. Sign each PDF in the signing tool with the USB token and its PIN:
   - in append mode (an incremental update), one signature a file, on the file as the batch gave
     it, never one opened and saved again first;
   - with a visible signature inside the box above "Authorised signatory", 375 to 555 pt across
     and 56 to 116 pt up from the bottom-left corner of the A4 page (6 pt either way is allowed),
     or with an invisible one;
   - adding nothing after signing: no revocation or LTV data saved as a later revision (a
     timestamp inside the signature is fine);
   - keeping each file's name.
4. **Upload** the signed PDFs on the same page: 1 to 50 files at a time, each at most 1.5 MB. Each
   gets a line: Stored (its email is queued), Already stored (the same file again), Refused (why,
   below) or Not uploaded. Then delete the batch's files from the PC.

A document waits from its issue: more than 2 days is **Overdue** on To sign, Home and the digest,
and Rule 47's 30 days is the outer limit. Meanwhile its restaurant sees "Being signed" and its
email waits. A refused file's line says why:

- **at most 1.5 MB** or **isn't a PDF**: upload the file the tool saved from the batch.
- **isn't the batch's PDF with a signature added after it**: the file was opened and saved again,
  or signed in a mode that rewrites it: sign the batch's file in append mode.
- **No signature**, **isn't laid out as a PDF signature should be**, or **empty, a placeholder or
  out of place**: sign the batch's file again.
- **Something was added after the signature**: turn off saving revocation (LTV) data after
  signing, then sign the batch's file again.
- **wasn't appended … as one update**: sign in one step; a tool that adds the signature field in
  one save and signs in another makes two.
- **changes the document itself**: sign with the tool alone, adding no stamp, comment or mark.
- **isn't in the signature box**: place the visible signature in the box (above).
- **No invoice or credit note is numbered …**, **holds no document number**, or **This file is
  …'s, not the one its name says**: keep each file's name as the batch gave it.
- **is signed already, with another file**: that copy stays; check which batch is being uploaded.
- **hasn't been drawn yet**: download a batch, then sign the file from it.

### The signing rehearsal

Production signs with the director's signature image (Signing modes, below), so there is no DSC
rehearsal before the release: staging checks the image instead (Razorpay live switch, step 2). The
DSC route and this rehearsal apply only if PC batches are ever chosen: then, on staging first, the
director signs a batch with the real tool and token as above and uploads it until every file is
stored, one with a visible signature at least. The settings that worked are then written here: the
tool and its version, the name of its append or incremental mode, where the visible signature goes,
any timestamp server, and what was turned off after signing. Not done: until then any tool must
meet the rules above.

### Signing modes

Platform settings → **Invoices** → how documents are signed:

- **Signed with the director's signature image (no DSC)**: production's (docs/DECISIONS.md
  SA-113). Each tax invoice's and credit note's PDF is drawn with the image in the signature box,
  above "Authorised signatory", and is final at once: its email goes as soon as it is drawn,
  nothing waits on To sign, and its restaurant never sees "Being signed". The PDF carries a picture
  of the signature, not a digital signature. It can be chosen only once an image is uploaded.
- **Signed in daily batches on the PC, with the director's DSC**: the fallback, as above.
- **Signed by a signing service**: listed but off, as none is set up (docs/DECISIONS.md SA-108).
- **Not signed (local testing only)**: offered only on local and CI databases.

Each document keeps the mode it was issued with: after a change, To sign still lists, and takes,
the documents issued for PC batches before it.

**The signature image** (Admin): Platform settings → **Invoices** → Signature image → **Upload
image**, or **Replace image** once there is one.

- A PNG of the director's handwritten signature: dark ink on white paper (or a transparent
  background), scanned or photographed flat and cropped close, at most 300 KB, 200 to 3,000 pixels
  wide and 50 to 1,500 high (a signature scanned at 300 dpi and cropped is about 600 x 200). Save
  it as PNG from the scanning app or an image editor; renaming a JPEG to `.png` is refused.
- Work on the file in a folder directly under the user folder, never in Desktop, Documents or any
  OneDrive folder, which sync to the cloud, and delete it from the PC once uploaded: the database
  keeps it (never git or a storage bucket), and a new scan can replace it.
- After the upload, check the preview: the signature whole, the right way up, nothing else in it.
  A refusal says why in words: not a PNG, damaged, too small, too big, over 300 KB, or one the PDF
  can't draw (save it again as a plain PNG).
- Each upload is a new version, audited as "Signature image uploaded" (its SHA-256, size and
  dimensions, never the image). Documents issued after it are drawn with it; those issued before
  keep theirs, even when drawn again. No version a document uses is ever deleted.

### Bank details

Each tax invoice prints the company's bank account under its total in words, so a restaurant can
pay the next one by bank transfer (then **Record payment** on its Billing tab). An Admin sets it in
Platform settings → **Invoices** → Bank details: account name, bank, branch (optional), account
number and IFSC, then **Save invoice settings**.

- Only invoices issued after the save print it; one issued before keeps what it had, and an invoice
  issued while the fields are empty prints no account. Credit notes never print one.
- Check every digit against the cheque book or the bank's site before saving, and on the next
  invoice's PDF. The audit log (`/super/audit`) shows each change with the account before and
  after: one nobody recognises is an incident (it would send restaurants' payments elsewhere).
- Staging gets made-up details only, such as account number `000123456789` and IFSC `SAMP0000001`.
- The details are typed there and nowhere else: not in the repo, a pull request or a chat.
- The logo and the watermark come with the PDF's layout, not from settings: a new logo or company
  name needs a code change (docs/DECISIONS.md SA-118).

### Refunds and credit notes

- **A Razorpay payment** (autopay or a payment link) is refunded in the Razorpay Dashboard only.
  Its `refund.processed` event records the refund and issues the credit note; a refund the webhook
  missed is on Razorpay check (below). A `refund.failed` changes nothing.
- **A payment recorded by hand:** its Billing tab → the invoice's **Manage** menu → **Record
  refund…**: the amount (at most what is left), how, the day and why. The dialog shows the credit
  note it will issue and asks once more, as it can't be undone.
- **Correct and reissue…**, for wrong billing details on an invoice: correct the billing details
  first; it then issues a credit note for the whole invoice and a new invoice to today's details,
  with a reason. Only for an invoice of this financial year with no credit note; for an older one,
  or one partly refunded, ask the CA.
- **Credit in error…**, for an invoice that shouldn't exist (a payment recorded by mistake): a
  credit note for what is left, with a reason.
- Numbers are never cancelled or reused: a wrong document is credited.
- **The 30 November rule:** credit notes against an invoice can be issued until 30 November after
  the end of its financial year (2027-11-30 for 2026-27, by India date). After it a refund is
  still recorded but its credit note is held for the CA (Pending and held), and Correct and
  reissue and Credit in error are refused: ask the CA how to adjust it.

### Email failures and Send again

A document's email goes once the copy the restaurant receives is stored (with the signature image,
as soon as its PDF is drawn; for PC batches, at the upload), to the restaurant's active owners and
its email in Settings, with the PDF attached and replies going to the support email (Platform
settings). It is tried again 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 20 hours after
its first try, then given up: Failed, "Not sent within 23 hours of its first try. Last error: …".
Home's "Invoice and credit note emails not delivered" and the GST register's **Only documents whose
email failed** list them:

- **Refused** (Resend refused it; three in a row pause the emails 30 minutes, as a wrong
  `EMAIL_FROM` or sending domain would): fix the cause, then **Send again**.
- **Failed** (Resend kept failing for 23 hours: down, rate-limited, or a wrong `RESEND_API_KEY`):
  fix the cause, then **Send again**.
- **No recipient** (no active owner and no valid email, as for a closed account after its
  removal): the owner corrects the restaurant's email in Settings, then **Send again**; or download
  the PDF (its number on the register, or the Billing tab's **Manage** → **Download the
  restaurant's copy**) and send it yourself.

The register offers Send again beside a failed email; the Billing tab's **Manage** → **Send email
again** also sends a sent email once more, when a restaurant or its accountant asks, and brings
forward one waiting for its next try. A bounce Resend reports shows in System health's email log
only: the register still says Sent.

### Pending and held

Money → **Pending and held** is read-only, in four tabs:

- **Invoices not issued** and **Credit notes waiting**: issuing failed or waits on something; the
  tax documents job tries again after 1 minute, 5 minutes, 30 minutes and 2 hours, then every 6
  hours. One that stays needs the developer: the row says why (`SERIES_FULL`, for one, is a series
  that ran out).
- **Credit notes held**: for the CA; the system never issues them. A refund of money from before
  GST invoices (invoiced by hand), of an invoice already credited in full, or past 30 November.
- **Refunds with no credit note**, and any row that says nothing will try it again: ask the
  developer.

### The Razorpay check

Each night the daily run's `razorpay check` step reads Razorpay Live, writing nothing there: the
payment links sent in the last 45 days, the refunds of the last 45 days, and the autopays that
charged more than MenuMesh recorded. What MenuMesh missed is on Money → **Razorpay check** and
Home's "Razorpay money not recorded", in four tabs:

- **Payments not recorded:** **Record from Razorpay**, which asks first, as the tax invoice it
  issues can't be taken back. The payment is recorded as its event would have been, and any
  refunds of it still to record are listed, each with its own button.
- **Refunds not recorded:** **Record from Razorpay**: the refund and its credit note.
- **Refunds matching no payment:** **Record its payment**, which links the refund and issues its
  credit note. Autopay's set-up charge of ₹10 or less, refunded at once, is never a payment:
  dismiss its refund (Home counts only those over ₹10 and a day old).
- **Autopay charges not recorded:** the autopay's charge count is ahead of the payments recorded:
  find the charge in the Razorpay Dashboard and record it by ID.

**Record by ID**, above the tabs, takes a `pay_…` or `rfnd_…` id. **Dismiss…** (a reason; it can't
be undone) closes a finding whose money was recorded some other way. The step fails, on Home's
scheduled jobs, when Razorpay or the database won't answer, and the 03:30 IST retry runs it again;
`[razorpay-check]` in the logs gives its counts. When Razorpay answers "Too many requests" (429),
the step first waits and asks again by itself, for a minute at most; `throttled` in that line counts
those answers.

**Each month**, for the month before: the Razorpay Dashboard's captured payments and processed
refunds (Live Mode) against Money → **Payments** and the GST register's invoices and credit notes.
Record any missing one by ID (`pay_…`, `rfnd_…`).

### Files for the CA

- **Each month**, once it is over: GST register → the month → **Export December 2026 for the CA**
  (`/super/money/register/export?month=2026-12`), `menumesh-gst-2026-12.zip`: `README.txt`,
  `register.csv`, `hsn_summary.csv` (GSTR-1 Table 12, B2B and B2C), `b2c_by_state.csv` (Table 7),
  `credit_notes.csv` (Table 9B) and `documents_issued.csv` (Table 13). The README explains the
  flags (`needs_review`, `paid_other_month`, `issued_late`, `odd_amount`). Add any `MMH` invoices
  to Table 13 by hand, as its line says.
- **Each financial year**, after 31 March, and whenever the CA asks: **Archive of financial year
  2026-27, with PDFs** (`/super/money/register/archive?fy=2026-27`): the same files for the year,
  every PDF (the signed copy, else `…-unsigned.pdf`) and `pdfs_missing.txt` when one is missing.
  At most 100 MiB of PDFs, about 1,500 signed documents: past it the download is refused and names
  the month's archives (**Archive of April 2026, with PDFs**, `&month=2026-04`, to March 2027),
  taken one by one. Keep the archives with MenuMesh's records; the database keeps every document
  too (docs/DECISIONS.md SA-103).

### The financial year

- **1 April:** nothing to do. Both series start again at 00001 for the new year by themselves
  (`MM/2027-28/00001`), by India time.
- **Before 31 March:** Correct and reissue works only within an invoice's own financial year, so
  correct wrong billing details on the year's invoices before it ends (Home lists those made out
  without billing details).
- **30 November** after a year: the last day for its credit notes (The 30 November rule, above).
- After the year: its archive for the CA.

### Invoiced by hand (the MMH series)

Money received before GST invoices began (Platform settings → **Invoices** says when) gets no `MM`
invoice. One made by hand has its own series, `MMH/2026-27/001`, kept outside the system with
MenuMesh's records. Record such money with its **Received on** day and **Invoiced by hand (MMH
series)** ticked: required before that day, optional on it, hidden after it. The CA adds the MMH
series to GSTR-1 Table 13, as `documents_issued.csv` reminds. A refund of such money gets no
credit note from the system: it is held for the CA.

### TDS

A restaurant may pay by bank transfer after deducting TDS. Record the payment at the gross amount,
what the invoice is for, with the TDS deducted written in the payment's notes: the invoice and its
GST are on the gross, and the CA matches the TDS (an open question for the CA,
docs/SUPER_ADMIN_PLAN.md 14a).

### A closed account's late money

Money can still arrive after an account closes (a payment link paid late, a bank transfer). A
payment recorded for it gets its tax invoice as any other, and the team (money.record) can still
add or correct a closed account's billing details on its Billing tab, which Record payment needs.
Refunds, credit notes, Correct and reissue and Credit in error work as before, also after the
removal of its personal data. Its emails go to the restaurant's email until that removal, then to
no one (No recipient): download the PDF and send it to the owner yourself.

### Number series

Each series holds 99,999 numbers a financial year. At 90,000 Home shows "MM/2026-27 numbers running
out" (System health shows how far each series has gone): ask the developer, as past 99,999 new
documents wait unissued (`SERIES_FULL`) until a series is added.

### Restores

A whole restore needs nothing: the VPS's base backup and WAL (Backups and restore (VPS)) are a
physical copy, and a whole dump loads its data before it makes its triggers. A data-only load runs
with the triggers off: `pg_restore --data-only --disable-triggers`, or
`set session_replication_role = replica` first, as the Supabase CLI's data dump does at its start.
With them on, its payments would issue invoices again or be refused, and a truncate reaching the
invoice tables is refused (docs/DECISIONS.md SA-103).

## Rotating secrets

The provider's side of each secret. The server's side is The shared server (VPS), Secrets (VPS),
Rotation: the env file (`env/web.env` for production, `env/web-staging.env` for staging) installed
again and its copy in `~/incoming` shredded, then `up -d` of the services that read it, which
recreates them (a `restart` keeps the old values), so nothing keeps running with the old value.

| Secret                        | Where                                         | What happens                                                                                                                                                       |
| ----------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SUPABASE_SECRET_KEY`         | staging: hosted staging's Supabase → API keys | Create a new secret key, set it in `web-staging.env`, `up -d web-staging`, then revoke the old one. Production's: Rotation.                                        |
| `CUSTOMER_COOKIE_SECRET`      | the env file                                  | Phones get new device ids: they can't cancel dishes ordered before; signup and Forgot password codes and Team invite links given out before are refused (VPS-163). |
| `RAZORPAY_KEY_SECRET`         | Razorpay dashboard, then the env file         | Regenerate, set, `up -d`. Checkout keeps working with the new pair.                                                                                                |
| `RAZORPAY_WEBHOOK_SECRET`     | Razorpay webhook settings and the env file    | Change both together (production's: Rotation); events in between fail and are retried by Razorpay.                                                                 |
| `CRON_SECRET`                 | `.env` (`CRON_SECRET`, `STAGING_CRON_SECRET`) | Rotation: the web container and its scheduler `up -d` together.                                                                                                    |
| `RESEND_API_KEY`, import keys | the provider, then the env file               | Create the new key, set, `up -d`, delete the old key.                                                                                                              |
| `RESEND_WEBHOOK_SECRET`       | Resend webhook settings and the env file      | Roll it in Resend, set, `up -d`; reports in between are refused and retried by Resend.                                                                             |
| `LEADS_WEBHOOK_SECRET`        | the env file, then each bridge's header       | A new one (Leads from ad lead forms, step 2), set, `up -d`, then each bridge's `Authorization`. Leads sent in between get 401: send them again from the bridge.    |
| `GOOGLE_LEADS_KEY`            | the env file, then each Google lead form      | The same, then each form's webhook key. A lead refused in between (401) never reaches the Ad form log: add it by hand from the leads Google Ads keeps.             |
| `META_LEADS_VERIFY_TOKEN`     | the env file, then the app's Webhooks         | A new one (Leads from ad lead forms, step 2), set, `up -d`, then in the app's Webhooks → **Verify and save**. Checked only then: leads keep coming.                |
| `META_LEADS_APP_SECRET`       | the Meta app's settings, then the env file    | **Reset** it (App settings → Basic), set, `up -d`; notifications in between fail (401) and Meta sends them again. Then check the Page token in the debugger.       |
| `META_LEADS_PAGE_TOKEN`       | Meta, then the env file                       | A new one (Setting up Meta's webhook, step 4), set, `up -d`. If it leaked, **Revoke tokens** on its system user first; leads in between: by hand (its step 11).    |
| `SENTRY_READ_TOKEN`           | Sentry, then both env files                   | Create the new token, set, `up -d`, revoke the old one.                                                                                                            |
| GitHub secrets                | GitHub repository secrets                     | Replace; the next run uses them. The VPS ones (the deploy key, the Access token, staging's password): Rotation.                                                    |

## Backups and restore

Production's backups and restores are the server's: The shared server (VPS), Backups and restore
(VPS), with the nightly backup, WAL shipping, the monthly restore test and point-in-time drill, and
disaster recovery.

Staging's database stays on its hosted Supabase project, whose free plan keeps no backups, and
nothing exports it since the hosted projects' **Backup** workflow went with the Vercel parts (The
shared server (VPS), The server rehearsal and the cut-over, part 6; docs/DECISIONS.md VPS-166).

## The shared server (VPS)

Both web apps and production's Supabase run on one shared server, a Hostinger KVM 4 in Mumbai, as
the compose project `menumesh` in `/srv/menumesh`, behind the server's one Caddy and Cloudflare
(docs/DECISIONS.md VPS-1, VPS-24, and VPS-31 to VPS-173 for the kit). The server team's host
scripts check and run everything: `app-apply` checks a file and installs it, `app-compose` runs
Compose for the project, `app-deploy` deploys one image, and `hostwatch` watches and alerts.
`deploy/vps/` holds every file MenuMesh brings, and its README says what goes where. The server
has been the live host since the cut-over (The server rehearsal and the cut-over, below), and the
CI jobs run while the two variables below are `true`, as both are since the staging night.
The server team's runbooks in their repository (`docs/runbooks/server.md`, `edge.md`, `backups.md`,
`launch.md`, `cloudflare.md`) have the steps that are theirs.

### Who does what, and the server's conf

- **The server's admin** signs in as `ops` (sudo, through the SSH tunnel) and does the server team's
  side: `/etc/apps/menumesh.conf` (below), the deploy user `deploy-menumesh` with its key and the
  Access service token `github-deploy-menumesh`, the edge (the redaction file, the Origin CA
  certificate, the check of the server team's latest confirmation, which covers the `tls_menumesh`
  snippet and the digest pin of Caddy that they install, authenticated origin pulls, the two
  `MENUMESH_STAGING_AUTH_*` lines of `edge.env`), the settings archive's timer, and `/srv/menumesh`
  with its `config/` folder, which the contract leaves to the admin. On this server the owner is
  also the admin.
- **The owner**, through the same `ops` account (`app-deploy` takes a deploy by hand only from `ops`
  or root), brings what is MenuMesh's: the backup key, the bucket, the alert bot and the monitors,
  the secrets and env files, the compose and site files through `app-apply`, the services,
  production's deploys and the restore tests; and, off the server, the Cloudflare zone with its
  origin pulls' CA and client certificate, and the GitHub settings.
- **CI** builds the images and deploys staging.

The admin writes `/etc/apps/menumesh.conf` (root, 0644) as below; the server team's
`apps/app.conf.example` explains each line. It is `deploy/vps/test/menumesh.conf`, the file
`pnpm vps:check` installs, without its header, and a unit test keeps the two the same.
`BACKUP_RECIPIENT` is the owner's age public key, the same as `BACKUP_AGE_RECIPIENT` in `.env`
(hostwatch alerts while they differ), and `app-deploy` refuses production while it is empty, since
each production deploy starts with an encrypted dump. The `edge.env` lines go in only once this file
exists.

```sh
PROJECT_DIR=/srv/menumesh
APP_COMPOSE_FILE=compose.yml
ENV_FILES=".env images.env"
CI_USER=deploy-menumesh
CI_ENVS="staging"
REPO=ghcr.io/nanu1605/menumesh
REGISTRY_USER=nanu1605
env_config() {
  case $1 in
    staging)
      SERVICE=web-staging VAR=STAGING_IMAGE TAG='staging-[0-9a-f]{40}'
      MIGRATE_SERVICE=migrate-staging MIGRATE_VAR=MIGRATE_STAGING_IMAGE ;;
    production)
      SERVICE=web VAR=WEB_IMAGE TAG='prod-v[0-9]+\.[0-9]+\.[0-9]+'
      MIGRATE_SERVICE=migrate MIGRATE_VAR=MIGRATE_IMAGE ;;
    backup) SERVICE=backup VAR=BACKUP_IMAGE TAG='backup-[0-9a-f]{40}' ;;
    *) return 1 ;;
  esac
}
EXTRA_TAG='migrate-[0-9a-f]{40}' EXTRA_MODE=migrate EXTRA_KEEP=3
HEALTH_TIMEOUT=120
LOG_LINE_BUDGET=45000
LOG_REDACT=1
PREDEPLOY_DB="db supabase_admin postgres"
BACKUP_RECIPIENT=           # age1..., sent when the key exists; same as BACKUP_AGE_RECIPIENT in .env
CONFIG_ARCHIVE_FILES=".env images.env env config deploys.log"
ZONE=menumesh.in
UPSTREAMS="menumesh-web:3000 menumesh-gw:8000 menumesh-web-staging:3000"
ENV_PREFIX=MENUMESH_
EDGE_NETWORKS="edge-menumesh edge-menumesh-staging"
```

### First install, in order

Files go to the server in `~/incoming` (`scp` through the tunnel), from this repository at the
commit being installed, after `pnpm vps:check` and `pnpm vps:edge` passed on it (Checking the kit
here); the edge's `snippets.caddy`, `compose.yml` and `CADDY_IMAGE` are the server team's alone,
which they install, and step 11 checks the server's against their latest confirmation and their
repository at the commit it names. Every file under `/srv/menumesh` is root's, and nothing on the
way up to `/` may be writable by anyone else, or `app-apply` refuses the compose file.

**The owner, before the server:**

1. **The backup key**, an age key pair, made on the owner's own machine (Git Bash on Windows, or a
   terminal on macOS or Linux). In Git Bash (the server team's form, with the folder given as
   Git Bash needs it):

   ```sh
   MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/k" postgres:17-alpine sh -c 'apk add -q age && age-keygen -o /k/menumesh-backup-key.txt'
   ```

   On macOS and Linux the line takes `-v "$PWD:/k"`, without `MSYS_NO_PATHCONV=1`. Git Bash turns
   `"$PWD:/k"` into `C:\…;K:\`, which Docker refuses, and Windows PowerShell can't parse it at
   all; `pwd -W` gives the folder as `C:/…`, and `MSYS_NO_PATHCONV=1` passes it whole.

   The public key (`age1…`) goes to the admin for `BACKUP_RECIPIENT` and into `.env`. The private
   key goes into the password manager and on paper, then off that machine: it never stays on the
   server, and without it no backup can be restored. The backup's **signing key** is a second pair,
   made in step 6; keep its public half beside this key, in the password manager and on paper, in a
   file of its own and never inside `menumesh-backup-key.txt`: age reads the file of its key as
   keys, comments and blank lines alone, so a restore given the list in it would refuse it. After
   each rotation the whole new list takes its place (Secrets (VPS), Rotation). It is not secret,
   but a recovery on a new server checks the night it takes against it, and trusts no other copy.

2. **The bucket:** an S3-compatible bucket, set up with an admin login that never goes on the
   server, and an API token for this bucket only. MenuMesh's is R2's, made with the Asia-Pacific
   location hint, as the server team's own buckets are (docs/DECISIONS.md VPS-156): R2 has no India
   region, only location hints, which are best effort, so the backups, each night encrypted to the
   owner's key, are kept outside India, and the site says so from the production night on (The
   server rehearsal and the cut-over, part 4, Before it). How it keeps a stolen token from deleting
   the nights is the owner's choice when the bucket is picked (docs/DECISIONS.md VPS-40):
   - **Retention just under the job's own ages** (29 days for `daily/`, 365 for `monthly/`, and 15
     days for `wal/`, which holds each night's WAL files) needs lock rules scoped to a prefix,
     which some providers have (R2's bucket locks, as the server team's own bucket uses), or a
     retention date on each object at upload, which the job does not set yet. The shipper never
     rewrites a WAL object (an identical one already there means no request at all), so a rule
     that refuses overwrites costs it nothing; and when a rule on `wal/` refuses what it writes,
     the WAL alert says so after 10 minutes. An S3 Object Lock default is one period for the whole bucket: 29 days would leave the
     monthly copies unlocked after a month, 365 would keep every night a year.
   - **Versioning** protects only if the server's token can't delete object versions or change the
     bucket's settings: on S3, a policy for its user that allows listing, reading, writing and
     deleting objects only (no `s3:DeleteObjectVersion`, and nothing that changes the bucket's
     versioning, lifecycle or policy). The old versions then need a lifecycle rule for each prefix
     that removes them after those ages.

   A restore reads a night from the one folder whose lock still holds it: `daily/` while the night
   is younger than 29 days, `monthly/` from then to 365 days (Backups and restore (VPS)). Only
   locks that refuse overwrites and deletes, prefix-scoped bucket locks such as R2's, keep a stolen
   token from replacing or deleting what a restore reads. A retention date on each object (S3
   Object Lock) keeps the old
   versions only, and a restore reads the current one: as with versioning alone, the token can put a new version over a recent night's part. A restore then
   refuses it, since each night's seal, signed by the backup's key, holds the size and sha256 of
   every part it lists (docs/DECISIONS.md VPS-43), but that night can't be restored until the
   part is put back. The admin login is also what removes what a token holder wrote (A stolen or leaked bucket token
   (VPS)).

3. **Alerts:** a Telegram bot and chat for the backup's failures, and heartbeat monitors: the backup
   (a ping a night, alerting after 26 hours), the daily and the digest calls (a ping a day each),
   the minute job (a ping a minute), and the same three for staging, and one for the WAL: the
   shipper pings it every 5 minutes while it is healthy, so give that monitor a period of 5
   minutes and a grace of 10 (`HEARTBEAT_WAL_URL`). Each is optional; an empty address pings
   nothing. The backup's ping carries the night's line, `backup <id>: …`, which the
   monitor keeps in its log (healthchecks.io shows a ping's body): with the server gone, it is the
   record of each whole night's id that a recovery names, and of the month's copy each names
   (Disaster recovery, step 2). Try each monitor's alert once before the first night, with its own
   test notification, so that a missed ping is known to reach the owner.
4. **Production's locale**, checked once, before the first install, with one read-only query in
   hosted production's SQL editor (that project is gone since The server rehearsal and the
   cut-over, part 6):

   ```sql
   select datname, datlocprovider, datcollate, datctype, datlocale from pg_database where datname = 'postgres';
   ```

   The server's database gets ICU `en-US` (`en_US.UTF-8`), as the local stack has. If production
   differs, `compose.yml` must set `POSTGRES_INITDB_ARGS` for `db` before its first start (VPS-34):
   changing it later takes a dump and a restore.

5. **Supabase's CA certificate** for staging's migrations: `deploy/vps/config/migrate/README.md`.
6. **The secrets** (Secrets, below): `pnpm vps:secrets --out <a folder outside the repository>`,
   fill each `# FILL IN` line, then `pnpm vps:secrets --check <that folder>`. Note the date it gives
   for the API keys. It also makes the backup's **signing pair** (Ed25519) and prints the public
   half once, as `BACKUP_SIGNING_PUBLIC_KEY=<key>`: keep that line beside the age key (step 1),
   alone in a plain text file of its own, never in the age key's file. A recovery on a new server
   checks its night with that file (`pnpm vps:verify-night … --keys <file>`, Disaster recovery,
   step 2), which refuses a file that holds the age key. The private half, `BACKUP_SIGNING_KEY`,
   goes into `.env` and the password manager like the other generated values, and is read by the
   `backup` service alone; it is never printed. At the first install `web-staging.env` took Vercel
   staging's own `STAFF_EMAIL_DOMAIN`, and each env file the secrets of its Razorpay and Resend
   webhooks as Vercel had them where they could be read. Staging's `CUSTOMER_COOKIE_SECRET` stayed
   the file's own, as Vercel never showed a value it marked sensitive again: what Vercel's signed or
   keyed ended at the staging night's switch (The server rehearsal and the cut-over, part 3, step
   3). Since then the values are in the password manager (Secrets (VPS)). Production's generated
   `CUSTOMER_COOKIE_SECRET` suits its fresh start.
7. **The deploy key** for CI, whose public half goes to the admin and private half to GitHub
   (`VPS_SSH_KEY`), made on the owner's own machine (Git Bash on Windows, or a terminal on macOS or
   Linux): `ssh-keygen -t ed25519 -f gha-menumesh-staging -N '' -C gha-menumesh-staging`. On
   Windows it runs in Git Bash, not PowerShell or cmd: Windows PowerShell 5.1 drops the empty `''`,
   so ssh-keygen stops at `Too many arguments.` and makes no key; cmd passes `''` on as two
   apostrophes, so the key is made with the passphrase `''`, and nothing fails until step 17's
   **VPS ping**. Git Bash's prompt shows `MINGW64` and ends in `$`, not `>`. Then, in Git Bash,
   `ssh-keygen -y -P '' -f gha-menumesh-staging` prints the public key, and a key with a passphrase
   is refused.
8. **The zone:** `menumesh.in` on Cloudflare, moved from GoDaddy with its settings (The server
   rehearsal and the cut-over, part 1), Full (strict), with zone-level authenticated origin pulls
   from MenuMesh's own CA (the server team's `edge.md` §3, Authenticated origin pulls, whose steps 1
   and 2 are the owner's here, as the zone's), never Cloudflare's shared certificate, which proves
   only that a request came through Cloudflare. On the owner's own machine (Git Bash on Windows, or
   a terminal on macOS or Linux), in a folder only the owner can read: the CA, for 10 years, and the
   client certificate it signs, for 825 days, both RSA 2048, the client's marked for client
   authentication, without which Caddy refuses it. The commands name `/usr/bin/openssl`: in Git
   Bash that is Git for Windows' MSYS build, which writes the LF line endings that the server's
   `app-apply` needs, as it refuses a file with CRLF
   (`… has CRLF line endings: convert it to LF first`). The `openssl` that Git Bash finds first is
   a native build, which writes CRLF. On macOS and Linux, `/usr/bin/openssl` is the system's own.
   `MSYS_NO_PATHCONV=1` stays on the `-subj` lines: it changes nothing for `/usr/bin/openssl`, and
   it keeps `-subj`'s `/CN=…` whole if a native build ever runs them, whose CRLF the loop below
   would then show. The lines that make the files go in as one paste, chained with `&&`:

   ```sh
   umask 077 && mkdir ~/aop && cd ~/aop &&
   printf 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' > ca.ext &&
   printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > client.ext &&
   MSYS_NO_PATHCONV=1 /usr/bin/openssl req -new -newkey rsa:2048 -nodes -subj '/CN=MenuMesh origin pulls CA' -keyout aop-ca-key.pem -out aop-ca.csr &&
   /usr/bin/openssl x509 -req -sha256 -days 3650 -in aop-ca.csr -signkey aop-ca-key.pem -extfile ca.ext -out aop-ca.pem &&
   MSYS_NO_PATHCONV=1 /usr/bin/openssl req -new -newkey rsa:2048 -nodes -subj '/CN=menumesh.in origin pulls' -keyout aop-client-key.pem -out aop-client.csr &&
   /usr/bin/openssl x509 -req -sha256 -days 825 -in aop-client.csr -CA aop-ca.pem -CAkey aop-ca-key.pem -CAcreateserial -extfile client.ext -out aop-client.pem
   ```

   They print dots, dashes and each certificate's subject line, never a key. A failed `mkdir` or a
   failed command stops the rest: if `mkdir` says the folder exists, nothing else ran. A failed
   command can still leave a new key behind: remove the folder and start again. Then the checks, in
   the same folder:

   ```sh
   /usr/bin/openssl verify -CAfile aop-ca.pem -purpose sslclient aop-client.pem
   /usr/bin/openssl x509 -noout -enddate -in aop-client.pem
   for f in *.pem; do echo "$f: $(tr -cd '\r' < "$f" | wc -c) CR"; done
   ```

   The first prints `aop-client.pem: OK` (a client certificate without client authentication fails
   it with `unsuitable certificate purpose`); the second, `notAfter=` and the client certificate's
   expiry, about 825 days ahead, which goes on the calendar; and the loop, `0 CR` for each of the
   four files: `tr` counts the carriage returns, as Git Bash's grep misreads them. Then Cloudflare →
   `menumesh.in` → SSL/TLS → Origin Server → Authenticated Origin Pulls → Zone-level →
   **Upload certificate**, with `aop-client.pem` and `aop-client-key.pem` pasted: the client
   certificate itself and its key, as a CA certificate is refused (`missing leaf certificate`). Once
   its status has gone from `pending_deployment` to `active`, zone-level pulls go on (in the API,
   `PUT /zones/<zone id>/origin_tls_client_auth/settings` with `{"enabled": true}`, which needs SSL
   and Certificates Write), never the global toggle, Cloudflare's shared certificate. They cover
   every proxied record of the zone (at the first install none was proxied yet, as Vercel's stayed
   DNS only until the nights of the cut-over). The four files go into the password manager; then
   `aop-ca-key.pem` and `aop-client-key.pem` go off the disk with the CSRs, the `.ext` files and
   `aop-ca.srl`, and the CA's key never goes to a server:

   ```sh
   shred -u aop-ca-key.pem aop-client-key.pem && rm aop-ca.csr aop-client.csr aop-ca.srl ca.ext client.ext && ls
   ```

   `ls` shows `aop-ca.pem` and `aop-client.pem` alone: they hold no secret, and stay in the folder
   until the admin has them (step 11). The admin gets only `aop-ca.pem` and `aop-client.pem`. A
   copy pasted back out of a password manager on Windows can come back with CRLF, so a copy that
   must come from there gets the same `0 CR` check first. Cloudflare also alerts 30 and 14 days
   before the client certificate expires, and never deletes an expired one itself. The next one is
   made the same way, with the same checks, from `aop-ca.pem` and the CA's key out of the password
   manager, without the lines that make the CA, and uploaded beside the old one; once it is
   `active`, the old one is deleted there (of two active ones, the one deployed last is used), and
   the admin puts the new `aop-client.pem` in the old one's place (step 11).

**The server's admin** (the server team's `server.md` §2 and `edge.md` §3 and §5):

9. `/etc/apps/menumesh.conf` as above, `BACKUP_RECIPIENT` filled in:
   `grep '^BACKUP_RECIPIENT=' /etc/apps/menumesh.conf` prints the owner's `age1…` key. Right after
   it, the redaction file, which needs only the conf:
   `sudo app-apply edge redact menumesh ~/incoming/log-redact.caddy`. From the conf on, hostwatch's
   daily run raises a critical
   `redact: LOG_REDACT=1 but no /srv/edge/config/log-redact.d/<app>.caddy for: menumesh` every day
   the file is missing. It goes in before step 11's `edge.env` lines: from those until Caddy is
   recreated, `app-apply` refuses it (step 11). Until the settings archive's timer is enabled
   (step 13), the same run also warns `timers: not enabled: app-config-archive@menumesh.timer`,
   which wants nothing then. Until the env files and the compose file are in (steps 14 and 15),
   it warns
   `images: could not list the images of menumesh's compose file, so no unused image was removed`
   too: that day's cleanup then removes the dangling images alone, and no unused tagged image of
   any app (521411e:docker/host/hostwatch:1218-1245, the dangling ones at 1239). That wants nothing
   either, and steps 14 and 15 end it.
10. The deploy user with `gha-menumesh-staging.pub`, and the Access service token
    `github-deploy-menumesh` for the tunnel. Step 17's **VPS ping** proves both. The deploy user is
    the server team's `install.sh` run again from `/root/kit` with `--harden` once the conf is in,
    and with `gha-menumesh-staging.pub` in the kit's `keys/`: their kit refresh
    (521411e:docs/runbooks/server.md:918-951, its lines at 944-947). It makes `deploy-menumesh`, the
    conf's `CI_USER`, and installs that key with its forced command, `app-deploy staging` alone
    (521411e:docker/host/install.sh:251-276, 380-389, 411-434). Each later refresh of their kit
    keeps that file in `keys/`. `install.sh` rewrites a deploy user's keys from the kit whenever the
    kit holds a key of that user, a `gha-<app>-<env>.pub` of its app, so a MenuMesh key left out is
    revoked once another `gha-menumesh-*.pub` is in `keys/`. With none, the installed keys stay as
    they are, and `install.sh` warns `the kit has no keys for deploy-menumesh: …`
    (521411e:docker/host/install.sh:411-434; 521411e:docs/runbooks/server.md:921-924).
11. The edge: the Origin CA certificate for `menumesh.in` and `*.menumesh.in` from a CSR made on the
    server, then the server team's `snippets.caddy` with `tls_menumesh` in it, and authenticated
    origin pulls on, **before any MenuMesh container runs**: the CSR and the order are `edge.md`
    §3's, and its origin test, a TLS connection to the server without the client certificate
    refused (its step 5, §6, step 4), follows the site file, as their §3 has it for another app's
    zone. The certificate goes in with `aop-ca.pem`, the owner's CA (step 8), which Caddy checks
    Cloudflare's client certificate against; then `aop-client.pem`, that client certificate without
    its key, goes beside it by hand, as `edge.md` §3 does for theirs, so that hostwatch's daily run
    warns before it expires too:

    ```sh
    sudo app-apply edge cert menumesh ~/csr/origin.pem ~/csr/origin-key.pem ~/incoming/aop-ca.pem && shred -u ~/csr/origin-key.pem && rm -r ~/csr
    sudo install -m 0644 -o root -g root ~/incoming/aop-client.pem /srv/edge/certs/menumesh/
    ```

    The CSR's key goes only once the install has worked, as in their §3, step 4: when `edge cert`
    refuses, the key stays in `~/csr` (and the second line fails while `/srv/edge/certs/menumesh/`
    doesn't exist), and both lines are run again once what it named is mended.

    Then the snippet: their own `snippets.caddy`, which holds `tls_menumesh` with `client_auth` on
    since their `66c8c61`, as MenuMesh's origin pulls are on before any of its containers runs.
    Where their `edge.md` §5, step 5, has the admin install it, the server team installs it
    themselves, right after their kit's refresh ((a), below), and then their digest pin of Caddy
    (their `edge.conf`'s `CADDY_IMAGE`, VPS-130), as their `edge.md` §5, **A new Caddy image**,
    has it: `CADDY_IMAGE` set in `/etc/apps/edge.conf`, their `docker/edge/compose.yml` of the same
    commit installed with `app-apply edge compose`, and Caddy recreated on that image. The admin
    never changes the edge's `compose.yml` or its `CADDY_IMAGE`: only the server team does. Their
    confirmation in their chat names the commit and gives hostwatch's sha256 ((a), below), the
    sha256 of the installed `Caddyfile`, `snippets.caddy` and `/srv/edge/compose.yml`, and the
    exact `CADDY_IMAGE` line. `app-apply edge config` puts in the whole file, their `tls_jainav`
    too, so the admin only checks that the server holds that commit's files: a copy older or newer
    than theirs could turn their origin pulls off, or make their hosts refuse Cloudflare.
    MenuMesh's kit never adds a snippet to the server's file: Caddy refuses a snippet declared
    twice, and the server's file is always their file at a commit they name, whose next
    `edge config` would drop a snippet added here.

    Their latest confirmation is checked in two halves, both after it. First, on the admin's
    machine, in Git Bash, not PowerShell (Windows PowerShell 5.1 re-encodes git's output, in a pipe
    as with `>`, so the sum never matches), in `<their checkout>`, a clone of their repository that
    holds the commit (`git -C <their checkout> fetch` first, if it doesn't: without it `git show`
    prints `fatal: …` and `sha256sum` the empty input's `e3b0c442…`). The four lines must print the
    confirmation's `Caddyfile`, `snippets.caddy`, `compose.yml` and hostwatch sums, and its
    `CADDY_IMAGE` line must be
    `CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0`,
    the kit's `CADDY` (VPS-130). If any of them fails, stop and ask in their chat: the
    confirmation, the commit or the clone is wrong, and nothing is checked on the server. A newer
    pin of theirs is the kit's to follow first: before that night, their files are copied again at
    the confirmation's commit and `CADDY` pinned to exactly the image its `CADDY_IMAGE` line names
    (Copying the server team's files again, steps 1 to 4). A confirmation without one of those
    values is asked about in their chat too:

    ```sh
    git -C <their checkout> show <commit>:docker/edge/config/Caddyfile | sha256sum     # on the admin's machine, in Git Bash
    git -C <their checkout> show <commit>:docker/edge/config/snippets.caddy | sha256sum
    git -C <their checkout> show <commit>:docker/edge/compose.yml | sha256sum
    git -C <their checkout> show <commit>:docker/host/hostwatch | sha256sum
    ```

    Then, on the server, on the recreate night (below) and before its `edge.env` lines, the live
    values: the sums of the three installed files of the edge (`/srv/edge` is root's alone, 0750,
    hence `sudo`); the sum `app-apply` recorded when it installed `compose.yml` and the
    `CADDY_IMAGE` line, those two in `/etc/apps`, which `ops` reads without `sudo`; and the
    installed hostwatch's sum, which `ops` reads without `sudo` too:

    ```sh
    sudo sha256sum /srv/edge/config/Caddyfile /srv/edge/config/snippets.caddy /srv/edge/compose.yml
    cat /etc/apps/edge.compose.sha256
    grep '^CADDY_IMAGE=' /etc/apps/edge.conf
    sha256sum /usr/local/sbin/hostwatch
    ```

    - `SAME`, what their night leaves: six lines, the confirmation's values in full, every
      character: its `Caddyfile` sum before the first line's path, its `snippets.caddy` sum before
      the second's, its `compose.yml` sum before the third's and the fourth's, its `CADDY_IMAGE`
      line as the fifth, and its hostwatch sum before the sixth's. Nothing is installed, and the
      step goes on.
    - `DIFFERENT`, anything else, a line missing or an error among them: stop, and ask in the
      server team's chat, giving the live values as the lines print them, the confirmation's values
      and its commit. Run none of this step's lines below until they answer, `edge.env`'s above
      all. Then the check again, both halves if their answer names another commit, and it must be
      `SAME`.

    The edge's `compose.yml`, its record and `CADDY_IMAGE`, the `Caddyfile` and hostwatch are
    theirs to mend. A copy of `snippets.caddy` is made only on their word in their chat to install
    it from a commit they name: in Git Bash, its `sha256sum` the sum they give, or stop; then sent,
    and on the server its `sha256sum` that sum again, or stop, as a failed `scp` leaves whatever
    `~/incoming` held; then installed, which checks every installed site again, and taken out of
    `~/incoming`; then the check again:

    ```sh
    git -C <their checkout> show <commit>:docker/edge/config/snippets.caddy > snippets.caddy     # on the admin's machine, in Git Bash
    sha256sum snippets.caddy     # the sum they give, or stop
    scp snippets.caddy ops@<the tunnel's SSH host>:incoming/
    sha256sum ~/incoming/snippets.caddy     # on the server, the sum they give, or stop
    sudo app-apply edge config ~/incoming/snippets.caddy && rm ~/incoming/snippets.caddy
    ```

    For `menumesh.in` that test proves nothing yet: until MenuMesh's site file is in, no site
    imports `tls_menumesh`, so its `client_auth` guards none of MenuMesh's hosts, whatever the test
    prints. The test that proves it runs right after the site file, on the staging night (The
    server rehearsal and the cut-over, part 3, step 1).

    `edge.env` comes last. From `app-apply edge env` until Caddy is recreated, `app-apply` refuses
    a site file and `edge cert`, `config`, `ranges`, `redact` and `reload`, the server team's own
    among them (`edge.env differs from what edge-caddy-1 was created with`). So
    the order is the certificate, then the snippet, then (the redaction file in since step 9)
    `edge.env`, then the recreate, the last two on the same night, with nothing of the edge between
    them, as the server team's `edge.md` §5, steps 6 and 7, has it. `app-apply edge env` puts the
    file it is given in place of the live one, so `edge.env` is one merged file, made as their
    step 6 makes it: a copy of the live file that only the admin can read, its last line given a
    line end if it has none, so that the first line added can't join the last value, then the two
    lines of `deploy/vps/edge/edge.env.example`, the owner's hash (below) between the single
    quotes, pasted into `cat >> ~/incoming/edge.env`, then Enter and Ctrl-D. `cat` expands nothing,
    which matters for a hash full of `$`:

    ```sh
    (umask 077; sudo cat /srv/edge/edge.env > ~/incoming/edge.env)
    [ -z "$(tail -c1 ~/incoming/edge.env)" ] || echo >> ~/incoming/edge.env
    cat >> ~/incoming/edge.env     # paste the two lines, press Enter, then Ctrl-D
    ```

    Then their check of the names and lengths, which prints no value:

    ```sh
    awk '/^[A-Za-z_][A-Za-z0-9_]*=/ {i = index($0, "="); k = substr($0, 1, i - 1); n[k]++; printf "%s(%d) ", k, length($0) - i} END {for (k in n) if (n[k] > 1) printf "TWICE:%s ", k; print ""}' ~/incoming/edge.env
    ```

    Every app's names show, the server team's `JAINAV_…` ones among them, none with `(0)`, no
    `TWICE:`, then `MENUMESH_STAGING_AUTH_USER(8)`, for the user `menumesh` of `edge.env.example`,
    and `MENUMESH_STAGING_AUTH_HASH(62)`: a 60-character bcrypt hash and its two quotes. Then the
    install, and the copy goes only if it worked:

    ```sh
    sudo app-apply edge env ~/incoming/edge.env && shred -u ~/incoming/edge.env
    ```

    If it refuses, the copy is fixed and the command run again. When the admin stops, either way,
    the copy goes with `shred -u ~/incoming/edge.env`: it holds the server team's values too. The
    two lines also go into the password manager, as the edge has no settings archive. Then the
    recreate, and Caddy and the live tree checked:

    ```sh
    sudo app-compose edge up -d     # between 01:00 and 07:00 IST, on the night the owner picks
    sudo app-compose edge ps
    sudo app-apply edge validate
    ```

    `edge-caddy-1` is `Up` and turns `(healthy)` within about a minute, and `validate` prints
    `the live edge tree is valid`. If `up -d` fails or Caddy doesn't turn healthy, its output and
    Caddy's journal (`sudo journalctl CONTAINER_NAME=edge-caddy-1 -n 20 -o cat --no-pager`) say
    why; no site answers while Caddy is down. The way back puts back the `edge.env` this install
    replaced and recreates Caddy again: `app-apply` keeps the last five it replaced as
    `edge.env.<time>`, the time in UTC (`YYYYMMDDTHHMMSSZ`), in `/var/lib/app-apply/srv/edge/`
    (`sudo ls` lists them), the newest the one from before this install. It holds until MenuMesh's
    site file is in, whose `{$MENUMESH_…}` names need the two lines:

    ```sh
    sudo app-apply edge env /var/lib/app-apply/srv/edge/edge.env.<time>
    sudo app-compose edge up -d     # between 01:00 and 07:00 IST, the same night
    ```

    The recreate drops every connection on the shared edge, hence the window. The server team's
    digest pin of Caddy takes a recreate of its own, on their night: on a combined night theirs
    comes first, on the pinned image, with their `edge ps` and `validate`, before the `edge.env`
    lines, so that an image that misbehaves shows before any of MenuMesh's changes go in, and this
    one follows, two recreates that night. That night comes only after:
    - (a) the server team's two PRs, their scripts and their onboarding, are merged, and their kit
      is refreshed on the server with their fix of hostwatch's alerts in it, merged as `ccb9388`
      (nanu1605/jainav-infotech#87), which the server team confirms in their chat, as for step 16
      (their kit records no commit on the server): until then the alerts that hostwatch's 5-minute
      and daily runs raise reach no one on Telegram, and the staging night's leak test and `backup`
      turning unhealthy (Logs and alerts (VPS), WAL alerts) rely on them. The refresh and their word
      come before that night's `edge.env` lines: on an earlier night, or as that night's first step,
      as the server team plans it for their re-apply night (VPS-146);
    - (b) `menumesh.in` is on Cloudflare (step 8), its Origin CA certificate made from a CSR
      generated on the server (above);
    - (c) the owner has the staging hash, `aop-ca.pem` and `aop-client.pem`, and the client pair is
      uploaded for `menumesh.in` (step 8);
    - (d) steps 9 to 11 are done up to the `edge.env` lines: the conf, the deploy user and its
      token, the redaction file, the certificate with `aop-ca.pem`, and the check of the server
      team's latest confirmation, made after their confirmation of (a), which covers their
      `Caddyfile`, their snippet, their digest pin and hostwatch, coming out `SAME`.
      The check's server lines are run on that night itself, before its `edge.env` lines (above):
      on a combined night that confirmation comes only then.

    Steps 12 to 21 need not wait for that night; the staging night does (The server rehearsal and
    the cut-over, part 3, Before it). Staging's password is the owner's to make at this step, as
    step 17 and the `edge.env` lines need it: it goes into the password manager (testers get it from
    the owner) and, as `menumesh:<password>`, into the GitHub secret `STAGING_SMOKE_BASIC_AUTH`
    at step 17. The hash comes from the owner, who makes it on their own
    machine with the edge's pinned Caddy image and bcrypt, the only kind `app-apply` takes, never on
    the server: there staging's password would stay in the shell's history and show in the process
    list. Without `--plaintext`, Caddy reads the password from the terminal without echoing it, and
    the admin gets only the hash:

    ```sh
    docker run --rm -it caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 caddy hash-password --algorithm bcrypt
    ```

12. `/srv/menumesh` and `config/`:

    ```sh
    sudo install -d -m 0750 -o root -g root /srv/menumesh /srv/menumesh/env
    sudo cp -R ~/incoming/config /srv/menumesh/config     # deploy/vps/config as it is
    sudo install -m 0644 ~/incoming/prod-ca-2021.crt /srv/menumesh/config/migrate/supabase-ca.crt
    sudo chown -R root:root /srv/menumesh/config
    sudo find /srv/menumesh/config -type d -exec chmod 0755 {} +
    sudo find /srv/menumesh/config -type f -exec chmod 0644 {} +
    ```

13. The settings archive's timer at 20:20 UTC, ten minutes before the backup:
    `sudo systemctl edit app-config-archive@menumesh.timer` with these lines (the empty
    `OnCalendar=` clears the default time), then, once `.env` is in place (step 14),
    `sudo systemctl enable --now app-config-archive@menumesh.timer`:

    ```ini
    [Timer]
    OnCalendar=
    OnCalendar=*-*-* 20:20:00 UTC
    ```

    `systemctl list-timers 'app-config-archive@*'` then shows its next run at 20:20 UTC. Until the
    first deploy (step 18) writes `deploys.log`, a run archives the rest without it and alerts
    `app-config-archive menumesh: archived without deploys.log, which do not exist`, which wants
    nothing then. The order is step 9's `BACKUP_RECIPIENT` (its `grep` prints the key), then this
    drop-in, then the enable: before the key, every run fails and alerts; without the drop-in, the
    timer runs at 20:50 UTC, after the 20:30 backup. So the
    `systemctl enable --now app-config-archive@menumesh.timer` that the server team's `install.sh`
    prints among its timers waits for this step too.

**The owner, on the server:**

14. The env files, then `images.env` as it is, five `:none` lines that only `app-deploy` changes
    from then on:

    ```sh
    sudo install -m 0600 -o root -g root ~/incoming/.env /srv/menumesh/.env
    sudo install -m 0600 -o root -g root ~/incoming/web.env /srv/menumesh/env/web.env
    sudo install -m 0600 -o root -g root ~/incoming/web-staging.env /srv/menumesh/env/web-staging.env
    sudo install -m 0644 -o root -g root ~/incoming/images.env.example /srv/menumesh/images.env
    ```

    Then the three copies `scp` left in `~/incoming`, which hold every secret of the install, go
    (`~/incoming` is `ops`' own, 0700, as the server team's `install.sh` makes it, so no other user
    could read them meanwhile):

    ```sh
    shred -u ~/incoming/.env ~/incoming/web.env ~/incoming/web-staging.env
    ```

15. `sudo app-apply menumesh compose ~/incoming/compose.yml`. It checks the file and every file it
    mounts, checks that the two edge networks exist and are internal (they do: the server's Caddy
    has joined them since 2026-11-16; it would create a missing one), creates
    `/srv/menumesh/backup-out`, and pins the file's sha256: `app-deploy` refuses to deploy while the
    installed file differs from it. Before it, the server team's check of the two networks (their
    `edge.md` §5, step 2), whose two lines each show `internal=true` and `edge-caddy-1`; where one
    doesn't, their chat hears of it before the install:

    ```sh
    sudo docker network inspect -f '{{.Name}} internal={{.Internal}}:{{range .Containers}} {{.Name}}{{end}}' edge-menumesh edge-menumesh-staging
    ```

16. Not before the server team confirms in their chat that authenticated origin pulls are on and
    tested for every zone of the server, `jainavinfotech.in` included (their gate before an app's
    first container; on 2026-11-21 `tls_jainav`'s `client_auth` was still commented out, and their
    word came on 2026-11-25, with their `0c23a8f`: VPS-150): until
    then this step, and every step after it, waits. Then, on the server and before `db`'s first
    container, the proof their `edge.md` §5, step 8, gives: a TLS connection without a client
    certificate to each of Jainav's four hosts must fail in the handshake. The loop prints each
    host's exit status and curl's message:

    ```sh
    for h in jainavinfotech.in www.jainavinfotech.in staging.jainavinfotech.in analytics.jainavinfotech.in; do e=$(curl -sSk -o /dev/null --max-time 5 --resolve "$h:443:127.0.0.1" "https://$h/" 2>&1); echo "$h exit $? ${e##*::}"; done
    ```

    Every line must show an exit status other than 0 and `alert certificate required` (with
    Ubuntu 24.04's curl, `exit 56 tlsv13 alert certificate required, errno 0`): Caddy answered and
    asked for the client certificate, which only Cloudflare holds (their §6, step 4). A line with
    `exit 55` and `Connection reset by peer`, `Broken pipe` or
    `getpeername() failed with errno 107` is the same refusal, met while curl was still sending:
    run the loop again. If one ends in `exit 0`, stop: the server team's round of
    origin pulls comes first, and this step waits for it. An `exit 7` (refused) or `exit 28` (no
    answer) means Caddy isn't answering at all, which proves nothing. That, or any other line, stops
    the step too: the server team's chat hears of it, with the lines as the loop prints them, and
    the step waits for their answer. Then the database, then the Supabase services:
    `sudo app-compose menumesh up -d db`, and once it is healthy
    (`sudo app-compose menumesh ps --format '{{.Service}} {{.Status}}'` shows `db Up … (healthy)`),
    `sudo app-compose menumesh up -d auth rest realtime storage api-gw`, each `(healthy)` in the same
    list within a minute. Auth and Storage make their own schemas at their first start, and the
    first migration needs them (VPS-39).

17. **GitHub** (Secrets (VPS), below): the variables, `VPS_IMAGES` set to `true`, and the secrets;
    then Actions → **VPS ping**. While `VPS_IMAGES` is off, the backup image's and the release's
    workflows skip their job and push nothing; once it is on, each merge to `main` also builds the
    staging and migrate images (a few billed minutes), so it may go off again between the
    rehearsal's builds. `PRODUCTION_SUPABASE_URL` (`https://api.menumesh.in`) and
    `PRODUCTION_SUPABASE_PUBLISHABLE_KEY` (the server's own) are set before the first **VPS
    release**, which builds them in. `VPS_DEPLOY_STAGING` waited for the staging night (The server
    rehearsal and the cut-over, part 3), as it moved staging's deploys off Vercel; since then both
    variables stay `true`.
18. The backup image: Actions → **VPS backup image** → Run workflow on `main`, only when no run
    started by itself: while `VPS_IMAGES` is `true`, a merge to `main` that changes
    `deploy/vps/backup/` starts one (.github/workflows/vps-backup-image.yml:9-13, 26), and a second
    run builds the same image again, for billed minutes. The reference to deploy is on the run's
    Summary, under **Backup image**: the one line in its box, `backup-<sha>@sha256:<digest>`. The
    Summary's own line to install it, `sudo app-deploy menumesh backup <reference>`, gives no token:
    run with the reference, it fails at the pull of an image not yet on the server and writes a
    `FAILED` line in `deploys.log` (521411e:docker/host/app-deploy:89-94, 218-226, 256-263). The
    line to run is this one, with a new GitHub token: a classic token (Settings → Developer
    settings → Personal access tokens → Tokens (classic)) with `read:packages` alone and a short
    expiry, 7 days at most, deleted on GitHub once the deploy is done, and after a failed one too.
    The three lines go one at a time, each once the one before has ended:

    ```sh
    sudo -v
    read -rsp 'Paste the token, then Enter: ' PAT && echo && printf '%s\n' "$PAT" | sudo app-deploy menumesh backup backup-<sha>@sha256:<digest>
    unset PAT
    ```

    `sudo -v` asks for the password first, so that no sudo prompt meets the token, as the server
    team's own deploys by hand begin (521411e:docs/runbooks/server.md:852-861). The second line
    shows `Paste the token, then Enter: ` and waits: the token is pasted there and only there,
    then Enter, and nothing of it shows. Without the prompt, a line break copied with the line or
    an Enter too many looks just like the wait: `app-deploy` then runs with an empty token, and the
    token pasted after it lands at bash's own prompt. `unset PAT` runs however the deploy ended. A
    deploy that went through prints `deploying … to backup (menumesh backup)`,
    `switching backup to …` and `backup is running backup-<sha>`, and its checks follow (Deploys on
    the VPS, After a backup image deploy). A refused login prints
    `app-deploy: ghcr.io refused the token` before any `deploying` line, with Docker's
    `Get "https://ghcr.io/v2/": denied: denied` in the deploy's journal and a `FAILED` line in
    `deploys.log` (521411e:docker/host/app-deploy:219-222): nothing was pulled or switched, and
    `backup` runs as before. Then `unset PAT`, that token deleted, and the three lines again with a
    new one. On 2026-11-29 the first two tries were refused so, the cause never found, and the third
    went through.

    Then, before its first night (20:30 UTC), the backup's Telegram line (step 3), tried once from
    the server with the image's own `notify.sh`, through which a failed night's and the WAL's alerts
    go: it takes the bot's token and the chat from `.env` and prints neither. It prints nothing when
    the send worked, and `notify: the Telegram alert failed (…)`, with curl's exit or the HTTP
    status, when it did not; with either value empty it sends nothing and prints nothing, so the
    check is the line in the owner's chat:

    ```sh
    sudo app-compose menumesh exec -T backup /usr/local/bin/notify.sh alert '[menumesh] test alert from the server'
    ```

19. The first deploys, which run the migrations: production by a release (Deploys on the VPS), and
    staging by hand (CI deployed staging only from the staging night), as in Production, step 2,
    there, with `staging` in place of `production` and the two references that a **VPS build**
    run's summary printed. No smoke test reaches a deploy before DNS, so check each from inside its
    container (`web-staging` in place of `web` for staging): the line printed is `200` and
    `{"status":"ok","db":"ok","version":"<commit>",…}`.

    ```sh
    sudo app-compose menumesh exec -T web node -e "fetch('http://127.0.0.1:3000/api/health').then(async (res) => console.log(res.status, await res.text()))"
    ```

20. Production's scheduler: `sudo app-compose menumesh up -d --no-deps scheduler`, as it ran on
    2026-11-28, healthy at its first answered minute call. `--no-deps` starts it alone:
    `app-compose` hands `up` and its flags to Compose as they are
    (521411e:docker/host/app-compose:207-256), and without it Compose would also bring what
    `scheduler` depends on, `web` and through it the gateway, the Supabase services and `db`
    (compose.yml:444-445), up to date, recreating any whose settings changed since it was made
    (Compose's own behaviour, seen in a throwaway project on 2026-12-22: docs/DECISIONS.md VPS-171).
    It runs on a fresh database: no restaurant to remind, no digest until the first admin joins (it
    goes to joined admins only: The server rehearsal and the cut-over, part 4), and the rest cleans
    up or counts what is there.
    `scheduler-staging` started only on the staging night, once Vercel staging's cron jobs were
    disabled (part 3, step 5): until then those ran staging's `daily` and `digest` on the same
    hosted database at the same minutes, and `web-staging` kept the image deployed here by hand
    while each merge moved Vercel staging and that database on. It had no container until then:
    `up -d` creates only the services it names and what they depend on, nothing depends on
    `scheduler-staging`, and `app-deploy` swaps one service with `--no-deps`. Never run `up -d`
    without service names.
21. A first restore test and point-in-time drill, before the first restaurant (Backups and restore
    (VPS)), once the first night after production's first deploy (step 19) has run, the first
    night that holds the app's schema, and the WAL has been shipping for an hour.
22. At the staging night (The server rehearsal and the cut-over, part 3):
    `sudo app-apply menumesh site ~/incoming/menumesh.caddy && rm ~/incoming/menumesh.caddy` (the
    redaction file is in since
    step 9), then the origin test of authenticated origin pulls for its four hosts (part 3, step 1);
    then the admin's leak test (the server team's `edge.md` §6 with MenuMesh's own pieces, through a
    temporary `leaktest.menumesh.in` record, with a made-up 16-character `/t/` token, which the log
    must show as `/t/_`), before any app record moves; then DNS, staging's that night and
    production's on a night of its own (part 4).

### Secrets (VPS)

`pnpm vps:secrets --out <folder>` writes the server's three secret files from the templates in
`deploy/vps/env/`: every value the stack makes for itself is generated, and the owner's own values
stay empty under `# FILL IN` lines, which Compose refuses to start with.
`pnpm vps:secrets --check <folder>` checks the files by name and prints no value. Copy them to the
server (First install, step 14), keep the values in the password manager, and delete the folder. The
generator never overwrites a file without `--force`, and a running stack keeps its old values: new
ones are for a new install or a planned rotation.

- `/srv/menumesh/.env` (0600): what `compose.yml` reads. Generated: `POSTGRES_PASSWORD`, the
  Supabase keys, `SECRET_KEY_BASE`, `REALTIME_DB_ENC_KEY`, `SITE_URL`, `SUPABASE_PUBLIC_URL`, both
  cron secrets and the backup's signing pair (`BACKUP_SIGNING_KEY`, `BACKUP_SIGNING_PUBLIC_KEY`).
  The owner's: the heartbeat addresses, the backup's key, bucket and token,
  `HEARTBEAT_BACKUP_URL`, `HEARTBEAT_WAL_URL` and Telegram, and hosted staging's pooler login (`STAGING_DB_*`).
- `/srv/menumesh/env/web.env` (0600): production's app settings. Generated: `STAFF_EMAIL_DOMAIN` and
  `CUSTOMER_COOKIE_SECRET`. The owner's: Razorpay's live keys, Resend, the menu readers, Turnstile
  and Sentry's read token.
- `/srv/menumesh/env/web-staging.env` (0600): hosted staging's `SUPABASE_SECRET_KEY`, its own
  `STAFF_EMAIL_DOMAIN` and `CUSTOMER_COOKIE_SECRET` (generated), Razorpay's test keys, and the
  optional rest.
- `/srv/menumesh/images.env` (0644): the five image references, `:none` at first, then
  `app-deploy`'s.
- The admin's: `BACKUP_RECIPIENT` in `/etc/apps/menumesh.conf` (the backup key's public half), and
  `MENUMESH_STAGING_AUTH_USER` and `MENUMESH_STAGING_AUTH_HASH` in `/srv/edge/edge.env` (the hash of
  staging's password, which the owner makes off the server: First install, step 11).

Never on the server: the backup key's private half, the bucket's admin login, staging's password
itself (in the password manager; testers get it from the owner) and the GitHub secrets. The
signing key's private half is on the server, in `.env`, since the nightly job signs with it, and
in the password manager, from which a recovery from an older settings archive takes the current
one (Disaster recovery, step 2): a reached server means a new pair, and the old public key out of
the list (Rotation).
`SUPABASE_PUBLISHABLE_KEY` is also the production image's built-in key, the GitHub variable below.

**GitHub** (Settings → Secrets and variables → Actions, at the repository level), for the VPS
workflows:

- Variables: `VPS_IMAGES` and `VPS_DEPLOY_STAGING`, the two switches (`true` turns each on: the
  first builds and pushes images, the second deploys staging too); the build values
  `STAGING_APP_URL` and `PRODUCTION_APP_URL` (the two addresses), `STAGING_SUPABASE_URL` and
  `STAGING_SUPABASE_PUBLISHABLE_KEY` (the hosted staging project's), `PRODUCTION_SUPABASE_URL`
  (`https://api.menumesh.in`) and `PRODUCTION_SUPABASE_PUBLISHABLE_KEY` (`SUPABASE_PUBLISHABLE_KEY`
  from the server's `.env`); and `SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `POSTHOG_KEY` and
  `POSTHOG_HOST`, the Sentry and PostHog projects' public values.
- Secrets: `SENTRY_AUTH_TOKEN` (there already); `VPS_SSH_HOST` (the tunnel's SSH host name),
  `VPS_SSH_USER` (`deploy-menumesh`), `VPS_SSH_KEY` (the private half of `gha-menumesh-staging`),
  `VPS_KNOWN_HOSTS` (the host name, a space and the server's `/etc/ssh/ssh_host_ed25519_key.pub`),
  `VPS_ACCESS_CLIENT_ID` and `VPS_ACCESS_CLIENT_SECRET` (the Access service token
  `github-deploy-menumesh`), and `STAGING_SMOKE_BASIC_AUTH` (`user:password` of staging's basic
  auth).
- Then Actions → **VPS ping** → Run workflow must print `pong menumesh staging` (one billed minute).

**Rotation.** After changing `.env` or an env file, `up -d` the services that read it, which
recreates them; a `restart` keeps the old values.

- `CRON_SECRET` or `STAGING_CRON_SECRET`: a new 32-byte base64url value in `.env`, then
  `sudo app-compose menumesh up -d web scheduler` (staging: `web-staging scheduler-staging`); the
  minute between the two may log one 401 line.
- A value in `env/web.env` or `env/web-staging.env`: the provider's step as in Rotating secrets, the
  edited file installed again and its copy in `~/incoming` shredded (First install, step 14), then
  `up -d web` (or `web-staging`). A new `CUSTOMER_COOKIE_SECRET` gives phones new device ids and
  ends the signup and Forgot password codes and Team invite links given out before
  (docs/DECISIONS.md VPS-163).
- Production's `RAZORPAY_WEBHOOK_SECRET`: a new value from the password manager's generator, as at
  registration (Razorpay live switch, step 5), typed into the Live webhook's settings in the
  Razorpay Dashboard and into `web.env` as above, then `up -d web`, in a deploy window (Deploys on
  the VPS, When to deploy). Events between the two answer 400, and Razorpay retries them for 24
  hours, so none is lost. The owner handles the value alone, never in a chat, a shared screen or
  any file but `web.env`, and deletes it from Windows' clipboard history (Win+V) once pasted
  (docs/DECISIONS.md VPS-164).
- Production's `SUPABASE_SECRET_KEY`: a new key from a fresh `pnpm vps:secrets --out <new folder>`
  (that value only) in `.env`, then `up -d api-gw web` together; the old key stops working at once.
- Hosted staging's pooler login (`STAGING_DB_*`): a new database password for hosted staging (its
  dashboard's database settings), then `STAGING_DB_PASSWORD` in `.env`; only `migrate-staging`
  reads it, at the next staging deploy.
- The bucket's token, Telegram and the heartbeat addresses: `.env`, then `up -d backup`, and
  `scheduler scheduler-staging` for the heartbeats. A bucket token someone else may hold, or a
  leaked `.env`: A stolen or leaked bucket token (VPS). A leaked `.env` leaked every value in it,
  so the backup's heartbeat addresses and the bot's token go new with the token, and so, each by
  its step here, do both cron secrets, the schedulers' heartbeat addresses, hosted staging's
  pooler login and, in the planned window below, the API keys and `POSTGRES_PASSWORD`.
- The backup key: a new pair, the admin's `BACKUP_RECIPIENT` and the owner's `BACKUP_AGE_RECIPIENT`
  changed the same day, then `up -d backup`. Keep the old private key while its backups (366 days)
  can be needed. A night's settings archive (20:20 UTC, to `BACKUP_RECIPIENT`), its parts (20:30
  UTC, to `BACKUP_AGE_RECIPIENT`) and the WAL already in the outbox at `up -d backup` can then be
  on either side of the switch, so a restore test, drill or recovery that reads backups from both
  sides needs both private keys in `identity.txt`, one after the other (age tries each): with one,
  it stops at the first file only the other opens.
- The signing key (after the server may have been reached, or yearly if the owner likes): a new pair
  from a fresh `pnpm vps:secrets --out <new folder>` (those two values only). In `BACKUP_SIGNING_KEY`
  put the new private key, and in `BACKUP_SIGNING_PUBLIC_KEY` the new public key **first**, then a
  space and each old public key whose nights or WAL may still be needed (366 days for the monthly
  copies, 15 for the WAL): a restore accepts any key listed, the backup signs with the first and
  checks it against the first. The new private key also goes into the password manager, in the old
  one's place: a recovery on a new server from a settings archive made before this rotation takes
  it from there (Disaster recovery, step 2). Check the pair with the one-off of Disaster recovery,
  step 4, then `up -d backup`; the nights and WAL files signed from now on carry the new key, and
  the old ones stay readable while its public key stays in the list. Drop an old key from the list
  when none of its nights is left. A key a thief may have held leaves the list at once, though the
  real nights it signed go with it: anything it signed could be the thief's, and a point-in-time
  recovery has no other guard. So does every other key of the list whose private half was on the
  server since the trouble could have begun, the first among them where the thief's was an older
  one, while one whose private half had left the server before the trouble could have begun stays,
  after the new key. Their public keys are then kept apart, in a file of their own marked stolen,
  for the one-run uses of A stolen or leaked bucket token (VPS), step 5. Each time, the whole new
  list, as `BACKUP_SIGNING_PUBLIC_KEY=<list>`, takes the place of the kept one, in its file of its
  own beside the age key: a recovery on a new server trusts that copy and no other.
  Then run the restore test and the point-in-time drill, since both read the list. Where root
  may have reached the server, they run on the rebuilt server only, as both put the backup key's
  private half on it (A stolen or leaked bucket token (VPS), step 5).
- Staging's password: a new hash, made off the server as in First install, step 11, which the admin
  puts in `edge.env` through that step's merged copy, its old `MENUMESH_STAGING_AUTH_HASH` line
  taken out of the copy before the newline guard, as a second line of that name is refused
  (`sed -i '/^MENUMESH_STAGING_AUTH_HASH=/d' ~/incoming/edge.env`), and the new line alone pasted;
  then that step's check of the names and lengths and its install and shred (`app-apply edge env`);
  then recreate Caddy between 01:00 and 07:00 IST, as it drops every connection on the shared
  edge, and check it as that step does. The new line takes the old one's place in the password
  manager; then the GitHub secret `STAGING_SMOKE_BASIC_AUTH`; and the testers.
- The deploy key or the Access token: a new key pair (the admin swaps the public half) or token,
  then the GitHub secrets.

The rest are set once at install, and changing any of them is a planned window that has not been
rehearsed yet: rehearse it with `pnpm vps:rehearse` first.

- **The API keys expire** five years after `pnpm vps:secrets` made them (the date is in `.env`'s
  header). Take a whole new set of keys from a fresh `pnpm vps:secrets --out <new folder>`:
  `JWT_SECRET`, `JWT_KEYS`, `JWT_JWKS`, `ANON_KEY`, `SERVICE_ROLE_KEY`, `ANON_KEY_ASYMMETRIC`,
  `SERVICE_ROLE_KEY_ASYMMETRIC`, `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY` go together,
  and every other value stays. Set the GitHub variable `PRODUCTION_SUPABASE_PUBLISHABLE_KEY` and run
  a release, then in one window put the new `.env` in place,
  `up -d auth rest realtime storage api-gw` and deploy the release. Tokens signed with the old key
  stop working, so expect sessions to need a new sign-in.
- **`POSTGRES_PASSWORD`** is set only when the database volume is made: changing it takes
  `ALTER ROLE … PASSWORD` for `supabase_admin`, `postgres`, `authenticator`, `supabase_auth_admin`,
  `supabase_storage_admin`, `supabase_functions_admin` and `pgbouncer`, then `.env`, then `up -d` of
  every service. `SECRET_KEY_BASE` and `REALTIME_DB_ENC_KEY` belong to Realtime's stored tenant:
  leave them.

### The server rehearsal and the cut-over

The cut-over in six parts, in order (docs/DECISIONS.md VPS-109 to VPS-129, VPS-135 to VPS-137,
VPS-139, VPS-142, VPS-143, VPS-147, VPS-148, VPS-152 to VPS-154, VPS-156, VPS-158, VPS-163 and
VPS-166), kept as the record: staging's night was 1 December 2026 and production's 2 December (03:39
to 04:25 IST). Production started fresh on the server: nothing was copied from hosted production,
the first platform admin came from a one-time link made on the server, and the settings edited by
hand in `/super` were typed again (VPS-110). Staging moved on a night of its own before
production's. For the 14 days after production's night, Vercel and the paused hosted project were to
stay the way back (part 5, closed a day early, on Tue 15 Dec 2026); then the Vercel parts went, in a
stop of their own (part 6). The contract's order holds: rehearse with the limits and no site file,
then install the site file, then change DNS last. Each step says what it must show and its way back.
The server team's steps stay in their runbooks, named where they come: `edge.md` §3 (the Origin CA
certificate from a CSR, authenticated origin pulls and their origin test), §5 (adding an app) and §6
(the leak test), `launch.md` and `cloudflare.md`.

#### 1. Before the server (any day, each step reversible)

1. **Hosted production, read-only.** In its SQL editor (Supabase → the production project → SQL
   Editor), the rows of each of the app's tables, and the logins, in one statement, as the editor
   shows only the last statement's result:

   ```sql
   select table_schema, table_name,
     (xpath('/row/n/text()', query_to_xml(
       format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint as rows
   from information_schema.tables
   where table_schema in ('public', 'private') and table_type = 'BASE TABLE'
   union all
   select 'auth', 'users', (select count(*) from auth.users)
   order by rows desc, 1, 2;
   ```

   The logins are the `auth` `users` row; every other row is a table of the app's.
   `restaurants` must have 0 rows. If any restaurant exists, stop: the fresh start no longer fits,
   and moving its data needs a plan of its own (VPS-110). Note whether `site_leads` has rows (they
   are exported on the production night) and run the locale query of First install, step 4. Way
   back: nothing changed.

2. **The zone, from GoDaddy to Cloudflare** (`menumesh.in`'s DNS is at GoDaddy today):
   - GoDaddy → the domain's DNS: export the zone file. If DNSSEC is on there, turn it off and wait a
     day before the nameservers change: a change while DNSSEC is on can make the domain
     unreachable. Cloudflare's own DNSSEC can go on once the zone is active.
   - Cloudflare → add the domain `menumesh.in` and import the zone file (DNS → Records → Import and
     Export). Compare every record with GoDaddy's, one by one, and add what the
     import missed: Vercel's apex, `www` and `staging`; Resend's sending records (its DKIM `TXT`,
     and the `MX` and SPF `TXT` of its sending subdomain); DMARC (`_dmarc`), if it exists; the `MX`
     records of GoDaddy's mail forwarding; Search Console's `TXT`; and any other.
   - Vercel's records stay **DNS only** (the grey cloud), so that Vercel serves them as today, with
     its own certificates; the mail and verification records are DNS only too. Write down each of
     Vercel's records, its name, type and value, in the password manager: they are the way back
     (part 5).
   - GoDaddy → the domain's nameservers: Cloudflare's two, as its Overview page names them.
     Cloudflare emails once the zone is active, within 24 hours.
   - Once it is active: `nslookup -type=ns menumesh.in 1.1.1.1` names Cloudflare's nameservers;
     `https://menumesh.in` and `https://staging.menumesh.in` load from Vercel as before; a mail to a
     forwarded address arrives; and Resend → Domains still shows `menumesh.in` verified.

   Way back: GoDaddy's own nameservers again, with the exported file's records put back there if
   its DNS page lost them.

3. **`menumesh.app` and `menumesh.co`** (docs/DECISIONS.md VPS-24, Other domains): each zone moves
   to Cloudflare as in step 2, then gets proxied `A` records for its apex and `www` to the
   placeholder `192.0.2.1` (never the server's address), one Single Redirect for every request to
   `concat("https://menumesh.in", http.request.uri.path)` with status 308 and the query string kept,
   and Always Use HTTPS. They need nothing from the server. Check:
   `curl -sI 'https://www.menumesh.co/pricing?a=1'` answers 308 with
   `location: https://menumesh.in/pricing?a=1`, and so do both apexes and `www.menumesh.app`. Way
   back: their nameservers as they were, where Vercel redirects them as today.
4. **The zone's settings for `menumesh.in`.** They act on proxied records only, so Vercel's DNS-only
   ones are untouched:
   - SSL/TLS: Full (strict). Edge Certificates: Always Use HTTPS on, Minimum TLS Version 1.2, and
     HSTS off here: the app sends its own (`max-age=63072000`).
   - Security: Bot Fight Mode off, since no rule can exempt the webhooks from it, and a WAF custom
     rule with the Skip action of the server team's `cloudflare.md` for
     `starts_with(http.request.uri.path, "/api/webhooks/")`, Razorpay's and Resend's calls. Before
     it in the order, since 22 December 2026, a rule with the Block action,
     `storage: only downloads and signed uploads` (docs/DECISIONS.md VPS-171): from outside, Storage
     takes reads and the browser's uploads to signed links, and nothing else. A screen that would
     send it anything more from the browser (a delete, a resumable upload) needs the rule changed
     first. Its expression, on one line in Cloudflare:

     ```text
     (starts_with(lower(http.host), "api.menumesh.in")
     and lower(url_decode(http.request.uri.path, "r")) contains "storage"
     and (not http.request.method in {"GET" "HEAD" "OPTIONS" "PUT"}
     or any(lower(http.request.headers["content-type"][*])[*] contains "json")
     or (http.request.method eq "PUT"
     and not starts_with(http.request.uri.path, "/storage/v1/object/upload/sign/"))
     or len(http.request.uri.query) gt 2048
     or any(len(http.request.headers["authorization"][*])[*] gt 4096)))
     ```

   - Nothing that rewrites pages: Email Address Obfuscation, Rocket Loader, Web Analytics'
     automatic setup and Zaraz off. Each puts a script into the page, which the
     Content-Security-Policy refuses.
   - Caching → Cache Rules: one rule, Eligible for cache, for the menu photos and logos, and no
     other: nothing may cache HTML or `RSC: 1` answers (VPS-7). Its expression:

     ```text
     http.host eq "api.menumesh.in" and starts_with(http.request.uri.path, "/storage/v1/object/public/")
     ```

   - Authenticated origin pulls come zone-level, with MenuMesh's own client certificate, which the
     owner makes and uploads (First install, step 8), and its CA, which the admin installs on the
     server (step 11).

   Way back: each setting as it was.

#### 2. The server rehearsal (nothing public)

No record points at the server and the site file waits for the staging night, so nothing here is
public, and Vercel and hosted Supabase serve as before. Way back, for the whole part: none needed.

1. First install, steps 1 to 21, in order, each with its check. Step 16 waits for the server team's
   word in their chat that authenticated origin pulls are on for every zone of the server (it came
   on 2026-11-25: VPS-150), and step 11's `edge.env` and recreate may come after step 21, on their
   own night before the staging night. Production's first deploy (step 19) is a **VPS release** of
   a commit whose **VPS build** ran on `main`, so that it reuses that run's migrate image; a version
   used here is never used again.
2. On the server, each with what it must show:
   - `sudo hostwatch check`: its last line is `hostwatch check: clean`. A lone
     `WARN  throttled: steal N% right now; the flag is set after 2 runs above 10%`, the last line
     then `hostwatch check: 1 problem(s)`, is the steal of the check's own 2 seconds, the flag not
     set: only hostwatch's runs every 5 minutes set it, after 2 above 10%, and a set flag shows as
     `CRIT  throttled: …` (521411e:docker/host/hostwatch:47, 521, 577-600, 1459-1466). It passes
     when the check, run again a minute later, ends `hostwatch check: clean`. Since the server team
     gave the flag a cause (docs/DECISIONS.md VPS-165), hostwatch's alert for a flag set with
     `cause=host` is a warning, and for one with `cause=credits` still critical.
   - `sudo app-compose menumesh ps --format '{{.Service}} {{.Status}}'`: every long-running service
     `Up … (healthy)` except `scheduler-staging`, which has no container until the staging night
     (First install, step 20).
   - A staging and a production deploy (Deploys on the VPS), each with its line in `deploys.log`,
     production's with its pre-deploy dump (`sudo ls -l /srv/menumesh/predeploy`); then a rollback
     by hand to the release before, and the newer one deployed again.
   - The night's backup (Last night's backup), then the first restore test and point-in-time drill
     (First install, step 21).
   - Production's scheduler's first minutes: healthy within about 2 minutes of its start, and a day
     later still healthy, with one line each for `daily` and `digest`,
     `cron-call daily: HTTP 200 in N s` and `cron-call digest: HTTP 200 in N s` (staging's come
     on the staging night, part 3, step 9):

     ```sh
     sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=scheduler --since -1d -o cat --no-pager
     ```

   - The stops of `scheduler` and `backup`, about a second each and never a kill (137): exit 143
     for `scheduler`, and 130 for `backup`, whose stop signal is its Postgres image's `SIGINT`,
     passed on to crond by `init` (compose.yml:509-510):

     ```sh
     time sudo app-compose menumesh stop scheduler
     sudo docker inspect --format '{{.State.ExitCode}}' menumesh-scheduler-1
     sudo app-compose menumesh start scheduler
     ```

     and the same three for `backup` (`menumesh-backup-1`).

   - A whole day's lines in the journal, well under the budget of 45,000, as hostwatch's daily
     report counts them too:

     ```sh
     sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh --since yesterday --until today -o cat | wc -l
     ```

   - Envoy's `cluster.rest.upstream_cx_destroy_remote` staying near 0, read from its admin page on
     `127.0.0.1:9901` inside `api-gw`, whose image has no curl; the answer holds the line
     `cluster.rest.upstream_cx_destroy_remote: <n>`:

     ```sh
     sudo app-compose menumesh exec -T api-gw bash -c 'exec 3<>/dev/tcp/127.0.0.1/9901 && printf "GET /stats?filter=upstream_cx_destroy_remote HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n" >&3 && cat <&3'
     ```

3. The stop of `web` with work in flight waits for the staging night (part 3, step 8), where the
   owner's test restaurant makes that work; production's fresh database has none.

#### 3. The staging night

Staging moves first, on a night of its own (VPS-116): any quiet night outside the blackouts (Deploys
on the VPS, When to deploy), with no merge to `main` while it runs other than step 6's. Before it:

- Caddy recreated since `edge.env` took MenuMesh's two lines (First install, step 11). This prints
  `2`, counting names only, never showing the hash; until it does, step 1's site file is refused:

  ```sh
  sudo docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' edge-caddy-1 | grep -c '^MENUMESH_STAGING_AUTH_'
  ```

- A day ahead, the TTL of Vercel's `staging` record set to 1 min (Cloudflare → DNS → the record), so
  that resolvers drop Vercel's answer within a minute of the change.
- `web-staging.env` against Vercel staging's settings. `STAFF_EMAIL_DOMAIN`, which isn't secret,
  must be Vercel staging's own, so that the staff logins staging's database holds keep working. The
  secrets are compared by their names alone, as Vercel never shows a value it marks sensitive again.
  The first line must print `STAFF_EMAIL_DOMAIN=staging.menumesh.in`; the second prints each
  secret's name and how many lines of the file give it a value, never the value:

  ```sh
  sudo grep '^STAFF_EMAIL_DOMAIN=' /srv/menumesh/env/web-staging.env
  for n in CUSTOMER_COOKIE_SECRET RAZORPAY_WEBHOOK_SECRET RESEND_WEBHOOK_SECRET; do printf '%s %s\n' "$n" "$(sudo grep -c "^$n=." /srv/menumesh/env/web-staging.env)"; done
  ```

  Each name Vercel staging has must count `1`: on 2026-11-30 the three counted `1`, `1` and `0`,
  and Vercel staging has no `RESEND_WEBHOOK_SECRET` either. A `0` for a name it has, or a `2`, is
  mended before the night: a `2` keeps one line, and a `0` takes a new value, as Vercel's can't be
  read (step 3 then gives Razorpay's webhook the server's); the file is installed again, then
  `up -d web-staging` (Rotation). No value can be compared, so the server's values stand
  (docs/DECISIONS.md VPS-163): from step 3's switch staging takes nothing Vercel's
  `CUSTOMER_COOKIE_SECRET` signed or keyed (step 3 says what that ends), and at step 3 Razorpay's
  test-mode webhook for staging takes the server's `RAZORPAY_WEBHOOK_SECRET`. Without a
  `RESEND_WEBHOOK_SECRET` the app answers Resend's webhook 503
  (`src/app/api/webhooks/resend/route.ts:21-22`), which step 7's probe accepts: nothing is due
  until a Resend webhook is set up.

- The address staging's image is built with, the GitHub variable `STAGING_SUPABASE_URL`
  (Settings → Secrets and variables → Actions → Variables), against Vercel staging's
  `NEXT_PUBLIC_SUPABASE_URL`: both public, compared by eye. The app names the session's cookie
  after the address's first label (`src/lib/supabase/cookie-name.ts:9-11`), so with the same
  address staff and admins stay signed in at step 3's switch, and with another first label they
  are signed out there, to sign in again (docs/DECISIONS.md VPS-163).
- **The same day**, with no merge to `main` between it and step 6's, `web-staging` on the commit
  Vercel staging serves, `main`'s newest: a by-hand deploy as in First install, step 19, of the
  staging and migrate references of the **VPS build** run of that commit (so `VPS_IMAGES` is on
  for that merge; with it off, none was built), checked from inside as there, its `version` that
  commit. Until then `web-staging` keeps the image last deployed there by hand (First install,
  step 19, or the rehearsal's deploys), which CI never replaces while `VPS_DEPLOY_STAGING` is off,
  though each merge moved Vercel staging on and migrated staging's database, and migrations stay
  compatible for one release only; step 3 sends testers to it, and step 6's deploy comes after.

Then, in order:

1. **The site file** (First install, step 22; the redaction file is in since step 9):
   `sudo app-apply menumesh site ~/incoming/menumesh.caddy && rm ~/incoming/menumesh.caddy`.
   Caddy serves the four hosts
   from now on, but no record sends it anything yet. Then, on the server, the origin test of
   authenticated origin pulls for this zone (the server team's `edge.md` §6, step 4), which only
   now tests these hosts (First install, step 11). Each host `menumesh.caddy` serves, every block
   of it importing `tls_menumesh`, must fail in the handshake. The loop prints each host's exit
   status and curl's message:

   ```sh
   for h in menumesh.in www.menumesh.in staging.menumesh.in api.menumesh.in; do e=$(curl -sSk -o /dev/null --max-time 5 --resolve "$h:443:127.0.0.1" "https://$h/" 2>&1); echo "$h exit $? ${e##*::}"; done
   ```

   Every line must show an exit status other than 0 and `alert certificate required` (with
   Ubuntu 24.04's curl, `exit 56 tlsv13 alert certificate required, errno 0`): Caddy answered and
   asked for the client certificate, which only Cloudflare holds. A line with `exit 55` and
   `Connection reset by peer`, `Broken pipe` or `getpeername() failed with errno 107` is the same
   refusal, met while curl was still sending: run the loop again.

   An exit 0 means the server's `tls_menumesh` has no `client_auth`, so its `snippets.caddy` is not
   the server team's of `66c8c61` or later: stop. The admin runs the server's lines of First
   install, step 11's check, and asks in the server team's chat as its `DIFFERENT` does, giving the
   live values as the lines print them, the confirmation's values and its commit. The night goes no
   further until they have answered, the check is `SAME` and every line shows
   `alert certificate required`. An `exit 7` (refused) or `exit 28` (no answer) means Caddy isn't
   answering at all, which proves nothing. That, or any other line, stops the night too: the admin
   asks in the server team's chat, giving the lines as the loop prints them, and the night goes no
   further until they have answered and every line shows the refusal. Way back: none needed, as no
   record sends the server anything yet.

2. **The leak test**, by the admin (the server team's `edge.md` §6), through a temporary `A` record
   `leaktest.menumesh.in` to the server's IPv4, proxied, which the owner adds, before any app record
   moves (VPS-115), with MenuMesh's pieces in place of theirs: an app has one site file, whose hosts
   stay in its `ZONE` and whose upstreams are its `UPSTREAMS`. The admin, who runs the server's
   steps, tells the server team's chat before the container starts. First, on the server, as their
   §6 begins, in this order: `menumesh-leaktest:80` goes into `UPSTREAMS` in
   `/etc/apps/menumesh.conf` for the test (`sudoedit /etc/apps/menumesh.conf`; the image listens on
   port 80); the throwaway container that answers with the request's headers runs on
   `edge-menumesh` as `menumesh-leaktest` (an upstream is `menumesh-<name>:<port>`), from an image
   pinned by its index digest and pulled first, so that a failed pull shows on its own, with no
   capability, no new privileges and a read-only root, and without the `kit.throwaway` label, which
   only `app-apply`'s own containers carry (`--rm` removes it once it is stopped):

   ```sh
   sudo docker pull traefik/whoami:v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44
   sudo docker run -d --rm --name menumesh-leaktest --network edge-menumesh --network-alias menumesh-leaktest --memory 64m --cpus 0.25 --cap-drop ALL --security-opt no-new-privileges --read-only traefik/whoami:v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44
   ```

   then a copy of the installed `menumesh.caddy` (with `sudo`: `/srv/edge` is root's alone), kept
   for step 5, and a second copy with one more block, which imports what the others import,
   installed in its place:

   ```sh
   sudo cat /srv/edge/config/sites/menumesh.caddy > ~/incoming/menumesh-live.caddy
   cp ~/incoming/menumesh-live.caddy ~/incoming/menumesh-leaktest.caddy
   cat >> ~/incoming/menumesh-leaktest.caddy <<'EOF'

   https://leaktest.menumesh.in {
       import site_common
       import tls_menumesh
       reverse_proxy menumesh-leaktest:80 {
           import upstream
       }
   }
   EOF
   sudo app-apply menumesh site ~/incoming/menumesh-leaktest.caddy
   ```

   While the container runs, hostwatch's 5-minute check reports
   `networks: edge network rules broken: menumesh-leaktest@edge-menumesh:wrong-project` on every
   run, as critical (a container started with `docker run` is no service of a compose project),
   which the chat expects, as for the server team's own test: Telegram gets it once, then again
   every 6 hours while it lasts. Nothing else should show: its `--network-alias`, listed in
   `UPSTREAMS`, keeps hostwatch from adding `not-an-upstream` (hostwatch reads the container's
   network aliases, not its name), and its `--memory` and `--cpus` keep it out of the limits alert.
   Their steps 1 to 4 must then show, with `zone=menumesh.in` set on the admin's machine for step
   1's two `curl`s:
   - forged headers replaced, in step 1's first request (`?leakcheck=1`, five forged headers and no
     `CF-Connecting-IP`): the echo server prints the headers it got, their names as Go writes
     them (`X-Real-Ip`, `Cf-Connecting-Ip`), and the four address headers, `X-Real-IP`,
     `X-Forwarded-For`, `CF-Connecting-IP` and `Sb-Forwarded-For`, each hold the admin's own
     address, `X-Forwarded-Host` is `leaktest.menumesh.in`, and `True-Client-IP`, `X-Client-IP` and
     `Forwarded` are absent. The server team's `upstream` snippet sets and removes them, and
     `menumesh.caddy` adds no header of its own, so these are what `menumesh-web`, `menumesh-gw`
     and `menumesh-web-staging` get;
   - a forged `CF-Connecting-IP` refused, in step 1's second request, which sends it alone and
     passes when it prints `error code: 1000`, then `403`: Cloudflare refuses a request that brings
     its own `CF-Connecting-IP` (a cause of its error 1000) before it reaches the server, as the
     server team saw on their zone on 2026-11-25. It has a request of its own because, in one
     request with the other forged headers, it would turn the whole reply into that `403`. If it
     prints the echo server's reply instead, it passes only when `Cf-Connecting-Ip` holds the
     admin's own address. Anything else fails. The first request's `X-Forwarded-For` stays one
     header under 100 characters, as Cloudflare gives error 1000 to a longer one, or to two;
   - the log line without an address, a header or a query (step 1's first request sends
     `?leakcheck=1`, so the line shows the path alone), and a made-up 16-character `/t/` token
     in it shown as `/t/_`;
   - nothing answering straight on the server's addresses: `curl -4` and `curl -6` (from an
     IPv6-capable host) time out, and again with a temporary hPanel accept rule for the admin's own
     address, removed after, as the host's `DOCKER-USER` rules are a layer of their own;
   - and a TLS connection without the client certificate refused: the loop of this night's step 1,
     with the leak test's host `leaktest.menumesh.in` added, every line as that step says
     (`alert certificate required`; an `exit 55` with a message that step names is the same refusal:
     run the loop again).

   Their step 5 here, in their order: first `menumesh.caddy` back as it was installed, from the
   kept copy (never removed: it is the zone's only site file), as the test block needs its
   `UPSTREAMS` entry, and `app-apply edge validate`, which hostwatch runs daily, refuses a site
   whose upstream isn't listed; then the container stopped (`--rm` removes it), so that hostwatch
   never sees it outside `UPSTREAMS`; then its `UPSTREAMS` entry taken out:

   ```sh
   sudo app-apply menumesh site ~/incoming/menumesh-live.caddy
   sudo docker stop menumesh-leaktest
   sudoedit /etc/apps/menumesh.conf     # menumesh-leaktest:80 out of UPSTREAMS
   ```

   The owner deletes the `leaktest` record. Then the two copies and the image go:

   ```sh
   rm ~/incoming/menumesh-live.caddy ~/incoming/menumesh-leaktest.caddy
   sudo docker image rm traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44
   ```

   hostwatch's next run is clean, and the one after it sends "resolved". Way back: step 5, as
   above, from wherever the test stopped.

3. **The `staging` record**: Vercel's record replaced by an `A` record to the server's IPv4,
   proxied. Right after, the owner sets the secret of Razorpay's test-mode webhook for staging (the
   Razorpay dashboard in Test Mode → Webhooks → the staging endpoint) to the server's
   `RAZORPAY_WEBHOOK_SECRET`, from the password manager, so that its signatures match the server
   from then on. From the switch staging takes nothing Vercel's `CUSTOMER_COOKIE_SECRET` signed or
   keyed: phones get new device ids, so they can't cancel dishes ordered before, and a signup or
   Forgot password code or a Team invite link given out before is refused, to be asked for or sent
   again. That secret signs no session: staff and admins stay signed in if staging's image has
   Vercel staging's Supabase address, and sign in again if not (Before it). Way back: Vercel's
   written-down value again, DNS only, and the webhook's new secret in Vercel staging's
   `RAZORPAY_WEBHOOK_SECRET`, then a deploy there (Rotating secrets).
4. **GitHub's variables**: `VPS_IMAGES` `true` (it may be already), `VPS_DEPLOY_STAGING` `true` and
   `DEPLOY_STAGING` `false`. From now on each merge to `main` builds staging and deploys it on the
   server, about 8 to 10 billed minutes, and never on Vercel. Way back: the three as they were.
5. **Vercel's staging project**: Schedules → Cron Jobs → **Disable Cron Jobs**.
   `CRON_SECRET` stays (part 6 takes it out). Then, with Vercel's calls stopped, `scheduler-staging`
   starts and runs staging's jobs alone: `sudo app-compose menumesh up -d scheduler-staging`, and
   within about 2 minutes `sudo app-compose menumesh ps --format '{{.Service}} {{.Status}}'` shows
   it `Up … (healthy)`. Way back: `sudo app-compose menumesh stop scheduler-staging` first, then
   **Enable Cron Jobs** there.
6. **The first deploy**: a merge to `main` runs CI, **VPS build** and **VPS deploy staging**, whose
   smoke job must pass. Way back: steps 3 to 5's.
7. **From this machine**, staging's pair (`user:password`) typed at the prompt, never on the command
   line, and `<commit>` the deploy's whole commit (40 hex characters, as `git rev-parse` prints it;
   the probe refuses a short one):

   ```sh
   read -rs SMOKE_BASIC_AUTH && export SMOKE_BASIC_AUTH
   pnpm vps:probe staging --version <commit>
   SMOKE_URL=https://staging.menumesh.in EXPECTED_VERSION=<commit> pnpm smoke
   ```

   The probe (docs/DECISIONS.md VPS-112) reads the pair from `SMOKE_BASIC_AUTH` alone and refuses
   to run without it, sends it over https to `staging.menumesh.in` only, and never prints it. It
   prints one line a check, `ok <check>`, `bad <check>: <why>` or `skip <check>: <why>`, then
   `vps:probe staging: 26 checks, 0 failed, 0 skipped`, and exits 0 only when no line is `bad`. Its
   checks: the record resolves only to Cloudflare's published addresses; https with a certificate
   Node trusts, and http redirected to it; 401 with `WWW-Authenticate: Basic` without the pair and
   200 with it; HSTS of a year or more; `/api/health` on `<commit>`; HTML and RSC answers never from
   Cloudflare's cache, and the RSC answer's `x-nextjs-deployment-id`; an unknown server action
   answered 409 with `x-nextjs-action-not-found: 1`; an Upgrade refused with 400; the seven open
   paths answering 200 without the pair, and the webhooks reaching the app without it (its refusal
   of a body without a valid signature or secret, so nothing is stored, and Meta's by `GET` too,
   refused without its verify token); and `x-robots-tag` noindex. A `bad`
   line says what came instead: a Cloudflare error with its meaning, such as
   `522 (Cloudflare's connection to the origin timed out)`, `(Cloudflare challenged the request)`
   for a security rule in the way, or, for the record, the addresses outside Cloudflare's ranges,
   which a resolver can hold for the TTL's minute after the change: run it again. The smoke tests
   all pass.

8. **A stop with work in flight**, on the owner's test restaurant on staging: a data export asked
   for, Hindi names being written (where staging has a menu reader's key) and an announcement's
   emails going out to that restaurant (where it has Resend), then at once:

   ```sh
   time sudo app-compose menumesh stop web-staging
   sudo docker inspect --format '{{.State.ExitCode}}' menumesh-web-staging-1
   sudo app-compose menumesh start web-staging
   ```

   Exit 143 within seconds; the export queued again or ready; the batch's names written again within
   5 minutes; no email sent twice, as Resend's log shows (docs/DECISIONS.md, Tests (VPS Stop A2)).

9. **A day later**: `scheduler-staging` healthy, its `daily` and `digest` lines `HTTP 200`, and
   staging's heartbeat monitors quiet. Then hostwatch's daily digest line
   `lines (24 h, against budget): … menumesh <n>/45000 …` goes to the server team's chat. The three
   budgets, the server team's 30,000, the edge's 10,000 (the host's lines included) and MenuMesh's
   45,000 (Caddy's lines for its hosts included), fill the journal's 48G for its 373 days exactly,
   with no margin, so they are set again from real counts: these, and production's after its first
   week (part 4, step 9), as staging's alone understate production.

Way back, for the whole night: `scheduler-staging` stopped
(`sudo app-compose menumesh stop scheduler-staging`); the `staging` record to Vercel's value, DNS
only, and the webhook's new secret in Vercel staging (step 3); the three variables as they were;
then Vercel's staging cron jobs on.

#### 4. The production night

From 03:35 to 06:30 IST on a quiet weekday (VPS-117): after the server's 02:00 night and the 03:00
daily runs, inside maintenance (01:00 to 07:00 IST), clear of the blackouts (02:55 to 03:30 and
08:40 to 08:50) and hours before breakfast service. Before it:

- **The release**: a **VPS release** of a commit of `main` that went through VPS staging (its
  `migrate-<sha>` is staging's: VPS-41), such as `v1.0.0`, deployed on the server (Deploys on the
  VPS, Production) and healthy by the check from inside (First install, step 19). Its commit is the
  one the checks below expect. The site's words (below) and any other change meant for the release
  merge to `main` before the staging night or after it, never during it (part 3), and the release
  is made after that night, from a commit VPS staging deployed.
- **The site's words on where the data is kept, and for how long**, in the release: the privacy
  page (`src/app/(site)/(en)/(legal)/privacy/page.tsx`) and the FAQ's "Where is my data kept?"
  answer, in English (`src/features/site/content.ts`) and Hindi (`src/features/site/content-hi.ts`),
  say that the encrypted backups are kept with Cloudflare (R2) in its Asia-Pacific region, which
  can be outside India, and the privacy page says how long the journal keeps a line (Logs and
  alerts (VPS)), as docs/DECISIONS.md VPS-24 asks. The owner approves the words (VPS-156).
- **The first admin's link**, made on the server with the tool within the 7 days before the night
  (The first platform admin (production)), kept in the password manager until it is opened.
- **The settings to type again**, noted from hosted production's `/super` while it still serves
  `menumesh.in` (step 4 lists them).
- **A day ahead**, the TTL of Vercel's apex and `www` records set to 1 min.
- `sudo hostwatch check` clean, and production's monitors on: of First install, step 3's heartbeat
  monitors, the five that production's services ping (the other three are staging's), the backup's
  and the WAL's (`backup`, from step 18) and `daily`, `digest` and `jobs` (`scheduler`, from
  step 20), each up in healthchecks.io and none paused, each one's alert tried with its test
  notification (step 3); and the uptime monitor on `https://menumesh.in/api/health` (One-time
  setup per environment, step 6) up: it watches the address, which step 1 moves to the server. A
  lone `WARN  throttled: steal N% right now; …` in the check is read as in part 2, step 2.

Then, in order:

1. **The records**, Cloudflare → DNS: first a new `A` record `api` to the server's IPv4, proxied
   (nothing uses it yet: Vercel's build calls hosted Supabase); then the apex and `www`, Vercel's
   records replaced by `A` records to the server's IPv4, proxied. From here `menumesh.in` is the
   server. Way back: part 5.
2. **From this machine**, with `<commit>` the release's whole commit (40 hex characters) and
   production's publishable key (`sb_publishable_…`, public: the GitHub variable
   `PRODUCTION_SUPABASE_PUBLISHABLE_KEY`), which lets the probe open Realtime's WebSocket through
   Cloudflare:

   ```sh
   PROBE_PUBLISHABLE_KEY=<production's publishable key> pnpm vps:probe production --origin <server IPv4> --version <commit>
   SMOKE_URL=https://menumesh.in EXPECTED_VERSION=<commit> pnpm smoke
   ```

   The probe ends with `vps:probe production: 31 checks, 0 failed, 1 skipped` and exits 0, and
   every smoke test passes. Its checks: `menumesh.in`, `www` and `api` resolve only to Cloudflare's
   published addresses, none to `--origin`, and each answers https with a certificate Node trusts
   and redirects http to it; on `menumesh.in` HSTS, `/api/health` on `<commit>`, HTML and RSC
   answers never from Cloudflare's cache, the RSC answer's `x-nextjs-deployment-id`, the unknown
   server action and the Upgrade, as on staging; `www` 308 to `https://menumesh.in`, the path and
   query kept; on `api`, 404 for `/`, `/pg/`, `/graphql/v1` and `/functions/v1/`, 401 for
   `/auth/v1/admin/users` and `/rest/v1/` without a key, and Realtime's WebSocket open;
   `menumesh.app`, `menumesh.co` and their `www` 308 to `https://menumesh.in`, the path and query
   kept; and the server's address taking no connection on 443 or 80 within 5 s, the leak test's
   step 3 from outside. A refusal there is `bad` too, as it shows the address answers; a connection
   on port 80 alone can be this machine's network: run it from another. The `skip` is the cache
   rule's, as no public object exists yet: after a restaurant's first photo, run it again with
   `--object <bucket>/<path>`, as in the object's URL after `/storage/v1/object/public/`
   (`menu-images/…`), whose second request must come from Cloudflare's cache. A resolver still
   holding Vercel's answer fails a DNS check for up to a minute, the TTL: run it again.

3. **The first platform admin**: open the link and choose the password, which signs in and goes on
   to enrol the authenticator (`/super/mfa`). Rename the authenticator app's old entry first (for
   example to `MenuMesh (hosted)`), so that the two don't mix during the 14 days.
4. **The settings typed again** in `/super`, as noted:
   - Platform settings: trial days, grace days, the setup fee, its launch discount and its last
     day, the support email and phone, the four restaurant-health values, and the database and
     storage limits (no Supabase plan sets them on the server: leave them empty, or set the size at
     which System health should warn).
   - Plans: each plan's name, monthly and yearly prices, table and staff login limits, order on the
     plans page, features and Active; and its Razorpay plan ids, monthly and yearly, only where
     hosted had them, typed in as they are and never made again with **Create … plan in Razorpay**,
     which would make a second plan in Razorpay's account.
   - Offers: each running offer's code, description, discount, plans, cycles, first charges, first
     and last day, most uses, and whether it is only for restaurants that haven't paid yet.
   - Team: each member hosted production had, invited again from Settings → Team with their role.
5. **Vercel's production project**: Schedules → Cron Jobs → **Disable Cron Jobs**. `CRON_SECRET`
   stays in its settings, so that the way back is one button (part 6 takes it out). Way back:
   **Enable Cron Jobs**.
6. **The leads**, if `site_leads` had rows (part 1, step 1): hosted production's dashboard → Table
   Editor → `site_leads`, then `lead_events`, each exported as CSV and kept offline. They are
   personal data: delete the files once they are no longer needed. Way back: nothing.
7. **Hosted production paused**: Supabase → the project → Settings → General → **Pause project**.
   It stays the way back for the 14 days. Way back: **Restore project** (part 5).
8. **`BACKUP_PRODUCTION`** `false` (GitHub → Settings → Secrets and variables → Actions →
   Variables), before 02:00 IST: the **Backup** workflow can't export a paused project, and its
   failed night emails the owner. Way back: `true`.
9. **That morning and the next night**: the 08:45 digest, from the server alone when Resend is set
   (`cron-call digest: HTTP 200 in N s` in `scheduler`'s lines); at 02:00 IST the server's night and
   its heartbeat (Last night's backup); the WAL's heartbeat quiet; `scheduler` healthy; hostwatch's
   daily report; a week later, its `lines` digest sent to the server team as on the staging night
   (part 3, step 9), from which the owner and the server team set `LOG_LINE_BUDGET` again; and the
   uptime monitor on `https://menumesh.in/api/health` up.

Everyone signs in again on the server: its keys and its session cookie (`sb-api-auth-token`,
VPS-20) are not hosted's.

#### 5. The way back (closed on Tue 15 Dec 2026)

For 14 days after the production night, Vercel and the paused hosted project stayed the way back
(VPS-120): the apex and `www` back to Vercel's written-down values, DNS only, Vercel's cron jobs
enabled again and the hosted project restored, losing what the server had taken since its first
real write, the point of no return. The owner closed it a day early, on Tue 15 Dec 2026: part 6
retired the Vercel parts, and the owner deletes both Vercel projects and the
paused hosted project. Production has no other host than the server: when it fails, fix forward
(Deploys on the VPS, Rolling back by hand), recover from its own backups (Backups and restore
(VPS)), or move to a new server (Backups and restore (VPS), Disaster recovery).

#### 6. After the 14 days: the Vercel parts retired

Done on Tue 15 Dec 2026, in a stop of its own, by the owner's choice a day before the server had
served production for the 14 days (docs/DECISIONS.md VPS-121, VPS-166):

- `deploy.yml` (with `scripts/vercel-wait.mts`, its test and `pnpm vercel:wait`), `release.yml`,
  `backup.yml`, the `staging` job of `ci.yml` and `vercel.json` deleted. Staging deploys only
  through **VPS build** and **VPS deploy staging**, and production releases go only through **VPS
  release** and `app-deploy` on the server (Deploys on the VPS).
- The four functions kept for Vercel's older deployments, `restaurant_export_finish`,
  `menu_hindi_names_claim`, `menu_set_hindi_names` and `announcement_emails_due`, dropped by the
  migration `20261214100000_drop_vercel_era_functions.sql`, its pgTAP tests changed with it
  (VPS-25): the server runs one deployment per environment, so no older build calls them.
- The Vercel-only parts of this runbook (Environments, Deploying, One-time setup per environment,
  Environment variables, Rolling back, the Vercel lines of Incidents, Rotating secrets, Backups
  and restore, the Vercel lines of Razorpay live switch, the hosted way of The first platform admin
  (production) and the Vercel lines of Launching the website), README's Deployment and SPEC's §4
  and §20, rewritten for the server.

The owner's cleanup, once the retirement is on `main` (from 15 Dec 2026; done 16 Dec 2026):

1. **GitHub** → Settings → Secrets and variables → Actions: the secrets nothing reads any more
   deleted, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `STAGING_VERCEL_PROJECT_ID`,
   `PRODUCTION_VERCEL_PROJECT_ID`, `STAGING_SUPABASE_ACCESS_TOKEN`,
   `PRODUCTION_SUPABASE_ACCESS_TOKEN`, `STAGING_SUPABASE_DB_PASSWORD`,
   `PRODUCTION_SUPABASE_DB_PASSWORD`, `STAGING_SUPABASE_PROJECT_REF`,
   `PRODUCTION_SUPABASE_PROJECT_REF`, `BACKUP_PASSPHRASE`, `MENU_IMPORT_API_KEY` and
   `MENU_IMPORT_FALLBACK_API_KEY`, and the variables `DEPLOY_STAGING`
   and `BACKUP_PRODUCTION`. The rest stay, as the VPS workflows read them: the secrets
   `SENTRY_AUTH_TOKEN`, `STAGING_SMOKE_BASIC_AUTH` and the `VPS_*` ones, and the variables
   `POSTHOG_HOST`, `POSTHOG_KEY`, `SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `STAGING_APP_URL`,
   `PRODUCTION_APP_URL`, `STAGING_SUPABASE_URL`, `PRODUCTION_SUPABASE_URL`,
   `STAGING_SUPABASE_PUBLISHABLE_KEY`, `PRODUCTION_SUPABASE_PUBLISHABLE_KEY`, `VPS_IMAGES` and
   `VPS_DEPLOY_STAGING`. Under Settings → Environments, the three that Vercel's GitHub app made
   (`Production`, `Production – menumesh` and `Production – menumesh-staging`) deleted too, and
   the old deployment records it left on the repository with them, through the API
   (`gh api -X DELETE repos/{owner}/{repo}/deployments/{id}`; each was already inactive).
2. **Vercel:** both projects, `menumesh` and `menumesh-staging`, deleted, their `CRON_SECRET` and
   every other value with them. Deleting them doesn't end the Pro team's plan, which the owner ends
   or keeps in the team's billing settings: the team moved to the free Hobby plan.
3. **Supabase:** the paused hosted production project deleted. Deleting it is permanent, and
   nothing on it is needed, as production started fresh on the server (VPS-110). The hosted
   staging project stays: it is staging's database, Storage and Auth for good, and is never
   deleted.
4. **Cloudflare** → DNS: the leftover `_vercel` TXT record, Vercel's domain verification, deleted.
   The menumesh.app zone had one too, deleted the same day.
5. **The password manager:** Vercel's record values, written down as the way back (part 1, step 2),
   deleted.

### Deploys on the VPS

- **Staging** follows `main` once `VPS_IMAGES` and `VPS_DEPLOY_STAGING` are `true`, from the staging
  night (The server rehearsal and the cut-over, part 3) on. A merge that passes CI builds
  `staging-<sha>` and `migrate-<sha>` (**VPS build**) and deploys them (**VPS deploy staging**):
  through the tunnel, `app-deploy` pulls them by digest, checks their labels, runs `migrate-staging`
  on hosted staging's database and swaps `web-staging`; then the smoke tests run against staging
  with its password. Inside the blackouts below the deploy job fails at once: run it again after.
  `app-deploy` also refuses staging while hostwatch's throttle flag gives a cause other than `host`
  (with `cause=host`, steal from the physical host's other tenants, staging goes ahead with a
  warning, and production deploys only warn of a flag: docs/DECISIONS.md VPS-165),
  and any deploy with under 5 GiB of disk free.
- **Production**, by the owner:
  1. Actions → **VPS release** → Run workflow: the version (`vX.Y.Z`, never one used before),
     optionally a commit of `main` whose CI passed, and `production` in the confirm box. Its summary
     prints the two references, `prod-vX.Y.Z@sha256:<digest>` and `migrate-<sha>@sha256:<digest>`,
     then a `sudo app-deploy menumesh production …` line that gives no token: run as it is, it fails
     at the pull of images not yet on the server and writes a `FAILED` line in `deploys.log`
     (521411e:docker/host/app-deploy:89-94, 218-226, 256-263). The line to run is step 2's. While
     the images are public, as they were for `v1.6.0` (docs/DECISIONS.md VPS-173), the summary's
     line works as it is, after `sudo -v`, and needs no token; if a pull is refused, nothing is
     switched, and step 2's lines are the way.
  2. On the server, with a new GitHub token as in First install, step 18 (a classic token with
     `read:packages` alone and a short expiry, 7 days at most, deleted on GitHub once the deploy is
     done, and after a failed one too), pasted at the prompt and never on the command line. The
     three commands go one at a time, each once the one before has ended, the deploy's two lines
     together, and `unset PAT` however the deploy ended:

     ```sh
     sudo -v
     read -rsp 'Paste the token, then Enter: ' PAT && echo && printf '%s\n' "$PAT" | sudo app-deploy menumesh production \
       prod-vX.Y.Z@sha256:<digest> migrate-<sha>@sha256:<digest>
     unset PAT
     ```

     It dumps the database first (age-encrypted, in `/srv/menumesh/predeploy/`, the newest three
     kept), runs `migrate` for at most 10 minutes (a failure switches nothing), switches `web` and
     waits up to 120 s for it to turn healthy. If it never does, `app-deploy` goes back to the
     previous image by itself and alerts. A service's first deploy has no previous image (`:none`
     in `images.env`), so a failed switch stops the service instead, puts `:none` back, alerts
     `… failed on <image> and is stopped; there was no earlier image` and writes
     `FAILED, stopped: there was no earlier image` in `deploys.log`
     (521411e:docker/host/app-deploy:437-452), as at First install, steps 18 and 19. Migrations
     that ran stay applied either way. Then note,
     off the server, the time the deploy began (UTC), read from its `deploying` line
     (`sudo journalctl -t app-deploy --since -1h --utc -o short-iso --no-pager`) rather than from
     memory, the time it went live, from its new line in `deploys.log`
     (`sudo tail -1 /srv/menumesh/deploys.log`), the release and whether it stayed live: that is
     the owner's own note of the day, which a recovery on a new server goes by (Backups and restore
     (VPS), Disaster recovery, steps 5 and 7). `--since -1h` finds the `deploying` line only within
     the hour of the deploy; later, give the window in UTC, as
     `--since "2026-12-17 10:15:00 UTC" --until "2026-12-17 10:30:00 UTC"` around v1.2.0's.

  3. From this machine: `SMOKE_URL=https://menumesh.in EXPECTED_VERSION=<commit> pnpm smoke`.

- **Rolling back by hand:** `sudo tail -5 /srv/menumesh/deploys.log` names the previous image, and
  deploying it again without a migrate reference brings it back. An image still on the server needs
  no token: `sudo app-deploy menumesh production prod-vX.Y.W@sha256:<digest>`. Note it off the
  server too, as for a release (Production, step 2): the times it began and went live (UTC), the
  release brought back, and that the one rolled back did not stay live. Migrations are never
  undone, which is why they stay backward-compatible for one release (Database migrations).
- **When to deploy:** no deploys, and no merges to `main` (every merge deploys staging), from 02:55
  to 03:30 or from 08:40 to 08:50 IST: those are the daily run and the digest. Releases also avoid
  12:00 to 15:30 and 19:00 to 23:30 IST, and maintenance runs 01:00 to 07:00 IST (VPS-24). A
  backup image deploy is a deploy, not a release, so the releases' hours don't bind it, but it
  also keeps out of 01:50 to 03:00 IST (20:20 to 21:30 UTC): the settings archive and the night
  run then, and recreating `backup` would cut the night short.
- **`/srv/menumesh/deploys.log`** has one line per deploy (the time, the environment, the service,
  the old and new image, and who), and a failed or rolled-back one says what happened, for example
  that the migrations of a new image stay applied. It goes into the nightly settings archive.
- **The other services** never change with a deploy: a changed `compose.yml` goes through
  `pnpm vps:check` and `app-apply` again, then `sudo app-compose menumesh up -d <service>`; a file
  under `config/` is installed by the admin, then `sudo app-compose menumesh restart <service>` for
  the services that mount it (the init SQL runs only on an empty volume); an env file is installed
  again, then `up -d` of the services that read it; an edge file goes through `app-apply` again and
  Caddy reloads; the backup image through `app-deploy menumesh backup` (First install, step 18),
  then the checks below.
- **A newer image of one Supabase service** is such a change of `compose.yml`, on `main` first and
  rehearsed in place (docs/DECISIONS.md VPS-171: Storage from v1.89.12 to v1.112.8, whose commands
  these are). In the maintenance hours, but not from 01:50 to 03:30 IST. On the admin's machine, in
  Git Bash, the file as committed, its sum and its copy:

  ```sh
  git show <commit>:deploy/vps/compose.yml > compose.yml
  sha256sum compose.yml
  scp compose.yml ops@<the tunnel's SSH host>:incoming/
  rm compose.yml
  ```

  Or, when only the image's line differs from the installed file, take just the sum there and make
  the file on the server, as on 2026-12-22 (each image written as in `compose.yml`, tag and
  digest):

  ```sh
  sudo sed 's#<old image>#<new image>#' /srv/menumesh/compose.yml > ~/incoming/compose.yml
  ```

  On the server: the same sum, or stop; the service as it is, whose `Up …` says since when it has
  run without a restart; then the file and the service:

  ```sh
  sha256sum ~/incoming/compose.yml
  sudo docker ps --filter label=com.docker.compose.project=menumesh --filter label=com.docker.compose.service=storage --format '{{.Names}} {{.Image}} {{.Status}}'
  sudo app-apply menumesh compose ~/incoming/compose.yml && rm ~/incoming/compose.yml
  sudo app-compose menumesh up -d --no-deps storage
  ```

  `up` pulls the image while the old container still answers, then recreates the service (in the
  rehearsal Storage was away for under 4 s; photos already resized come from the web container's
  cache meanwhile). `--no-deps` keeps it to that one service: without it Compose also recreates what
  Storage depends on, `db` and `rest`, if their settings changed since they were made. Then the
  `docker ps` line again, until it names the new image and says `(healthy)`, and from any machine
  `curl -s https://api.menumesh.in/storage/v1/version`, which prints `1.112.8`; a menu photo opens.
  The way back is the same steps with the commit before: what the new version changed in the
  database stays, and v1.89.12 ran on it in the rehearsal.

- **After a backup image deploy**, these, each read-only, with WAL shipping's `failed_count`
  noted before the deploy (Backups and restore (VPS), WAL shipping):

  ```sh
  sudo journalctl -t app-deploy --since -1h --utc -o short-iso --no-pager
  sudo tail -1 /srv/menumesh/deploys.log
  sudo grep -cxF 'BACKUP_IMAGE=ghcr.io/nanu1605/menumesh:backup-<sha>@sha256:<digest>' /srv/menumesh/images.env
  sudo docker ps --filter label=com.docker.compose.project=menumesh --filter label=com.docker.compose.service=backup --format '{{.Names}} {{.Label "org.opencontainers.image.version"}} {{.Status}}'
  sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=backup --since -15min -o cat --no-pager
  ```

  - The deploy's journal, in this order: Docker's
    `WARNING! Your credentials are stored unencrypted in '/run/app-deploy.<random>/config.json'.`,
    its hint of a credential helper and `Login Succeeded`; `deploying … to backup (menumesh backup)`;
    the pulled digest, `Removing login credentials for ghcr.io` and `switching backup to …`;
    Compose's `Container menumesh-backup-1` lines (`Recreate`, `Recreated`, `Starting`,
    `Started`); `deployed: menumesh backup backup <old> -> <new> by ops`; the removal of older
    backup images; and `backup is running backup-<sha>`. The warning is expected: the login lives
    in a Docker config of that run's own, a folder under `/run` removed when it ends
    (521411e:docker/host/app-deploy:213-216; 521411e:docs/runbooks/server.md:878-880).
    So is a removal's `Error response from daemon: No such image: ghcr.io/nanu1605/menumesh@sha256:…`:
    its `docker rmi` of an older image's tag took the whole image, so the second, of that image's
    digest, finds nothing (521411e:docker/host/app-deploy:384-415). The image replaced, the one a
    failed switch goes back to, is kept. A line with `refused:`, `failed:`, `rolled back:` or
    `FAILED` means the deploy did not go through.
  - `deploys.log`'s last line: `<time> backup backup <old> -> backup-<sha>@sha256:<digest> by ops`,
    without `FAILED` or `ROLLED BACK`.
  - `1`: `images.env` names the new image, the one `restore-test` and `pitr-test` run too.
  - `menumesh-backup-1 backup-<sha> Up … (healthy)`: the container's label is the new image's tag,
    which CI set and `app-deploy` checked. It is `(healthy)` already: `app-deploy` waits for that
    before its last line (521411e:docker/host/app-deploy:338-383, 420-433), so `(health: starting)`
    means it was recreated or restarted since.
  - Nothing from `backup`: a healthy shipper is silent, and the night runs at 20:30 UTC alone.
  - When the image brings a fix, the fix's own words counted in the running container's scripts.
    For VPS-161's, on 2026-11-30,
    `sudo app-compose menumesh exec backup grep -c -e 'recovery_prefetch=off' -e 'replay_summary' -e 'decrypts and decompresses whole into a pipe' /usr/local/bin/pitr.sh /usr/local/bin/wal-fetch.sh`
    printed `/usr/local/bin/pitr.sh:4` and `/usr/local/bin/wal-fetch.sh:1`.

  Then, at least 5 minutes after the deploy, WAL shipping's two lines: `last_archived_time` within
  the last few minutes, `failed_count` as before the deploy, and 0 to 2 in each of the spool and
  the outbox. `db` hands over a file about every minute, so five minutes of a shipper that ships
  nothing would show 5 or more.

- **The journal:** a service's lines, and the deploys' of the last day:

  ```sh
  sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=web --since -1h -o cat --no-pager
  sudo journalctl -t app-deploy --since -1d --utc -o short-iso --no-pager
  ```

### The scheduler (VPS)

`scheduler` calls the production web container and `scheduler-staging` the staging one, never
through Cloudflare (VPS-38). Times are UTC:

| Line          | IST          | Job            | Calls              | Limit  | Prints                               |
| ------------- | ------------ | -------------- | ------------------ | ------ | ------------------------------------ |
| `30 21 * * *` | 03:00        | `daily`        | `/api/cron/daily`  | 1740 s | one line: the status and the seconds |
| `0 22 * * *`  | 03:30        | `daily-retry`  | `/api/cron/daily`  | 1800 s | nothing if 03:00 got a 200           |
| `15 3 * * *`  | 08:45        | `digest`       | `/api/cron/digest` | 300 s  | one line                             |
| `45 3 * * *`  | 09:15        | `digest-retry` | `/api/cron/digest` | 300 s  | nothing if 08:45 got a 200           |
| `* * * * *`   | every minute | `jobs`         | `/api/cron/jobs`   | 25 s   | nothing on a 200                     |

- A call without a 200 prints one line, `cron-call <job>: HTTP <code> in N s` or
  `no answer in N s (curl exit N: …)`, and a daily or digest call still running when the next starts
  makes it say `skipped`. A healthy minute prints nothing.
- After each 200 the job pings its heartbeat (`HEARTBEAT_DAILY_URL`, `HEARTBEAT_DIGEST_URL`,
  `HEARTBEAT_JOBS_URL`, and staging's `STAGING_HEARTBEAT_*`); an empty address pings nothing.
- The container turns unhealthy 12 to 13 minutes after its last answered minute call, which
  hostwatch alerts on, and healthy again at the next one.
- **A call by hand**, with the scheduler's own values, so the bearer is never typed:
  `sudo app-compose menumesh exec scheduler /bin/sh /opt/menumesh/cron-call jobs` (or `daily`,
  `digest`; `scheduler-staging` for staging). A `daily` or `digest` by hand that gets a 200 writes
  the day's marker (the UTC day's), so a retry after it does nothing; a daily or digest call
  without a 200 takes the marker away, so after a failed 03:00 call the 03:30 retry runs, whatever
  an earlier call that day got. So a failed call by hand after a good 03:00 call makes the 03:30
  retry run the route a second time that day, which is safe: `daily`'s reminders and announcements
  skip what their logs say went out (and each goes under Resend's idempotency key), its snapshot
  keeps the day's first, its usage counts are rebuilt and the rest are clean-ups of what is due;
  `digest` skips a day already sent. The minute job also answers through Cloudflare (Incidents,
  Run the minute job by hand).
- **After a change:** the admin installs the file, then the schedulers that mount it restart, since
  `install` writes a new file, which a running container never sees:
  `sudo app-compose menumesh restart scheduler scheduler-staging` for `start.sh` or `cron-call`,
  which both mount, `scheduler` alone for `production.crontab` and `scheduler-staging` alone for
  `staging.crontab`. A new cron secret or heartbeat address in `.env` needs `up -d` of the scheduler
  that reads it, since `start.sh` writes the values when the container is made: `scheduler` for
  production's, `scheduler-staging` for the `STAGING_*` ones, each with its web container for a
  cron secret (Rotation).

### Backups and restore (VPS)

The `backup` container's crond runs `backup.sh` at 20:30 UTC (02:00 IST), and the host's settings
archive runs at 20:20 UTC, ten minutes before (VPS-40). Its other crond line ships the database's
WAL every minute (WAL shipping, below), and a night is sealed with the signing key (VPS-43).

- **A night** under `daily/` in the bucket, every part age-encrypted to the owner's key:
  `globals-<id>.sql.age` (the roles), `postgres-<id>.dump.age` (the database),
  `storage-<id>.tar.age` (the Storage files, with their content types), `manifest-<id>.txt.age`
  (row counts and the Storage files' count, which a restore compares), `base-<id>.tar.zst.age` (the
  whole cluster, which a point-in-time recovery starts from) and `config-<id>.tar.age` (the
  settings archive), and last `seal-<id>.txt`, plain text: the night's list of parts with each
  one's sha256 and size, and the signature of the backup's key over it. A seal means a whole
  night: it goes up after every part, and a night that stopped before it has none and is never
  restored. A night whose base failed says `base none` in its seal, fails with the alert at the
  end, is never the month's copy, and may leave a partial `base-<id>` object that nothing reads and
  the 30-day removal takes. `<id>` is the night's id: its stamp and 8 random hex characters, such as
  `2026-12-17T2030Z-3f9c0a1b`. Nobody can know it before the night runs, so nobody can put an object
  under one of its names ahead of it, where the bucket's locks would refuse the backup's own
  uploads. Before the first upload the job looks for each of the night's names in both folders,
  its copy's record among them: one that is there means someone else wrote to the bucket, and the
  night stops with `someone else wrote to the bucket: …` (A stolen or leaked bucket token (VPS)).
  A whole night stamped the 1st (UTC) is also copied to `monthly/`, whatever `monthly/` already
  holds; when the 1st's night failed, the next whole night is, while `monthly/` holds no whole
  copy of the month. A night whose settings archive was missing or stale is never the month's
  copy, and neither is one whose base failed. The copy is every part, then the seal, then, once
  the job has found each of them in `monthly/` under its exact name at the size it went up and the
  seal byte for byte, its **record** last, `copy-<id>.txt`: two lines,
  `menumesh copy 1 <id> <sha256 of the night's seal>` and the signature of the backup's key over
  that line, 204 bytes (a copy is eight objects in `monthly/`). The job counts a night already in
  `monthly/` as the month's copy only with that record, byte for byte the line it builds from the
  night and the seal it checked, signed by a key of `BACKUP_SIGNING_PUBLIC_KEY` (so a rotation
  keeps the old copies counted), and only when its seal verifies, lists a base, a settings archive
  and each database's dump, and every part it lists is in `monthly/` under its exact name at its
  size (each looked up by that name, of at most 5 of the month's seals there). A copy without its
  record is never counted, whether cut short, made by hand, or objects someone else put under a
  night's names beside its real seal: the next whole night copies itself again. The night that
  makes the copy says so in a line of its own as soon as the record is up, and every later whole
  night of the month names the copy it found (Last night's backup). A restore never reads a
  record: it reads a month's copy by its names, as it reads a night of `daily/` (docs/DECISIONS.md
  VPS-59, VPS-60). Daily copies go after 30 days
  and monthly ones after 366, by the bucket's own time of each upload, so an object someone else
  put in with an old modification time is tried only once its lock has ended. Only the bucket's
  own protection, the owner's choice (First install, step 2), keeps a stolen token from deleting
  them sooner. A restore reads a night from `daily/` until it is 29 days old, then
  only the month's copy, from `monthly/`, until 365 days, as long as the bucket's locks hold them:
  from 29 days on, a night that is not a month's copy can't be restored, though `daily/` keeps it
  until the job removes it a day or two later.
- **WAL shipping.** `db` finishes a WAL file at least once a minute while anything is written
  (`archive_timeout=60`) into the `wal-spool` volume, and the `backup` service's other crond line
  compresses, encrypts, signs and uploads each one to `wal/<cluster>/…` in the bucket, so a crash
  or a bad release loses at most about 2 minutes. A healthy shipper is silent: it writes no log
  line, and sends the heartbeat `HEARTBEAT_WAL_URL` every 5 minutes with
  `wal <cluster>: last sent <walfile>, <n> waiting` as the ping's body. About a file a minute
  reaches the bucket, 1 to 2 KiB each when idle (about 43,200 writes a month on the bucket's
  bill), WAL older than 15 days goes in the nightly removal, and the history files stay. Look at
  it:

  ```sh
  sudo app-compose menumesh exec db psql -U supabase_admin -d postgres -c "select last_archived_wal, last_archived_time, failed_count from pg_stat_archiver"
  sudo app-compose menumesh exec -u 100 backup sh -c 'ls /wal-spool | wc -l; ls /wal-spool/.ship/out | wc -l'
  ```

  The first shows the newest file `db` handed over; the second, how many wait (the spool is
  postgres's, so as uid 100): 0 to 2 in each when healthy.

- **The settings archive**, `/srv/menumesh/backup-out/config-<stamp>.tar.age`, holds `.env`,
  `images.env`, `env/`, `config/` and `deploys.log`, encrypted to `BACKUP_RECIPIENT`. A night whose
  archive is missing or more than 2 hours old when it is checked, right after the manifest and
  before the base (which may take 2 hours), fails, with an alert, after its other parts are up.
  `systemctl list-timers 'app-config-archive@*'`,
  `sudo journalctl -t app-config-archive --since yesterday --no-pager` and
  `sudo ls -l /srv/menumesh/backup-out` show it, and
  `sudo systemctl start app-config-archive@menumesh.service` makes one now.
- **Last night's backup:**

  ```sh
  sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=backup --since yesterday -o cat --no-pager
  sudo app-compose menumesh exec backup sh -c 'rclone lsf --format sp --separator " " --include "*-$1.*" "backups:$BACKUP_BUCKET/daily/"' sh <id>
  ```

  The first shows `backup <id>: 6 parts, N bytes, the month's copy is <id of the copy>` (the parts
  the seal lists, the seal itself not counted, then the night the job found whole in `monthly/` as
  the month's copy), or, on the night that made the copy,
  `backup <id>: kept in monthly/ as the month's copy` as soon as its record is up and then
  `backup <id>: 6 parts, N bytes, kept in monthly/ as the month's copy`; or
  `[menumesh] backup failed (exit 1) at <id>: <the step>`, which Telegram got too. The heartbeat's
  ping carries the last line, so the monitor's log names the month's copy as well. The second lists
  that night's parts and their sizes, `<id>` from the first: seven objects for a whole night (six
  parts and the seal). A failed night shows what got there: no manifest when it failed before the
  manifest went up, no seal when it failed before the end, no `config-` part when its settings
  archive was missing or stale, a `base-` part that its seal doesn't list when its base failed,
  and, when it stopped on a name someone else
  wrote, only that name (the listing is by the id, so a part planted in `daily/` under it shows
  there, as the planter's, not the job's). The heartbeat monitor alerts after 26 hours without a
  whole night. One now, as the container runs it, with a settings archive made for it first: a
  night whose archive is more than 2 hours old fails and seals none. The archive's start waits
  until the archive is written and prints nothing when it worked
  (`sudo journalctl -t app-config-archive --since -10min --no-pager` shows its line,
  `menumesh: archived … into config-<stamp>.tar.age (<bytes> bytes), newest 3 kept`):

  ```sh
  sudo systemctl start app-config-archive@menumesh.service
  sudo app-compose menumesh run --rm --no-deps -T backup /usr/local/bin/backup.sh
  ```

  The night's own alerts, each naming the step: `the base backup failed or ran past 2 hours`, with
  `pg_basebackup`'s lines (db unreachable, the replication line in `pg_hba.conf` missing, a full
  disk; the other parts are safe and the next night makes a base);
  `db would not hold the WAL for the base backup in a replication slot`, with psql's lines (all 5
  of `max_replication_slots` are in use: look in `db` with
  `select slot_name, slot_type, temporary, active from pg_replication_slots`, and free one);
  `BACKUP_SIGNING_PUBLIC_KEY is not one Ed25519 public key or several, …`,
  `BACKUP_SIGNING_KEY is not an Ed25519 private key, …` or
  `BACKUP_SIGNING_KEY does not sign what BACKUP_SIGNING_PUBLIC_KEY's first key checks`, each said
  before anything is uploaded (a value in `.env` is not as `pnpm vps:secrets` writes it, or the
  two are not a pair: the first public key must be the private key's own; Disaster recovery,
  step 4, checks them); and `the removal of old copies`, which comes after the night's
  `kept in monthly/` line when it made the copy: that copy is whole, and the next night names it.
  While a base runs (at most 2 hours) a temporary slot keeps `db`'s WAL, at most 4 GB.

  The month's copy has steps of its own, each with its reason, and a night stopped at one of them
  is whole in `daily/`. Each alert names one of these: a step's reason (rclone's lines before it
  in the journal say why), or in its place what the step found:
  - `someone else wrote to the bucket: monthly/ holds <names> before tonight's copy`: right
    before the copy went up, the job looked its names up in `monthly/` (its parts', its seal's and
    its record's) and found these there, so nothing of the night's own went there;
  - `the monthly copy`: copying a part or the seal into `monthly/` failed, or that look did, with
    rclone's lines: what went up stays there, with no record;
  - `the check of the month's copy`, or in its place
    `monthly/<name> is not in the bucket as it went up` or
    `monthly/seal-<id>.txt is not the night's seal`: the copy is there but not as it went up,
    with no record;
  - `someone else wrote to the bucket: monthly/ holds copy-<id>.txt before the record of tonight's copy`,
    or `the record of the month's copy`, or in its place
    `no sha256 of seal-<id>.txt for the record`, `the record could not be signed (openssl)` or
    `monthly/copy-<id>.txt is not in the bucket as it went up`:
    the copy's parts and seal are in `monthly/`, checked, where a restore reads them by name, with
    no record of the job's. When only the record's confirmation failed, the record may be up,
    and the next night then names the copy.

  Otherwise the next whole night copies itself again. Once may be the provider's. But
  `someone else wrote to the bucket`, a lock's refusal among rclone's lines in the journal, or the
  same step of the copy failing two nights running means someone is putting objects under
  tonight's `monthly/` names while the night runs, as a holder of the bucket's token can (a night's
  names show in `daily/` from its first upload), and the month can end with no copy: follow
  A stolen or leaked bucket token (VPS). An object put in after the look still fails that step of
  the copy, with that step's reason.

- **The monthly restore test**, on the second weekend of the month, its Saturday (the 8th to the
  14th) or the Sunday after, or on the third if the second is missed, as the server team's drills
  take the first (the first one before the first restaurant); outside 20:20 to 21:30 UTC (01:50 to
  03:00 IST), the shared server's backups, and outside the daily run's and the digest's minutes,
  02:55 to 03:30 and 08:40 to 08:50 IST, as deploys keep out of them (Deploys on the VPS, When to
  deploy); never while hostwatch's throttle flag gives a cause other than `host` (the throttle's
  line, below); and never beside another one-off of the server's, as `app-compose`'s memory rule
  refuses it beside the server team's restore test
  (docs/DECISIONS.md VPS-132). First these checks, each read-only, before the key goes on:

  ```sh
  timedatectl show -p NTPSynchronized --value
  sudo grep -cxF 'BACKUP_IMAGE=ghcr.io/nanu1605/menumesh:backup-<sha>@sha256:<digest>' /srv/menumesh/images.env
  sudo sha256sum /srv/menumesh/compose.yml
  sudo app-compose headroom 1920
  sudo df -h /var/lib/docker
  sudo docker ps --format '{{.Names}}' | grep -E -e 'run-' -e 'restore' -e 'recover' -e 'pitr' -e 'tools'; echo 'end of the list'
  sudo docker volume ls -q --filter dangling=true | wc -l
  sudo grep -rniE '^[^#]*(log_(input|output|std|tty)|iolog_|pam_tty_audit)' /etc/sudoers /etc/sudoers.d /etc/pam.d; systemctl is-active auditd
  ```

  - `yes`: the server's clock is synchronized, which a night's age and a drill's point are read
    against.
  - `1`, with the reference of the last backup image deploy, the new image of its line in
    `deploys.log`, in place of `backup-<sha>@sha256:<digest>`, as After a backup image deploy
    (Deploys on the VPS) counts it: the test and the drill run the image `BACKUP_IMAGE` names, and
    never pull one. A `0` from a line that holds that reference means another image: stop there.
  - The sum of `deploy/vps/compose.yml` at the commit last installed, as `app-apply` pinned it
    (`git show <commit>:deploy/vps/compose.yml | sha256sum`, in Git Bash).
  - `fits: <n> MiB of running limits + 1920 MiB + 1536 MiB for the host < 15992 MiB`, without
    starting or logging anything: the test's run takes `restore-db`'s 1,536 MiB and
    `restore-test`'s 384, and a drill on its own `pitr-test`'s 1,536 (`headroom 1536`). `<n>` was
    11264 on 2026-11-30 with nothing else running: more means something else runs.
  - `Avail` of 2G or more: the test needs the night's parts and 1 GiB to spare in its container's
    files, on this disk, and the drill each download and 1 GiB
    (deploy/vps/backup/restore.sh:284-296, pitr.sh:234-239).
  - Only `end of the list`: no one-off runs on the server, ours or the server team's (a Compose
    run's `-run-`, a `restore-db`, their `<app>-tools-…`).
  - A number to compare after the sitting (What a sitting leaves, below).
  - Only `inactive`: nothing records what is typed or pasted, by sudo's input logging or PAM's
    (the settings' names are sudo's and PAM's own, UNVERIFIED here).

  Then the month's copy: the newest whole night names a copy of this month, its line ending
  `, the month's copy is <id>`, an id of this month, or `, kept in monthly/ as the month's copy` on
  the night that made it:

  ```sh
  sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=backup --since -25d -o cat | grep -E "the month's copy is |kept in monthly/" | tail -1
  ```

  The night that made the copy also says `kept in monthly/ as the month's copy` in a line of its
  own as soon as its record is up, so its copy shows even when that night failed after it (at
  `the removal of old copies`). The check needs a night of this month: on the 1st before
  20:30 UTC the newest line still names last month's copy, so wait for the 1st's night. When no
  line names a copy of this month, none of its nights made one. Nights that failed before their
  seal were not whole: mend what their alerts name (Last night's backup), and the next whole night
  copies itself (A night, above). Nights that failed at a step of the month's copy were whole in
  `daily/`: that step's alert says what it left (Last night's backup), and the same step failing
  night after night means someone is putting objects under the copy's names
  (A stolen or leaked bucket token (VPS)). Nights sealed and then failed at the end, their
  settings archive missing or stale or their base failed, are never the month's copy: mend what
  their alerts name, and the next whole night copies itself. Then the test. The private key goes
  on a ramfs, which is never swapped and is gone at unmount, in MenuMesh's own folder,
  `/run/age-menumesh`: every app on the shared server has its own (`/run/age-<app>`), so one app's
  sitting can't hide or remove another's key, and the container still sees the key at
  `/run/age/identity.txt`. Run the lines one at a time and stop at any of the folder's three
  checks that fails (If a check fails, below), or at the key's two or the throttle's (after the
  block); the `read` line takes everything pasted until Ctrl-D and shows none of it:

  ```sh
  test -e /run/age-menumesh && echo STOP    # must print nothing
  sudo install -d -m 700 /run/age-menumesh
  sudo mount -t ramfs -o mode=700 ramfs /run/age-menumesh
  findmnt -no FSTYPE /run/age-menumesh    # must print ramfs
  IFS= read -rsd $'\004' -p 'Paste the private key, then Ctrl-D: ' K; echo    # shows nothing
  printf '%s\n' "$K" | grep -o 'AGE-SECRET-KEY-1[0-9A-Z]*' | sudo tee /run/age-menumesh/identity.txt >/dev/null; unset K
  sudo chmod 600 /run/age-menumesh/identity.txt
  sudo grep -cxE 'AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}' /run/age-menumesh/identity.txt    # must print 1 (2 during a rotation)
  sudo age-keygen -y /run/age-menumesh/identity.txt | sudo grep -cFf - /etc/apps/menumesh.conf /srv/menumesh/.env    # must print each file with :1
  sudo sh -c 'for f in /run/hostwatch/throttled /var/lib/hostwatch/throttled; do [ ! -e "$f" ] || grep -q " cause=host$" "$f" || exit 1; done' && echo 'not throttled' || echo 'throttled: stop'
  sudo app-compose menumesh --profile restore-test run --rm -v /run/age-menumesh:/run/age:ro restore-test
  sudo app-compose menumesh --profile restore-test rm -sf restore-db
  sudo rm -f /run/age-menumesh/identity.txt; sudo umount /run/age-menumesh
  sudo rmdir /run/age-menumesh    # must print nothing
  ```

  The key's two checks show neither half of it. The first counts the lines of `identity.txt` that
  are a whole age private key: `1`, or `2` for Rotation's two keys (Secrets (VPS), Rotation, the
  backup key). The second turns the private key into its public key, which goes straight into
  `grep`, and counts the lines of each file that hold it, `BACKUP_RECIPIENT` and
  `BACKUP_AGE_RECIPIENT`: it must print `/etc/apps/menumesh.conf:1` and `/srv/menumesh/.env:1`. A
  `0` from the first means no whole key landed: the paste and its `printf` line once more (`tee`
  writes the file anew), and a `0` again ends the sitting with the closing lines. A `:0` means the
  key is not the one the backups were encrypted to: the closing lines, and the right key from the
  password manager at another sitting. The throttle's line, with `sudo` as the flag's copy is
  root's, must print `not throttled` right before each run. hostwatch sets the flag after two runs
  with CPU steal over 10% (521411e:docker/host/hostwatch:20-21, 577-591), and since the server
  team's change of it (docs/DECISIONS.md VPS-165) keeps it in two files: `/run/hostwatch/throttled`,
  and a root-only copy, `/var/lib/hostwatch/throttled`, which survives a reboot (`/run` is emptied
  at boot, so right after one only the copy may be there). Both hold one line,
  `<since> steal=N% cause=host` or `… cause=credits`. `host` is steal by other tenants of the
  physical host, which doesn't stop a restore test or a drill; `credits` is this server's own load
  above 55% of all its vCPUs, which does, as does an older flag with no cause. hostwatch gives the
  cause `credits` when the server ran above 55% of all its vCPUs for 30 minutes in a row, and to any
  throttle episode within the 24 hours after that; otherwise the cause is `host` (the server team's
  `593bb21`). So the line prints
  `not throttled` when neither file is there or each one's line ends in ` cause=host`, and
  `throttled: stop` for any other flag, or when `sudo` fails. `throttled: stop` ends the sitting
  with the closing lines, and the run waits for another day.

  **If a check fails**: the folder exists only during a sitting. If the first line prints `STOP`,
  `findmnt` doesn't print `ramfs`, or `rmdir` prints an error, something is left in
  `/run/age-menumesh`: a mount from an earlier sitting, which a new mount would hide (the closing
  `umount` would take down only the new one, and the old key would stay in memory), or a key
  written into the plain folder on `/run`, a tmpfs that can be swapped, because the mount failed.
  Stop there, before the key goes in if it hasn't yet, and repeat this line until `rmdir` prints
  nothing, or `No such file or directory` once the folder is gone (each time takes down one mount),
  then start again from the top, or, after the closing `rmdir`, go on from there:

  ```sh
  sudo rm -f /run/age-menumesh/identity.txt; sudo umount /run/age-menumesh; sudo rmdir /run/age-menumesh
  ```

  When no mount is left, `umount` prints `umount: /run/age-menumesh: not mounted.`, which is fine:
  `rmdir`'s line is the one that counts. Once the folder is gone, as when the line ran on
  2026-11-30 after the closing `rmdir` had passed, `umount` prints
  `umount: /run/age-menumesh: no mount point specified.` and `rmdir`
  `rmdir: failed to remove '/run/age-menumesh': No such file or directory`: nothing is left, which
  `test -e /run/age-menumesh && echo STOP` shows by printing nothing, and the line need not run
  again. `rmdir`'s `Directory not empty` means a file was in the plain folder on `/run`, perhaps
  the key, written there because the mount failed: this line removes it, and a new backup key pair
  is then the owner's call (Secrets (VPS), Rotation, the backup key).

  If the session drops once the key is in (during a run or between lines), reconnect and remove the
  key at once (`sudo rm -f /run/age-menumesh/identity.txt`): a restore test still reading parts then
  fails, as `restore.sh` reads the key for each part, and so does a drill that hasn't printed
  `pitr: replaying`, while one replaying has its own copy on its tmpfs. A run's container keeps the
  ramfs mounted inside it until it ends, so wait until `sudo docker ps` lists no
  `menumesh-restore-test-run-…` or `menumesh-pitr-test-run-…` container, then run the closing
  lines from `rm -sf restore-db`.

  A restore test or drill that fails ends the sitting the same way: run the closing lines from
  `rm -sf restore-db`, then look into what it printed.

  **What a sitting leaves**: no container. `run --rm` removes the run's container, but not
  `restore-db`, which the restore test's run started: the closing lines' `rm -sf restore-db` stops
  and removes it, and names it, as `rm -sf` without a service stops and removes every container of
  the project (Compose's own behaviour, UNVERIFIED here). After the closing lines,
  `sudo docker ps -a --filter label=com.docker.compose.project=menumesh --format '{{.Names}} {{.Status}}'`
  lists the long-running services alone, each `Up … (healthy)`. A `-run-` name `Up` is a run still
  going; one `Exited` is a run cut off, as a `run --rm` cut off by a timeout leaves its container
  (521411e:docker/host/app-deploy:323); a `menumesh-restore-db-1` is left by a test that failed or
  was cut off, and `rm -sf restore-db` removes it once no run is `Up`. The internal network
  `menumesh_restore` may stay, empty (Compose's `rm` removes containers alone, UNVERIFIED here),
  and hostwatch reads only the edge networks (521411e:docker/host/hostwatch:813-869). The count of
  dangling volumes (the checks above) stayed as it was after a drill alone: `0` after the second
  sitting of 2026-11-29, and before and after that of 2026-11-30. After a restore test it stayed
  as it was too: `0` before and after the sitting of 2026-12-14, a restore test and a drill
  (docs/DECISIONS.md VPS-167). `restore-test` runs the backup image, whose base declares a volume
  for a data folder, with no tmpfs there, unlike `backup` and `pitr-test` (compose.yml:542-547,
  654-686, 716-717), so one more after it may be an anonymous volume made for its run, which holds
  none of the night's parts, as they go to `/tmp` (deploy/vps/backup/restore.sh:241). Record both
  counts with the result.

  The test checks the night's seal first, then restores the night into a throwaway database in
  memory, compares it with the manifest, lists the Storage archive and the settings archive's file
  names, and ends with `restore test passed: the night of <id>, from <folder>/`. After the seal it
  prints `its seal is signed by the backup's key, and the <n> parts read match it (<bytes> bytes)`.
  It downloads the whole logical night (not the base) into the container's own files first, so the
  server's disk needs that plus 1 GiB free, or it is refused at once with the sizes
  (`the parts of <id> need N MiB in this container's files ... and M MiB are free`). Counts that
  moved during the night are listed; only a missing table, an empty one or missing Storage files
  fail it. `app-compose` first checks that the server has the memory. It names the night it takes
  first (`restore: the night of <id>, from daily/, …`): unasked, the newest seal in `daily/`
  younger than 29 days, but never one stamped later than now, which it names as not taken (three,
  then how many more). Check that id, and the one its last line names, against the backup's own
  journal line (Last night's backup), since anyone holding the bucket's token can add a night under
  any stamp.
  Everything it prints loses its control characters, so a night's own text (psql's notices, for
  one) can add a line but not erase or rewrite one, and nothing of it comes after the last line.
  For another night add `-e RESTORE_STAMP=<id>`, the id as the night's journal line prints it (for
  example `2026-12-17T2030Z-3f9c0a1b`; a stamp alone is refused): name the night before when the
  newest one failed, as a failed night may lack its settings archive. A named night is looked for
  and read part by part, by name, and no folder is listed: a token holder can fill a folder with
  names. Unasked, rclone lists `daily/` once to find the newest id. The folder a night is read from
  hangs on its age alone, from the stamp in its id and the server's clock (`timedatectl` says
  whether it is synchronized), never on what the bucket holds, which a stolen token can add to:
  - **Younger than 29 days**, `daily/` only, whose lock keeps every night that long: it shows
    `from daily/`. A night `daily/` has no seal of is refused, whatever `monthly/` holds, as no
    backup finished it (one that stopped before its seal, or an id no backup wrote):
    `daily/ keeps every night of the last 29 days under its lock; this one has no seal there, so it is not signed by the backup's key`.
  - **29 days old or more**, `monthly/` only, which keeps the month's copies a year: it shows
    `from monthly/`. Name such a night only when the backup's lines name it as the month's copy:
    its own `kept in monthly/ as the month's copy`, or a later night's
    `the month's copy is <id>`. One that isn't a month's copy has no seal there and is refused
    (`only the month's copy is kept past 29 days; … this one has no seal there, so it is not signed by the backup's key`).
    A night someone put in `monthly/` under its id is read only through its seal, which no key of
    `BACKUP_SIGNING_PUBLIC_KEY` signed: it is refused as `not signed by the backup's key` (below),
    and nothing of it is read.
  - **365 days old or more**, none: past `monthly/`'s lock its parts could have been replaced.

  A part that can't be read or restored ends the run with a line naming it and its folder, under
  what rclone, age, psql, pg_restore or tar said, such as
  `the manifest of <id> (manifest-<id>.txt.age in daily/) could not be read (see above)`.
  Each of these lines means a night, or part of one, that no backup wrote, or that the bucket no
  longer holds as the backup wrote it:
  - `is not signed by the backup's key`: the seal (`seal-<id>.txt`) is not signed by any key of
    `BACKUP_SIGNING_PUBLIC_KEY`, or the night has no seal, or the seal is malformed; the
    line says which. A night with no seal may be one that stopped before its seal (the journal
    names the nights it sealed); either way nothing of it was read;
  - `is not the part the backup sealed`: a part's size or sha256 differs from the seal's (put over
    its own or damaged), and `is not in the seal … it is never read`: a part someone added;
  - `has no settings archive in its seal`: that night's settings archive was stale (name the night
    before);
  - `backslash commands are restricted`: a roles file with a psql command other than pg_dumpall's
    own `\restrict` and `\unrestrict` lines, which no backup writes;
  - `holds links or special files`: Storage writes only files and folders (refused before
    anything is restored).

  Someone else wrote to the bucket: A stolen or leaked bucket token (VPS). Record the date, the
  night and the result in docs/DECISIONS.md, as the server team records theirs in their own
  (521411e:docs/runbooks/backups.md:149-150).

- **The monthly point-in-time drill**, right after the restore test has ended, in the same
  terminal, and with the same key on its ramfs (after `rm -sf restore-db`, before the closing
  `rm`, `umount` and `rmdir`), as the memory rule refuses the two together:

  ```sh
  sudo sh -c 'for f in /run/hostwatch/throttled /var/lib/hostwatch/throttled; do [ ! -e "$f" ] || grep -q " cause=host$" "$f" || exit 1; done' && echo 'not throttled' || echo 'throttled: stop'
  sudo app-compose menumesh --profile pitr-test run --rm -v /run/age-menumesh:/run/age:ro pitr-test
  ```

  It takes the newest sealed night with a base, checks and unpacks the base, takes the WAL after
  it from the bucket (each file only if its signature verifies, and at each position the file of
  the timeline Postgres reads there), replays it with Postgres in a throwaway tmpfs to the latest
  point, and compares the counts with the night's manifest, shown side by side (writes since the
  night move them, so they inform and don't fail). The replay runs without the live cluster's own
  settings, what `ALTER SYSTEM` set there: the base carries them, and they wait aside. It ends with
  `pitr test passed: the night of <id> and the WAL after it, replayed to <point>, its last transaction at <UTC>`;
  for `latest` that last transaction must be within about 12 minutes of the drill's start. Check
  that id against the backup's own journal line, as for the restore test (Last night's backup): a
  night that none of the backup's own records names is a sign of theft (A stolen or leaked bucket
  token (VPS)). For a point instead, add `-e PITR_TARGET=<point>`: `YYYY-MM-DDTHH:MM:SSZ`, or with
  an offset such as `+05:30`. It restores no files and writes nothing to the bucket.

  **A drill on its own**, in a sitting with no restore test, as when the month's passed in an
  earlier one, keeps out of the same hours and takes the same checks before the key, with
  `sudo app-compose headroom 1536` for its run: then the restore test's block from its first line
  to the key's two checks, then the two lines above, then the closing lines from `sudo rm -f`,
  without `rm -sf restore-db`, as no `restore-db` ran. After a dropped session or a failed or
  stopped drill, its closing lines start there too.

  **Its time**: on production about 5 minutes, most of them in silence, for a point 6.5 hours after
  its night, and longer for a later one. On 2026-11-30, to `2026-11-29T03:00:00Z` from the night of
  `2026-11-28T2030Z-1513ae32`, it ran 5 min 12 s. After its first line,
  `pitr: to <point>, from the night of <id>: …`, nothing shows while it downloads and checks each
  WAL file after the base, one at a time (pitr.sh:537-578), there 420 of them, 477,573 bytes, until
  its second line, `pitr: the WAL after it, …`. The replay then took 19 s for 391 of them and left
  64 MiB in its tmpfs of 1 GiB, where VPS-161's rehearsal held 161 MiB at most over 87 quiet WAL
  files, and it printed
  `pitr: the replay's own log: 391 WAL files restored from the bucket, 77 restartpoints done of 77 begun, which removed 385 WAL files`
  (docs/DECISIONS.md VPS-162). The silence grows with the hours since the night, as the WAL comes
  at about a file a minute: those 420 were the 7 hours from the night's base to 30 minutes past
  the point (pitr.sh:201, 575). A drill to `latest` reads to the newest WAL, so late in the day,
  up to 24 hours after the night, it reads 3 times as many or more, and at 2026-11-30's pace its
  silence may last a quarter of an hour (an estimate). A replay of a minute or more prints
  `pitr: still replaying, N WAL files from the bucket so far` each minute (pitr.sh:792-793). On
  the rehearsal, over a few WAL files, a drill takes about 5 seconds. Allow it 30 minutes for the
  downloads, from its first line to its second, 30 for the replay, from `pitr: replaying` to its
  last line, and never 30 minutes with no new line, the base's unpacking included: `pitr.sh`'s own
  bound is 4 hours, for the replay alone (`the replay did not end within 4 hours`, pitr.sh:782,
  842). Past any of these, press Ctrl-C once: `pitr.sh` stops, a replay's stop taking up to 5
  minutes, and removes its files and its copy of the key (pitr.sh:89-113). Then the key off first,
  as after a dropped session (above), and only then a look into what it printed.

  **A point needs a commit past it.** A replay to a point stops before the first transaction past
  it, and Postgres ends such a replay only at a transaction's commit or abort (its own rule,
  UNVERIFIED in this repository), while `pitr.sh` takes the WAL only up to the first file uploaded
  more than 30 minutes past the point (pitr.sh:201, 575). With no commit in those 30 minutes the
  drill fails, though no shipper was late, with
  `the replay reached the end of the WAL it was given before the first transaction past <point> (<file> went up more than 30 minutes past the point, and no WAL after it is read: if the WAL shipper was down then, it sent the WAL of the point late): recover to an earlier point, or to latest`
  (pitr.sh:823-840): take a point a little earlier. Production commits within seconds even while
  it writes no rows: on 2026-11-30 the replay stopped before a commit 3 s past its point,
  `recovery stopping before commit of transaction 27730, time 2026-11-29 03:00:03.459971+00`, its
  last transaction 1.5 s before it (VPS-162). So any point works in practice, and a drill to
  `latest` should find its last transaction within the 12 minutes on a quiet production too,
  though none has run there yet.

  Its failure lines:
  - `the chain of WAL files is cut at <file>: …`: a WAL file is missing or isn't the backup's, with
    the backup's WAL after it: someone else wrote to or removed from the bucket (A stolen or leaked
    bucket token (VPS)); the line names the file;
  - `the last transaction the replay reached committed at …, N minutes before the drill began`, or
    `the replay to the latest WAL found no transaction at all: …`: WAL is not reaching the bucket:
    see the WAL alerts (Logs and alerts (VPS));
  - `the replay ended at <file>, though the chain of WAL files goes on to <file>: …`: Postgres
    stopped short of the WAL the chain checked, so this is not the latest the bucket holds: as
    for a cut chain;
  - `no night of daily/ … has a seal signed by the backup's key with a base backup that ended before …`:
    there is no good night: the base failed, or the seals are not ours;
  - `the backup's WAL of the timelines X is in the bucket, but not those timelines' history files`:
    someone removed a history file, and the replay would follow the wrong history (it may name
    several timelines);
  - `the base backup of <id> is of the timeline X, …, which was left for a later one at …, before the base began`:
    the night's base is from before a rewind past it (below);
  - `the base backup of <id> is of the timeline X, …, which was left for a later one at …, before the base ended`:
    a rewind went back to a point while that night's base ran, so the rewind's timeline begins
    inside the WAL the base brought along, which Postgres would read on along the abandoned
    timeline (below);
  - `the replay reached the end of the WAL it was given before the first transaction past <point> (…)`,
    to a point: the WAL doesn't reach it, for the reason in brackets (a cut chain, as above, the
    end of the bucket's WAL, or a WAL file a late shipper sent more than 30 minutes past it), or
    no transaction committed in the 30 minutes after it (A point needs a commit past it, above);
  - `the replay stopped before it ended (see above)`: Postgres stopped during the replay, for the
    reason in its own lines above (`pitr: | FATAL:  …`), and after them come
    `pitr: the replay's own log: N WAL files restored from the bucket, N restartpoints done of N begun, which removed N WAL files`
    and
    `pitr: the data folder as the replay stopped, N s after it began: N MiB used of N MiB, N WAL files in pg_wal`.
    A WAL file that `could not be decrypted and decompressed` has a second `wal-fetch:` line. One
    that `decrypts and decompresses whole into a pipe` points to writing it into `pg_wal` as what
    failed, and with the data folder near full and dozens of WAL files there, the replay outgrew
    the drill's tmpfs, a fault of the kit's (docs/DECISIONS.md VPS-159, VPS-161); one that
    `does not decrypt and decompress whole even into a pipe` is signed by the backup's key, as the
    drill takes no other, yet the key given does not decrypt and decompress it whole;
  - `the history file of the timeline X holds a line Postgres does not write` or
    `names its timelines out of order`: a history file signed by the backup's key that Postgres
    never wrote: take the signing key for stolen (A stolen or leaked bucket token (VPS), step 5);
  - `<part> in daily/ is not the part the backup sealed`: as for the restore test.

  A drill to a point more than 14 days back, or later than now, is refused. Record the date, the
  night, the point and the result in docs/DECISIONS.md, as for the restore test. After a rewind (a
  recovery, below) to a point before the last night's base ended, before it or while it ran, make
  a settings archive and run `backup.sh` by hand before the next drill:

  ```sh
  sudo systemctl start app-config-archive@menumesh.service
  sudo app-compose menumesh run --rm --no-deps -T backup /usr/local/bin/backup.sh
  ```

  Until a night of the new timeline exists, the drill and a recovery to `latest` pick that base,
  whose timeline the rewind left, and refuse it before they replay anything
  (`… which was left for a later one at …, before the base began`, or `ended`). A drill to a point
  after the base of any night the rewind left ended, and before the base of that night by hand
  ended, picks such a night too, even once that night exists (Disaster recovery, step 5).

- **Disaster recovery**, whose database and Storage steps, step 2's check of the settings archive
  and step 4's check of the signing pair, `pnpm vps:backup-test` rehearses on this machine
  (docs/DECISIONS.md VPS-40, VPS-44, VPS-51 and VPS-63). The first choice is a point-in-time
  recovery to `latest`, which loses about 2 minutes instead of a day and keeps the invoice
  counters; a night's logical recovery is the fallback, and the only way to bring Storage's files
  back on a new server:
  1. A new server: the admin's part of First install, with new deploy keys and the new host key in
     `VPS_KNOWN_HOSTS`. If the old server may still run, stop its `cloudflared` first. Where the
     backup key counts as stolen (2.2), its new pair is made before this step, and the admin's
     `BACKUP_RECIPIENT` (First install, step 9) is the new public key.
  2. The night's id, from the backup's own records and never from the names in the bucket, since
     anyone holding the bucket's token can add a night under any stamp: the journal's
     `backup <id>: …` lines if the old server still runs, else the backup monitor's log, where each
     ping carries that line (First install, step 3), and in it only a ping from the old server's own
     address inside its night's window (from its stamp to a day after it, so a long base's late ping
     counts), as A stolen or leaked
     bucket token (VPS), step 2, reads it: a ping from elsewhere, or two naming different ids in one
     night's window but for a run by hand, is a sign the `.env` leaked, so follow that section's
     step 5 before anything of the bucket is downloaded. Telegram's failure lines, which that `.env`
     can send too, name no night here. After a theft of the signing key, a night from before the
     trouble is named only from records made before the trouble could have begun, since the leaked
     `.env` let its holder post to the monitor and to Telegram too (A stolen or leaked bucket token
     (VPS), step 5). Its `<id>` names the settings archive here and the recovery in step 5, which
     refuses to run without one. (A point-in-time recovery names no night: it takes the newest one
     itself, so this step's id is for the settings archive.) The archive becomes the server's
     settings, and `db` runs its `config/db/wal-spool.sh` as root, but none of the kit's scripts can
     run on the new server before an archive is unpacked there: so it is checked against the night's
     seal on the owner's own machine first, and only an archive that passes goes to the server
     (docs/DECISIONS.md VPS-51).
     1. **Download**, on the owner's machine, into an empty folder: the night's `seal-<id>.txt`
        and `config-<id>.tar.age`. For a night from before a theft of the signing key (2.2),
        where the bucket keeps versions, first make the versions of that night's objects that
        went up before the trouble (its seal, its settings archive and its parts) the current
        ones again, with the admin login, and download only then: the stolen key could have
        signed others put over them, and the stolen key's file takes whatever that key signed.
        Both come from `daily/` while the night is younger than 29 days, else from `monthly/`,
        for a month's copy only (the backup's lines name it so: its own
        `kept in monthly/ as the month's copy`, or a later night's `the month's copy is <id>`),
        with the bucket provider's dashboard or a new read-only token (the token on the server is
        inside the archive). Byte for byte: a seal opened and saved again with CRLF line ends is
        refused.

     2. **Check** them, from a checkout of this repository (Node 24), against the
        `BACKUP_SIGNING_PUBLIC_KEY` list kept beside the age key, in a file of its own (First
        install, step 6), never the archive's or the old server's:

        ```sh
        pnpm vps:verify-night <id> <folder> --keys <the list's file>
        ```

        It checks the seal's signature against each key of the list, that the seal lists a
        settings archive, and that every part in the folder is the one the seal lists, by size and
        sha256. It decrypts nothing and needs no age key and no network. A pass prints a line for
        each part, then this one, with the sha256 to compare on the server:

        `verify-night: the seal of <id> is signed by the backup's key, and the 1 part here matches it: copy config-<id>.tar.age to the server, where sha256sum must print <sha256> for it before it is unpacked`

        Anything else is one line, exit 1, and nothing of the folder goes to the server.
        `has no settings archive in its seal`: that night's archive was stale, so name the night
        before. `is not signed by the backup's key`, `is not the part the backup sealed` or
        `is not in the seal`: someone else wrote to the bucket (A stolen or leaked bucket token
        (VPS)), so take an earlier night, or put the bucket right first.

        After a theft of the signing key (A stolen or leaked bucket token (VPS), step 5) the kept
        list holds the new key first, then only the older keys whose private half had left the
        server before the trouble could have begun, never the stolen one: it takes the nights
        made since, the first of them the one run by hand with a fresh settings archive, and none
        the stolen key signed. Where the old server may have been reached as root, nothing it made
        after the trouble could have begun is taken, that night and its archive included, as they
        hold whatever the server held by then: take the last night from before the trouble, named
        only from records made before it could have begun, its versions of then made current
        before 2.1's download, and check it with the stolen key's file, kept apart, which takes
        only the nights its keys signed:

        ```sh
        pnpm vps:verify-night <id> <folder> --keys <the stolen key's file>
        ```

        That file holds the stolen key and every other key the list held whose private half was
        on the server since the trouble could have begun, its first among them (that section's
        step 5), and is for a night one of them signed: one that an older key of the kept list
        signed is checked with the kept list, as any
        night, and that file refuses it. That archive's `.env` holds the values of before the
        trouble, the stolen key in its list among them: 2.4 puts in the kept list and the private
        half of its first key, never the stolen one it holds, and each value rotated since (the
        bucket's token, the backup's heartbeat addresses and the bot's token at least) goes in
        from the password manager too. After a reach as root, those values and the kept list's
        first key went into the reached server's `.env` as well, so this server gets new ones of
        its own instead: a fresh signing pair among them (A stolen or leaked bucket token (VPS),
        step 5). If the backup key's private half was on that server since the trouble could
        have begun (a monthly restore test or drill, a recovery, or step 4 of A stolen or leaked
        bucket token (VPS)), the backup key counts as stolen too: this server then also gets a
        new backup pair, made before this recovery began, its public key the admin's
        `BACKUP_RECIPIENT` from step 1 and `.env`'s `BACKUP_AGE_RECIPIENT` from 2.4, before the
        settings archive's timer and `backup` start, so that nothing this server makes is
        encrypted to the stolen key (the old private key still opens this night); and every
        older key leaves the kept list for the stolen key's file, as that section's step 5 says.

     3. **Unpack** it on the server, once that one file is copied to `~/incoming` and the private
        key is in `/run/age-menumesh/identity.txt`, put there with the restore test's lines from
        the first check to `sudo chmod 600`, and no further (above): `sha256sum` must print the
        sha256 the pass named, or nothing is unpacked. Then the archive is listed, only `.env`,
        `images.env`, `env/`, `config/` and `deploys.log`, each entry a file (`-`) or a folder
        (`d`), and unpacked into `/srv/menumesh`; `.env` and `env/` come back root's, 0600:

        ```sh
        sha256sum ~/incoming/config-<id>.tar.age
        sudo age --decrypt --identity /run/age-menumesh/identity.txt ~/incoming/config-<id>.tar.age | tar -tv
        sudo age --decrypt --identity /run/age-menumesh/identity.txt ~/incoming/config-<id>.tar.age | sudo tar -x -C /srv/menumesh
        ```

     4. **The key list and the signing key**, since a restore trusts the list it is given:
        `BACKUP_SIGNING_PUBLIC_KEY` in the restored `.env` against the list kept beside the age
        key, which every rotation replaces. A restored list that lacks a key of the kept one is
        from before a rotation: put the kept list in. A key that only the restored list holds is an
        alarm, never one to keep: put the kept list in, and find out how it got there before going
        on (a rotation never written down, or someone on the old server: A stolen or leaked bucket
        token (VPS), step 5). The restored `BACKUP_SIGNING_KEY` is the private half of the
        restored list's first key: when that is not the kept list's first (an archive from before
        a rotation, or from before a theft), put in `BACKUP_SIGNING_KEY` the private half of the
        kept list's first key, from the password manager (Secrets (VPS), Rotation). Never keep a
        restored private key whose public key is not the kept list's first: the backup signs with
        it and checks it against the list's first key, so no night would be sealed and no WAL
        shipped. The pair is checked once the backup image is here, right after step 4. After a
        theft of the signing key, an archive from before the trouble lacks the new key and holds
        the stolen one: both as 2.2 says, and the kept list goes in. `BACKUP_AGE_RECIPIENT`
        becomes the newest backup public key here, whatever the archive held: the new pair's where
        the backup key counts as stolen too (2.2), else the one whose private half is the newest
        in the password manager, as an archive from before a rotation of the backup key names
        the old one (Secrets (VPS), Rotation).

        Then, on a new server, the settings archive's timer, whose drop-in the admin made in step
        1 (First install, step 13), so that every night has a fresh archive. Each archive is
        encrypted to the admin's `BACKUP_RECIPIENT`, so first check that it is that same key: the
        two commands print the same `age1…` key, or the admin puts that key in the conf (root's,
        0644, which holds the public key only) before the timer goes on:

        ```sh
        grep '^BACKUP_RECIPIENT=' /etc/apps/menumesh.conf
        sudo grep '^BACKUP_AGE_RECIPIENT=' /srv/menumesh/.env
        ```

        Then the timer; the second command shows its next run, at 20:20 UTC:

        ```sh
        sudo systemctl enable --now app-config-archive@menumesh.timer
        systemctl list-timers 'app-config-archive@*'
        ```

  3. `sudo app-apply menumesh compose ~/incoming/compose.yml`, from the commit the server last had.
  4. The backup image that `images.env` names, by the admin form with a token on stdin as in First
     install, step 18: `sudo app-deploy menumesh backup <its tag@digest>`. Its switch starts
     `backup` without `db`, which on a new server first starts at step 6, so stop it right after;
     step 6 starts it again, after `db`:

     ```sh
     sudo app-compose menumesh stop backup
     ```

     The deploy sees `backup` healthy within seconds, its healthcheck's first probe coming 2 s
     after the start. If the shipper's first run, at the next full minute, comes before the stop,
     it sends one WAL alert, which wants nothing:
     `[menumesh] WAL is not reaching the bucket (cluster (unknown)): the WAL spool, /wal-spool, is not db's postgres's to write: db makes it so as it starts`.
     Left running, `backup` would send it every hour and fail a night at 20:30 UTC at
     `the list of databases`. The spool the deploy made stays empty, and `db`'s wrapper makes it
     postgres's at step 6. Then the signing pair (step 2.4): a one-off of the backup image with
     `.env`'s values holds `BACKUP_SIGNING_PUBLIC_KEY` and `BACKUP_SIGNING_KEY` to the shapes
     `pnpm vps:secrets` writes, then signs a probe with the private key and checks it with the
     list's first key, as the backup and the shipper do before they sign anything, and prints one
     line of its own and no key (Compose may print its own `Container …` lines around it;
     `--no-deps` keeps `db` from starting):

     ```sh
     sudo app-compose menumesh run --rm --no-deps -T backup sh -c '. /usr/local/share/menumesh/seal.sh; seal_public_keys_ok || { echo "signing pair: BACKUP_SIGNING_PUBLIC_KEY is not one Ed25519 public key or several, as pnpm vps:secrets writes it (base64 SPKI DER, separated by single spaces): put the kept list in as it is" >&2; exit 1; }; seal_private_key_ok || { echo "signing pair: BACKUP_SIGNING_KEY is not an Ed25519 private key, as pnpm vps:secrets writes it (base64 PKCS #8 DER): put in the private half of the first key of the kept list" >&2; exit 1; }; if seal_self_check; then echo "signing pair: BACKUP_SIGNING_KEY signs what the first key of BACKUP_SIGNING_PUBLIC_KEY checks"; else echo "signing pair: BACKUP_SIGNING_KEY does not sign what the first key of BACKUP_SIGNING_PUBLIC_KEY checks, so no night could be sealed and no WAL shipped: put in the private key of that first key" >&2; exit 1; fi'
     ```

     It must print
     `signing pair: BACKUP_SIGNING_KEY signs what the first key of BACKUP_SIGNING_PUBLIC_KEY checks`.
     Anything else is one line on stderr, exit 1, naming the value to mend in `.env` (step 2.4)
     before it runs again; nothing has been signed yet:
     - `signing pair: BACKUP_SIGNING_PUBLIC_KEY is not one Ed25519 public key or several, as pnpm vps:secrets writes it (base64 SPKI DER, separated by single spaces): put the kept list in as it is`:
       the list is not the kept list's line as it is (a doubled space, a space at either end, a
       key cut short, or the file's whole line pasted after the name);
     - `signing pair: BACKUP_SIGNING_KEY is not an Ed25519 private key, as pnpm vps:secrets writes it (base64 PKCS #8 DER): put in the private half of the first key of the kept list`;
     - `signing pair: BACKUP_SIGNING_KEY does not sign what the first key of BACKUP_SIGNING_PUBLIC_KEY checks, so no night could be sealed and no WAL shipped: put in the private key of that first key`:
       a private key of another pair, such as one from before a rotation, or a list shaped as
       keys but not as the kept file has it: its keys out of order (the new key goes first), or
       its first key mistyped. Put the kept list in as it is first.
       A mistyped later key passes this check, and only a restore of that key's nights refuses
       them, as someone else's writing, so compare the list with the kept file's line either way.
       A private key of the right shape that openssl can't load prints openssl's own lines and
       `seal: openssl could not sign probe` before this one, never a key.

  5. The recovery, into new volumes. **First choice, point in time:** `PITR_TARGET` is `latest`, or
     a time before the loss as `YYYY-MM-DDTHH:MM:SSZ` or with an offset such as `+05:30`, at most
     14 days back: for a deletion the minute just before it, and for a bad release a time before
     its deploy began, as its line in `deploys.log` comes only after its migrations ran. That is
     before the first `deploying <ref> to web (menumesh production)` line naming it in
     `sudo journalctl -t app-deploy --utc -o short-iso --no-pager`, of any attempt, `FAILED` and
     `ROLLED BACK` ones included, as the migrations an attempt ran stay applied; or the stamp
     (UTC, `YYYYMMDDTHHMMSSZ`) in the name of the pre-deploy dump that attempt made,
     `/srv/menumesh/predeploy/production-<stamp>-postgres.dump.age`, made before its migrations;
     or, closer, before the first `running migrate on migrate-<sha>` line after that one, as no
     migration runs before it (a `migrate: applied <file>` line comes only after its file
     committed). On a new server, without that journal, it
     is 35 minutes before the first line naming it in the `deploys.log` step 2 unpacked, as
     `app-deploy`'s own limits bound an attempt (300 s for each pull and for the dump, 600 s for
     `migrate`, 120 s for the switch and 120 s for the health wait, twice with a rollback), or
     as the owner's own note of the day has it. After a recovery to a state from before a bad
     release's deploy, a rewind past it or a night from before it (the fallback, below), no
     release made since that deploy began goes out again, ever, and one built from `main` only
     once its harmful migration is made harmless in its own file (step 7).

     It restores the database alone, from the newest sealed night's base and the bucket's signed
     WAL after it. On the same server `db-data` and `wal-spool` go, with everything stopped and
     `db` and `backup` removed (`storage-data` and `db-config` stay: Storage's files and the
     image's settings are not in the WAL; the rehearsal proves this order). If the old server
     still runs, let `backup` ship what waits first (`ls /wal-spool` as in WAL shipping): the
     spool goes with the volume. On a new server the key is in `/run/age-menumesh/identity.txt`
     since 2.3; on the same server it goes there first, with the restore test's lines from the
     first check to `sudo chmod 600`. It comes off at step 9.

     ```sh
     sudo app-compose menumesh stop
     sudo app-compose menumesh rm -sf db backup
     sudo docker volume rm menumesh_db-data menumesh_wal-spool
     sudo app-compose menumesh --profile recover run --rm -e PITR_TARGET=latest -v /run/age-menumesh:/run/age:ro recover-pitr
     ```

     It takes 5 seconds or so on the rehearsal, more on the real size. It refuses a `db-data` that
     is not empty, a run without `PITR_TARGET`, a point later than now or more than 14 days
     back; and a point the bucket's WAL doesn't reach is refused after the replay, with the
     reason (a cut chain names the missing or refused file, a late shipper's 30-minute rule
     says so): recover to an earlier point, or to `latest`. A recovery to `latest` starts from the
     newest night, whose base may lie past the cut, so it need not meet it; after a cut the line
     says so:

     `…: recover to an earlier point, or to latest; if that recovery is cut at <file> too, it ends there only with PITR_ACCEPT_CUT=<file>`

     From a newer night past the cut, a recovery to `latest` goes through without it, and
     `PITR_ACCEPT_CUT` is refused there
     (`PITR_ACCEPT_CUT is <file>, but the chain of WAL files is not cut: run again without it, …`);
     where it meets the same cut, it is refused as below. A run refused once the replay began
     ends with `the recovery stopped after it began to write to db-data`: make `db-data` new
     before the next (`sudo docker volume rm menumesh_db-data`). A recovery to `latest` whose
     chain of WAL files is cut (a WAL file missing or not the backup's, with the backup's WAL after
     it) is refused before it writes anything, since it would end at the cut:

     `pitr: a recovery to latest would end at the cut at <file> and leave out the backup's WAL after it: … nothing was written to db-data`

     Put the bucket's WAL back as the backup wrote it where the bucket kept it (an old version,
     with the admin login: A stolen or leaked bucket token (VPS)) and run it again. Or, to recover
     to the cut and no further, run it again with `-e PITR_ACCEPT_CUT=<file>` too, the file that
     line named: it says `PITR_ACCEPT_CUT is <file>: the recovery ends at the cut, …`, and a
     `PITR_ACCEPT_CUT` with another file, with a point, or with no cut is refused.

     A rewind to a point (a recovery to it, as here) leaves every night whose base ended after
     that point on the timeline it abandoned, and a recovery that takes one of those nights refuses
     it before it writes anything, naming it
     (`… which was left for a later one at …, before the base began`, or `ended`); it never
     passes over one for the night before. So:
     - until a night of the rewind's timeline exists, a recovery to `latest` takes the newest of
       them and is refused: step 9 makes such a night right after a rewind. The refusal needs the
       rewind's history file in the bucket, which reaches `wal/` within a minute or two of step 6:
       a server lost before that leaves the bucket no trace of the rewind, and a recovery to
       `latest` then follows the abandoned timeline to its end and undoes the rewind, as with a
       timeline removed whole (A stolen or leaked bucket token (VPS)), so recover to the rewind's
       point again instead;
     - a point after the base of any of them ended, and before the base of the first night of the
       rewind's timeline ended (on the same server, step 9's), takes one of them and is refused,
       even once that night exists;
     - a point before the rewind's point takes a night from before it and reaches that point on
       the old timeline, short of the fork; a point on the abandoned timeline after the rewind's
       point, up to when the rewind ran, reaches the rewind's point at most, whichever seals are
       out, as the old timeline's WAL after the fork is never replayed: the replay follows the
       rewind's timeline from there and stops before its first transaction, which came when the
       rewind ran. Once the seal of every left night whose base ended before that point is out, it
       ends `done` (a drill `passed`); one still in is taken and refused, as in the bullet above.
       Only the time of its last transaction, which `pitr.sh` prints with it, shows where, as the
       rehearsal shows with the seals aside; where the rewind ran more than 30 minutes after that
       point, and its first WAL file holds no transaction, the late shipper's rule refuses it
       instead (reasoned, not rehearsed). Only a night's logical recovery holds that stretch;
     - to get past them (on a new server that lost the old one before step 9's night, or to a point
       of the second kind), the seal of each night a refusal names leaves `daily/`, kept aside so
       that it can go back (its parts may stay), with the admin login as in A stolen or leaked
       bucket token (VPS), step 3, and the recovery runs again: each run takes the next older
       night, and once every night whose base ended after the rewind's point is out, the newest
       night whose base ended before it recovers to `latest` across the fork, or to a point of the
       second kind on the rewind's timeline (after the rewind ran), as the rehearsal shows. On a
       new server, see step 7 for the release to deploy: the settings archive of step 2 is then
       from before the rewind;
     - the seals go back once a night of the timeline that recovery made exists: put back before
       it, they make a recovery or drill to `latest` refuse again, and a point of the second kind
       takes them again, so take them out again for such a recovery.

     It ends with `point-in-time recovery to <point> done: start db with a new wal-spool …`, the
     live cluster's own settings (what `ALTER SYSTEM` set, which the replay ran without) put back
     for `db`. After a theft of the signing key it has no night to start from until the new key
     signs one, and where the old server may have been reached as root none of that server's
     nights may be taken by a point-in-time recovery, the new key's included: their base and WAL
     carry that server's data folder, whose `postgresql.auto.conf` a recovery puts back for `db`,
     with any file planted beside it. Recover the last night from before the trouble logically
     instead (the fallback, below, with the stolen key's file for that one run when a key of that
     file signed it: A stolen or leaked bucket token (VPS), step 5). Whichever night it took, check
     the one its line `pitr: to <point>, from the night of <id>: …` names against the backup's own
     records, as A stolen or leaked bucket token (VPS), step 2, reads them (on the same server the
     journal's lines and the server's own pings inside the night's window), before step 6 starts
     `db`: one they don't name, but for a night
     that sent no ping, as the monitor alerted that day (A stolen or leaked bucket token (VPS),
     step 2), is a sign of theft, and `db` stays stopped while that section is followed.

     The volumes of a new server are new already, but then Storage's files come only from a night:
     do the logical recovery below first (into the new `storage-data`, `db-data` and `db-config`,
     without starting `db`), then make `db-data` new again
     (`rm -sf db backup`, `docker volume rm menumesh_db-data`) and run the point-in-time recovery
     into it. That two-pass is reasoned, not rehearsed; the rehearsal's rewind keeps
     `storage-data` and `db-config`. A new `db-config` means vault secrets don't decrypt, as in
     the logical recovery.

     **The fallback, a night's logical recovery** of that night, into new volumes, from the one
     folder its age gives, as in the restore test: `daily/` while it is younger than 29 days,
     `monthly/` from then on. On a new server they are new. On the same server the old `db-data`,
     `db-config`, `storage-data` and `wal-spool` go first, with everything stopped, once the
     containers that hold them are gone, `backup` included (it reads `storage-data` and ships from
     `wal-spool`); recovering onto a new server instead keeps them:

     ```sh
     sudo app-compose menumesh stop
     sudo app-compose menumesh rm -sf db storage backup
     sudo docker volume rm menumesh_db-data menumesh_db-config menumesh_storage-data menumesh_wal-spool
     ```

     Then, on either server:

     ```sh
     sudo app-compose menumesh --profile recover run --rm -e RESTORE_STAMP=<id> -v /run/age-menumesh:/run/age:ro recover
     sudo app-compose menumesh --profile recover rm -sf recover-db
     ```

     A night from before a theft of the signing key (step 2.2) that the stolen key, or an older
     key that may have leaked, signed is refused by `.env`'s list, which no longer holds that key:
     its versions of before the trouble made current first, as in step 2.1, give it the stolen
     key's file's list for that one run, quoted as it may hold several keys, and never put that
     list back in `.env`. These two take the place of the two above, and a restore test of that
     night takes the same two `-e`:

     ```sh
     sudo app-compose menumesh --profile recover run --rm -e RESTORE_STAMP=<id> -e "BACKUP_SIGNING_PUBLIC_KEY=<the stolen key's file's list>" -v /run/age-menumesh:/run/age:ro recover
     sudo app-compose menumesh --profile recover rm -sf recover-db
     ```

     One that an older key of the kept list signed is recovered with `.env`'s list, as any night,
     with the two above (its versions of before the trouble made current first all the same):
     the stolen key's file refuses it.

     It refuses while `db` runs, onto `db`'s old cluster and onto old Storage files, and stops at a
     night no backup made (a psql command in its roles, a manifest line a backup doesn't write, a
     link in its Storage archive, this one before anything is written), and without
     `RESTORE_STAMP` it refuses to run at all; it ends with `recovery of <id> done`. One that stops
     after `restore: roles` says `stopped after it began to write`: part of the night is in the
     volumes, so all three go again, as above, before another night is recovered.

  6. `wal-spool` must be new after any recovery before `db` starts, as step 5 makes it on the same
     server: an old spool with files waiting and a new cluster stops the shipper, with an alert at
     once (a changed identifier), and nothing mixes. Then `sudo app-compose menumesh up -d db`,
     which finds the cluster and skips its init (after a point-in-time recovery it archives the
     new timeline: its history file reaches `wal/` within a minute or two), then
     `sudo app-compose menumesh up -d auth rest realtime storage api-gw backup` (on a new server
     this starts `backup`, stopped since step 4, after `db`).
  7. Production's image, by the admin form, and staging's; then
     `sudo app-compose menumesh up -d scheduler scheduler-staging`. Production's release follows
     from the recovered state, whatever kind of recovery brought it back, in this order:

     1. **The release live then**: the one live at the recovered state's last transaction, a
        night's stamp, the point, or after `latest` the last transaction `pitr.sh` printed,
        deployed without a migrate reference, as the database already holds its migrations.
        After a recovery to `latest` on the same server, unless it ended at a cut
        (`PITR_ACCEPT_CUT`) or before `deploys.log`'s last production line (as when WAL stopped
        reaching the bucket before the loss), that is the release `images.env`'s `WEB_IMAGE`
        names, never with the image its `MIGRATE_IMAGE` names, which can still be that of a
        release a rewind undid, since a rollback by hand passes no migrate reference: its
        migrate run would apply that release's migrations again. Otherwise it is the new image
        of the last production line of `deploys.log` before that time. On the same server that
        is the server's own `deploys.log`, as `images.env` is the server's own file, which names
        any release made since, whose migrations the recovered state lacks: after a night, the
        last production line of `deploys.log` before the night's stamp. On a new server it is
        the `deploys.log` step 2 unpacked, which ends at its archive, made at 20:20 UTC: after a
        night's logical recovery, it is the release `WEB_IMAGE` names in the `images.env` that
        step 2 unpacked from that night's own settings archive, and a release made since the
        archive is only in the owner's own notes of each deploy since it. After a rewind to a point
        before a release, such as the bad release it undid, it is the release before it, the last
        production line of `deploys.log` before that point, and never the entry of `images.env` that
        the rewind undid: that file still names the release, whose migrate run would apply its
        migrations again and switch `web` back to it. So too when a rewind past a release came after
        the night whose settings archive step 2 unpacked, as on a new server that took the way past
        the nights a rewind left (step 5): that archive's `images.env` and `deploys.log` still name
        the release the rewind undid, so production's is the release before it, the last production
        line of the archive's `deploys.log` before the rewind's point.

        `deploys.log` is `/srv/menumesh/deploys.log`, on a new server the one step 2 unpacked,
        and no script cuts it, so it still names an old night's release. Its lines are in UTC,
        each image as `<tag>@sha256:<digest>`:
        `2026-12-17T04:30:12Z production web <old> -> <new> by ops`. Compare them with the
        night's stamp, or with the point in UTC, as `pitr.sh` prints it in brackets after a
        point given with an offset, and with the last transaction it prints, in UTC too. On a new
        server the owner's notes count a release as live at a time, or as gone live since it, by the
        time it went live, as these lines do; step 5's bound goes by the time its deploy began. A
        line with `FAILED` or `ROLLED BACK` after its two images never left the new one live: the
        release is its old one. An image no longer on the server, as on any new server or two
        releases back on the same one, needs the token of Production, step 2 (Deploys on the VPS),
        and its `sudo -v` before and `unset PAT` after, but not its migrate reference: without a
        token `app-deploy` stops at `couldn't pull …` and switches nothing.

        ```sh
        sudo -v
        read -rsp 'Paste the token, then Enter: ' PAT && echo && printf '%s\n' "$PAT" | sudo app-deploy menumesh production \
          prod-vX.Y.Z@sha256:<digest>
        unset PAT
        ```

     2. **From before a bad release's deploy**: where the recovered state is from before a bad
        release's deploy began, or at least before its migrations ran (step 5), whatever kind of
        recovery brought it back, a rewind past it, a night from before it, or `latest` that
        ended at a cut before it, no release made since that deploy began goes out again, ever,
        as each holds that release's migrations, and neither does any release built from `main`
        until the harmful migration is made harmless in its own file, under its own version
        (Database migrations). Never delete the file: hosted staging's history holds that version,
        and `migrate.sh` refuses a database with a version its image lacks (exit 2). In 3 the
        release that stayed live is then the one live just before that deploy began, read from
        `deploys.log` as in 1.

     3. **The release that stayed live**: if a release went live since the recovered state's
        time and stayed live, the newest of them goes out again by Production, step 2, with its
        own migrate reference, the one its **VPS release** run printed: its migrate run applies
        every migration the recovered database lacks, the older releases' among them. On the
        same server that is the release `images.env`'s `WEB_IMAGE` named before step 7's deploy,
        the new image of the last production line of `deploys.log` before step 7's deploy
        that is neither `FAILED` nor `ROLLED BACK` (the old image of step 7's own line), when
        that line is later than that time; on a new server, the one the owner's own notes of each
        deploy since step 2's archive leave live, step 7's own not counted, or with none since, the
        one that archive's `deploys.log` leaves live, read as on the same server, when it went live
        later than that time, never the **VPS release** runs alone, which list each release built,
        not whether it stayed live. One older than step 1's, as after a rollback by hand since, goes
        out as step 1's did instead, without a migrate reference, as the database holds step 1's
        migrations. If none did, or it is step 1's own, step 1's deploy is all.

  8. The edge, by the admin: the redaction file right after step 1's conf (First install, step 9),
     then new certificates from fresh CSRs, `aop-ca.pem`, `aop-client.pem` and `edge.env` from the
     password manager, the two `.pem` files given First install, step 8's `0 CR` check first,
     in First install, step 11's order: MenuMesh's two lines merged into the new server's
     `edge.env` through that step's copy, newline guard and `cat >>`, its check of the names
     and lengths and its install and shred, unless that check, run on the copy first, shows
     them there already; then Caddy's recreate and its checks, as there. Before the `edge.env` lines
     comes that step's check of the server team's latest confirmation: on a rebuilt server their
     edge comes back first, their digest pin of Caddy included, and their confirmation then names
     the commit and gives the values the check takes. `SAME` goes on, and on `DIFFERENT` their chat
     is asked as there, giving the live values as the lines print them, the confirmation's values
     and its commit. Then the site file from this repository, the leak test, and DNS to the new
     address. The origin pulls' CA and client certificate stay as they were, the client pair at
     Cloudflare too.
  9. The key off the ramfs, with the restore test's closing lines (`rm -f` and `umount`, then
     `rmdir` printing nothing), then a settings archive and `backup.sh` run once by hand, so that
     a night of the new state exists, its base and its archive sealed (Last night's backup):

     ```sh
     sudo systemctl start app-config-archive@menumesh.service
     sudo app-compose menumesh run --rm --no-deps -T backup /usr/local/bin/backup.sh
     ```

     Then a restore test and a point-in-time drill after the next night.

  A recovery does not bring back what no backup holds: pgsodium's root key (vault secrets come back
  but do not decrypt; the app keeps none) and a few extension settings MenuMesh doesn't use
  (docs/DECISIONS.md VPS-40). A logical recovery also rewinds the database to its night; the
  point-in-time one does not, and a rewind to a time before the last night's base ended makes the
  drill and a recovery to `latest` fail until that run of `backup.sh`.

### A stolen or leaked bucket token (VPS)

The bucket's API token is in the server's `.env`. Whoever holds it can list and read the bucket and
add objects to it, and replace or delete any object its locks don't hold (First install, step 2).
It does not hold the signing key, which is on the server only, so an object it adds is refused
by every restore, however well it is encrypted: each night is read through its seal, and each
WAL file is taken only if the signature in its name verifies (docs/DECISIONS.md VPS-43). What the
holder can still do is delete what no lock holds, flood the bucket with names (a recovery then
refuses past 2,048 names in a WAL folder), plant one of tonight's names first so the night fails
where the locks refuse overwrites (in `monthly/`, one of its copy's names or its record's, which
stops that night's copy, every night it is done: Last night's backup), and make the month's copy
repeat. Where the bucket keeps versions, objects of a month's copy's sizes put over its parts
pass the job's check for them, and only a restore refuses them, by their sha256. Where no lock
holds `wal/`, a timeline that a rewind began, removed whole (its history file with all its WAL),
leaves a recovery to `latest` nothing to tell it by: it follows the abandoned timeline and undoes
the rewind, so lock `wal/` (First install, step 2), or make the removed versions current again
first. Take it as stolen when a restore, or `pnpm vps:verify-night` on a downloaded night, prints
`is not signed by the backup's key`,
`is not the part the backup sealed` or `is not in the seal`, when a restore prints
`backslash commands are restricted` or `holds links or special files`, when a drill or recovery
prints `the chain of WAL files is cut`, when a night stops with `someone else wrote to the bucket`,
when a step of the month's copy fails on a lock's refusal, or at the same step night after night
(Last night's backup), when the WAL alert says a lock refuses what the shipper writes, when a
restore test, drill or recovery takes a night that none of the backup's own records names (on the
same server the journal's lines and the backup monitor's pings from the server's own address
inside the night's window, never a Telegram message; after a rebuild, those pings alone:
step 2), names one stamped later
than now (`restore: not taking the night of <id>, stamped later than now`), or passes over a night
(`pitr: not taking the night of <id>: its seal …, so it is not the backup's`) or WAL objects
(`<n> objects passed over, not the backup's`, n above 0, or once a key has left the list, n above
what the first drill since printed) as not the backup's, when the
bucket holds names the backup never writes, or when the token was seen anywhere it shouldn't be. A
flood of names slows every listing; a large one can stop the job's check for the month's copy,
failing each night after its uploads with the alert, and the restore test unasked, while a named
restore lists nothing.

1. **Rotate the token** with the bucket's admin login, never on the server: a new token for this
   bucket only, into `.env`, then `sudo app-compose menumesh up -d backup` (Rotation), and the old
   token revoked. Nothing more can be written with it.

2. **Check the bucket's nights** by their seals. The backup's own lines name its nights: each
   `backup <id>: …` line in the journal a whole night, as the backup monitor's log does, and each
   `[menumesh] backup failed (exit …) at <id>: …` line a night that failed, its seal up or not:

   ```sh
   sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=backup --since -180d --utc -o short-iso --no-pager
   ```

   Such a line, an alert or a ping only keeps the night it names, and never condemns one: a leaked
   `.env` holds the bot's token and the monitor's address, root can write or empty the journal, a
   rebuilt server's journal begins at the rebuild, and a night stopped after its seal has none. So
   nothing goes because no line names it, or because an alert names it. Every other id in `daily/`
   and `monthly/` is judged by its seal alone. Download its `seal-<id>.txt` and
   `config-<id>.tar.age` from that folder into an empty folder, as in Disaster recovery, step 2.1,
   with the provider's download, byte for byte and never from a text preview, and check that the
   seal's size is the one the bucket lists (else download it again). Then check them on the owner's
   machine as in step 2.2, with the kept list's file, then, if that refuses the seal, with each
   stolen key's file kept (one for each theft: step 5):

   ```sh
   pnpm vps:verify-night <id> <folder> --keys <the list's file>
   ```

   Only a seal that every list refuses, as
   `its seal (seal-<id>.txt) is signed by none of BACKUP_SIGNING_PUBLIC_KEY's keys` or for its form
   (any other words after `its seal (seal-<id>.txt)`, which a copy saved with CRLF line ends or cut
   short gets too: hence the size), is the token holder's: delete it, or, where the bucket kept an
   older version of it that a list verifies, make that one current again instead (after a leaked
   `.env`, step 5, only a version from before the trouble, as the stolen key could sign a later
   one). Its record and parts stay, as they may be the backup's: a cost only, until the backup's
   own removal, as does an id with no seal at all. A pass, or a refusal past the seal (of the
   settings archive or a part), means a key of a list signed its seal: that id stays. Names the
   backup never writes, and floods, are the holder's, in any folder. A part put over its own is
   refused by its seal, and a WAL file put over its own by its signature, so that night can't be
   restored, nor the WAL replayed past that file, until its older version is made current again
   (the restore test, step 4, names the part, and a cut chain the file). The drill passes over any
   other name in `wal/` whose signature does not verify (it names how many): a cost only.

   Where the bucket keeps versions (versioning, or S3 Object Lock), list each folder's versions too,
   delete markers among them, with the admin login in the provider's dashboard: the backup writes
   each name once, so a name with more than one version, or a delete marker, is one someone else
   wrote over or deleted, but for the backup's own removal, which in a night's run removes what
   went up more than 30 days before in `daily/`, 366 days before in `monthly/` and 15 in `wal/`,
   never a history file. A delete marker over such a version, set during a night's run (from its
   stamp to its line in the journal), is that removal and stays, as does one over such a version
   set at another time, which took only what the next night takes, and one with no version left
   under it. Only a marker over a younger version or a history file, or a second version not alike
   byte for byte, is someone else's.

   For each such name, whether or not a line keeps its night, make current again, with the admin
   login, its version that is the backup's: for a seal, the one that went up in the backup's own
   run, by its upload time against the night's stamp and its line in the journal, and that a list
   verifies as above (by a stolen key's file only for a night from before its theft; after a leaked
   `.env`, step 5, only a version from before the trouble); for a part, the one whose size and
   sha256 its night's seal lists (`pnpm vps:verify-night` checks it, the seal and the settings
   archive beside it); for a WAL file, its first, as nobody can name one before its upload (a cut
   chain names one written over or deleted). Delete what someone else put over it to make it
   current, where the provider allows, rather than copy it, which puts it up anew: a recovery to a
   point past a WAL file so copied, and more than 30 minutes before the copy, ends its chain there
   and is refused (docs/DECISIONS.md VPS-100). Two versions of a seal that a list verifies, not
   alike byte for byte, mean a key of that list signed one the backup never wrote: take that key
   for stolen (step 5), after which only a version from before the trouble counts.
   A line only keeps an id from going, never a version put over the backup's: step 4 then finds the
   night it tests whole.

   A seal a list verifies that no record of the backup names means, where those records are whole
   and reach its stamp (no reach as root, and not a night that sent no ping, killed or failed after
   its seal or its ping lost, as the monitor alerted that day unless a run by hand pinged first: on
   the same server the journal's failure line names a failed one, and after a rebuild a night of the
   old server's stamped from a nightly's 20:30 UTC to the next, where no ping from its address names
   a night of that stamp (a run by hand's ping names its own, stamped at another time, and does not
   count), is judged by its seal alone and is no sign of theft), that a
   key of that list signed a night the backup never ran: take that key for stolen (step 5). On the
   same server those records are the journal's lines above, over its 180 days, or from the first
   line the command prints where it holds less (a full journal or a vacuum cuts it short:
   hostwatch's daily `journal:` line gives its oldest line), never a Telegram message, and the
   backup monitor's pings from the server's own address inside the night's window (from its stamp to
   a day after it, so a long base's late ping counts), which none can send without root, so a
   night whose line journald dropped to its rate limit is named all the same; only where the journal
   can't reach, after a rebuild, those pings alone, the server's own address being the old server's
   for nights before the rebuild, as sub-step 4 reads them. Such a ping names its own night and the
   month's copy its line names. An older month's copy, stamped before the records reach, is judged
   by its seal alone and is no sign of theft. A ping from elsewhere, two `backup` pings naming
   different ids in one night's window but for a run by hand, or an alert naming a night inside the
   journal's reach that the journal does not name, on a day journald dropped no lines (hostwatch's
   daily `suppressed:` line), is itself a sign the `.env` leaked (step 5). To find which key of a
   list of several signed a seal, check it with each key of the list alone, in a file of one key
   each: only the signer's gets past the seal, the others print
   `is signed by none of BACKUP_SIGNING_PUBLIC_KEY's keys`. Where that is not the list's first key,
   as from an old copy of `.env`, each other key of the list whose private half was on the server
   since the trouble could have begun, the first among them, goes into the stolen key's file with it
   (step 5). That id stays all the same, as any whose seal a list verifies.

3. **Remove what the token holder wrote**, with the admin login, off the server: lift the lock rule
   of the folder that holds it, delete only what step 2 found to be the holder's (seals every list
   refuses, names the backup never writes, floods), or make its older version current where step 2
   says so, and put the rule back as it was (29 days on `daily/`, 365 on `monthly/`, 15 on `wal/`).
   The backup's own nights, month's copies and WAL stay. Where root may have reached the
   server (step 5), lift no lock while a token that server held or could read is valid: this step
   waits for sub-step 5's rebuild, once step 1's token is revoked and the only token that can write
   or delete is the rebuilt server's, which the reached one never held; and step 2 is done again
   first, its versions among them, as root could write with step 1's token until then.

4. **A restore test of a named night**, the newest the journal names, with
   `-e RESTORE_STAMP=<id>` (Backups and restore (VPS)), then the point-in-time drill. Record the
   date, what was found, what was removed and the result. Where root may have reached the server
   (step 5), they run on the rebuilt server only, not here: both put the backup key's private half
   on the server, which root may still hold.

5. **If the server itself may have been reached** (a leaked `.env`, not only the token), the
   signing key was reachable too, and with it a holder could sign a night or a WAL file under any
   name, or over a night's own where no lock refuses it. A base of their own cluster, sealed so,
   would be replayed into `db-data` by a point-in-time recovery, which has none of a logical
   restore's guards. The leaked `.env` also held what the backup's own records go through, its
   heartbeat addresses and the Telegram bot's token: with them a holder can post a
   `backup <id>: …` line of a night of their own to the backup monitor, as if the backup had run
   it. And the leaked `.env` leaked every value in it: besides the backup's, both cron secrets,
   the schedulers' heartbeat addresses, hosted staging's pooler login (`STAGING_DB_*`) and, in a
   planned window not rehearsed yet, the API keys' set and `POSTGRES_PASSWORD` go new, each by its
   step in Secrets (VPS), Rotation. Where root may have reached the server, no private key that
   outlives the rebuild (sub-step 5) goes on it: step 4's restore test and drill, the two that
   close Rotation's signing key step, and sub-step 4's recovery and restore test put the backup
   key's private half on its ramfs, so they run on the rebuilt server only. So, with the token and
   the bucket's admin steps above (step 3, where root may have reached the server, only after
   sub-step 5's rebuild):

   1. **The signing key**, rotated with the stolen key out of the list at once (Secrets (VPS),
      Rotation): in `BACKUP_SIGNING_KEY` the new private key, which also goes into the password
      manager, and in `BACKUP_SIGNING_PUBLIC_KEY` the new public key first, then each older key of
      the list whose private half had left the server before the trouble could have begun (it
      left at the rotation that replaced it), never the stolen key. The same line takes the kept
      list's place in its file of its own beside the age key. The stolen key and every other key of
      the list whose private half was on the server since the trouble could have begun, the list's
      first among them, are kept apart, as
      `BACKUP_SIGNING_PUBLIC_KEY=<the stolen key> <each key of the list it does not keep>` in a file
      of their own marked stolen, never in the kept list's file or the age key's: from then on no
      restore, drill or point-in-time recovery takes a night or a WAL file one of them signed, the
      real ones included, unless that file's list is given for one run.

   2. **The backup's records.** First copy the backup monitor's log off it, each ping's time,
      address and line: a monitor keeps only its newest pings, and the leaked address lets its
      holder push the old ones out. Then a new address for `HEARTBEAT_BACKUP_URL` and for
      `HEARTBEAT_WAL_URL` (new monitors, the old ones kept for their logs) and a new token for the
      Telegram bot, into `.env` with the bucket's new token (Rotation). Check the pair (Disaster
      recovery, step 4, its one-off), then `up -d backup`.

   3. **A night of the new key**: a settings archive of the rotated `.env`, its journal line, and
      `backup.sh` once by hand (Last night's backup), so that a night of the new key exists with
      that archive sealed:

      ```sh
      sudo systemctl start app-config-archive@menumesh.service
      sudo journalctl -t app-config-archive --since -10min --no-pager
      sudo app-compose menumesh run --rm --no-deps -T backup /usr/local/bin/backup.sh
      ```

      The journal shows
      `menumesh: archived … into config-<stamp>.tar.age (<bytes> bytes), newest 3 kept`.
      Without a fresh archive the night fails (`the settings archive … is more than 2 hours old`)
      and seals none, and on a new server no night would then pass Disaster recovery, step 2. No
      copy the stolen key recorded counts once it is out of the list, so the first night of the new
      key makes the month's copy again and prints
      `backup <id>: kept in monthly/ as the month's copy`, then
      `backup <id>: 6 parts, <n> bytes, kept in monthly/ as the month's copy`, unless an older key
      the list still holds recorded this month's copy (before a rotation this month): it then
      names that copy instead,
      `backup <id>: 6 parts, <n> bytes, the month's copy is <id of the copy>`, and a night of the
      1st copies itself all the same. A point-in-time recovery, and on a new server Disaster
      recovery, step 2, with the kept list, start from it or from a later night of the new key.

   4. **A night from before the trouble**, for a recovery before the night of the new key exists,
      or to a point before it: a night's logical recovery (Disaster recovery, step 5, the
      fallback) of the last night from before the trouble could have begun. Name it only from
      records made before the trouble could have begun: a ping the backup monitor received then,
      from the server's own address and inside its night (from its stamp to a day after it, so a
      long base's late ping counts), or
      the old server's journal from then, unless root may have reached the server, as root can write
      the journal; never a ping received since. Two `backup` lines naming different ids in one
      night's window but for a run by hand, or an id that no record from before names, mean a night
      of the thief's: take the night before it. Where the bucket keeps versions, make the versions
      of that night's objects that went up before the trouble (its seal, its settings archive and
      its parts) the current ones again, with the admin login, before anything of it is downloaded
      or recovered: one signed with the stolen key could have been put over each, and the stolen
      key's file would take it. Then recover it, when a key of that file signed it, with that file's
      list given for that one run, quoted as it may hold several keys, and never put back in `.env`:

      ```sh
      sudo app-compose menumesh --profile recover run --rm -e RESTORE_STAMP=<id> -e "BACKUP_SIGNING_PUBLIC_KEY=<the stolen key's file's list>" -v /run/age-menumesh:/run/age:ro recover
      ```

      Its restore test, in step 4, takes the same two `-e`. That file is for such nights alone:
      one that an older key of the kept list signed is recovered with `.env`'s list, as any night
      (Disaster recovery, step 5, the fallback), and the stolen key's file refuses it. Where root
      may have reached the server, this recovery and its restore test run on the rebuilt server
      only (sub-step 5), as both put the backup key's private half on it.

   5. **If root may have reached the server**, nothing it made after the trouble could have begun
      is trusted, not only the settings archive of sub-step 3's night: that night's base and WAL
      carry the server's data folder (a point-in-time recovery puts its `postgresql.auto.conf`
      back for `db`, and any file planted beside it comes back too), and the new key itself, with
      the new token and addresses of sub-step 2, went into that server's `.env`. So the server is
      rebuilt (Disaster recovery). On the new one the night of sub-step 4 is checked (Disaster
      recovery, step 2) and recovered logically (Disaster recovery, step 5, the fallback), with
      the stolen key's file and its list for one run where a key of that file signed it, and
      never by a point-in-time recovery from the reached server's nights. The new server gets a
      fresh signing pair, from a fresh `pnpm vps:secrets --out <new folder>` on the owner's machine
      (those two values only, as in Rotation), put in at Disaster recovery, step 2.4: its list, in
      `.env` and in the kept list's file, is the fresh key first, then the older keys of sub-step 1
      (none when the backup key counts as stolen too, below), without the key the reached server
      held, which goes into no list and not into the stolen key's file, and no night that key
      signed is used. The bucket's token goes new once more, into the rebuilt server's `.env`
      alone, and step 1's token is revoked before Disaster recovery, step 2, reads the bucket: root
      could read it in the reached server's `.env`, and with it put a night of the stolen key over
      the versions step 2.1 makes current, or delete under a lock step 3 lifts, so only then is
      step 2 done again, its versions among them, and only then does step 3 lift a lock. From the
      revocation until Disaster recovery, step 8, moves the DNS, the reached server's shipper
      alerts every hour that `the upload of <walfile> to the bucket failed (rclone)`, its nightly
      backup fails at `reaching the bucket`, and sub-step 2's monitors alert: that is expected,
      and it gets no token. The heartbeat addresses and the bot's token go new once more too,
      and what else the reached server held is Rotation's (Secrets (VPS)).

      If the backup key's private half was on that server since the trouble could have begun (a
      monthly restore test or drill, a recovery, step 4), the backup key counts as stolen too: it
      opens the settings archives of the nights each older key signed, and their `.env` holds that
      key's private half. So the new server also gets a new backup pair, made as in First install,
      step 1, before Disaster recovery begins: its public key goes to the admin for
      `BACKUP_RECIPIENT` at Disaster recovery, step 1, and into `.env`'s `BACKUP_AGE_RECIPIENT` at
      step 2.4, before 2.4 checks the admin's conf and enables the settings archive's timer and
      before step 6 starts `backup`, so that nothing the new server makes is encrypted to the stolen
      key. The old private key is kept offline for the old backups, the night of sub-step 4 among
      them, which only it opens (it is the one on the rebuilt server's ramfs for that night); and
      every older key of sub-step 1 goes into the stolen key's file, not the rebuilt list.

### Logs and alerts (VPS)

Every container logs to journald, the server's default, and since 1 January 2027 the journal keeps
a line 366 to 373 days (docs/DECISIONS.md VPS-173; 180 to 187 before). The privacy text must say
how long: its 180 to 187 days, one year from May 2027, holds until then, as the oldest line, of 11
November 2026, passes 187 days only in mid-May.

```sh
sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh --since -1h -o cat --no-pager
sudo journalctl COM_DOCKER_COMPOSE_PROJECT=menumesh COM_DOCKER_COMPOSE_SERVICE=db --since -1d -o cat --no-pager
sudo journalctl -t app-deploy --since -1d --utc -o short-iso --no-pager
sudo journalctl -t app-config-archive --since yesterday --no-pager
sudo journalctl CONTAINER_NAME=edge-caddy-1 --since -1h -o cat | grep menumesh.in
```

- **The budget** is `LOG_LINE_BUDGET=45000` lines a day for the project, Caddy's lines for
  MenuMesh's hosts included; hostwatch's daily report counts them. The stack writes nothing while
  idle, boards open or not, so lines come from events (measured in the rehearsal): a web start 5, a
  database restart about 200, a failed sign-in or code 1, a QR code that doesn't work 2 a view, a
  gateway error 1, a minute call without a 200 1. A day over budget means an error loop (find it
  with the commands above) or a noisy successful route (`log_skip` it in the site file).
- **Never in a line:** statement text or DETAIL from the database, query strings (Envoy and Caddy
  drop them), tokens and keys (the scripts print none), a visitor's address in Caddy's lines, and
  `/t/<token>` (redacted to `/t/_`). Auth's lines for failed sign-ins, failed codes and 429s do hold
  the visitor's address.
- **Alerts that concern MenuMesh:** hostwatch's (every 5 minutes, on Telegram, and its daily
  report): a container unhealthy (`web` in a database outage, the scheduler 12 to 13 minutes without
  an answered minute call), restarts (Realtime restarts once after a database stop), memory kills
  and the memory sum, lines over budget, the redaction file missing, `BACKUP_RECIPIENT` and
  `BACKUP_AGE_RECIPIENT` differing, `app-config-archive@menumesh.timer` not enabled, a certificate
  near expiry and an edge config that no longer validates. Also `app-deploy`'s rollback alerts, the
  backup's own Telegram line, the heartbeat monitors and Sentry. Auth's "rate limiting is not
  applied" or "error processing Sb-Forwarded-For" warnings mean a call without the visitor's
  address: a bug to fix (VPS-4).
- **WAL alerts** (the `backup` service's Telegram line, at most one an hour, and one line when it
  is over): `[menumesh] WAL is not reaching the bucket (cluster <id>): <reasons>`; the tool's own
  first lines are in the journal. After 10 minutes of waiting:
  - `the oldest WAL file waited N minutes, M wait now`: the bucket, its token or a lock on `wal/`
    refuses or can't be reached. Check the bucket and the token (Rotation), and that no lock rule
    refuses a new object under `wal/`. Nothing is lost while the spool and the outbox fill (an
    outbox file is about 1 KiB idle); they drain, oldest first, once it works.
  - `db's archiver has failed for N minutes`: `db` can't copy into `/wal-spool` (full disk,
    wrong owner). Look at `pg_stat_archiver` (WAL shipping, above) and the disk. A full disk wants
    the owner: free it at once, since `db` keeps its own WAL while it can't archive. The shipper
    sends this from a full disk too: its own files are in the `backup` service's 16 MiB tmpfs at
    `/tmp`, where it also keeps its record while the spool takes no write.
  - A WAL file that can't be compressed, encrypted, put in the outbox, read, signed or uploaded, or
    `db's system identifier, <id>, could not be kept in /wal-spool/.ship` (when the shipper takes a
    new identifier, as on its first run on a new spool): almost always a full disk or the signing
    key.

  At once, because no wait mends them: `db archives no WAL` (`archive_mode` off: a `db` started
  with a command other than the compose file's); the spool is not postgres's to write (the
  volume's owner: restart `db` so its wrapper fixes it; once in Disaster recovery's step 4 on a
  new server, before `db` exists, it is expected); a variable not set;
  `BACKUP_SIGNING_PUBLIC_KEY is not one Ed25519 public key or several, …`,
  `BACKUP_SIGNING_KEY is not an Ed25519 private key, …` or
  `BACKUP_SIGNING_KEY does not sign what BACKUP_SIGNING_PUBLIC_KEY's first key checks` (a value
  in `.env`, which the check of Disaster recovery, step 4, names too); a segment of another
  cluster, `db`'s identifier changed while files wait, or an outbox without a kept identifier: a
  recovery or a new `db-data` without a new `wal-spool`. The spool is made new with `db` and
  `backup` both gone, as both mount it and Docker removes no volume a container holds. That takes
  the database down for about a minute and drops what waits, and `db`'s wrapper makes the new
  volume postgres's:

  ```sh
  sudo app-compose menumesh rm -sf backup db
  sudo docker volume rm menumesh_wal-spool
  sudo app-compose menumesh up -d db
  sudo app-compose menumesh up -d backup
  ```

  What waits includes the new cluster's own WAL since `db` started, so a base taken before this has
  a cut chain until the next night: make a settings archive and run `backup.sh` right after (Last
  night's backup):

  ```sh
  sudo systemctl start app-config-archive@menumesh.service
  sudo app-compose menumesh run --rm --no-deps -T backup /usr/local/bin/backup.sh
  ```

  `HEARTBEAT_WAL_URL` silent for 15 minutes means the shipper isn't running (`backup` down or its
  crond stuck: `ps`, then `up -d backup`) when nothing else says so, or that one of the alerts
  above holds, such as `db`'s archiver failing on a full disk, whose alert comes first. For a
  stopped `backup` that silence is the only signal: hostwatch reads only running containers.
  **A dead shipper fills the spool by about 0.94 GiB an hour**, a whole 16 MiB file for each minute
  that wrote anything (every minute here). The spool is on the server's one root filesystem
  (193 G), with every volume, the journal and both apps' Postgres. From the 6% used on 2026-11-21,
  hostwatch warns at 80% of `/` after about 6 days and is critical at 90% after about 7,
  `app-deploy` refuses both apps' deploys once under 5 GiB is free, after about 7.4, and then the
  disk is full for everyone. A running `backup` whose shipper sends nothing turns unhealthy long
  before: its healthcheck (`wal-health.sh`) fails once a WAL file has waited over 20 minutes,
  nothing has gone up for 10 and the container has seen it so for 10 more, about 33 minutes after
  the last upload (the WAL alert comes after about 10), and hostwatch reports it within its next
  5-minute run. Bring `backup` back at once (it drains oldest first). One line,
  `[menumesh] WAL shipping resumed (cluster <id>)`, says it is healthy again.

### Checking the kit here

Each needs only Docker Desktop, runs throwaway containers named `menumesh-kit-*` or the project
`menumesh-rehearsal`, publishes on `127.0.0.1` only, and calls no outside service. The local
Supabase stack is only ever read.

- `pnpm test` pins what each kit file must keep (`tests/unit/vps-kit.test.ts`,
  `tests/unit/vps-secrets.test.ts`), what `pnpm vps:verify-night` takes and refuses
  (`tests/unit/vps-verify-night.test.ts`), what `pnpm vps:probe` checks and refuses, against a
  stand-in edge (`tests/unit/vps-probe.test.ts`), what the first-admin tool asks of a stand-in app
  and gateway and prints, and the values file its maker writes
  (`tests/unit/vps-first-admin.test.ts`), and the steps of this runbook that no script runs, such
  as the settings archive before each `backup.sh` by hand, the signing pair's check, the release a
  recovery deploys, the steps after a theft of the signing key and the cut-over's order
  (`tests/unit/vps-runbook.test.ts`).
- `pnpm vps:check` (about 20 s, and 46 s more the first time, for its checker image) runs the
  server's own `app-apply` checks on `deploy/vps/` as root in a throwaway container, then the
  contract's rules, Caddy's and Envoy's validation and shellcheck. Run it after any change under
  `deploy/vps/` and before every install.
- `pnpm vps:edge` (about 10 s) puts the site file in the server's Caddy tree, in front of stub apps
  on `127.0.0.1:8443`, and tests how it answers. Run it after any change under `deploy/vps/edge/`.
- `pnpm vps:rehearse [--fresh] [--rebuild]` (2 to 4 minutes, 6 to 8 from empty since it watches
  the WAL ship for 3 minutes) runs the whole stack as the server would, as project
  `menumesh-rehearsal`, with throwaway secrets in `.vps-rehearsal/` (gitignored):
  the app on `http://localhost:3300` and the gateway on `http://127.0.0.1:8300`. It needs 6 GiB
  available in Docker Desktop's VM. Its step 8 runs `deploy/vps/tools/first-admin.mjs` in `web` as
  the owner runs it on the server, behind the values file `first-admin-values.mjs` makes on its
  stdin and with no `-e` (The first platform admin (production)), the seed's platform admin set
  aside meanwhile, and follows the link through the join page to a sign-in with the new password;
  then the seed's admin is back. A rerun keeps the stack, its secrets and an image nothing changed
  for; `--fresh` starts over with new secrets and empty volumes; `--rebuild` builds every image. A
  look inside:

  ```sh
  docker compose -p menumesh-rehearsal --project-directory .vps-rehearsal \
    -f .vps-rehearsal/compose.yml -f deploy/vps/local/compose.rehearsal.yml \
    --env-file .vps-rehearsal/.env --env-file .vps-rehearsal/images.env ps
  ```

  The smoke tests run against it with `SMOKE_URL=http://localhost:3300` and `EXPECTED_VERSION` set
  to the web image's revision:

  ```sh
  docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' menumesh-web:rehearsal
  ```

  A Playwright subset ran by hand with `E2E_PORT=3300` and the rehearsal's address and keys in the
  environment, through a copy of `playwright.config.ts` without its `webServer`; specs that need the
  mock APIs can't run against it.

- `pnpm vps:backup-test` (about 35 minutes, on a running rehearsal) runs the shipper and the
  nightly backup into a local S3, then the restores and the point-in-time recovery: WAL shipped and
  signed, a shipper outage with its alert and its "resumed", the shipper's failure paths against a
  Postgres of their own (a full disk among them, alerting from its tmpfs), every night's seal
  checked with Node's crypto, the month's copy made past objects named like its parts, its record
  (a night beaten at its own check stopped as someone else's writing, and the next night copying
  itself; a name of the copy, and its record's, put in `monthly/` while the night runs, each
  stopping that night; a copy without its record and records someone else put in, each copied
  again; five copies cut short before their records, which hide no recorded one; a rotation
  keeping the old key's copy; a 1st whose removal fails still naming its copy; every record read
  with Node's crypto), the restores' refusals (a seal another key signed, a night with no seal, a
  part changed or longer or not listed, a night too big for the disk), Disaster recovery's step 2
  (`pnpm vps:verify-night` on a night downloaded by name, then on a settings archive of someone
  else's put over it and on one put under a night that sealed none), a rotation and a theft of the
  signing key with `backup.sh` by hand (no night that passes step 2 without a fresh settings
  archive, one with it) and the signing pair's check, with signing values that are not keys named
  by it, by `backup.sh` and by the shipper, a base a checkpoint overtakes, the drill to a point and
  to `latest` against rows and a table written and dropped, a base holding an `ALTER SYSTEM`
  setting, a changed WAL byte, a recovery to `latest` refused at the cut and taken to it with
  `PITR_ACCEPT_CUT`, a recovery to a point cut short while a newer night exists (from that night,
  `PITR_ACCEPT_CUT` refused and `latest` through without it), `recover-pitr` into new volumes with
  the stack started on the result, a gap on the new timeline that an abandoned one's file must not
  fill, and a rewind that leaves two nights behind it, one whose base it ran inside: the drill and
  a recovery to `latest` refuse each in turn before they write, each seal kept aside, until the
  night before recovers across the fork, a point before the rewind's point and one on its timeline
  are reached from that night, one on the stretch the rewind abandoned only to the rewind's point,
  and with the seals back before a night of the new timeline both refuse again; last, two drills
  over more WAL than the drill's tmpfs holds, each 85 WAL files with a checkpoint after every
  fifth: the first of rows (VPS-159), the second of quiet WAL, a logical message a file and no
  block reference, as production writes in its idle minutes (VPS-161); each must keep the tmpfs
  under half full. And, as before: a
  night whose settings archive is stale, then the month's copy in `monthly/` past names planted
  there and a whole-looking copy with its record, both another key's, refused at its seal, no
  second copy, and a 1st's copy (stamped by a stand-in `date`); a night whose id someone else
  wrote a name of first (a stand-in `od` gives the random part), stopped before its first upload;
  the monthly restore test; planted nights and names the restore must refuse, or not read, each
  night read from the one folder its age gives (a night younger than 29 days that only `monthly/`
  holds is refused); and a disaster recovery of the 1st's copy, two months old, from `monthly/`,
  on the rehearsal's own volumes, after one without `RESTORE_STAMP` is refused. A rehearsal left
  running also runs its own night at 20:30 UTC, which fails (it has no settings archive) and logs
  its lines; the checks never wait for it.
- `pnpm vps:down [--images]` removes the rehearsal's containers, networks and volumes (and its three
  images with `--images`), and nothing else. `.vps-rehearsal/` stays for the next run.
- **Copying the server team's files again**, whenever they change `app-apply`, the edge's
  `Caddyfile`, snippets or ranges, or the confs, and before every install:
  1. For each file `deploy/vps/test/vendor/jainav-infotech/SOURCE` lists:
     `git -C <their checkout> show <commit>:<path> > deploy/vps/test/vendor/jainav-infotech/<file>`,
     byte for byte; nothing there is ever edited.
  2. In `SOURCE`, the commit, the date and the sha256 lines (`sha256sum` of the six files in that
     folder); `app-apply` keeps its mode, 100755 (`git update-index --chmod=+x`).
  3. If their `edge.conf` names a new Caddy image, or the `CADDY_IMAGE` line of their latest
     confirmation does (First install, step 11), `CADDY` in `scripts/vps-kit.mts` becomes it: the
     tag with the digest `docker buildx imagetools inspect caddy:<tag>` shows, or exactly their
     `<tag>@sha256:<digest>` when `edge.conf` or that line pins one. `pnpm test` and `vps:check`
     refuse an `edge.conf` that names neither `CADDY`'s tag nor exactly `CADDY`. The owner's hash
     command and the `CADDY_IMAGE` line of First install, step 11, and the hash command in
     `edge.env.example` name `CADDY` and move with it, as `pnpm test` requires.
  4. `pnpm test`, `pnpm vps:check` and `pnpm vps:edge`. A new refusal is a change for the kit, or a
     question for the server team.

  Their origin-pulls round changed `snippets.caddy` again (`tls_jainav`'s `client_auth` on, and a
  `log_fields` comment on the client certificate's fields), so its `SOURCE` line moved: the copy was
  made, in Git Bash, at `0c23a8f`, the commit that round's confirmation names, and its sum is the
  `snippets.caddy` sum that confirmation gives, so that the kit's checks run the server's file, the
  one First install, step 11's check finds there (VPS-150).

  `MEMTOTAL_MIB` in `scripts/vps-kit.mts` holds the MemTotal the server reports, 15,992 MiB. After a
  resize or on a new server it becomes what `awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo`
  prints there.

## Razorpay live switch

On the shared server, where production runs from the production night (The shared server (VPS),
The server rehearsal and the cut-over, part 4), with its keys in `web.env` (First install, step 14;
Secrets (VPS)). No payment of any kind comes before GST invoices are live (docs/DECISIONS.md W-21.7,
SA-101), so payments open with the GST invoices release, in the order below (VPS-164). The release
and the webhook's secret go in a deploy window (Deploys on the VPS, When to deploy).

Done before the production night: KYC approved, live mode enabled, and the live keys,
`RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`, in `web.env`. Until step 7 send no payment link: one
paid before step 5 leaves no payment and no invoice, as no Live webhook is registered yet, and a
link has no expiry.

**One account, two products.** The company's Razorpay account also takes payments for another of
its products: the same company, PAN and GSTIN, with menumesh.in an approved website on the account
(checked 9 December 2026). So:

- Razorpay gives the account one live key pair: rotating it changes the other product's keys too.
- MenuMesh's Live webhook (step 5) has its own secret. The other product's refunds reach it and
  match no MenuMesh payment: Home and Money → **Razorpay check** list them as "Razorpay refunds
  matching no payment" (over ₹10 and a day old); dismiss each as not MenuMesh's. Record from
  Razorpay refuses that product's payments (not in rupees, or not from a MenuMesh subscription or
  link).
- It sells subscriptions since December 2026. A payment link or a subscription without a
  `restaurant_id` note, which every one MenuMesh makes has, isn't MenuMesh's: one of that
  product's, or a link made by hand in the Dashboard. Its events are stored on
  `/super` → **Webhooks** as processed and ignored, with no payment and no invoice
  (docs/DECISIONS.md SA-114, SA-120). One stored as failed before that change was released
  (`INVALID_INPUT` for a link, `RESTAURANT_NOT_FOUND` for a subscription) is cleared with its
  **Reprocess**: the toast says `Reprocessed: ignored`, the event shows Processed, and it leaves
  Home's Needs attention.
- Razorpay settles both products' money together; the CA's monthly export lists only MenuMesh's
  invoices.

1. **Nothing taken yet** (read-only, now and again before step 7): the Razorpay Dashboard in Live
   Mode shows no payment link and no payment of MenuMesh's (cancel any such link; the other
   product's own payments are expected, One account, two products), and `/super` → Money →
   **Payments** has no row.
2. **Staging, in Razorpay's Test Mode**, before the release. Razorpay's test-mode webhook for
   staging (the Razorpay dashboard in Test Mode → Webhooks → the staging endpoint) gets
   `refund.processed` and `refund.failed` too, then:
   - the signature image (GST invoices, Signing modes): a made-up test image, never the
     director's own signature, uploaded in Platform settings → **Invoices** and checked in its
     preview, and signing set to "Signed with the director's signature image (no DSC)";
   - a test card checkout (`subscription.charged` and its tax invoice), a refund of it in the
     dashboard (`refund.processed` and its credit note), a setup-fee link with the launch discount
     (the invoice's gross and discount lines) and a payment recorded by hand, each drawn with the
     test image in its signature box and no "Being signed" on the way, emailed at once with that
     PDF and downloaded by the owner on Subscription;
   - what the code could not check offline (docs/DECISIONS.md SA-111): Razorpay's `GET /refunds`
     and `GET /payments/:id/refunds` answer in the shapes the nightly check and Record from
     Razorpay read (the daily run's `razorpay check` step and Money → **Razorpay check** run
     them), and `paid_count` counts no refunded authorisation charge: an hour after an autopay is
     set up during a trial, Home lists no "Autopays with charges not recorded" for it;
   - the CA approves the sample invoice, credit note and emails.

3. **The release**, on the owner's go: the GST invoices PR merged, then a **VPS release** (such as
   `v1.1.0`; Deploys on the VPS, Production). Its migrations set the moment GST invoices begin,
   which Platform settings → **Invoices** shows. From that night the daily run's `razorpay check`
   step reads Razorpay Live, so **Payments → Subscriptions** must have been opened once in live
   mode by then: that switches the product on, and until it is on the step can fail each night and
   step 7 fails (Incidents, Create … plan in Razorpay says `401`).
4. **The invoice settings**, `/super` → Platform settings → **Invoices**: the supplier's particulars
   as on the GST registration certificate, the company's bank details (GST invoices, Bank details),
   and both SACs 998313. Then the signature: first
   **Upload image** with the director's own (GST invoices, Signing modes) and check its preview,
   then signing "Signed with the director's signature image (no DSC)" and **Save invoice
   settings**.
5. **The Live webhook**, by the owner, in a deploy window: the Razorpay Dashboard in Live Mode →
   Accounts & Settings → Website and app settings → Webhooks → **+ Add New Webhook**:
   - **Webhook URL** `https://menumesh.in/api/webhooks/razorpay`.
   - **Secret**: a new one from the password manager's generator, 32 characters or more, saved
     there first and never used before. It is typed here and put in `web.env` as
     `RAZORPAY_WEBHOOK_SECRET`. The edited `web.env` installed again and its copy in `~/incoming`
     shredded (First install, step 14), then `sudo app-compose menumesh up -d web` (Secrets (VPS),
     Rotation): `up -d` recreates `web` with the new values, where a `restart` keeps the old ones.
     The owner handles the value alone: never in a chat, a shared screen or any file but
     `web.env`, and deleted from Windows' clipboard history (Win+V) once pasted.
   - **Alert email** support@menumesh.in, where Razorpay reports deliveries that fail.
   - **Active events**: `subscription.authenticated`, `subscription.activated`,
     `subscription.charged`, `subscription.completed`, `subscription.updated`,
     `subscription.pending`, `subscription.halted`, `subscription.cancelled`,
     `subscription.paused`, `subscription.resumed`, `payment_link.paid`, `refund.processed` and
     `refund.failed`. No other: the app ignores `payment.*`, `invoice.*`, `order.*` and the other
     `payment_link.*` events.
   - **Create Webhook**; an OTP it asks for is the owner's to type.

6. **The unsigned probe**, from this machine; it writes nothing:

   ```sh
   curl -sS -X POST -H 'Content-Type: application/json' -d '{}' -w ' %{http_code}\n' https://menumesh.in/api/webhooks/razorpay
   ```

   It prints `{"error":"Invalid signature"} 400`: Cloudflare's skip for `/api/webhooks/`, Caddy and
   the route answered, and the secret is set (`503` means it isn't: step 5's `up -d web`). Never
   send production a signed event. A wrong secret shows only at the first real event, as 400s
   that Razorpay retries for 24 hours and reports to the alert email: the same new secret in both
   places within them lets the retries through.

7. **Thu 17 Dec 2026 or later** (the owner's choice), after step 1's check again:
   `/super` → **Plans** → **Create … plan in Razorpay** for each plan and cycle except Pro yearly,
   five in all (live plans are separate from test ones). Pro yearly gets no Razorpay plan
   (DECISIONS SA-115): its charge is above ₹15,000, so the payer would have to approve every one.
   Its Subscription page then shows **Not available yearly**, and a restaurant that wants it pays
   by a 12-month **Send payment link** instead. The ids go into the database, read on every
   request: no change to `web.env` and no restart. From here every owner can subscribe to the
   other plans and cycles, and payment links may be sent.
8. **After the first real payment:** Razorpay's webhook page shows the delivery answered 200;
   `/super` → **Webhooks** shows the event Processed; its tax invoice is in Money → **GST
   register**, Signed, its PDF with the director's signature in the box, and nothing waits on
   Money → **To sign**; System health's email log lists its email (Tax invoices); the owner
   downloads the PDF on Subscription; and the month's export for the CA holds it.

The old step 7, subscribing a real test restaurant and cancelling it, is dropped: it would issue
the real invoice `MM/2026-27/00001` for a sale that isn't one, then need a refund and a credit
note. Step 2 on staging and step 6's probe take its place.

## The first platform admin (production)

**On the shared server**, made in the days before the production night and opened during it (The
shared server (VPS), The server rehearsal and the cut-over, part 4), with
`deploy/vps/tools/first-admin.mjs` (docs/DECISIONS.md VPS-111 and VPS-134):

1. The tool goes to the server's `~/incoming` like every file of the install, and is never
   installed under `/srv/menumesh`.
2. After production's first deploy, the owner, on their own machine, makes the values file with
   `deploy/vps/tools/first-admin-values.mjs` (Node 24, in Git Bash, PowerShell or any other
   shell). It asks for the owner's email and name (1 to 80 characters), refuses what the tool would
   refuse, and writes two lines of plain ASCII, which any shell's pipe passes unchanged, to `ssh`,
   which takes them to `ops` through the tunnel, as First install's `scp` does. That `ssh` must ask
   nothing: it starts with the maker and shares the terminal the maker reads the two values from,
   so its passphrase or host key prompt could take a value typed for the maker, or give the maker
   the passphrase as a value. So the owner's key goes into ssh's agent first (`ssh-add` with the
   key's file, with an agent running: in Git Bash `eval "$(ssh-agent -s)"` starts one, and
   Windows' own ssh needs its `ssh-agent` service on), and the first line below, a login through
   the tunnel with `-o BatchMode=yes`, which makes ssh fail wherever it would ask, must exit 0
   before the second:

   ```sh
   ssh -o BatchMode=yes ops@<the tunnel's SSH host> true
   node deploy/vps/tools/first-admin-values.mjs | ssh -o BatchMode=yes ops@<the tunnel's SSH host> 'umask 077 && cat > ~/incoming/first-admin.values.mjs'
   ```

   The first login through Access opens the browser, and `cloudflared` keeps its token. When the
   first line fails (`Permission denied`, `Host key verification failed`), the agent or
   `known_hosts` is mended before the second runs. The file is made only with this tool: a
   hand-written one brings back the quoting problems, as an apostrophe or a backslash in a quoted
   value changes what the file says. When `first-admin-values.mjs` refuses a value it writes
   nothing, and the empty file left on the server makes the tool refuse: run the second line
   again. Then, through `ops`, the owner runs the tool once inside the `web` container, which gives
   it that container's own keys, with the values file before it on its stdin, and then removes the
   values file, whether the tool succeeded or not:

   ```sh
   cat ~/incoming/first-admin.values.mjs ~/incoming/first-admin.mjs | sudo app-compose menumesh exec -T web node --input-type=module -
   shred -u ~/incoming/first-admin.values.mjs
   ```

   Neither the journal (sudo logs the command line, `app-compose` only `menumesh: exec`) nor any
   shell history holds the email or the name.

   It makes the login, without a password of its own, and the invite as Settings → Team does (the
   Admin role, invited by nobody, valid 7 days), then prints the link once and exits 0, with the
   run's own dates:

   ```text
   first-admin: owner@example.com (Owner name) is invited as the platform's first Admin. The join link:

     https://menumesh.in/login/join?token=<43 characters>

   It works once, until 2026-12-08 21:00 UTC (2026-12-09 02:30 IST), and is shown only here: the
   server keeps only its hash. Warning: until it is used or expires, whoever opens it becomes
   the platform admin. Keep it to yourself and open it only once menumesh.in is served
   from this server; choose the password there, and /super then asks for an authenticator app.
   ```

   The address is the one production's build serves (the sitemap line of its own `robots.txt`), as
   on the Team page. The link goes into the password manager and nowhere else; then close that
   terminal or clear its scrollback, since the link stays there until it is used, and only there:
   `docker exec`'s output never reaches the container's log, and the server keeps only the token's
   hash. It refuses with one line, `first-admin: refused: <why>`, exit 2, having made nothing: once
   the platform has any team member, joined or not (everyone after comes from Settings → Team), for
   an email that already has a login, and for an email or a name the Team page would refuse, a name
   with a control or format character or a line or paragraph separator among them. A failure is one
   line, `first-admin: failed: <why>`, exit 1, which says what is left: a login it made is removed
   again when the invite can't be added, or named with its user id when that fails too. When the
   answer to making the login was lost (no answer, or the gateway's own 502, 503 or 504 instead of
   GoTrue's), the login may exist without its invite: it never says that nothing was made then, but
   to remove that login if there is one (A new link, below).

3. Once production's records point at the server, open the link and choose the password, which
   signs in and goes on to enrol an authenticator app (`/super/mfa`).

**A new link**, when one expires unused or is lost before it is used: the waiting invite makes the
tool refuse, so remove it with its login, then run step 2 again. The command removes nothing once
anyone has joined (it prints `DELETE 0` then), and the invite's row goes with its login:

```sh
sudo app-compose menumesh exec -T db psql -U supabase_admin -d postgres -c "delete from auth.users u using public.platform_admins a where a.user_id = u.id and a.joined_at is null and not exists (select 1 from public.platform_admins j where j.joined_at is not null)"
```

It prints `DELETE 1`. A login that a failed run named is removed the same way, with
`delete from auth.users where id = '<user id>'` as the command's SQL.

A login that a failed run could not confirm, when its line ends
`if <email> has a login now, remove it before running this again`, is removed by that email, only
while no one has joined, and only as a login with no `platform_admins` row; then run step 2 again:

```sh
sudo app-compose menumesh exec -T db psql -U supabase_admin -d postgres -c "delete from auth.users where email = '<email>' and id not in (select user_id from public.platform_admins) and not exists (select 1 from public.platform_admins where joined_at is not null)"
```

It prints `DELETE 1` when the lost answer had made the login, and `DELETE 0` when it had not, or
once anyone has joined. Unlike step 2's commands, its command line, with the email in it, stays in
sudo's journal for up to 373 days, and it is needed only after a lost answer.

**On hosted Supabase**, which only staging still uses (hosted production went with the Vercel
parts: The shared server (VPS), The server rehearsal and the cut-over, part 6), a login added in
Supabase → Authentication → Users becomes a platform admin with its row,
`insert into public.platform_admins (user_id) select id from auth.users where email = '…';` in the
SQL editor, and its first visit to `/super` asks it to enrol an authenticator app.

Offers (SA-77 to SA-81): to check one on staging with the Razorpay test keys, make a code in
Settings → Offers for a plan whose cycle has a Razorpay plan, apply it on a test restaurant's
Subscription page and subscribe with a test card. Razorpay's dashboard then shows a new plan at
the discounted price with GST and a subscription with the offer's charge count; the first
charge lands at that price. The months after can't be hurried in test mode; the e2e suite covers
them against the mock.

Announcements (SA-82, SA-83): Settings → Announcements puts a banner in restaurants' panels,
for example before planned maintenance. Choose the panels and who sees it, set when it ends and
check the preview; for a test, choose one test restaurant. The email option needs
`RESEND_API_KEY` and `EMAIL_FROM`; without them the banner still shows and nobody is emailed.
End now takes the banner down everywhere at once.

Standees: the tracker (SA-84, SA-85) is gone from `/super` since 19 December 2026
(docs/DECISIONS.md SA-117). Setup is on a Google Meet call, and every restaurant prints its own
QR codes (W-23), so nothing is printed, sent or tracked. Past standee changes still read well in
the audit log (`standee.`).

Everyone after that is invited from Settings → Team (an Admin): the invite email needs
`RESEND_API_KEY` and `EMAIL_FROM`, and without them the Admin sends the link shown on the page.
Turning a member off there blocks their login; their lost phone is still fixed with the README's
SQL, on production through `psql` in `db`, as A new link (above) runs it.

## Leads from ad lead forms

Leads that people send from the lead forms of MenuMesh's ads reach `/super` → **Leads** by
themselves (docs/DECISIONS.md SA-116): Meta's Instant Forms (Facebook and Instagram) through Meta's
own Lead Ads webhook, which tells `https://menumesh.in/api/webhooks/meta-leads` of each new lead by
its id, the route then reading the lead from Meta's Graph API (Setting up Meta's webhook, below),
and Google Ads lead forms straight to `https://menumesh.in/api/webhooks/google-leads`. A third
route, `/api/webhooks/leads`, takes leads from a bridge (The bridge contract, below), though none is
in use. A lead with a name and a 10-digit mobile becomes a lead on the **Ad lead form** channel,
stage New, and is emailed to the support email (Platform settings) when Resend is set up; every lead
sent, added or not, is listed on Leads → **Ad form log** (below). Each route answers 503 until its
values are in the env file, each 32 characters or more: all three of `META_LEADS_VERIFY_TOKEN`,
`META_LEADS_APP_SECRET` and `META_LEADS_PAGE_TOKEN` for Meta's, `GOOGLE_LEADS_KEY` for Google's,
and `LEADS_WEBHOOK_SECRET` for a bridge's, which stays empty.

1. **The privacy page first.** No value goes into `web.env`, and no ad's form is connected, until
   the privacy page covers leads from ad forms: its new wording approved by the owner and live in a
   release, the same rule as SA-57's. Until then the routes answer 503. Staging takes test leads
   only: no live ad's form is ever connected to it.
2. **The values**: staging's verify token and Google key apart from production's, each never used
   before, made by the owner in Git Bash on their own machine. Meta's verify token (64
   characters):

   ```sh
   openssl rand -hex 32
   ```

   Google's key (48 characters), shorter because the Key box of a Google Ads lead form's webhook
   takes at most 50 characters, and the route needs 32 or more:

   ```sh
   openssl rand -hex 24
   ```

   Meta gives the app secret and the Page token (Setting up Meta's webhook, steps 2 and 4). Each
   value is saved in the password manager first, then pasted only into the env file and where it
   belongs at Meta or Google: never into a chat, a shared screen or any other file. Once pasted, it
   is deleted from Windows' clipboard history (Win+V), and the terminal, which still shows it, is
   closed.

3. **Production**, by the owner, in a deploy window (Deploys on the VPS, When to deploy): Meta's
   three and `GOOGLE_LEADS_KEY` in `web.env` (a line left empty keeps its route off, and Meta's
   needs all three; `LEADS_WEBHOOK_SECRET` stays empty), the edited file installed again and its
   copy in `~/incoming` shredded (First install, step 14), then `up -d web`, which recreates `web`
   with the new values, where a `restart` keeps the old ones (Secrets (VPS), Rotation):

   ```sh
   sudo install -m 0600 -o root -g root ~/incoming/web.env /srv/menumesh/env/web.env
   shred -u ~/incoming/web.env
   sudo app-compose menumesh up -d web
   ```

   Nothing changes at the edge: Cloudflare's skip for `/api/webhooks/` (The shared server (VPS),
   The server rehearsal and the cut-over, part 1, step 4) and Caddy let the routes through.

4. **Staging**, for test leads: staging's own Google key in `web-staging.env`, and Meta's three
   only for Meta's staging test (Setting up Meta's webhook, steps 6 and 7), installed the same way,
   then `sudo app-compose menumesh up -d web-staging`, outside the blackouts of When to deploy.
   Neither Meta nor Google can give staging's password, so staging's site file lets the routes in
   by `POST`, as it does Razorpay's and Resend's webhooks, and Meta's by `GET` too, for its
   handshake. The file goes to `~/incoming` from a commit that has them, after `pnpm vps:check` and
   `pnpm vps:edge` passed on it (Checking the kit here), then
   `sudo app-apply menumesh site ~/incoming/menumesh.caddy && rm ~/incoming/menumesh.caddy`, and
   Caddy reloads, with no copy left in `~/incoming`. Then, from this
   machine, staging's pair typed at the prompt, as in the staging night (The server rehearsal and
   the cut-over, part 3, step 7):

   ```sh
   read -rs SMOKE_BASIC_AUTH && export SMOKE_BASIC_AUTH
   pnpm vps:probe staging
   ```

   Its lines for `/api/webhooks/leads`, `/api/webhooks/google-leads` and
   `/api/webhooks/meta-leads`, the last twice (by `POST`, then by `GET`), say `ok`: the app
   answered, with 401 for a call without the secret or signature and 403 for Meta's handshake
   without its token, or 503 where the route isn't set up.

5. **The unsigned probes**, from this machine; they write nothing:

   ```sh
   curl -sS -X POST -H 'Content-Type: application/json' -d '{}' -w ' %{http_code}\n' https://menumesh.in/api/webhooks/meta-leads
   curl -sS -w ' %{http_code}\n' https://menumesh.in/api/webhooks/meta-leads
   curl -sS -X POST -H 'Content-Type: application/json' -d '{}' -w ' %{http_code}\n' https://menumesh.in/api/webhooks/google-leads
   ```

   With the values set they print `{"error":"Unauthorized"} 401`, `{"error":"Forbidden"} 403` and
   `{"message":"Wrong key"} 401`: Cloudflare, Caddy and the route answered, and the route refuses a
   call without its signature, verify token or key. `503` (`Lead intake is not set up`) means a
   value of that route is missing or under 32 characters: step 3's `up -d web`. On staging the same
   lines with `staging.menumesh.in`, once step 4's site file is in. `/api/webhooks/leads` answers
   503 while no bridge is set up.

6. **Each form**, once its probe passes: Meta's webhook as Setting up Meta's webhook has it, which
   takes every form of the Page at once, or a Google Ads form's webhook as Google Ads lead forms has
   it. A test lead shows in the Ad form log as Test, and adds no lead.

### The bridge contract

For a bridge that can post JSON with a header, for a platform with no route of its own here. None
is in use: Facebook and Instagram come from Meta's own webhook (Setting up Meta's webhook, below),
so `LEADS_WEBHOOK_SECRET` stays empty and the route answers 503. A platform the privacy page doesn't
name (today, anything but Facebook, Instagram and Google) waits until it does (step 1). In the
bridge, a step that sends each new lead of the form as
`POST https://menumesh.in/api/webhooks/leads` (staging's, for test leads:
`https://staging.menumesh.in/api/webhooks/leads` with staging's secret), with the headers
`Authorization: Bearer <LEADS_WEBHOOK_SECRET>` and `Content-Type: application/json`, and a body
like:

```json
{
  "platform": "instagram",
  "external_id": "1234567890",
  "name": "Asha Verma",
  "phone": "+91 98765 43210",
  "email": "asha@example.com",
  "restaurant_name": "Spice Court",
  "city": "Indore",
  "message": "Wants a demo next week",
  "campaign": "Diwali offer",
  "ad": "Reel 2",
  "form": "Demo request form",
  "test": false
}
```

- `platform` and `external_id` are required. `platform` names the ad platform: `instagram` or
  `facebook`, or `meta` when the bridge can't tell which (`ig` and `fb` work too, and another name
  of 2 to 30 lowercase letters, digits or `_` shows as written). `external_id` is the platform's own id for the lead, text or a number, 1 to
  200 characters.
- `name` (80 characters at most) and a 10-digit Indian mobile (+91 or a leading 0 allowed) are
  needed for the lead to be added; otherwise it shows in the Ad form log as not added, with what
  came.
- `restaurant_name` (or `restaurant`) and `city` become "Not given" when missing. An email that
  isn't one is left out, and the lead still added.
- `message`, `campaign`, `ad` and `form` are optional; the last three show on the lead as where it
  came from. Values are text or numbers: another type counts as missing, and other keys are
  dropped.
- `test: true` logs the lead without adding it; `test` takes `true`, `false` or `null`.
- When the same `platform` and `external_id` arrive again, they are ignored as a duplicate, so a
  lead sent again is never added twice.
- Replies:
  - 200 with `{"result","lead_id","reason"}`, `result` set to `created`, `duplicate`, `rejected`
    (`reason` `name` or `phone`) or `test`;
  - 400 bad fields (`{"error":"Check the fields","fields":[…]}` names them; also `Not JSON` and
    `Not a lead`); 401 wrong secret; 413 over 64 KB; 429 over 500 an hour per platform;
  - 500 not saved (retry); 503 not set up.

### Setting up Meta's webhook

Meta tells the app of each new lead of a Page's lead forms by its id, and the route reads the lead
from Meta's Graph API with the Page's access token (docs/DECISIONS.md SA-116, Meta's webhook): one
Meta app of ours, its Webhooks product subscribed to the Page's `leadgen` field. Facebook's and
Instagram's leads come the same way, as an Instagram ad's leads belong to its Facebook Page. Every
step is the owner's, in a browser signed in to the Facebook account that administers the business
portfolio and the Page. The labels named are as Meta's developer documentation and common guides
gave them on 2026-12-17, not checked in Meta's dashboards, which may name them differently; what
that documentation leaves open is said where it matters. A Page's subscription brings every lead of
every form of that Page, and the app sends to one callback URL at a time, so staging's test (step 7)
uses a Page of its own that no ad uses, and the real Page is connected only once the callback is
production's (step 8).

1. **What it needs**: the business portfolio (`https://business.facebook.com`) holding the Page and
   the ad account, the owner its admin; a Meta developer account
   (`https://developers.facebook.com`); for staging's test, a second Page of the portfolio that runs
   no ads, made for it if there is none, with an Instant Form of its own (Meta Business Suite →
   Instant Forms → **Create form**); and a form on the real Page that no ad uses, for production's
   test lead (step 8).
2. **The app**: at `https://developers.facebook.com/apps`, **Create app**, of the type **Business**,
   connected to the business portfolio, named `MenuMesh Leads`. In **App settings** → **Basic**:
   the privacy policy URL `https://menumesh.in/privacy` and the company's contact email; then
   **App secret** → **Show** (Meta asks for the account's password) into the password manager as
   `META_LEADS_APP_SECRET`, one for staging and production, as it is the app's (Leads from ad lead
   forms, step 2, for how it is handled).
3. **The Webhooks product**: **Add product** → **Webhooks**. Its callback waits for step 6, when the
   route can answer Meta's check.
4. **A Page token that doesn't expire**: in **Business settings** → **Users** → **System users**,
   **Add** a system user `MenuMesh leads` (role Employee), then **Assign assets**: the app; the Page,
   with full control (Meta wants the token of someone who can advertise on the Page); and the ad
   account, for the campaign's and ad's names. **Generate new token** for the app, expiry **Never**,
   with the permissions `leads_retrieval`, `pages_manage_ads`, `pages_show_list`,
   `pages_read_engagement` and `pages_manage_metadata`, and `ads_management` for those names
   (without it a lead shows the ad's id, and comes as Meta rather than Facebook or Instagram: What
   each form asks). That token is the system user's own. In the **Graph API Explorer**
   (`https://developers.facebook.com/tools/explorer`), with the app chosen and that token pasted as
   the access token, `GET me/accounts?fields=name,access_token` lists each Page with its own token:
   the Page's goes into the password manager as `META_LEADS_PAGE_TOKEN`, the test Page's for staging
   and the real Page's for production; the system user's token isn't kept. The **Access Token
   Debugger** (`https://developers.facebook.com/tools/debug/accesstoken`) should show it as a Page
   token that never expires, with those permissions; if it shows a date, it will expire, so make it
   again. Meta's documentation read doesn't detail these system user steps; should they differ, a
   Page token got with a long-lived user token doesn't expire either, but ends when that person
   changes their password or loses the Page. Each token is pasted only into Meta's own pages, the
   password manager and the env file, and deleted from Windows' clipboard history (Win+V) once
   pasted, as Leads from ad lead forms, step 2, has it for every value.
5. **Live mode and leads access**: while the app is in Development mode Meta lets it read only the
   leads that people with a role on the app sent, for testing, and its Lead Ads Testing Tool doesn't
   run. Meta's lead ads guide asks for App Review of `leads_retrieval` and `pages_manage_ads`, then
   Business Verification. A Business app gets Standard Access to the permissions it supports by
   itself, and whether that is enough to read leads with a system user's token isn't stated in
   anything read. So: switch **App Mode** to **Live** in the dashboard's toolbar; if Meta refuses,
   or step 7's lead isn't read (the route logs code 10, 200 or 100/33: step 11), request Advanced
   Access to those two in **App Review** → **Permissions and Features**, with the screencast and the
   privacy policy Meta asks for, then complete Business Verification when asked. Where the business
   restricts who reads leads (Leads Access Manager), give the app access: **Business settings** →
   **Integrations** → **Leads Access** → the Page → **CRMs** → **Assign CRMs** → the app (labels
   from guides other than Meta's). Check it in the Graph API Explorer with the Page's token, through
   the Page's `has_lead_access` (its reference page:
   https://developers.facebook.com/docs/graph-api/reference/has-lead-access/; one form seen is
   `GET <page-id>?fields=has_lead_access.user_id(<system user's id>).app_id(<app id>)`, unconfirmed
   on Meta's pages): it gives `can_access_lead` true, or a `failure_reason` and its
   `failure_resolution`.
6. **The callback, staging's first**: staging's three values in `web-staging.env` (staging's verify
   token, the app secret and the test Page's token: Leads from ad lead forms, step 4), then
   `up -d web-staging`. In the app's **Webhooks**: the **Page** object → **Subscribe to this
   object**, the callback URL `https://staging.menumesh.in/api/webhooks/meta-leads` and staging's
   verify token → **Verify and save** (Meta calls the route, which hands back Meta's challenge only
   for that token), then **Subscribe** to the **leadgen** field. Its **Test** button sends a made-up
   notification, whose lead the route can't read: it answers 200 and logs the lead as refused by
   Meta or skipped (or answers 401, should Meta send that test unsigned).
7. **The staging test**, with the test Page:
   - Connect it: in the Graph API Explorer with the test Page's token,
     `POST <page-id>/subscribed_apps` with the parameter `subscribed_fields` set to `leadgen`
     (`{"success": true}`); then `GET <page-id>/subscribed_apps` lists the app.
   - In Meta's **Lead Ads Testing Tool**
     (`https://developers.facebook.com/tools/lead-ads-testing`), choose the test Page and its form →
     **Create Lead** → **Track Status**, which shows pending, then success, or failed with an error
     code.
   - Staging's Ad form log shows it as **Test**. Meta fills a test lead with dummy answers, seen as
     `<test lead: dummy data for …>`, which marks it; Meta's pages don't name that marker, so if the
     answers come without it the row says **Not added: no valid mobile** instead, the dummy mobile
     being none. A test lead given real-looking answers (**Preview Form**) is added as a lead:
     delete it from `/super/leads`. Either row shows what the route read of each answer.
   - One test lead per form: **Delete Lead** in the tool before making another.
   - Then, with the same token, `DELETE <page-id>/subscribed_apps`; and staging's three lines
     emptied and `up -d web-staging`, so staging's route answers 503 again.
8. **Production**, after Leads from ad lead forms, steps 1 and 3 (production's three values in
   `web.env`, with its own verify token):
   - in **Webhooks**, the Page subscription's callback URL changed to
     `https://menumesh.in/api/webhooks/meta-leads`, with production's verify token → **Verify and
     save**;
   - the real Page connected as in step 7, with its token;
   - one Testing Tool lead on the real Page's form that no ad uses, which production's Ad form log
     shows as Test (Leads from ad lead forms, step 6); then **Delete Lead** in the tool.

   From then on every lead of the Page's forms, on Facebook and on Instagram, comes in by itself.

9. **Afterwards**: **App settings** → **Advanced** → **Security** → **Require App Secret** on, so a
   stolen Page token reads nothing without the app secret. The route sends the proof Meta then asks
   for (`appsecret_proof`) with every read: one more Testing Tool lead shows it still works. Whether
   Meta applies it to a system user's token isn't stated, and the Graph API Explorer may need it off
   for its own calls (switch it on again after). The route reads with the Graph API version
   `v26.0`, released 29 July 2026, its end not yet set on Meta's versions page: when Meta sets one,
   the developer moves the route to a newer version before it.
10. **Rotation**: each value as Rotating secrets has it (`META_LEADS_VERIFY_TOKEN`,
    `META_LEADS_APP_SECRET`, `META_LEADS_PAGE_TOKEN`).
11. **What failures look like.** Meta sends a notification again until the route answers 200: right
    away, then a few more times, less and less often, over 36 hours, after which it drops it.
    Whether it turns a failing subscription off isn't stated in its pages read. The Testing Tool's
    **Track Status** shows a test lead's delivery; for a real lead the web container's lines tell
    (Deploys on the VPS, The journal), and Sentry gets them too:
    - `401` (Meta sees the delivery fail): the app secret in the env file isn't the app's, as after
      a reset: put the current one in and `up -d`, and Meta's next tries within the 36 hours get
      through. `403` at **Verify and save**: the verify token there isn't the env file's. `503`: a
      value missing or under 32 characters.
    - `[webhooks/meta-leads] Meta refused the lead: add it by hand <lead id> HTTP 400, code 190/…`:
      the Page token no longer works (a new one, step 4). Code 10, 200 or 100/33: a missing
      permission, leads access, or the lead deleted (step 5). The route answers 200 to these, as
      every try would be refused the same way, so Meta never sends that lead again: download it from
      Meta (Meta Business Suite's Leads Center, or the form's download; sources other than Meta say
      a lead can be downloaded for 90 days) and add it by hand from **Add lead**.
    - `could not read the lead, for now`: Meta not reached, not answering in time, or throttling;
      `could not save the lead <platform> <code>`: the database. The route answers 503 or 500 and
      Meta sends the notification again; leads of it already saved then come as duplicates.
    - `read without its platform and ad`: Meta refused the ad's fields (no `ads_management`, or the
      ad account not assigned to the system user), so the lead was added as Meta, with the ad's id.
    - Over 500 leads an hour from one platform: 503, and Meta sends them again later.

### Google Ads lead forms

In Google Ads, each lead form's webhook: the URL `https://menumesh.in/api/webhooks/google-leads`
and the key, `GOOGLE_LEADS_KEY`; then **Send test data**, which appears as Test in the Ad form
log (staging's URL, `https://staging.menumesh.in/api/webhooks/google-leads` with staging's key,
only ever gets test data). Google puts the key in each lead's body, and the route answers every
lead it takes (added, a duplicate, not added or a test) with an empty 200 (`{}`): a wrong key
gets 401, fields that don't fit 400, a body over 64 KB 413, and a lead past 500 an hour, or one
sent before the route is set up, 503, for Google to send it again later. If Google sends its test
lead with the same id each time, a second **Send test data** adds no row: a duplicate still
answers 200. The route reads Full name (or First name and Last name), Phone number (or Work
phone), Email (or Work email), Company name, as the restaurant, and City, and no other question;
the lead shows its campaign, its ad (the creative, else the ad group) and its form as Google's
ids.

### What each form asks

- Full name, phone number, city, the restaurant's name and, if wanted, email. On Meta's forms the
  restaurant is a custom question, "Restaurant name" (or the Company name question), and a custom
  "Message" question, if one is asked, becomes the lead's message. The route reads Meta's answers
  by their question's name, in any case and spacing: `full_name` (or `first_name` and
  `last_name`), `phone_number` (or `phone`, `mobile_number`, `work_phone_number`), `email` (or
  `work_email`), `city`, `restaurant_name` (or `restaurant`, `company_name`) and `message`; other
  questions are left out. Meta's pages read don't list the standard questions' names: Setting up
  Meta's webhook, step 7's test lead shows what the route read. A Meta lead shows Facebook or
  Instagram by the platform value Meta gives it (`fb` or `ig`, as guides other than Meta's have
  it), else Meta, its campaign and ad by name (by id without `ads_management`), and its form by id. On Google the restaurant is the **Company name** question
  instead, as the route reads no custom question.
- The privacy policy, `https://menumesh.in/privacy`, linked on every form.

### The Ad form log

`/super` → **Leads** → **Ad form log** (growth.manage) lists every lead an ad form sent in the last
30 days, the newest 200, with its platform and time: **Added** with **Open lead**,
**Not added: no valid mobile**, **Not added: no name**, or **Test**. One not added, and a test,
show what came (the name, `Mobile:` as given, the email, the restaurant and city, `Campaign:` and
`Form:`), kept 30 days, after which the daily run's `lead intake tidy` step clears them. Such a lead
is added by hand from **Add lead** once its name and mobile are known, on one of the channels
offered there (Ad lead form is the intake's alone).

- **A lead is not in the log:** it never reached the app, or the route gave up on it. Meta's: Setting
  up Meta's webhook, step 11. Google's: its delivery shows the answer (Google Ads lead forms): 401,
  the key differs from the env file's (Rotating secrets); 400, the fields; 503 `Too many leads`,
  past 500 leads an hour from one platform; 503 `Lead intake is not set up` (step 5's probes); 500,
  the web container's lines (Deploys on the VPS, The journal) have
  `[webhooks/google-leads] could not save the lead <code>`, Sentry too. A bridge's, should one be
  set up, gets The bridge contract's replies, and its failures read
  `[webhooks/leads] could not save the lead <platform> <code>`. A lead refused with a 5xx is safe
  to send again: Meta and Google do so by themselves.
- **Added, but no email came:** it goes to the support email in Platform settings, through Resend;
  with either missing, the web container's lines say `[leads] not emailed: …`.
- **The same lead twice:** the second is a duplicate and adds nothing; the log keeps the first.

## Google Ads conversions

Google Ads counts two conversions from the website (docs/DECISIONS.md W-24): a demo request taken
on `/contact` and a trial account made on `/signup/verify`. Google's tag loads only on
`menumesh.in`'s website pages, not the policies, only for a visitor who came from one of our Google
ads (`gclid`, `gbraid` or `wbraid` on the landing address, or a `_gcl_aw` or `_gcl_gb` cookie from
an earlier click), and never under Do Not Track or Global Privacy Control. Other visitors, staging,
local runs, menus and the panels never load it. Nothing goes into an env file.

1. **The privacy page first.** The values below go in only once the privacy page's Google Ads
   wording (3.13 and the lines that go with it) is approved by the owner and live in a release, or
   ships in the same release.
2. **The conversion actions** (done 2026-12-20), in Google Ads → **Goals** → **Conversions** →
   **All conversions**, both website actions for `menumesh.in`, Primary, count **One**:
   - "Demo request", category Submit lead form: the website action Google made with the Search
     campaign's lead goal on 2026-12-18, renamed, made Primary and set to One.
   - "Trial sign-up", category Sign-up: **+ New conversion** → **Conversions on a website** only
     → **Save and continue** → **See all** → **Sign-up** → **Manually with code**, not
     automatically (which picks up page loads and forms by itself).

   An action's page → **Data sources** → **Show setup** → **Use Google Tag Manager** lists its
   conversion ID (the tag id after `AW-`, the same for both) and its label. The event snippets
   aren't added to the site: the code sends the events itself. Value stays Google's default (₹1
   when none is sent; these screens offer no "no value"). Auto-tagging stays on (Admin → Account
   settings), as it puts `gclid` on the ads' links. Enhanced conversions (Goals → Settings) and
   the Google tag's user-provided data collection stay off.

   Google had switched these on by itself, as well as enhanced conversions for leads and the tag's
   automatic event detection (page views on history changes, scrolls, outbound clicks, form
   interactions, video and file downloads). All of them were turned off on 2026-12-20.
   - **Where the tag's settings live:** it is a Tag Manager container. In Google Ads: Tools →
     **Data manager** → **Google Tag Manager** → the destination `AW-…` → **Manage** →
     **Settings**. **Allow user-provided data capabilities** and **Manage automatic event
     detection** stay off there.
   - **Publishing:** a change in the container goes live only after **Submit** → **Publish**.
   - **Before a release that touches the tag,** check the served file at
     `https://www.googletagmanager.com/gtag/js?id=AW-…`. It must have `"vtp_isEnabled":false` in
     `__ogt_1p_data_v2`, and every `vtp_enable…` false in `__ogt_auto_events`.

3. **The values** (set 2026-12-20): `GOOGLE_ADS_ID`, `DEMO_CONVERSION_LABEL` and
   `SIGNUP_CONVERSION_LABEL` in `src/features/site/google-ads.ts`. They are public: every page that
   loads the tag shows them. A placeholder there (`AW-0000000000`, or a label with `PLACEHOLDER` in
   it) loads nothing or sends nothing. Then a normal release (Deploys on the VPS).
4. **After the release**, in a normal browser without Do Not Track, Global Privacy Control or an ad
   blocker:
   - `https://menumesh.in/pricing?gclid=test-check`: DevTools → Network shows `gtag/js?id=AW-…`
     from `www.googletagmanager.com`, Application → Cookies has `_gcl_aw` and `_gcl_au`, and the
     console has no Content-Security-Policy errors. In a private window, `/pricing` without `gclid`
     loads nothing from Google.
   - `curl -sI https://menumesh.in/pricing | grep -i content-security-policy` names
     `www.googletagmanager.com`; the same for `/login`, `/privacy` and `/t/DEMO0000TABLE001`
     doesn't.
   - Google's Tag Assistant (`tagassistant.google.com`) on `https://menumesh.in/?gclid=test-check`
     shows the tag; a demo request sent from that tab shows the conversion event (the request lands
     in `/super/leads` like any other).
   - Google Ads → Goals → Conversions → All conversions: each action's Tracking status reads
     Recording conversions once its first conversion from a real ad click arrives, which can take
     a day; until then Awaiting conversions.

## Launching the website

Production keeps its current build until the owner's legal texts and contact details are ready
(docs/DECISIONS.md W-2). Then, in this order, on the shared server, where production runs from the
production night (The shared server (VPS), The server rehearsal and the cut-over, part 4):

1. **Texts** (a normal PR): replace the placeholders.
   - The four policies in `src/app/(site)/(en)/(legal)/`, and the placeholder banner in its
     `layout.tsx` (`tests/e2e/legal.spec.ts` checks for the banner, so update it too).
   - The support email, phone and WhatsApp in `contact.ways` of both dictionaries,
     `src/features/site/content.ts` and `content-hi.ts`, and the `contact.placeholder` note.
   - The owner approved the Hindi website as written on 2026-10-14 (`content-hi.ts`,
     `DEMO_WORDS.hi` in `src/features/site/demo/machine.ts`, the Hindi code and welcome emails,
     DECISIONS W-20). If the texts above change, their Hindi changes with them.
   - The Organization's contact details in `src/features/site/structured-data.tsx` (W-12).
2. **Production's settings** in `web.env` (First install, step 14), changed as Secrets (VPS),
   Rotation, has it (the edited file installed again, its copy in `~/incoming` shredded, then
   `sudo app-compose menumesh up -d web`):
   - `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, from a Cloudflare Turnstile widget whose
     hostnames include `menumesh.in`. Without both, the demo form is hidden and signup stays
     closed.
   - `RESEND_API_KEY` and `EMAIL_FROM`, with `menumesh.in` verified in Resend. They send each
     demo request to the support email, and together with Turnstile they open self-serve signup
     (W-9). Without them the site launches with "Book a demo" only, and requests are kept in
     `/super/leads` without an email.
   - PostHog's key and host need nothing on the server: every **VPS build**, the release's too,
     builds in the GitHub variables `POSTHOG_KEY` and `POSTHOG_HOST` (First install, step 17), the
     same project as staging (W-13).
3. **Support email** (production `/super` → Platform settings), where each demo request is
   emailed when Resend is set; without it, requests are only kept in `/super/leads`.
4. **DNS** (Cloudflare, for `menumesh.in`, whose zone moved there in The shared server (VPS), The
   server rehearsal and the cut-over, part 1):
   - DMARC: a TXT record `_dmarc` with `v=DMARC1; p=quarantine` and the report address of
     Cloudflare's DMARC Management (the zone → **Email** → **DMARC Management**), which made the
     record and shows the reports. Mailbox providers look for it (Gmail and Yahoo require it of bulk
     senders). It began at `p=none` and moved on 23 December 2026 (docs/DECISIONS.md W-25). Before a
     new service sends as `menumesh.in`, set up its SPF and DKIM: what fails now goes to spam.
   - Google Search Console: add a Domain property for `menumesh.in` and the TXT record it asks
     for. It covers `www` and staging too.
5. **Release:** a **VPS release** (The shared server (VPS), Deploys on the VPS, Production), whose
   step 3 runs the smoke tests from this machine. They check the version, the home page, the plans
   and prices, the policies, robots and the sitemap, that `menumesh.in` may be indexed, and that
   PostHog loads without keeping anything (on `menumesh.in` it fails without the PostHog key).
6. **After the release:**
   - In a normal browser, open `https://menumesh.in`, `/pricing` and `/contact`. Send one demo
     request, then find it in `/super/leads` and, when Resend is set, the support inbox.
   - If signup is open, sign up once with a real address, then suspend that restaurant from
     `/super`.
   - Search Console: submit `https://menumesh.in/sitemap.xml`. Bing Webmaster Tools: import the
     site from Search Console.
   - If Google lists staging pages, use Search Console → Removals for `staging.menumesh.in`
     (staging already sends noindex).
   - PostHog: pageviews from `menumesh.in` show with the internal and test users filter on.
