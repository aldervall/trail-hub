---
title: The AI combines its own ready PRs into one instead of leaving a pile
author: Niklas
date: 2026-12-28
branch: feature/ai-raises-version
cost: { minutes: 4, tokens: 53757 }
id: l-908f93d1
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/github.js
---

## Decided
On 2026-12-28 Niklas asked that Trail merges the PRs it created itself into one combined PR. Niklas had been doing that by hand (three cleanups in one commit on Small Hours).
Two or more ready fix PRs (CI passed or the repo has none, nothing serious in the AI's own review) are merged into one branch. One PR lists every issue it fixes, and the originals are closed with a link. Later fixes join that PR while it is open. It applies to every repo, with automatic merging on or off, because the pile grows where a person does the merging.
A PR already handed to a person for lack of CI can still be combined; otherwise repos without CI would never get a combined PR.

## Tried and ruled out
- Adding each new fix straight to one long-lived PR: a fix that breaks CI would hold back all the others. Each fix proves itself alone first.

## Watch out
- If CI fails on the combined PR, all its fixes wait for a person together.
- PRs made because someone wrote @AI-vall are not combined or merged automatically: a person asked for them.

In the code: combinePulls and mergeOwnPulls in src/github-review.js; mergeInto and updatePull in src/github.js.
