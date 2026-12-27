# Project guide

Post-date feedback app, phase 1 (MVP). **The spec is `docs/spec.md` (revision 2, ask-first flow, including the review decisions listed at its top) and it is the source of truth.** Its "Core rules" are the product: a change that breaks one doesn't ship. Architecture and module map: `docs/ARCHITECTURE.md`. Where the project stands and who does what: `docs/HANDOFF.md`. What was decided and why, the open doubts and what's next: `docs/DECISIONS.md`. Update both when a decision or the state changes. ChatGPT works on this project too: start every session with `docs/coordination/` (the rules, the board, and new messages in `from-chatgpt.md` on the branch `chatgpt/messages`: open only that file, because the safety cases must stay unread until the board says so).

## Stack

- Next.js 16 (App Router, Turbopack) + React 19 + TypeScript 5.9, Tailwind CSS 4. Next.js 16 differs from older versions: read the relevant guide in `node_modules/next/dist/docs/` before writing Next-specific code (route handlers, `proxy.ts`, cookies/headers, params are Promises). Cache Components are **off**; every page is dynamic.
- Postgres via Drizzle ORM. Locally and in tests the database is embedded PGlite (no setup); production uses `DATABASE_URL`.
- Vitest for tests (`npm test`), PGlite in memory per test file.
- Claude via the official `@anthropic-ai/sdk` (only the interview service and the extraction worker call it).

## Commands

- `npm run dev` – app at http://localhost:3000 with embedded DB, fake LLM, emails printed to the terminal
- `npm test` – all tests; `npx vitest run tests/<area>` for one area
- `npm run typecheck`, `npm run lint`, `npm run build`
- `npm run db:generate` – regenerate SQL migrations after editing `src/server/db/schema.ts`

## Conventions (follow these exactly)

- **Services take `ctx: AppContext` first** (`src/server/context.ts`): `ctx.db`, `ctx.clock`, `ctx.crypto`, `ctx.llm`, `ctx.email`, `ctx.logger`, `ctx.rateLimiter`, `ctx.config`. Never read `process.env`, call `new Date()`/`Date.now()`, or import a DB singleton inside services. Use `ctx.clock.now()`.
- **Route handlers are thin** (`src/app/api/**/route.ts`): wrap with `route()` from `src/server/http.ts`, validate input with the zod schemas in `src/lib/contracts.ts`, call a service, return `json(...)`. No business logic in routes or pages.
- **Shared client/server code lives in `src/lib/`** (domain vocabulary, taxonomy, copy, API contracts) and must not import from `src/server/`.
- **Encrypted columns** end in `_enc`; encrypt with `ctx.crypto.encrypt(value, { table, column, id })` where `column` is the name without `_enc` (e.g. `{ table: "dates", column: "label", id }`). Generate row ids with `randomUUID()` before inserting.
- **Errors**: throw `AppError` (`src/server/errors.ts`) with a safe message for expected failures. Never put responder content, labels, emails or tokens in error messages.
- **Logging**: `ctx.logger.info/warn/error(event, fields)` with ids and counts only. Never log request bodies, transcripts, paraphrases, theme text, labels, emails or tokens (spec: Security).
- **Time and thresholds** come from `src/lib/domain.ts` constants (`POOLING`, `INTERVIEW_LIMITS`, `RETENTION`, `LINK_TTL_DAYS`, ...). Don't hard-code them elsewhere.
- **Model ids and prices** live only in `src/server/config.ts`: never in comments, docs or tests (tests read the catalog).
- **Jobs**: enqueue with `enqueueJob` (`src/server/jobs/queue.ts`); payloads hold ids only.
- **Test-environment-only pages and routes** are named `page.staging.tsx`, `not-found.staging.tsx`, `route.staging.ts`: next.config.ts adds those extensions only when building with `APP_ENV=staging`, so no other build contains them. Their routes still pass `{ stagingOnly: true }` to `route()`, and their services call `assertStaging(ctx)`.
- **Test-environment recording** reaches production code only through `ctx.testRecorder` (set only when APP_ENV=staging) via `recordQuietly` (`src/server/test-recorder.ts`), always outside transactions; production behaviour must never depend on it.
- **Tests**: `tests/<area>/*.test.ts`, using `createTestContext()` from `tests/helpers/context.ts` and fixtures from `tests/helpers/fixtures.ts`. Control time with `t.clock`. Never call real providers or the network.
- Keep functions small and named for what they do. Comments explain why, not what.

## Privacy invariants (check every change against these)

1. Nothing a responder sends is ever shown or returned to a requester except through a released report built from coded themes and fixed display lines (src/lib/taxonomy.ts). No quotes, paraphrases, `other.*` labels, or per-response data in any requester API, export, email or page.
2. Requester APIs, pages and emails never reveal whether a link was opened, whether anyone answered, or how (quick vs interview). Link statuses shown: live ("Link sent"), expired, stopped, wrong_person only. No running count of responses anywhere between reports.
3. The link looks the same on every device: a device without that link's resume cookie gets the normal landing page and flow whatever has happened on the link. The first device to send anything owns the pooled response; other devices get shadow responses (never pooled, deleted). Links never close because someone answered, finished, was under 18 or filed a safety report. The owner's own signed-in browser gets a preview where nothing is saved. Nothing a device gets (its screens, what its interviewer knows, its rate-limit budget, a 429's Retry-After) may depend on what other devices did or on safety reports: responder budgets are keyed per link and network, never per link alone, and a device's own answers stay for its own chat until that chat ends or the link closes.
4. Reports: at least 3 eligible responders (grouped responses count once) from 3 different links; a code shows only if 2+ distinct responders raised it with the same polarity; a line's stage and kind need 2+ responders behind them; responses must be completed 7+ days before the 15:00 UTC release instant on the 1st; a report waits if it would show that every link that could feed it was answered; safety-flagged, self-harm, minor and shadow responses are never included; released reports and the all-time view are never recomputed when a date is deleted, and a released response is frozen (a safety report after release stays with moderation and never removes it from the all-time view).
5. Nothing identifying about responders is stored: no name, contact, IP address, device id or location. IP addresses and browser cookies are never stored as they are: rate limits and the 24-hour self-answering check keep only keyed hashes of them (HMAC under a key derived from FIELD_ENCRYPTION_KEYS), deleted when their window ends.
6. Transcripts are deleted 14 days after the interview (measured in real time: the test environment's clock never shortens or lengthens it) (safety cases keep their own encrypted copy until the case closes, at most 90 days); paraphrases after 90 days. In the test environment, what the AI testing tools record about a chat (raw model replies, dropped themes and their reasons, why each interviewer line was the AI's or the script's, re-runs, grading notes) is deleted with its transcript, and their content-free model-call log after 14 days. The one exception, test environment only: a test case that staff save on purpose, after confirming a tester wrote the answers, keeps an encrypted copy of that chat and its expected themes until staff delete it, through the panel's reset too. (The test set's written chats are kept the same way; they are made up, so they hold no one's answers.) Production records none of this, and outside the test environment every test table is emptied daily.
7. Safety disclosures go to moderation only, never to reports or anything the requester can see; moderation notices never name a date or link, and warnings wait for the next 1st.
8. Emails never include a date label or report content.
