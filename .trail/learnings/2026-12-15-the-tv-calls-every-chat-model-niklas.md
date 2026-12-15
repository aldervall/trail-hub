---
title: The TV calls every chat model AI Aldervall and shows live thinking inside the log
author: Niklas
date: 2026-12-15
branch: feature/tv-thinking-in-log
cost: { minutes: 30, tokens: 251318 }
id: l-61c6d45e
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/js/tv.js
  - public/tv.html
  - src/live.js
  - src/llm-trace.js
  - tests/llm-trace.test.js
  - public/js/graph.js
---

## Decided
On 2026-12-15 Niklas asked that the TV never show the raw model id (qwen4-35b-a3b-balanced); every chat call reads "AI Aldervall", since the gateway at ai.aldervall.se is the only chat server. The embedder keeps its own name. Live thinking is a line of the activity log itself (bottom, about 9 rows, older rows fade), not a separate card.

In the code: modelName in public/js/graph.js (used by tv.js and the graph badges); liveEntry / renderLog in public/js/tv.js re-append the running calls' persistent <li> nodes after each redraw.

## Watch out
- renderLog rebuilds the list with innerHTML; running-call nodes must be appended back after it, or their typed text is lost.
- A cut of tv.js on 2026-12-15 deleted llmLine (the finished-call line) and the TV log froze after the first call ended; npm test does not load tv.js, so check the TV page console after front-end changes.
- Static files are cached by ?v=; bump it in tv.html, index.html AND the graph.js import in tv.js/app.js, or the browser keeps the old module.
