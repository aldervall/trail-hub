---
title: "Memory checks keep reasoning effort low, not off, so their thinking shows on the TV"
author: Niklas
date: 2026-12-14
branch: main
cost: { minutes: 8, tokens: 10379 }
id: l-96cb22a1
scope: repo
status: active
src: agent
touches:
  - ".env.example"
  - public/css/tv.css
  - public/js/tv.js
  - public/tv.html
  - src/config.js
  - src/live.js
  - src/llm-trace.js
  - src/local-llm.js
  - tests/llm-trace.test.js
---

## Decided
On 2026-12-15 a tip came in to send reasoning_effort "off" per request where speed matters, such as memory checks. Niklas kept "low" for every hub call, memory checks included, because a call without thinking has nothing to show in the TV's live "thinks" line.

In the code: LOCAL_LLM_REASONING_EFFORT (prod: low) in src/config.js, sent by callLocalChat in src/local-llm.js on every JSON or tool call.

## Watch out
If memory checks ever need speed over visibility, give them their own effort setting rather than changing the shared one; GitHub work should keep its thinking. The code's default when unset is `none`; whether the gateway also accepts `off` was not checked.
