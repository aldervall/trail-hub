---
title: "Fixes are find-and-replace edits applied by the hub, not whole files the model rewrites"
author: Niklas
date: 2026-12-15
branch: fix/edit-patches
cost: { minutes: 2, tokens: 24294 }
id: l-398995ba
scope: repo
status: active
src: agent
touches:
  - public/index.html
  - public/js/app.js
  - src/cli-api.js
  - tests/cli-api.test.js
  - src/tool-agent.js
  - tests/mcp-client.test.js
  - src/github-review.js
  - src/prompts.js
---

## Decided
On 2026-12-15 the local AI handed off Small Hours #161, a one-line cleanup it had itself opened at confidence 0.9. Its handoff comment said the fix was trivial. But the fix format demanded the complete replacement file, and reads are clipped at about 3000 characters, so it had only seen about 200 of phone.js's 362 lines and couldn't safely rewrite it.
Fixes and @AI-vall changes now give `edits: [{ find, replace }]` per file. The hub applies them to the real file, and each find must occur exactly once (otherwise the fix becomes a handoff with the reason). Full `content` remains for new or small files, and the 50%-shrink and team-rules guards still run on the result.

## Watch out
A find that's too short (one common token) matches more than once and gets refused. The prompt asks for a few whole lines.

In the code: applyEdits, FIX_SCHEMA and preparePatches in src/github-review.js; EDIT_RULE in src/prompts.js.
