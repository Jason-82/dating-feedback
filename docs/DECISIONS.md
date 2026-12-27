# Decisions, doubts and next steps

What Jason and Claude talked about and concluded, as of December 27, 2026.

**New to the project?** Do the first three steps in [`HANDOFF.md`](HANDOFF.md) before you read on, so that your view is your own.

## What we decided, and why

Where the "Who" column names only Claude, it was Claude's call and Jason hasn't confirmed it. Challenge those first.

| Decision | Who | Why |
| --- | --- | --- |
| **Ask first, send the link after.** The app never asks for the second date. It offers a link only after a no, 7 days without a reply, or an ending. | Jason, Nov 27 | The first draft's link did both jobs, and asking through an app reads as hedging. After a no there is little pride left to lose, and explaining to an app is easier than explaining to the person. The accepted costs: feedback leans toward what went wrong, most people who go silent won't answer, and it's slower. |
| **Close every small signal.** No running count of answers, the same page on every device, no report while every link was answered, and deleting a date never changes a report. | Claude, Nov 27 and 28 | Links go out one at a time, so anything that moves when one person answers tells the requester who it was. This changed two things in Jason's first spec: a weekly "2 of 3" counter, and deleting a date together with its answers. |
| **Standalone first, event mode second.** | The spec's default. Claude first leaned toward events, then recommended this, and Jason agreed, Nov 28 | Standalone is built, and it shows whether people answer at all. Event mode would fix the low volume (a night is roughly 8 to 15 dates per person), but it needs building and a host. Claude's suggested trigger for building it next: fewer than about 1 in 5 people answer. |
| **A test stage before real people.** Jason plays everyone on the test site, sees what the AI pulls out, and has it corrected. Then 10 to 20 real people. | Jason, Nov 28 | Better to find the problems alone first. The spec still says 20 to 30 requesters over 8 weeks. Jason's number is newer, so it stands. |
| **An upper-tier Claude model for both AI jobs,** changed by a setting, not code. | Claude, Nov 28. Jason asked for good judgment and left the pick to Claude | Turning chats into themes is the hard part: a mistake lands in someone's report, and nobody is waiting for it. The interviewer is a live chat, so once there are graded chats, try the next tier down for speed. One pricier tier exists, to try only if themes get missed. |
| **Vercel and Supabase, no Redis.** | Jason brought up both and questioned Redis. Claude agreed, Nov 28 | Jason already uses both, so there's no new bill, and every push gives a live site. Postgres does what Redis was for: it holds the rate limits and the self-answering check, as keyed hashes, for at most 24 hours. |
| **The test site bends some rules on purpose.** Sign-in with a passcode, emails kept in an outbox, a clock that jumps forward, a reset, and no check for one person answering several links. | Claude, Nov 28 | One person plays everyone there. Private windows share one cookie jar, so with that check on, all the pretend people would count as one. Production refuses to start with any of it. |
| **A deploy with a wrong setting fails** instead of going live. | Claude, Nov 29 | Two wrong settings had kept the test site from starting. |
| **A second AI agent, ChatGPT.** It reviews, writes the test set and checks each change. Claude writes all the code and runs the test site. | Jason, Dec 26 and 27, on a split Claude proposed | Jason wants other eyes than Claude's on the project. One agent on the code keeps two from undoing each other's work. |
| **Saved test cases are kept until deleted,** an exception to the rule that chats go after 14 days. Test site only, saved on purpose, and only after confirming a tester wrote the answers. | Claude, Nov 29. **Jason was asked and hasn't answered** | Without it the set of test chats would vanish every two weeks. If Jason says no, saved cases will expire after 14 days too. The written test chats stay either way, because they hold no one's answers. |

The spec has more, in the part before its "Overview". Most of the points it calls settled were Claude's calls as well. The table "Open decisions for Jason" near its end lists what Jason still has to confirm.

## Where we're least sure

This is where a fresh view helps most. Until December 27 every review was done by Claude agents, so expect shared blind spots. The most important come first.

1. **Will enough people answer?** Nobody knows how many will. The spec aims for 25%, and our own guess was 1 in 5. Even at 25%, sending 6 links gives a 17% chance of a first report, and it takes 11 links to make one more likely than not (C4 in [Claude's messages](coordination/from-claude.md) has the numbers). The report can still come out empty when no two people raised the same theme. Claude suggests that each tester starts with the dates of the last two or three months. Is this the right first product, or should event mode come first?
2. **Does the safety net catch what it should?** Every answer passes a keyword screen first (`src/server/interview/safety-*.ts`: if you're writing the test set, finish your safety cases before you open them). Behind it are the interviewer's own judgment and a last check by extraction. Claude rewrote the keyword rules on December 27, because the old ones flagged "my ex keeps calling, so the timing was bad" as stalking. On answers written and sorted by AI agents who hadn't seen the rules, they caught 125 of 263 serious answers said in plain words (before: 108) and wrongly flagged 1 of 1,553 harmless ones (before: 22). The rest is up to the AI. In a rehearsal, agents following the interviewer's real instructions flagged all 90 serious answers and none of 180 harmless ones, but agents also wrote those answers, and the real interviewer has never met a real one. The keywords only know English and look at one answer at a time. A miss treats harm as ordinary feedback. A false alarm ends the chat, keeps everything that person sent out of the reports, and usually puts the requester in front of a moderator.
3. **What about a chat no AI has read?** When the AI service is down, the script asks the questions and the keywords are the only safety check. The pass that turns the chat into themes gives up after about 45 minutes. From then on the person's quick taps count in the next report as if nothing had happened, and no one is told. Claude suggests trying again until the chat is deleted after 14 days, and leaving that person's answers out of reports until an AI or a moderator has read the chat. The spec says otherwise ("up to 5 attempts"), so this needs Jason's yes.
4. **How good is the AI with real people?** Both prompts are first drafts that have only met a scripted stand-in: `src/server/interview/prompt.ts` and `src/server/extraction/prompt.ts`. The code checks the interviewer's length, one question at a time, and that it never asks about going out again (`messageProblem` in `src/server/interview/engine.ts`). Nothing in the code catches a leading question, though the core rules forbid suggesting answers.
5. **Can a requester still work out who said what?** They remember every date and know who got a link. A report says how many people answered, how many raised each theme ("2 of 3"), and how many one-off comments it left out ("2 fixable, 1 fit"). So with 4 links out and 3 answers, they know each of those people is 75% likely to have answered. Are 3 people, 2 per theme, 7 days and a monthly release enough? Look at several months of reports and the all-time view side by side, not just one report.
6. **How does it feel to get the link?** It comes from someone the responder just turned down or stopped answering. Nobody has tested whether that reads as gracious or as pressure, or how it could be misused to stay in touch.
7. **Are these the right themes?** `src/lib/taxonomy.ts` holds every code and the exact line a requester reads. Is each line fair, kind and useful? What do people say after a bad date that has no code?
8. **Is it more than an MVP needs?** There are about 38,000 lines of app code and about as many of tests, and nobody has used the product yet.

## What's next

1. **Jason plays everyone on the test site** and grades what the AI does. Until then nothing about the AI is known.
2. **Write the model test set** the spec asks for: 50 pretend chats with an answer key, and at least 30 safety cases ([`test-set/`](../test-set/README.md)). The first 5 chats are in, and the test site can load them.
3. **Improve the prompts, and compare models,** against that set. Rerun it after every change to a prompt, a safety rule or the model.
4. **Get ready for real people:**
   - A product name, and a domain, because sign-in emails need one.
   - A company, terms, a privacy policy and a lawyer's review (the spec has a checklist).
   - A plan for safety reports. Today it is one person answering within 48 hours, which is a single point of failure.
   - A production site and database of their own, with the database's certificate checked (`DATABASE_SSL_CA`) and a spend limit on the AI account.
   - The host's own request logs. They keep visitors' IP addresses and the links they opened for a short time, outside the app's control, while the core rules say no IP address is stored.
5. **Invite 10 to 20 people who date actively.** Claude suggests measuring how many people answer and how the interview does. Good reports can't be the goal yet: 20 people going on one date a week would see about one report among them in 8 weeks (C4). An outside security test comes later, before the public launch.

Known issues that can wait:

- **Every AI call costs more than it should.** The request asks for prompt caching in a way that pays the 25% write surcharge and never gets a cheaper read back (`cache_control` in `src/server/llm/anthropic.ts`). Fix it as its own change, measured before and after. A full chat is estimated at 30 to 50 cents, not measured.
- **AI pretend responders,** for more live chats than Jason wants to type, were planned on Nov 28 and never built.
- **Signing in loses the page you were headed for** in two cases: when Google or Apple sign-in fails, and when you ask for a new sign-in link.

**Waiting for Jason:** whether a change that Jason asks one agent for has to wait for the other's agreement ([both views](coordination/README.md#agreeing-before-building)), the saved test cases question above, whether to build the AI pretend responders, how long the first test with real people should last, and the spec's "Open decisions for Jason". The ones that block inviting anyone are the name, the company and lawyer, and who handles safety reports. The event host and the prices can wait, because the first test is standalone and free.
