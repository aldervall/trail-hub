---
title: "The AI combines its own ready fix PRs into one, and merges a finished one before adding newer fixes"
author: Niklas
date: 2026-12-28
branch: feature/tv-app-retries-hung-load
cost: { minutes: 1, tokens: 3630 }
id: l-5e11288a
scope: repo
status: active
replaces: l-908f93d1
src: agent
touches:
  - src/github-review.js
  - src/github.js
---

## Decided
On 2026-12-28 Niklas asked that Trail merges the PRs it created itself into one combined PR. Two or more ready fix PRs (CI passed or the repo has none, nothing serious in the AI's own review) go into one branch, one PR lists every issue it fixes, and the originals are closed with a link. It applies to every repo, with automatic merging on or off.
Where automatic merging is on, a combined PR that is ready goes in before newer fixes are added, and those make the next one. Niklas approved this because adding fixes to it starts its CI and review over, so a steady stream of fixes kept it from ever merging. Where a person merges, later fixes still join the open PR.
A PR already handed to a person for lack of CI can still be combined; otherwise repos without CI would never get a combined PR.

In the code: `combinePulls` and `mergeOwnPulls` in `src/github-review.js`; `mergeInto` and `updatePull` in `src/github.js`.

## Tried and ruled out
- Adding each new fix straight to one long-lived PR: a fix that breaks CI would hold back all the others. Each fix proves itself alone first.

## Watch out
- If CI fails on the combined PR, all its fixes wait for a person together.
- PRs made because someone wrote @AI-vall are not combined or merged automatically: a person asked for them.
