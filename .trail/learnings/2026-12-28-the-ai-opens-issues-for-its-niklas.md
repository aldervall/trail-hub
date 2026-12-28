---
title: "The AI opens issues for its waiting findings by itself, a few at a time"
author: Niklas
date: 2026-12-28
branch: feature/ai-raises-version
cost: { minutes: 3, tokens: 47306 }
id: l-61f3af80
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/config.js
  - src/db.js
---

## Decided
On 2026-12-28 Niklas asked not to have to press "Open issue" on every finding. Prod had 497 waiting across four repos: only high-severity ones were opened automatically, a daily cap applied, and anything over the cap was never tried again.
Waiting findings of at least 80% confidence now become issues on every pass, most serious first, until the AI has 10 issues it has not tried to solve. The limit is on unsolved issues rather than per day, so the list drains as fast as the fixes do and the repo is not flooded.
If the file changed after the finding, it is set aside under a new hash, so a later sweep may report the same problem again. The old hash would have blocked that forever.

## Watch out
- Findings below 80% stay for a person; that was about half of the 497.
- Older research findings have no saved source link, so they are not opened automatically: an improvement issue must show its source.
- Older cleanup findings do not say whether they are too wide for the AI.

In the code: openWaitingFindings and openFinding in src/github-review.js; GITHUB_MAX_OPEN_ISSUES and GITHUB_BACKLOG_CONFIDENCE in src/config.js; github_findings.extra_json in src/db.js.
