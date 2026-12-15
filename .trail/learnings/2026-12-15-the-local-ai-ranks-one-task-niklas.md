---
title: The local AI ranks one task per project per pass instead of running everything everywhere
author: Niklas
date: 2026-12-15
branch: feature/ai-task-ranking
cost: { minutes: 15, tokens: 190304 }
id: l-bd485908
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/js/tv.js
  - public/tv.html
  - public/js/graph.js
  - src/config.js
  - src/local-llm.js
  - tests/llm-trace.test.js
  - public/index.html
  - public/js/app.js
  - src/db.js
---

## Decided
On 2026-12-15 Niklas wanted the local AI to stop repeating the same work: once memory is improved on a project, the next pass should solve GitHub issues or improve code there, and repos with many issues should come first.
Each scheduled pass now reviews people's PRs everywhere (people are waiting), then gives every project only its single best-ranked task, best project first. Merging the AI's own green PRs and embeddings still run every pass: they make no chat call.
Scores: issue fixes weigh most (50 + 8 per open issue), then code sweeps (30 + hours since last sweep), then memory (20 + 4 per new/changed note). The task done last on a project counts x0.4 so the next pass rotates. A memory check only runs when notes changed or the last one is over a day old, never on a project with no notes.
The daily fix limit rises from 1 to 3 when a repo has 5+ open issues the AI may solve.
The ranking is shown as "Up next" on the TV (bottom-left) and on the Local AI page, and each pick is logged as "Planning".

## Watch out
New AI work that should be scheduled must be added as a task in the ranking, or it never runs on schedule.
runOnce() without ranked: true still runs the old full pass (all tasks everywhere); only the scheduler and boot pass use the ranked pass. Tests rely on the full pass.
A failed memory check still counts as run for rotation, so the project moves on to GitHub work and retries memory after the interval.

In the code: src/ai-priority.js (rankProject, fixLimit), rankedPass/rankAll/setQueue in src/curation.js, reviewer.signals/runTask in src/github-review.js, table project_ai_tasks in src/db.js, stats.queue in /api/v1/ai/status.
