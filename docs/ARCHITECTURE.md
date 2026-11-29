# Architecture

How the phase 1 MVP in `docs/spec.md` (revision 2) is built. Conventions and privacy invariants: `CLAUDE.md`.

## Shape

One Next.js app (`src/app`) serves three surfaces through one API (`src/app/api`):

- **Responder pages** `/r/[token]`: public, no login, no third-party scripts. Landing and consent, the quick option, the AI chat, the safety form.
- **Requester app**: sign-in, onboarding, dashboard (date log, next report date, yes-rate stats), log a date, date detail and link offer, link ready, reports, settings.
- **Staff console** `/staff`: safety queue, user detail and actions, taxonomy review, metrics; in the test environment only, the test panel `/staff/test` (test clock, run jobs now, outbox, reset).

Route handlers are thin; all logic lives in services under `src/server`, which take an `AppContext` (database, clock, field crypto, LLM, email, logger, rate limiter, config). Background work runs through a Postgres job queue; a worker process (`npm run worker`) or the in-process runner (dev) executes it, and an authenticated cron endpoint (`/api/cron/tick`) drives it on hosts without long-running workers. On Vercel, Vercel Cron calls that endpoint every minute (`vercel.json`), with `maxDuration` 300.

Only two components call the LLM: the interview service (next question) and the extraction worker (transcript to theme codes). Reports are built from the database alone, using fixed display lines.

```mermaid
flowchart LR
  subgraph Browser
    R[Responder pages /r/token]
    Q[Requester app]
    S[Staff console]
  end
  R & Q & S --> API[Route handlers src/app/api]
  API --> SVC[Services src/server]
  SVC --> DB[(Postgres / PGlite)]
  SVC --> LLM[Claude API]
  SVC --> MAIL[Email provider]
  W[Job runner: worker or cron] --> SVC
```

## Module map (`src/server`)

| Module | Responsibility |
| --- | --- |
| `config.ts`, `context.ts`, `clock.ts`, `errors.ts`, `logger.ts`, `ratelimit.ts`, `http.ts` | Foundation: env config (`isDeployed` for production and the test environment alike, `isStaging` for the test environment only; `selfAnswerCheck`), dependency container, time (`realNow(clock)` gives real time for run time limits and job locks), error types, scrubbed logging, rate limits in Postgres (`rate_limit_buckets`, keyed by `ctx.crypto.keyedHash`; a hit judges and counts in one statement, and `{ counts: false }` judges without counting, which the passcode check uses for the right passcode), route helpers (`stagingOnly`) |
| `crypto/fields.ts`, `crypto/tokens.ts` | AES-256-GCM field encryption bound to table/column/row; `keyedHash` (HMAC under a key derived from the newest field key) for rate-limit, self-answering and passcode-guess keys; random tokens stored as SHA-256 hashes |
| `db/schema.ts`, `db/client.ts` | Drizzle schema (source of truth for migrations in `drizzle/`); Postgres (TLS unless `sslmode=disable`) or PGlite |
| `db/environment-marker.ts` | Which deployed environment owns the database (`database_environment`): `readDatabaseOwner`, `checkDatabaseEnvironment`, `claimDatabaseEnvironment`. Checked when the app opens Postgres, by `scripts/migrate.ts` before and after migrating, and by the test environment's reset and staff bootstrap |
| `jobs/queue.ts` | Postgres job queue (enqueue with dedupe key, claim with SKIP LOCKED, retry with backoff). Locks are taken and judged on real time (a lock from further ahead than its timeout, left by test time before that, is taken over too); complete, defer and fail write only while the claim (same attempt number) still holds, else the runner logs `job_claim_lost` |
| `jobs/limits.ts` | `JOB_TIMEOUT_MS` (a job's 5-minute time limit) and `JOB_LOCK_TIMEOUT_MS` (its lock, a minute longer, the queue's default); `CRON_TICK_LIMITS`: a tick claims no job after 30 s and every job is over by 280 s, also used by the test environment's run-now |
| `jobs/runner.ts`, `jobs/scheduler.ts` | Handler registry, `runDueJobs`, `runCronTick`, worker loop; periodic enqueueing (stale-interview sweep, daily maintenance, monthly reports) |
| `llm/` | `LlmClient` interface, Anthropic implementation (no SDK retries: one attempt is one request), scripted fake |
| `llm/ceiling.ts` | The hourly ceiling on model calls (`llm_call_counters`), wrapped around `ctx.llm`: interview turns may use `INTERVIEW_CALL_SHARE_PERCENT` (80%) of `LLM_MAX_CALLS_PER_HOUR`, extraction all of it |
| `email/` | Sender interface (Resend, console, memory, and the test environment's outbox, which keeps every email in `test_outbox` for the test panel) and requester email templates |
| `auth/` | Magic links, sessions, Google/Apple OAuth, staff sign-in (the link is sent by a job, so the answer is the same for any address), request guards; in the test environment, sign-in with the passcode (the answer is the same either way; wrong passcodes are limited per network and app-wide, each limit judging a passcode in the same statement that counts it, so a burst sent at once is judged one guess at a time) |
| `dates/` | The requester's date log: outcomes, link-offer rules, link creation (cap, one per date), `DateSummary`; yes-rate stats |
| `responder/` | Link resolution, per-link-and-network rate limits, consent and the per-device resume session, quick option, close (wrong person, stop), safety form, self-answering grouping |
| `responses/lifecycle.ts` | When a response is finished, has content, and which turning-point stage it has (shared by quick, interview, extraction); exclusion (safety and self-harm keep the device's own answers for its chat; a released response is frozen) |
| `interview/` | Fixed script and copy, prompt builder, interview engine (server-owned state and caps), keyword safety screen, fake interviewer |
| `extraction/` | Transcript to theme items (validation, confidence filter, paraphrase scrub), fake extractor |
| `reports/` | Pooling (pure), monthly release, all-time view, report reads and feedback |
| `moderation/` | Safety reports, automatic flags (Stops and wrong-person marks, a safety report, an under-18 signal, the pace pattern), staff queue and actions, access log, taxonomy review, metrics |
| `staging/` | The test environment only (`assertStaging` in every service): the offset clock (real time plus an offset in `test_settings`), time travel (forward only; transcripts' and paraphrases' purge times move with it), run-now (`runDueWorkNow`, which also sums up each monthly release it ran and the interviews still waiting for extraction, in counts), the reset, and the `STAFF_EMAILS` bootstrap. Its page and routes are `*.staging.tsx` and `*.staging.ts`, built only when `APP_ENV=staging` (`pageExtensions` in `next.config.ts`) |
| `retention/` | Daily maintenance (expire links, purge transcripts/paraphrases/safety content and the answers of never-pooled responses once no chat can read them, auth cleanup, queue reminders), account export and deletion |

Shared with the client (`src/lib`): `domain.ts` (vocabulary and thresholds), `taxonomy.ts` (taxonomy v1 and quick-option labels), `copy.ts` (fixed copy and templates), `contracts.ts` (API schemas).

## Key decisions

- **Ask-first flow (spec revision 2).** The app never asks for a second date. The requester logs dates and outcomes; a link is offered only after a no, 7 days of no reply, or an ending. Responders choose taps or the interview; nothing they send is identified.
- **Responses are the pooling unit.** A response is everything one responder sent through one link. `responses.completed_at` is set only when all started parts are finished and processed (see `responses/lifecycle.ts`); the 7-day rule measures it.
- **The link looks the same on every device.** The requester holds the link, so several devices can confirm 18+ on it (`responder_sessions`). The first to send anything owns the pooled response (`claimResponseForSession`); later devices get shadow responses that behave the same for them but are never pooled. A device's own answers (a shadow's, or those of a response a safety report keeps out of the pool) stay for that device's chat until the chat ends or the link closes, then go in the daily run, so what the interviewer knows never depends on other devices. The link's owner gets a preview in their signed-in browser.
- **Responder budgets are per link and network.** Rate limits on `/api/r/**` are keyed by one HMAC of the link's token hash and the client's network (its IP, or the /64 for IPv6), never by the link alone, and no key holds the token hash itself, so no bucket can be matched to its link: a shared per-link counter would let whoever holds the link see other devices' activity, or a safety report, by probing until refused. The `/r/[token]` page render counts in the same budget as the API. IPv4-mapped IPv6 reads as the IPv4 address; without a usable IP the key falls back to a well-formed browser cookie, else one bucket per link. Budgets are only as strong as the client IP, so the host must overwrite `X-Forwarded-For` (or set `CLIENT_IP_HEADER`).
- **People, not rows, are counted.** The self-answering check (24 hours from that browser's or network's latest answer, keyed by HMACs of a browser cookie and the network: the IP, or the /64 for IPv6; a released response's group is never changed) can give several responses one random `responder_group_id`; pooling counts each group as one responder. `SELF_ANSWER_CHECK` is `full` in production (refused otherwise); the test environment defaults to `off`, which remembers nothing.
- **Shared state lives in Postgres.** On a serverless host each request may reach a different instance, so rate limits (`rate_limit_buckets`), the self-answering check (`grouping_signals`) and the model-call count (`llm_call_counters`) are rows every instance shares. The first two hold only keyed hashes (`ctx.crypto.keyedHash`), never an IP address, cookie, email or token, and every job tick deletes the expired ones (windows are at most 24 hours).
- **Supabase's API serves nothing.** Migration `0003_lock_down_supabase_api` turns on row level security with no policies on every table and takes the schema's privileges away from Supabase's `anon` and `authenticated` roles; `0005_lock_down_test_tables` and `0006_database_environment` turn it on for the tables added later; `tests/infra/supabase-lockdown.test.ts` fails for a table without RLS.
- **A database belongs to one environment.** Production and the test environment claim an unclaimed database on their first build or start, and every environment refuses one another has claimed, so the test environment can never run jobs, make admins or reset in production's database. Development and test never claim one.
- **A test environment for one person** (`APP_ENV=staging`, `src/server/staging/`). The founder plays every requester and responder before anyone is invited: passcode sign-in, an email outbox, an offset clock that only moves forward, run-now, a reset and a banner; otherwise it runs with production's security (https, secure cookies, real secrets). Production refuses all of it, every other build leaves out its page and routes (they are `page.staging.tsx` and `route.staging.ts`, which only the test environment's build picks up: `pageExtensions` in `next.config.ts`), its routes are `stagingOnly` and its services call `assertStaging`. Run time limits and job locks keep to real time, and transcripts and paraphrases are still deleted 14 and 90 days of real time after the interview.
- **No running counter.** With links going out one at a time, any count that moves between reports would show whether one person answered, so the dashboard shows only the next release date.
- **Dates and links are separate tables.** A date can exist without a link; a link (`requests`) belongs to exactly one date and is never reissued. Deleting a date withdraws its link and detaches it (`date_id` null) but keeps the link and any response pooled, so deletion can't reveal whether that person answered.
- **Event log for caps and rules.** `requester_events` keeps link creations and stops even after a date is deleted, so deleting dates can't reset the 12-per-30-days cap or dodge the 3-stops rule.
- **Released responses are frozen.** Once a response is in a released report, nothing changes it: a later safety report stays with moderation, and the all-time view is built from released responses as they stood at release.
- **Safety reports are detached.** They keep their own encrypted copy of what moderation needs, so deleting a date or account never destroys an open case; their content is purged at close or after 90 days.
- **Server-owned interview state.** The model only writes the next message; the server decides topics, follow-ups and endings, and its caps win.
- **No model on the report path.** Reports use only codes and fixed display lines; `other.*` labels are never shown.
- **Embedded Postgres for development.** With no `DATABASE_URL`, the app and tests run on PGlite (Postgres in WASM), so `npm run dev` and `npm test` need no setup. Production uses managed Postgres.
- **LLM defaults.** One Claude model for both interview and extraction (`DEFAULT_MODEL` in `src/server/config.ts`), overridable by env. Interview turns use low effort and a 15 s timeout, extraction two attempts of up to 120 s inside a cron tick; the SDK makes no retries of its own; JSON is enforced with structured outputs and validated again on our side; refusals fall back server-side (`fallbacks: "default"`), and any remaining failure uses the script's fixed question. Current Claude models don't accept a temperature setting, so the spec's "low temperature" becomes low effort plus a strict schema.
