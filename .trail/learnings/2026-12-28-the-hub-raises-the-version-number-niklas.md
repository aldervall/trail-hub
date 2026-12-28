---
title: "The hub raises the version number in the AI's own PRs, only for repos where someone switched that on"
author: Niklas
date: 2026-12-28
branch: feature/ai-raises-version
cost: { minutes: 4, tokens: 130917 }
id: l-f9649fb7
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/db.js
---

## Decided
On 2026-12-28 Niklas asked that when the AI pushes new code it raises the version number, for the GitHub repos that require it. "Require" is a per-repo switch, "Raise the version in its PRs", off by default.
The hub raises the patch number itself instead of asking the model, because the small model forgets, and JSON files are not among the files it may patch. It happens once per PR, in the version file nearest the changed code, together with its lock file (a stale Cargo.lock or uv.lock breaks locked builds).

## Tried and ruled out
- Giving parallel PRs different numbers up front: they start from the same main, so different numbers on the same line conflict. Equal numbers merge cleanly, so the number is checked again just before the merge: first main is merged into the branch, then a later pass raises the number.

## Watch out
- That re-check runs only when the AI merges its own PRs. If a person merges two parallel AI PRs, both may carry the same number.
- Raising it again makes a new commit, so CI and the AI's review run again. A PR older than a day without a review of the new commit is then left to a person.
- Pre-release versions, and Cargo versions inherited from a workspace, are not raised; the PR says so.

In the code: src/version-bump.js; versionBumps and refreshVersion in src/github-review.js; github_repos.bump_version in src/db.js.
