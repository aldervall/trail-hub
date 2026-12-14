---
title: The TV shows the model thinking live by streaming every local AI reply
author: Niklas
date: 2026-12-14
branch: feature/tv-model-thinking
cost: { minutes: 18, tokens: 92136 }
id: l-f35418f3
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/js/tv.js
  - public/tv.html
  - src/llm-trace.js
  - src/local-llm.js
  - tests/llm-trace.test.js
  - ".env.example"
  - README.md
  - src/curation.js
  - tests/continuous-improvement.test.js
---

## Decided
On 2026-12-15 Niklas wanted to watch the model think on the TV. Every local AI call now asks the server to stream. The hub joins the pieces back into the same reply as before (answer, reasoning, tool calls joined by index, token counts), so nothing that uses the reply changed. While the reply streams, the TV gets the newest thinking about 4 times a second. The thinking shows to the project's viewers; the answer text only in Verbose, like the reply excerpt.

In the code: readChatReply and callLocalChat in src/local-llm.js, progress / llm_delta in src/llm-trace.js, the forwarding in src/live.js, liveLine in public/js/tv.js. LOCAL_LLM_STREAM=0 turns streaming off for servers that can't do it.

## Watch out
- A server that ignores `stream` and answers with plain JSON still works: the reader checks the content type.
- An error can arrive inside a 200 stream (`data: {"error":…}`); it counts as a failed call and the pool fails over.
- The gateway sends `: keep-alive` lines while it loads, which the reader skips.
- On 2026-12-15 the qwen4 engine crashed during prefill (on worker requests and on a streamed request with tools) and locked itself after 3 crashes in 10 minutes. Don't test against it with tools while it's unstable.
