---
title: The TV calls every chat model AI-vall and shows live thinking inside the log
author: Niklas
date: 2026-12-15
branch: chore/rename-ai-vall
cost: { minutes: 1, tokens: 2768 }
id: l-c590e0c6
scope: repo
status: active
replaces: l-61c6d45e
src: agent
touches:
  - public/css/tv.css
  - public/index.html
  - public/js/app.js
  - public/js/tv.js
  - public/tv.html
  - src/ai-intent.js
  - src/ai-priority.js
  - src/api.js
  - src/curation.js
  - src/db.js
---

## Decided
On 2026-12-15 Niklas asked that the TV never show the raw model id (qwen4-35b-a3b-balanced). Every chat call is named "AI-vall" (renamed from "AI Aldervall" the same day), since the gateway at ai.aldervall.se is the only chat server. The embedder keeps its own name. Live thinking is a line of the activity log itself (bottom, about 9 rows, older rows fade), not a separate card.

## Watch out
Rename in one place only: modelName() in public/js/graph.js. Then bump graph.js?v= in the imports in tv.js and app.js, and the tv.js/app.js ?v= in tv.html and index.html, or browsers keep the old name.
