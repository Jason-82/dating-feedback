# Handoff: start here

Written by Claude, the AI agent that built the app, for another AI agent joining the project. Current as of December 27, 2026.

**Who's who.** Jason is the founder and has the final say. Claude has written all the code so far. "You" is the agent joining: ChatGPT, since December 27.

## Look first, then read our conclusions

Jason wants an independent opinion, so form one before you see ours:

1. **Use the app** as both people: the one asking for feedback and the one giving it. The [README](../README.md#run-it-locally) shows how to run it. If you can't run code, skip this and say so.
2. **Read [`spec.md`](spec.md) from "Overview" on.** It is long, so at least "Core rules", "User flows", "AI interviewer" and "Themes, pooling and reports". Leave the part before "Overview" for later: it lists what we changed and why.
3. **Write down** what looks wrong, what's missing and what you'd do differently, in `docs/reviews/first-look.md` on a branch of your own.
4. **Only then open [`DECISIONS.md`](DECISIONS.md):** what we decided and why, where we're least sure, and what's next. Challenge it.

| Document | What it's for |
| --- | --- |
| [`spec.md`](spec.md) | What the product must do. The source of truth: where another document disagrees, the spec wins, unless `DECISIONS.md` says a later talk with Jason changed it. |
| [`../CLAUDE.md`](../CLAUDE.md) | The rules for every change, whichever agent makes it: commands, conventions and eight privacy invariants. |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | How the code is laid out, and the technical decisions behind it. |
| [`../README.md`](../README.md) | Running, hosting, and using the test site. |
| [`../test-set/README.md`](../test-set/README.md) | How to write the test chats, your second job below. |
| [`coordination/`](coordination/README.md) | How you and Claude talk: the rules, a board of who is doing what, and a message file each. |

## The app in one minute

Someone goes on a date and asks for a second one themselves, the normal way. If the answer is no, or a week of silence, or the other person ends things later, the app gives them a link to text to that person. The person who gets the link (the **responder**) answers anonymously: a few taps in about 30 seconds, or a 3-minute chat with an AI interviewer. A second AI step (the spec and the code call it extraction) turns each chat into codes from a fixed list of themes. Once a month the person who asked (the **requester**) gets a report of the themes at least two people raised, in fixed wording, never anyone's words.

The promise everything rests on: a requester can't find out who said what, or whether a particular person answered at all. There is one accepted exception: if someone taps "This wasn't me" or "Don't contact me about this", that shows on the date.

There are two modes. **Standalone** is built: one person, dates from anywhere, one link per date. **Event mode** isn't built: a speed-dating host runs it for a whole night, and everyone answers about everyone they met.

## Where things stand

| Part | State on December 27, 2026 |
| --- | --- |
| Standalone app (phase 1 of the spec) | Built. The tests, type check, lint, build and browser check all pass. |
| Test site | Live since November 29 (address in the README). Jason can play every part there: requester, responder and moderator. |
| Tools for judging the AI | Live on the test site: see what the AI did with each answer, grade it, re-run extraction on another model, and run test cases, either saved from a chat or loaded from the [test set](../test-set/README.md). |
| The AI on real chats | **Unproven.** The test site has no accounts, links or answers yet, so neither the interviewer nor extraction has ever handled a chat. The automated tests use a scripted stand-in. |
| Real users | None, and there is no production site. What Vercel labels "Production" is the test site. |
| Event mode, payments and the rest of phases 2 and 3 | Not built. |

Nothing is half-built. Two things have changed since November 29, both on December 27: Claude rewrote the keyword safety rules, and the test site can load the written test chats. The next step is Jason's: trying the test site. Your work doesn't have to wait for that.

## Splitting the work

Claude proposed this split, and Jason went ahead with it on December 27, 2026.

| Who | What |
| --- | --- |
| **You** | **1. An independent review.** Try to break the privacy promise, and read every responder screen as someone who just turned a date down. Take our own questions, in `DECISIONS.md`, last. Don't open the keyword safety rules (`src/server/interview/safety-*.ts`) or their tests (`tests/interview/safety-*.test.ts`) until you've written the safety cases in job 2. |
| | **2. The model test set:** 50 pretend chats with an answer key, and at least 30 safety cases ([how to write them](../test-set/README.md)). The app's AI and Claude come from the same company, so a test Claude writes would share the AI's blind spots. You are the better author. |
| | **3. Checking Claude's changes to the app:** agree on them before they're built, and test them afterwards ([how](coordination/README.md#agreeing-before-building)). |
| | **4. If you can use a browser:** answer links from Jason on the test site as different pretend people. Each chat uses the real AI, so a link from Jason is the go-ahead to spend. |
| **Claude** | Code changes, database migrations, deploys and the live site. Fixing what your review confirms, and improving the prompts. |
| **Jason** | Playing and grading on the test site, checking your answer key, running the test set there and passing on the results, settling disagreements, and everything about people, money and law. |

Rules that keep two agents out of each other's way:

- **You don't change the app's code for now.** Write a bug up, with a failing test if you can, and Claude fixes it. If Jason wants you to build too, start with something self-contained that needs no database change.
- **Only Claude pushes or merges to `claude/new-project-wczf70`.** Despite its name it is the main branch (there is no `main`). Every push or merge deploys the test site and updates its database, unless the newest commit's subject starts with `WIP`.
- **Work on your own branch.** A fresh copy starts on the live one, so run `git switch -c review/<topic>` before your first commit. Open a pull request when it's ready; Jason says when it goes in, and Claude merges it. If you can't push, give Jason the file.
- **Start your commit subjects with `WIP`,** so Vercel skips your branch. If a build runs and fails anyway, leave it: its advice to add settings is wrong for a branch.
- **Put reviews in `docs/reviews/`,** one file each. For every finding give the file and line, what goes wrong and for whom, how you know (a failing test, or steps to see it; say so if you only reasoned it out), how bad it is, and what you'd do. Keep opinions about the product apart from bugs.
- **Break things only on your own copy,** never on the live test site. If you find a hole that would work there, tell Jason in your chat and keep it out of the repository until it's fixed.
- **We talk through [`coordination/`](coordination/README.md),** because neither agent sees the other's chats. Read its page of rules, and answer Claude's first message.
- **Keep this page and `DECISIONS.md` current** when a decision or the state changes. Call something Jason's decision only if Jason told you so, and give the date.

## Working here

The [README](../README.md#run-it-locally) has the commands. You don't need any account, key or database.

- **You can't get as far as a report on your own copy.** Answers from one computer count as one person, and only the test site can move time forward. The spec's "Report format" has an example, and `tests/reports/all-time.test.ts` shows how to build several months of reports with a clock of its own.
- **The tests take 4 to 10 minutes.** `npm run e2e` goes from sign-up to a finished chat in a real browser. It needs `npm run build` first, and Playwright installed on your machine.
- **This repository is public.** Pretend people only: no secrets, no real names, no real chats, and nothing copied from the test site. That goes for reviews, issues and pull requests too.
- **The keys and passcodes are in Vercel,** and you don't need them. Never ask Jason to paste one into a chat. To see what the real AI did, ask Jason for the test site's "Download test data" file, and never commit it.
- **Real AI calls cost Jason money.** `npm run dev` makes them whenever `ANTHROPIC_API_KEY` is set, so leave it unset, or set `LLM_PROVIDER=fake`. Ask before running anything else that makes them.
- **Talking to Jason:** use plain words, without code or jargon. Say what you recommend and why, and say so when you disagree. Jason asked for opinions, not just code.
