---
title: "The AI fixes its open issues first, bundles them into one bigger PR, retries stuck ones and publishes releases"
author: Niklas
date: 2026-12-30
branch: feature/retry-stuck-ai-fixes
id: l-a4c68881
scope: repo
status: active
replaces: l-5e11288a
src: agent
touches:
  - src/github-review.js
  - src/github.js
  - src/db.js
---

## Decided
On 2026-12-30 Niklas asked why incident-hub had 38 open issues with nothing moving, and set the order of work: find issues, fix them, combine the fixes into one bigger PR, then publish a release that says what changed.
A fix PR that conflicts or fails CI no longer waits for a person for good. It gets the newest code once if CI failed; after that the AI closes it and fixes the issue again from the current code, at most two more times. A combined PR that fails gives its issues back in the same way.
Ready fixes wait while the AI can still solve open issues that day or others are in CI, until ten are ready or three hours have passed. That makes one bigger PR, and the main branch moves less, so fewer PRs conflict. A finished combined PR is still merged at once.
The AI closes an issue it opened itself when it finds nothing to fix and a second check, not told the first answer, agrees. Niklas approved this.
Releases are a switch per repo, off by default, because a release tag can start a deploy: in incident-hub it publishes the "latest" images.

## Tried and ruled out
- Marking a stuck PR and only looking again at some marks: conflicts and failed checks were never read again, so 16 PRs in two repos stood still while their issues counted as handled.
- Leaving out a file the AI may not edit and opening the PR anyway: one fix had its test but not the change it tested, and could never pass.

## Watch out
- A branch a person pushed to, or asked a change on, is never closed or deleted by this.
- A PR with a serious finding in the AI's own review still waits for a person.
- The daily fix limit counts from when a fix was made; counting its merge as well used up the next day's limit.

In the code: redoPull, moreFixesComing, settledReason, reviveHandoffs and publishRelease in src/github-review.js; src/release.js; github_repos.make_releases; github_findings status 'retry' and 'resolved', and extra_json tries, left, ciAgain, release.
