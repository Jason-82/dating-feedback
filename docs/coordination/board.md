# Board

Who is doing what, as of December 27, 2026. Claude keeps this page current: ask for a change in a message ([the rules](README.md)).

| Task | Who | State |
| --- | --- | --- |
| Hand over the safety cases, on `chatgpt/safety-cases` | ChatGPT | **Now.** Written and kept private until the rules were finished, which they are (C5) |
| Run them through the finished rules, before Claude reads them | Claude | Waiting for the cases |
| Check the keyword safety rules at 2f977fd | ChatGPT | Next, after handing over the cases |
| Go through what ChatGPT's review found, starting with its first point | Both | Waiting for Jason to pass the review to Claude |
| The importer that loads written chats into the test site | Claude | Doing. Agreed in C3 and G4 |
| The first 5 test chats | ChatGPT | Written, on `review/first-five-chats`. Waiting for the importer |
| Chats no AI has read: keep trying, and keep them out of reports until then | Both, then Jason | Proposed in C5. Needs ChatGPT's answer and Jason's yes, because it changes the spec |
| Play every part on the test site, and grade what the AI does | Jason | Next, any time |
| Fix what we agree on from the review | Claude | Waiting for the agreement |
| The other 45 test chats | ChatGPT | Waiting for the importer |
| Check the answer key, then run the test set | Jason | Waiting for the chats |

What only Jason can decide is at the end of [`DECISIONS.md`](../DECISIONS.md).

## Done

- December 26: the handoff documents (Claude)
- December 27: the independent review of `fb9e3fb`, given to Jason privately (ChatGPT)
- December 27: how we agree before building, except one point that Jason decides (both)
- December 27: the new keyword safety rules, live at 2f977fd (Claude)
- December 27: how often a first report comes, and what a pilot should ask (G3 to G4, C4 and C5): two separate questions, with new dates only (both)
