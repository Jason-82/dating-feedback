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

- Set `DATABASE_URL` (managed Postgres), `FIELD_ENCRYPTION_KEYS` (`npm run keys:generate`), `ANTHROPIC_API_KEY`, `EMAIL_PROVIDER=resend` with `RESEND_API_KEY`, `APP_URL` (https) and `CRON_SECRET`. The app refuses to start in production without them.
- Apply migrations with `npm run db:migrate`, then run the web app (`npm run build` then `npm start`) and the job worker (`npm run worker`) as separate processes. On hosts without long-running workers, call `POST /api/cron/tick` every minute with `Authorization: Bearer $CRON_SECRET` instead. One of the two must run: staff sign-in links, extraction, the 10-minute interview cap and transcript deletion all go through jobs.
- Add moderators with `npm run staff:add -- someone@example.com`; they sign in at `/staff/login`.
- Configure the host so access logs don't keep client IP addresses (spec: IP addresses are never stored), and set `NEXT_TELEMETRY_DISABLED=1`.
- Responder rate limits are per link and network, so the client IP must come from the host: run behind a proxy that overwrites `X-Forwarded-For` (Vercel does), or set `CLIENT_IP_HEADER` to the header your host sets. A client-controlled `X-Forwarded-For` would let a caller mint fresh budgets.
- `npm audit` reports a moderate advisory in a development-only dependency of `drizzle-kit` (esbuild's dev server); it doesn't ship in the app.
