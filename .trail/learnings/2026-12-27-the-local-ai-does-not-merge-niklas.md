---
title: "The local AI does not merge its own PR when its own review found something serious, and a saved provider key stays with its server"
author: Niklas
date: 2026-12-27
branch: fix/audit-step-1-safety
cost: { minutes: 30, tokens: 353417 }
id: l-dd92743e
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/ai.js
  - public/js/graph.js
  - public/js/tv.js
---

## Decided
After the 2026-12-27 audit, green CI alone no longer merges the AI's own fix PR. With PR reviews on, the AI's review of the last commit must be finished, and a confident high-severity finding leaves the PR to a person. Why: one pass could post "HIGH: data loss" and merge the same PR right after.
A saved AI provider key only goes to the server it was entered for: changing the base URL or type needs the key again, for admins too. Members can only change the model (the /model command needs that).
The AI brief is read from the database where the prompt is built, because scheduled work and @AI-vall requests passed a project without it and silently ran with no brief.

## Watch out
- PR findings are stored once per repo and commit, not per project. Look them up by repo and ref, or a second project on the same repo never sees the review.
- With reviews on, a PR that never gets a review waits a day and is then left to a person.
- In the graph, a node with more than about 100 full-strength links makes the simulation blow up and the page goes blank. Busy nodes must share their pull.
- The TV's event stream closes for good on any answer that is not 200. The browser only retries dropped connections, so the page has to reconnect itself.

In the code: ownReview and mergeOwnPulls and briefFor in src/github-review.js; updateAiProvider in src/ai.js; MAX_FULL_SPRINGS in public/js/graph.js; reconnectLater in public/js/tv.js.
