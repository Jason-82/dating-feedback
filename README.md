# Date Feedback (working name)

Phase 1 (MVP) of the post-date feedback app in [`docs/spec.md`](docs/spec.md) (revision 2, ask-first flow): requesters log their dates and how the second-date ask went; after a no, a week of silence or an ending, the app gives them an anonymous feedback link; responders answer with a few taps or a short AI interview; requesters get monthly reports of themes at least two people raised, never anyone's words.

- Product spec: [`docs/spec.md`](docs/spec.md)
- Architecture and module map: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Conventions and privacy invariants for contributors: [`CLAUDE.md`](CLAUDE.md)

## Run it locally

Needs Node.js 22.12 or newer. Nothing else: with no configuration the app uses an embedded Postgres (PGlite, stored in `.data/`), a scripted stand-in for the AI interviewer, and prints emails (including sign-in links) to the terminal.

```bash
npm install
```

```bash
npm run dev
```

Open http://localhost:3000. Sign in with any email address; the sign-in link appears in the terminal where `npm run dev` is running.

To use the real AI interviewer, create `.env.local` with your Anthropic API key (see `.env.example` for every setting):

```bash
cp .env.example .env.local
```

```bash
code .env.local
```

## Tests and checks

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run lint
```

## Production notes

The app refuses to start in production without `FIELD_ENCRYPTION_KEYS` (`npm run keys:generate`), a database URL, `ANTHROPIC_API_KEY`, `CRON_SECRET`, `EMAIL_PROVIDER=resend` with `RESEND_API_KEY`, and an https `APP_URL`. Background jobs (staff sign-in links, extraction, the 10-minute interview cap, transcript deletion, reminders, monthly reports) only run when something drives them: Vercel Cron with `CRON_SECRET`, or a worker (see below). Production also refuses everything the test environment adds (`STAGING_PASSCODE`, the email outbox). Every variable is described in `.env.example`.

### Vercel with Supabase

- **Database.** A Supabase project in `us-east-2`; `vercel.json` runs the functions in `cle1` (Cleveland) next to it. Connect the Supabase–Vercel integration. It sets `POSTGRES_URL`, the transaction pooler (port 6543) that the app runs on, and `POSTGRES_URL_NON_POOLING`, which migrations use. Or set the URLs yourself: `DATABASE_URL` to the transaction pooler and `DATABASE_MIGRATION_URL` to the session pooler (port 5432 on the same `…pooler.supabase.com` host). They take precedence over the integration's. If you set `DATABASE_URL` while the integration is connected, set `DATABASE_MIGRATION_URL` as well, so both point at the same database. Don't use the direct `db.<project-ref>.supabase.co` address: it is IPv6-only, which Vercel can't reach. The app needs nothing else from Supabase: the `SUPABASE_*` keys the integration adds are unused.
- **TLS.** Connections to any host but this machine use TLS, whatever the URL's `sslmode` says (the app removes it). To verify the server, set `DATABASE_SSL_CA` to Supabase's CA certificate (from the dashboard's database SSL settings; one line with literal `\n` sequences is fine). Without it the connection is encrypted but not verified, and each instance logs `database_tls_unverified` once.
- **The database role.** Connect as the role that owns the tables (`postgres`, as in Supabase's connection strings). Migration `0003_lock_down_supabase_api` turns on row level security, with no policies, on every table, and takes every privilege on the schema away from Supabase's `anon` and `authenticated` roles, so Supabase's automatic API serves nothing. Any other role sees no rows. A later migration that adds a table must enable RLS on it (`tests/infra/supabase-lockdown.test.ts` fails until it does).
- **Builds migrate first.** The build command is `npm run vercel-build`: `scripts/migrate.ts`, then `next build`. A failed migration fails the build, so the previous deployment stays live. It reads only the database's variables. Don't set `NODE_ENV` for builds: Vercel would then skip devDependencies, and the migration runs with `tsx`, one of them. Preview deployments build the same way: their migrations go to the database their variables name, and without one the build fails. Give previews a database of their own, or none (they then don't deploy), but never the production one, or a branch's migrations would reach production before it is merged.
- **Skipped builds.** A commit whose subject starts with `WIP` doesn't deploy (`ignoreCommand` in `vercel.json`), so work-in-progress snapshots never migrate the database.
- **Jobs.** Vercel Cron calls `/api/cron/tick` every minute (per-minute schedules need the Pro plan, and crons run only on the production deployment), sending `CRON_SECRET` as a bearer token. Nothing runs jobs inside the web functions there. A tick stops taking new jobs after 25 seconds and cuts off every job at 50, inside the route's 60-second limit; the interview routes have 60 seconds as well. An extraction that needs longer than what is left of its tick times out and is retried.
- **State that every instance shares.** Each request may run on a different, short-lived instance, so the rate limits, the self-answering check and the hourly count of model calls are kept in Postgres (`rate_limit_buckets`, `grouping_signals`, `llm_call_counters`), keyed by keyed hashes (an HMAC under a secret derived from the newest `FIELD_ENCRYPTION_KEYS` key), never by an IP address, cookie or email. Every tick deletes expired rows. Putting a new key first in the ring starts those windows, and the 24-hour self-answering memory, afresh.
- **Model spend.** `LLM_MAX_CALLS_PER_HOUR` (default 2000) caps model calls app-wide per clock hour. Over it, interviews ask the script's fixed questions and extraction waits for the next hour; the warning `llm_call_ceiling_reached` is logged once that hour. Set a monthly spend limit in the Anthropic Console as well.
- **Moderators.** `npm run staff:add -- someone@example.com` from your machine, with `DATABASE_URL` set to the production database: it reads only the database's variables.

### Other hosts

- Apply migrations with `npm run db:migrate` (it uses `DATABASE_MIGRATION_URL`, else the runtime URL), then run the web app (`npm run build`, then `npm start`) and the job worker (`npm run worker`) as separate processes. On hosts without long-running workers, call `POST /api/cron/tick` every minute with `Authorization: Bearer $CRON_SECRET` instead. One of the two must run. `CRON_SECRET` is required either way, so the endpoint is never open without one.
- Add moderators with `npm run staff:add -- someone@example.com`; they sign in at `/staff/login`.

### Everywhere

- Configure the host so access logs don't keep client IP addresses (spec: IP addresses are never stored), and set `NEXT_TELEMETRY_DISABLED=1`.
- Responder rate limits are per link and network, so the client IP must come from the host: run behind a proxy that overwrites `X-Forwarded-For` (Vercel does), or set `CLIENT_IP_HEADER` to the header your host sets. A client-controlled `X-Forwarded-For` would let a caller mint fresh budgets.
- `GROUPING_USE_NETWORK=false` (the self-answering check by browser only, the test environment's default, where one person plays many responders) is refused in production.
- `npm audit` reports a moderate advisory in a development-only dependency of `drizzle-kit` (esbuild's dev server); it doesn't ship in the app.

## Test environment on Vercel

A second deployment where Jason tries the whole product alone before inviting anyone: he signs in as pretend requesters, logs dates, makes links, answers them from private browser windows as pretend responders, and moves time forward to watch links expire and reports release. Everything below exists only with `APP_ENV=staging`, and production refuses to start with any of it.

Set it up as a Vercel project of its own (so it has its own address, and Vercel Cron runs on it, since crons run only on a project's production deployment) on the same repository, with a Supabase project of its own: never the production database. Its variables:

| Variable | Value |
| --- | --- |
| `APP_ENV` | `staging` |
| `APP_URL` | `https://date-feedback-test.vercel.app` |
| `DATABASE_URL` | the test Supabase project's transaction pooler (port 6543) |
| `DATABASE_MIGRATION_URL` | the same project's session pooler (port 5432) |
| `FIELD_ENCRYPTION_KEYS` | a key ring of its own, not production's (`npm run keys:generate`) |
| `ANTHROPIC_API_KEY` | an Anthropic key (the interviews and extraction are real) |
| `CRON_SECRET` | a long random value |
| `STAGING_PASSCODE` | at least 8 characters; it signs in without email and confirms a reset |
| `STAFF_EMAILS` | comma-separated addresses that get a staff account (admin) on each deploy |
| `NEXT_TELEMETRY_DISABLED` | `1` |

It runs like production (https, secure cookies, real secrets, Vercel Cron every minute, migrations on every deploy) with these differences:

- **A banner on every page:** "Test environment: don't send these links to real people."
- **No email is sent.** Every email is kept in the database and shown in the test panel's outbox, sign-in links clickable.
- **Sign-in without email.** The sign-in pages (`/login`, and `/staff/login` for the console) have a "Test passcode" field. With the passcode, the page shows an "Open sign-in link" button. Without it, or with a wrong one, everything works as in production.
- **Staff from `STAFF_EMAILS`.** Each deploy adds any listed address that has no staff account as an active admin; it never changes or removes anyone.
- **Many people from one network.** The self-answering check ignores the network and keeps the browser cookie, so each private window counts as a separate person, while answering twice from one window still counts once.
- **No link cap to speak of:** 1000 links per 30 days instead of 12.
- **A test panel** at `/staff/test`, linked from the console: the test time, jumps forward (+1 day, +7 days, to the next report release, or to a chosen date and time), "Run background jobs now", the outbox, and a reset (it asks for the passcode again) that deletes everything but the staff accounts and the taxonomy and puts the clock back on real time. After a jump, the work that came due runs at once.
- **Time.** Everything follows the test clock, sessions and sign-in links included: a jump of more than 12 hours ends your console session, so sign in again with the passcode. Transcripts and paraphrases are the exception: jumping never deletes them, so you can review them, and they are still deleted 14 and 90 days of real time after the interview.

How to use it:

1. Open `/staff/login`, enter an address from `STAFF_EMAILS` and the passcode, then "Open sign-in link". The console's nav has the test panel.
2. In a normal window, sign in at `/login` as a pretend requester (any address, plus the passcode), log a date with "They said no", and make its link.
3. Answer each link from a fresh private window, one window per pretend person. Your own signed-in window only gets the preview.
4. In the test panel, jump ahead: "+7 days" expires the links, "To the next report release" releases a report once at least 3 people answered 3 different links at least 7 days before the release (jump twice if they're too recent) and at least one link that could feed it went unanswered (a report waits while everyone answered). The requester's "report ready" email appears in the outbox.
5. "Delete all test data" to start over.
