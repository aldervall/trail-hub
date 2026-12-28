---
title: The AI decides on all its waiting findings; a person only gets serious ones it cannot settle
author: Niklas
date: 2026-12-28
branch: feature/ai-rechecks-findings
cost: { minutes: 1, tokens: 15347 }
id: l-b5866811
scope: repo
status: active
replaces: l-61f3af80
src: agent
touches:
  - src/github-review.js
  - src/prompts.js
  - src/ai-priority.js
  - src/config.js
---

## Decided
On 2026-12-28 Niklas still saw hundreds of findings to "approve" after the AI had begun opening the certain ones itself, and asked for that to be automated too. Findings below 80% confidence, without a source link or from PR reviews had no automatic way out, so they would have waited forever.
Findings of at least 80% confidence become issues, most serious first, until the AI has 10 issues it has not tried to solve. The limit is on unsolved issues rather than per day, because then the list drains as fast as the fixes do and the repo is not flooded.
An uncertain finding is read again next to the code before anything is opened, because a hunch often falls apart on a second look. Real ones join the queue; the others are set aside with the reason and can still be opened by hand. Only a high-severity finding the AI cannot settle is left for a person.
The page shows "Needs you" first, not the whole queue: a list of things the AI will do anyway looks like work to approve.

## Tried and ruled out
- Just lowering the confidence limit: that turns every hunch into a GitHub issue, and each wrong one costs a fix attempt or a handoff to a person.
- Counting every failed model call as "could not be checked": an outage would then have thrown away findings nobody had read. Only a reply that cannot be used counts.

## Watch out
- If the file changed after the finding, it is set aside under a new hash, so a later sweep may report the same problem again. The old hash would have blocked that forever. Improvements without a source link are handled the same way.
- Findings from a PR review are only judged after the merge, because before that the code is not on the default branch; an unmerged PR's findings are dropped.
- The "local AI" may be a Claude model behind a saved token, and then each check uses that quota.

In the code: recheckFindings, openWaitingFindings and needsPerson in src/github-review.js; checkSystem in src/prompts.js; task 'recheck' in src/ai-priority.js; GITHUB_MAX_OPEN_ISSUES and GITHUB_BACKLOG_CONFIDENCE in src/config.js; github_findings.extra_json (verdict, reason, tries, waitUntil).
