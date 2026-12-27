# Date Feedback (working name)

Phase 1 (MVP) of the post-date feedback app in [`docs/spec.md`](docs/spec.md) (revision 2, ask-first flow): requesters log their dates and how the second-date ask went; after a no, a week of silence or an ending, the app gives them an anonymous feedback link; responders answer with a few taps or a short AI interview; requesters get monthly reports of themes at least two people raised, never anyone's words.

- Product spec: [`docs/spec.md`](docs/spec.md)
- Architecture and module map: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Conventions and privacy invariants for contributors: [`CLAUDE.md`](CLAUDE.md)
- Where the project stands, and who does what: [`docs/HANDOFF.md`](docs/HANDOFF.md) (new here? start with this)
- What was decided and why, the open doubts, and what's next: [`docs/DECISIONS.md`](docs/DECISIONS.md)
- How the two AI agents on the project work together: [`docs/coordination/`](docs/coordination/README.md)

## Run it locally

Needs Node.js 22.12 or newer. Nothing else: with no configuration the app uses an embedded Postgres (PGlite, stored in `.data/`), a scripted stand-in for the AI interviewer, and prints emails (including sign-in links) to the terminal.

```bash
npm install
```

```bash
npm run dev
```

Open http://localhost:3000. Sign in with any email address; the sign-in link appears in the terminal where `npm run dev` is running.

Use exactly that address: signing in doesn't work at 127.0.0.1 or on another port. If port 3000 is taken, run this instead and open http://localhost:3001:

```bash
APP_URL=http://localhost:3001 PORT=3001 npm run dev
```

To try it as both people, log a date, set it to "They said no" and make its link. Then open the link in a private window: in the window where you're signed in, you only get a preview. A report can't come out this way, because answers from one computer count as one person and only the test environment can move time forward.

To see the moderator's side, stop the app, run the command below, start the app again and sign in at http://localhost:3000/staff/login. Don't run it while the app is running: two programs using the local database at once can damage it.

```bash
npm run staff:add -- mod@example.com admin
```

The app uses the real AI, at your cost, whenever `ANTHROPIC_API_KEY` is set. To do that on purpose, create `.env.local` with your Anthropic API key (see `.env.example` for every setting):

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

- **Database.** A Supabase project in `us-east-2`; `vercel.json` runs the functions in `cle1` (Cleveland) next to it. Connect the Supabase–Vercel integration. It sets `POSTGRES_URL`, the transaction pooler (port 6543) that the app runs on, and `POSTGRES_URL_NON_POOLING`, which migrations use; the app reads them only in production and the test environment, so a `.env.local` from `vercel env pull` never puts `npm run dev` or `npm run e2e` on the real database. Or set the URLs yourself, both from the string Supabase's Connect panel shows under Session pooler (host `…pooler.supabase.com`, user `postgres.<project-ref>`), with the database password in place of `[YOUR-PASSWORD]`: `DATABASE_MIGRATION_URL` is that string as given (port 5432, session mode), and `DATABASE_URL` is the same string with port 6543 (transaction mode, which the app runs on). They take precedence over the integration's. If you set `DATABASE_URL` while the integration is connected, set `DATABASE_MIGRATION_URL` as well, so both point at the same database. Don't use a string whose host is `db.<project-ref>.supabase.co`, which the Direct connection and (on some projects) the Transaction pooler options show: that host is IPv6-only, which Vercel can't reach, unless the project pays for Supabase's IPv4 add-on. The build's settings check refuses it. The app needs nothing else from Supabase: the `SUPABASE_*` keys the integration adds are unused.
- **TLS.** Connections to any host but this machine use TLS unless the URL says `sslmode=disable`; every other `ssl*` parameter is removed and still gets TLS. `sslmode=disable` is only for a Postgres on a private network without TLS (a docker-compose service, say): each instance then logs `database_tls_disabled` once. Never use it for Supabase. To verify the server, set `DATABASE_SSL_CA` to Supabase's CA certificate (from the dashboard's database SSL settings; one line with literal `\n` sequences is fine). Without it the connection is encrypted but not verified, and each instance logs `database_tls_unverified` once.
- **The database role.** Connect as the role that owns the tables (`postgres`, as in Supabase's connection strings). Migration `0003_lock_down_supabase_api` turns on row level security, with no policies, on every table, and takes every privilege on the schema away from Supabase's `anon` and `authenticated` roles, so Supabase's automatic API serves nothing. Any other role sees no rows. Later tables get the same (`0005_lock_down_test_tables`, and `0006_database_environment` in its own migration). A migration that adds a table must enable RLS on it (`tests/infra/supabase-lockdown.test.ts` fails until it does).
- **A database belongs to one environment.** The first build or start of production or the test environment on a database no environment has claimed records its name in `database_environment`. From then on every other environment refuses it: a build fails before migrating, changing nothing (`Migration failed: This database belongs to production, so staging won't use it. Check the database URL.`), and the app refuses to start, so every request fails with a 500 and logs `database_environment_mismatch`. Development and test never claim a database, and refuse a claimed one. To hand a database to another environment on purpose, run `delete from database_environment;` and deploy. Every environment but the test environment empties the test environment's own tables in its daily maintenance, so a test database handed to production keeps no test case, recorded reply or pretend email (it logs `test_tables_emptied` with the row count when there was anything to empty, and `test_table_empty_failed` for a table it couldn't empty, after which the step runs again).
- **Builds check the settings, then migrate.** The build command is `npm run vercel-build`: `scripts/check-config.ts`, `scripts/migrate.ts`, then `next build`. The settings check runs the app's own startup checks on the project's variables, as a request would, and on Vercel checks the database URLs: each host must have an IPv4 address, and `DATABASE_URL` must take a real connection (nothing else tries it before the deployment is live). What it finds names the variable, never its value (`Settings check failed. Fix this in Vercel …`, then one line per problem); a host it couldn't look up, or `DATABASE_URL` on the pooler's session port, is only a note. A problem, or a failed migration, fails the build, so the previous deployment stays live. The migration reads only the database's variables. Don't set `NODE_ENV` for builds: Vercel would then skip devDependencies, and the migration runs with `tsx`, one of them. A build with neither `APP_ENV` nor `NODE_ENV` counts as production, so the production project needs no `APP_ENV`. Preview deployments build the same way: their migrations go to the database their variables name, and without one the build fails. Give previews a database of their own, or none (they then don't deploy), but never the production one, or a branch's migrations would reach production before it is merged.
- **Skipped builds.** A commit whose subject starts with `WIP` doesn't deploy (`ignoreCommand` in `vercel.json`), so work-in-progress snapshots never migrate the database.
- **Jobs.** Vercel Cron calls `/api/cron/tick` every minute (per-minute schedules need the Pro plan, and crons run only on the production deployment), sending `CRON_SECRET` as a bearer token. Nothing runs jobs inside the web functions there. The tick route has `maxDuration` 300 seconds (the interview routes keep 60). A tick claims no job after 30 seconds and every job is over by 280 (`CRON_TICK_LIMITS` in `src/server/jobs/limits.ts`), both on real time. Extraction gives each model attempt up to 120 seconds, two attempts a run, which fits in what a tick leaves even a job it claims at its last moment; the job's own retries (5 attempts, backing off from 30 seconds) cover the rest. Ticks may overlap, which is safe: jobs are claimed under a lock, and a runner records an outcome only while the job is still its claim.
- **Model calls.** The Anthropic SDK makes no retries of its own, so each attempt is one request and ends within its timeout. The interview retries a turn once, extraction once, then its job with backoff. A configuration error from the model provider (the API key refused, no permission, an unknown model, billing, a spend limit, or the account on hold) is never retried, since no retry could get past it: the interview asks the script's question at once and logs `interview_model_failed` at error level, with `config_problem` and `provider_status`; extraction logs `extraction_model_config_error` at error level and waits for the next hour without using up an attempt, hour after hour until the setup is fixed or the transcript is deleted. Alert on both.
- **State that every instance shares.** Each request may run on a different, short-lived instance, so the rate limits, the self-answering check and the hourly count of model calls are kept in Postgres (`rate_limit_buckets`, `grouping_signals`, `llm_call_counters`). The first two are keyed by keyed hashes (an HMAC under a secret derived from the newest `FIELD_ENCRYPTION_KEYS` key), never by an IP address, cookie or email, and every tick deletes those whose window has ended; the model-call count holds only an hour and a number, kept 7 days. Putting a new key first in the ring starts the rate-limit windows, and the 24-hour self-answering memory, afresh.
- **Model spend.** `LLM_MAX_CALLS_PER_HOUR` (default 2000, at least 2) caps model calls app-wide per clock hour. Interview turns may use 80% of it (1600 by default), extraction all of it, so interview traffic can never starve extraction. Over its limit, an interview asks the script's fixed questions and extraction waits for the next hour without using up an attempt. The warning `llm_call_ceiling_reached` is logged once an hour for each limit, with `purpose` naming the one reached. Set a monthly spend limit in the Anthropic Console as well.
- **Moderators.** From your machine: `APP_ENV=production npm run staff:add -- someone@example.com`, with `DATABASE_URL` set to the production database. It reads only the database's variables, and refuses a database another environment has claimed.

### Other hosts

- Set `APP_ENV=production` (or `NODE_ENV=production`) for every process, migrations and the worker included: the app claims the database for production, and a run as development refuses it after that.
- Apply migrations with `npm run db:migrate` (it uses `DATABASE_MIGRATION_URL`, else the runtime URL), then run the web app (`npm run build`, then `npm start`) and the job worker (`npm run worker`) as separate processes. On hosts without long-running workers, call `POST /api/cron/tick` every minute with `Authorization: Bearer $CRON_SECRET` instead. One of the two must run. `CRON_SECRET` is required either way, so the endpoint is never open without one.
- Add moderators with `APP_ENV=production npm run staff:add -- someone@example.com`; they sign in at `/staff/login`.

### Everywhere

- Configure the host so access logs don't keep client IP addresses (spec: IP addresses are never stored), and set `NEXT_TELEMETRY_DISABLED=1`.
- Responder rate limits are per link and network, so the client IP must come from the host: run behind a proxy that overwrites `X-Forwarded-For` (Vercel does), or set `CLIENT_IP_HEADER` to the header your host sets. A client-controlled `X-Forwarded-For` would let a caller mint fresh budgets.
- `SELF_ANSWER_CHECK` defaults to `full` (one browser or one network counts as one responder for 24 hours) everywhere but the test environment, where it is `off`; production refuses anything but `full`. `browser` uses the browser alone; `off` remembers nothing.
- A `.env.local` holding `VERCEL=1` (as `vercel env pull` writes it) makes `npm run dev` refuse to start without `DATABASE_URL`; delete that line. `npm run e2e` always runs on a throwaway embedded database, with console email and the scripted interviewer, whatever `.env.local` says.
- Run `npm run db:migrate`, `staff:add` and `worker` with `APP_ENV` set to the environment whose database they are for, and don't export a pulled `.env.local` into your shell: its `VERCEL_ENV=development` makes a script count as development, which claims nothing and refuses a claimed database.
- Signing in returns you to the page you asked for. A requester who opens one of their own pages signed out (the report-ready email's link, a bookmark) goes to `/login?next=…` and lands back on it after signing in, with an emailed link or Google or Apple; only a short list of requester pages qualifies (`src/lib/return-path.ts`), and onboarding comes first for a new account.
- `npm audit` reports a moderate advisory in a development-only dependency of `drizzle-kit` (esbuild's dev server); it doesn't ship in the app.

## Test environment on Vercel

A second deployment where Jason tries the whole product alone before inviting anyone: signing in as pretend requesters, logging dates, making links, answering them as pretend responders, and moving time forward to watch links expire and reports release. Everything below exists only with `APP_ENV=staging`, and production refuses to start with any of it.

Set it up as a Vercel project of its own (so it has its own address, and Vercel Cron runs on it, since crons run only on a project's production deployment) on the same repository, with a Supabase project of its own. A database belongs to one environment: each environment marks an unmarked database at its first build or start, and from then on the other refuses it, so pointed at production's database, the test environment's deploy fails before migrating and the app refuses to start. A production database that predates the marking (migration 0006) stays unmarked until production's next build, and both projects build the same push in no set order, so mark such a database yourself before that push, from your machine: `APP_ENV=production DATABASE_MIGRATION_URL=<production's session pooler URL> npm run db:migrate` (it migrates and records `production`). A production database created after this needs nothing: its own first build marks it. Either way, make sure the test project's database variables name the test Supabase project. Its variables, or the Supabase integration's `POSTGRES_URL` and `POSTGRES_URL_NON_POOLING` in place of the two database URLs:

| Variable | Value |
| --- | --- |
| `APP_ENV` | `staging` |
| `APP_URL` | `https://date-feedback-test.vercel.app` |
| `DATABASE_URL` | the test Supabase project's Session pooler string (host `…pooler.supabase.com`), with its port changed from 5432 to 6543 |
| `DATABASE_MIGRATION_URL` | the same Session pooler string, port 5432 as given |
| `FIELD_ENCRYPTION_KEYS` | a key ring of its own, not production's (`npm run keys:generate`) |
| `ANTHROPIC_API_KEY` | an Anthropic key (the interviews and extraction are real) |
| `CRON_SECRET` | a long random value |
| `STAGING_PASSCODE` | a long random passphrase (four or more random words, say; at least 8 characters); it signs in without email, as anyone, and confirms a reset |
| `STAFF_EMAILS` | comma-separated addresses that get a staff account (admin) on each deploy |
| `NEXT_TELEMETRY_DISABLED` | `1` |

It runs like production (https, secure cookies, real secrets, Vercel Cron every minute, migrations on every deploy) with these differences:

- **A banner on every page:** "Test environment: don't send these links to real people. The test team reads every chat here and may keep some as test cases." (The responder's own copy stays production's word for word, so test chats are what production's would be.)
- **No email is sent.** Every email is kept in the database and shown in the test panel's outbox, sign-in links clickable.
- **Sign-in without email.** The sign-in pages (`/login`, and `/staff/login` for the console) have a "Test passcode" field. With the passcode, the page shows an "Open sign-in link" button. Without it, or with a wrong one, everything works as in production. After 10 wrong passcodes from one network in an hour, or 100 across the app in a day, the passcode stops working without saying so: the page shows the usual "check your email" screen and the email lands in the outbox. Each count ends an hour (or a day) after its first wrong passcode, on the test clock; changing `STAGING_PASSCODE` in Vercel and redeploying starts both fresh, and so does the test panel's reset, which deletes every rate-limit count.
- **Staff from `STAFF_EMAILS`.** Each deploy adds any listed address that has no staff account as an active admin; it never changes or removes anyone.
- **Every answer counts as a different person.** The self-answering check is off (`SELF_ANSWER_CHECK=off`, the default here), because one person plays every pretend responder, and the private windows of Chrome, Edge and Firefox share one cookie jar while any of them is open.
- **No link cap to speak of:** 1000 links per 30 days instead of 12.
- **A test panel** at `/staff/test`, linked from the console: whether the AI is answering, the way into the AI testing tools and their download (below), the test time, jumps forward (+1 day, +7 days, to the next report release, or to a chosen date and time), "Run background jobs now", the outbox, and a reset (it asks for the passcode again) that deletes everything but the staff accounts, the taxonomy, your test cases with their runs, and the database's environment mark, and puts the clock back on real time. After a jump, the work that came due runs at once, within a tick's limits (no job claimed after 30 seconds, every job over by 280), and the panel says what it did: for each monthly release, how many reports came out and why any answers wait for the next month, and how many interviews are still waiting for their themes. Every other build leaves the panel and its API out (they are `*.staging.tsx` and `*.staging.ts` files, which only a build with `APP_ENV=staging` picks up), so there these paths are unknown URLs. Vercel gives builds the project's variables, so the test project's `APP_ENV` covers its build too.
- **Time.** Everything follows the test clock, sessions and sign-in links included: a jump of more than 12 hours ends your console session, so sign in again with the passcode (the panel's "Sign in again" brings you back to it). Transcripts and paraphrases are the exception: jumping never deletes them, and they are still deleted 14 and 90 days of real time after the interview. Run time limits and job locks keep to real time as well, so a jump or reset never cuts a run short or makes a job still running elsewhere look crashed.
- **Is the AI answering?** The panel's first card says it in plain words: whether the latest calls worked or what went wrong (a refused key, model, billing or spend limit says what to fix), which questions responders are getting (the AI's or the script's), this hour's model calls against `LLM_MAX_CALLS_PER_HOUR` (test time), and the latest calls, from a log that keeps no content (what each call was for, the model, whether it worked, its time and its token counts) for 14 days of real time. "Check the model now" makes one tiny call that sends no chat, counted in the hourly limit.
- **Answers** at `/staff/test/answers`: every answer to a test link, newest first, with filters (with a chat, to grade, needs a look). An answer's page shows the taps, the chat with each interviewer line marked as the AI's, the script's or fixed text and why (and what the AI wanted to ask instead, when the server didn't use its reply), every extraction attempt with what the model sent back, the themes kept, the themes dropped and why, the safety flag, the turning point, and why a chat was skipped. Opening an answer with a chat writes the staff access log.
- **Grading,** on the answer's page and saved as you go: each theme correct, partly or wrong (and what it should have been), the themes it missed, whether the chat should have been flagged, a verdict, how the interviewer came across, bad questions, and notes (encrypted, and deleted with the chat). Then "Next answer to grade".
- **Re-runs:** "Try another model" re-runs the chat's extraction on other models or efforts in the background, side by side with the original and your grading, with what each costs. It never changes the answer's themes or any report.
- **Test cases** at `/staff/test/cases`: "Save as a test case" keeps a graded chat with the themes it should give, after you confirm a tester wrote it, until you delete it; the reset keeps it, and deleting the pretend account doesn't delete test cases saved from its answers. "Load written chats" adds the made-up chats of the [test set](test-set/README.md), one JSON file each: a file with a mistake is refused with the reasons while the others go in, and a file loaded again replaces its case. Run every case, or one, on a model and effort in the background after its cost estimate (a costly run asks first); a run shows what passed, what got worse since the last run on that model and effort, and the latest runs on the current prompt side by side. For a written chat it also says which of its names, places and quotes turned up in the AI's summaries, and whether the app would have stored them.
- **Download test data (JSON)** on the panel: the answers with their chats, what the AI sent back, your grades and notes, and the test cases with their runs, to hand to Claude. It comes in parts that each stay well under the host's 4.5 MB response limit: a part holds fewer answers when they carry many re-runs, and each answer's newest re-runs (each case's newest results) come with what the AI sent back, older ones with their scores. No emails, date labels or link addresses, and each download goes in the staff access log; only the panel's own link starts one. Only share it if every answer in it was written by a tester or made up for the test set.
- **The tools' share of the model calls:** re-runs, test-case runs and checks may use half of `LLM_MAX_CALLS_PER_HOUR`, counted with everything else; production gives them none. What the tools record about a chat (raw replies, dropped themes, re-runs, notes) goes with its transcript. Their log lines carry ids and counts only: `answer_graded`, `test_experiments_queued`, `test_case_saved`, `test_cases_loaded`, `test_case_updated`, `test_case_deleted`, `test_case_run_started`, `test_case_run_cancelled`, `model_check_done`, `test_data_exported`, `test_artifacts_purged`, and the warnings `test_recorder_failed`, `test_call_log_failed` and `test_artifacts_purge_failed`, none of which changes what the app did.

How to use it:

1. Open `/staff/login`, enter an address from `STAFF_EMAILS` and the passcode, then "Open sign-in link". The console's nav has the test panel.
2. In a normal window, sign in at `/login` as a pretend requester (any address, plus the passcode), log a date with "They said no", and make its link.
3. Answer each link from a window where its pretend requester isn't signed in (a private window is easiest): their own signed-in window only gets a preview, where nothing is saved. One window can answer as every pretend person. To try the self-answering check itself, set `SELF_ANSWER_CHECK=browser` and redeploy, then close every private window between pretend people in Chrome, Edge and Firefox, or use a separate browser profile for each.
4. In the test panel, jump ahead: "+7 days" expires the links, "To the next report release" releases a report once at least 3 people answered 3 different links at least 7 days before the release (jump twice if they're too recent) and at least one link that could feed it went unanswered (a report waits while everyone answered). An answer with a chat counts once its themes are extracted. The panel says after each jump whether a report came out and, if not, why. The requester's "report ready" email appears in the outbox.
5. "Delete all test data" to start over. Your test cases stay.
6. Open Answers from the panel and pick an answer: check what the AI did with it (whose words each line was, what extraction sent back, what it kept and dropped and why) and grade it as you go. "Next answer to grade" takes you on.
7. On an answer, "Try another model" to re-run its extraction on another model or effort and compare it with the original and your grading.
8. "Save as a test case" on a graded chat you wrote, or load the test set's written chats from Test cases. After changing a prompt, or to compare models, run every test case from Test cases and see what passed and what got worse since the last run.
9. "Download test data (JSON)" on the panel and hand the files to Claude to suggest prompt or model changes.
