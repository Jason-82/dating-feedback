# Architecture

How the phase 1 MVP in `docs/spec.md` (revision 2) is built. Conventions and privacy invariants: `CLAUDE.md`.

## Shape

One Next.js app (`src/app`) serves three surfaces through one API (`src/app/api`):

- **Responder pages** `/r/[token]`: public, no login, no third-party scripts. Landing and consent, the quick option, the AI chat, the safety form.
- **Requester app**: sign-in, onboarding, dashboard (date log, next report date, yes-rate stats), log a date, date detail and link offer, link ready, reports, settings.
- **Staff console** `/staff`: safety queue, user detail and actions, taxonomy review, metrics.

Route handlers are thin; all logic lives in services under `src/server`, which take an `AppContext` (database, clock, field crypto, LLM, email, logger, rate limiter, config). Background work runs through a Postgres job queue; a worker process (`npm run worker`) or the in-process runner (dev) executes it, and an authenticated cron endpoint can drive it on hosts without long-running workers.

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
| `config.ts`, `context.ts`, `clock.ts`, `errors.ts`, `logger.ts`, `ratelimit.ts`, `http.ts` | Foundation: env config, dependency container, time, error types, scrubbed logging, in-memory rate limits, route helpers |
| `crypto/fields.ts`, `crypto/tokens.ts` | AES-256-GCM field encryption bound to table/column/row; random tokens stored as SHA-256 hashes |
| `db/schema.ts`, `db/client.ts` | Drizzle schema (source of truth for migrations in `drizzle/`); Postgres or PGlite |
| `jobs/queue.ts` | Postgres job queue (enqueue with dedupe key, claim with SKIP LOCKED, retry with backoff) |
| `jobs/runner.ts`, `jobs/scheduler.ts` | Handler registry, `runDueJobs`, worker loop; periodic enqueueing (stale-interview sweep, daily maintenance, monthly reports) |
| `llm/` | `LlmClient` interface, Anthropic implementation, scripted fake |
| `email/` | Sender interface (Resend, console, memory) and requester email templates |
| `auth/` | Magic links, sessions, Google/Apple OAuth, staff sign-in (the link is sent by a job, so the answer is the same for any address), request guards |
| `dates/` | The requester's date log: outcomes, link-offer rules, link creation (cap, one per date), `DateSummary`; yes-rate stats |
| `responder/` | Link resolution, per-link-and-network rate limits, consent and the per-device resume session, quick option, close (wrong person, stop), safety form, self-answering grouping |
| `responses/lifecycle.ts` | When a response is finished, has content, and which turning-point stage it has (shared by quick, interview, extraction); exclusion (safety and self-harm keep the device's own answers for its chat; a released response is frozen) |
| `interview/` | Fixed script and copy, prompt builder, interview engine (server-owned state and caps), keyword safety screen, fake interviewer |
| `extraction/` | Transcript to theme items (validation, confidence filter, paraphrase scrub), fake extractor |
| `reports/` | Pooling (pure), monthly release, all-time view, report reads and feedback |
| `moderation/` | Safety reports, automatic flags (Stops and wrong-person marks, a safety report, an under-18 signal, the pace pattern), staff queue and actions, access log, taxonomy review, metrics |
| `retention/` | Daily maintenance (expire links, purge transcripts/paraphrases/safety content and the answers of never-pooled responses once no chat can read them, auth cleanup, queue reminders), account export and deletion |

Shared with the client (`src/lib`): `domain.ts` (vocabulary and thresholds), `taxonomy.ts` (taxonomy v1 and quick-option labels), `copy.ts` (fixed copy and templates), `contracts.ts` (API schemas).

## Key decisions

- **Ask-first flow (spec revision 2).** The app never asks for a second date. The requester logs dates and outcomes; a link is offered only after a no, 7 days of no reply, or an ending. Responders choose taps or the interview; nothing they send is identified.
- **Responses are the pooling unit.** A response is everything one responder sent through one link. `responses.completed_at` is set only when all started parts are finished and processed (see `responses/lifecycle.ts`); the 7-day rule measures it.
- **The link looks the same on every device.** The requester holds the link, so several devices can confirm 18+ on it (`responder_sessions`). The first to send anything owns the pooled response (`claimResponseForSession`); later devices get shadow responses that behave the same for them but are never pooled. A device's own answers (a shadow's, or those of a response a safety report keeps out of the pool) stay for that device's chat until the chat ends or the link closes, then go in the daily run, so what the interviewer knows never depends on other devices. The link's owner gets a preview in their signed-in browser.
- **Responder budgets are per link and network.** Rate limits on `/api/r/**` are keyed by the token hash plus an HMAC of the client's network (its IP, or the /64 for IPv6), never by the link alone: a shared per-link counter would let whoever holds the link see other devices' activity, or a safety report, by probing until refused. The `/r/[token]` page render counts in the same budget as the API. IPv4-mapped IPv6 reads as the IPv4 address; without a usable IP the key falls back to a well-formed browser cookie, else one bucket per link. Budgets are only as strong as the client IP, so the host must overwrite `X-Forwarded-For` (or set `CLIENT_IP_HEADER`).
- **People, not rows, are counted.** The self-answering check (24 hours from that browser's or network's latest answer, keyed by HMACs of a browser cookie and the network: the IP, or the /64 for IPv6; a released response's group is never changed) can give several responses one random `responder_group_id`; pooling counts each group as one responder.
- **No running counter.** With links going out one at a time, any count that moves between reports would show whether one person answered, so the dashboard shows only the next release date.
- **Dates and links are separate tables.** A date can exist without a link; a link (`requests`) belongs to exactly one date and is never reissued. Deleting a date withdraws its link and detaches it (`date_id` null) but keeps the link and any response pooled, so deletion can't reveal whether that person answered.
- **Event log for caps and rules.** `requester_events` keeps link creations and stops even after a date is deleted, so deleting dates can't reset the 12-per-30-days cap or dodge the 3-stops rule.
- **Released responses are frozen.** Once a response is in a released report, nothing changes it: a later safety report stays with moderation, and the all-time view is built from released responses as they stood at release.
- **Safety reports are detached.** They keep their own encrypted copy of what moderation needs, so deleting a date or account never destroys an open case; their content is purged at close or after 90 days.
- **Server-owned interview state.** The model only writes the next message; the server decides topics, follow-ups and endings, and its caps win.
- **No model on the report path.** Reports use only codes and fixed display lines; `other.*` labels are never shown.
- **Embedded Postgres for development.** With no `DATABASE_URL`, the app and tests run on PGlite (Postgres in WASM), so `npm run dev` and `npm test` need no setup. Production uses managed Postgres.
- **LLM defaults.** One Claude model for both interview and extraction (`DEFAULT_MODEL` in `src/server/config.ts`), overridable by env. Interview turns use low effort and a 15 s timeout; JSON is enforced with structured outputs and validated again on our side; refusals fall back server-side (`fallbacks: "default"`), and any remaining failure uses the script's fixed question. Current Claude models don't accept a temperature setting, so the spec's "low temperature" becomes low effort plus a strict schema.
