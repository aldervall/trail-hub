---
title: "Open issues always come first for the local AI, and passes continue while any are left"
author: Niklas
date: 2026-12-15
branch: feature/always-solve-issues
cost: { minutes: 7, tokens: 45082 }
id: l-23e8f1d9
scope: repo
status: active
src: agent
touches:
  - src/ai-priority.js
  - src/curation.js
---

## Decided
On 2026-12-15 Niklas said a project with issues should ALWAYS try to solve them, continuously. Two things held fixes back:
- After a fix, the rotation cut its score to 40%, so a sweep or memory check won the next pass.
- Each pass then waited the full GitHub interval (15 min on prod) even with issues waiting.
Now an issue the AI may solve always ranks first (score 100+, never rotated down), and a pass that ends with issues still waiting starts the next one after about a minute.

## Watch out
The limits still hold, on purpose:
- The daily fix cap (GITHUB_MAX_FIXES_PER_DAY, 10 on prod) and the handoff cap of 5 per repo per day.
- Each issue is tried a few times and then handed off, never retried forever.
- A pass with errors (for example the engine crashing) keeps the normal backoff, so a broken gateway is not hammered every minute.

In the code: FIX_FIRST, the rotation loop and issuesWaiting in src/ai-priority.js; CONTINUE_MS and scheduleNext in src/curation.js.
