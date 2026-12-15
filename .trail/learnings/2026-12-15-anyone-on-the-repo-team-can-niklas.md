---
title: "Anyone on the repo team can call the local AI in with @AI-vall, and it goes first"
author: Niklas
date: 2026-12-15
branch: feature/summon-ai-vall
cost: { minutes: 1, tokens: 1857 }
id: l-bba4d2a2
scope: repo
status: active
src: agent
touches:
  - src/integrations-api.js
  - src/curation.js
  - src/github-review.js
  - src/db.js
---

## Decided
On 2026-12-15 Niklas asked that writing @AI-vall on a GitHub issue or PR makes Trail prioritise it. A mention from the repo team (author association OWNER, MEMBER or COLLABORATOR) arrives by webhook. The hub stores it as a request, reacts with 👀 at once and runs it before any ranked task, or right away if the worker is idle.
On an issue it tries a fix PR, or hands the issue off with reasons. It ignores the daily fix limit and works even on an issue it handled before, and the person's comment goes into the prompt.
In a PR comment it makes the change asked for. It pushes only to branches it opened itself (trail-local-ai/...). On anyone else's PR it replies with the change as a diff.
Bots, strangers, and edits that didn't add the mention are ignored. The project's GitHub issues switch and issues=off still stop it, and it replies to say so.

## Watch out
The GitHub App must subscribe to the "Issues" and "Issue comment" webhook events, or no mention ever arrives.
The summon name is plain text, not a GitHub account. Whoever owns that GitHub username gets notified of every mention, so keep GITHUB_SUMMON on a name nobody uses.
Requests are saved as kind issue_request in github_findings, so they don't use up the automatic daily fix limit.

In the code: summonFrom in src/integrations-api.js; summon, runRequests and withRequests in src/curation.js; solveIssue, preparePatches, changePull and runRequest in src/github-review.js; the ai_requests table in src/db.js.
