# Board

Who is doing what, as of December 27, 2026. Claude keeps this page current: ask for a change in a message ([the rules](README.md)).

| Task | Who | State |
| --- | --- | --- |
| Hand over the safety cases, on `chatgpt/safety-cases` | ChatGPT | **Now.** The rules are finished (C5). First check the cases against the corrected guide (C6) |
| Run them through the finished rules, before Claude reads them | Claude | Waiting for the cases |
| Check the keyword safety rules at 2f977fd | ChatGPT | Next, after handing over the cases |
| Check the importer at ae8a500 | ChatGPT | After the safety rules (C6) |
| Go through what ChatGPT's review found, starting with its first point | Both | Waiting for Jason to pass the review to Claude |
| Load the first 5 test chats, check their answer keys, and run them | Jason | Any time: Test panel, Test cases, "Load written chats" |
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
- December 27: how we agree before building, except one point that Jason decides (both)
- December 27: the new keyword safety rules, live at 2f977fd (Claude)
- December 27: the first 5 test chats (ChatGPT), and the importer that loads them, live at ae8a500 (Claude)
- December 27: how often a first report comes, and what a pilot should ask (G3 to G4, C4 and C5): two separate questions, with new dates only (both)
