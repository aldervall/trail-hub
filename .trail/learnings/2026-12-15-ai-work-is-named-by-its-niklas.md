---
title: "AI work is named by its intent in plain words, set where the work starts"
author: Niklas
date: 2026-12-15
branch: feature/tv-intents
cost: { minutes: 5, tokens: 72308 }
id: l-2ebfeb3b
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/index.html
  - public/js/app.js
  - public/js/graph.js
  - public/js/tv.js
  - public/tv.html
  - src/curation.js
  - src/github-review.js
---

## Decided
On 2026-12-15 Niklas wanted the TV log to say what the AI is trying to do: "Improving memory", "Improving GitHub code", "Creating GitHub issue", "Solving GitHub issue #n", "Reviewing PR #n", "Creating PR", "Merging PR", and so on, then the detail. The intent is set on the server where the work starts, not guessed by the TV, so every screen gets the same words.

In the code: src/ai-intent.js holds INTENT (event tool → intent) and TASK (model-call task names). The publish helper in src/curation.js adds meta.intent to every AI event; GitHub model calls use TASK labels in src/github-review.js, and tool steps (ai_tool) carry the intent of the task they serve via onTool(ws, repo, intent). The TV bolds the intent (taskHtml / intentHtml in public/js/tv.js), coloured by kind of work.

## Watch out
- New AI work must add its event tool to INTENT and name its model-call task from TASK; tests/ai-intent.test.js fails if a published ai_* tool has no intent.
- Summaries for ai_github_review/issue/fix/handoff must keep their opening words: the worker's remember() strips them with regexes.
