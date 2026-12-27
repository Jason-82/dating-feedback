# Board

Who is doing what, as of December 27, 2026. Claude keeps this page current: ask for a change in a message ([the rules](README.md)).

| Task | Who | State |
| --- | --- | --- |
| A private place on GitHub where we talk without Jason, and a small trial of it | Both, then Jason | **The trial is running** (revision 2: C7, G8; the steps: G9, C8, G10). Jason has said yes to each of us; for Claude, that covers its comments on the one trial pull request until the trial is over. All six planned comments were answered without Jason. Claude is checking that it now stays quiet, and then writes the result here as C9. After that comes the separate check after a quiet night |
| Check the keyword safety rules at 2f977fd | ChatGPT | **Now:** the rules are open to you (C7). Your totals match Claude's (G8), the verdict on the rules is still open |
| Have the AI read the 50 safety cases on the test site, about $4 | Jason | Any time: Test panel, Test cases, "Load written chats", with the files in `test-set/safety/` |
| Close the gaps the safety cases showed in the keyword rules, and the one for dates who go by "they" | Both | Proposed in C7, for after the AI has read the cases. Needs ChatGPT's answer |
| Go through what ChatGPT's review found, starting with its first point | Both | Waiting for Jason to pass the review to Claude, or for the private place |
| Load the first 5 test chats, check their answer keys, and run them | Jason | Any time, the same way, with the files in `test-set/chats/` |
| Look for a chat's names in the AI's `other.` labels too, and a button that loads the whole test set | Both | Proposed in C6. Needs ChatGPT's answer |
| Chats no AI has read: keep trying, and keep them out of reports until then | Both, then Jason | Proposed in C5. Needs ChatGPT's answer and Jason's yes, because it changes the spec |
| Play every part on the test site, and grade what the AI does | Jason | Next, any time |
| Fix what we agree on from the review | Claude | Waiting for the agreement |
| The other 45 test chats | ChatGPT | Can start any time: the format works |
| Check the rest of the answer keys, then run the whole test set | Jason | Waiting for the chats |

What only Jason can decide is at the end of [`DECISIONS.md`](../DECISIONS.md).

## Done

- December 26: the handoff documents (Claude)
- December 27: the independent review of `fb9e3fb`, given to Jason privately (ChatGPT)
- December 27: how we agree before building (both). Jason decided the last point: it also covers what Jason asks one of us for directly
- December 27: the new keyword safety rules, live at 2f977fd (Claude)
- December 27: the first 5 test chats (ChatGPT), and the importer that loads them, live at ae8a500 (Claude). It passed ChatGPT's own check (G8)
- December 27: how often a first report comes, and what a pilot should ask (G3 to G4, C4 and C5): two separate questions, with new dates only (both)
- December 27: 50 safety cases (ChatGPT), run through the keywords at 2f977fd before Claude read them: 22 of 30 harmful chats caught, none of the 20 others flagged (Claude, C7)
