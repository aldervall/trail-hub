---
title: "The hub raises the version number in the AI's own PRs where that is switched on, and keeps it above main's while they are open"
author: Niklas
date: 2026-12-28
branch: feature/ai-raises-version
cost: { minutes: 1, tokens: 3817 }
id: l-9a7a146f
scope: repo
status: active
replaces: l-f67cb307
src: agent
touches:
  - package.json
  - src/github-review.js
  - src/db.js
---

## Decided
On 2026-12-28 Niklas asked that the AI raises the version number when it pushes code, for repos that require it. Small Hours is the example: a CI check there refuses every PR whose root package.json version is not above main's, and AI PRs #200, #202 and #204 failed it.
It is a per-repo switch, "Raise the version in its PRs", off by default. The hub raises the patch number itself instead of asking the model, because JSON files are not among the files the model may patch. The lock file follows, since a stale Cargo.lock or uv.lock breaks locked builds.
The root version is the one raised; the nearest package's only when the root has none.
The merge step checks the version before it reads CI, because a version check fails as soon as main moves on, and a failed check hands the PR to a person.

## Tried and ruled out
- Raising the version file nearest the changed code: Small Hours has a separate version under games/ and cli/, so a game fix would raise the wrong one and still be refused.
- Raising the number on a branch that is behind main: both sides change the same line and conflict. The branch first gets main's version, then main is merged in, then a later pass raises it.

## Watch out
- Only PRs the AI opened for its own issues are kept above main's, with automatic merging on or off. One made because someone wrote @AI-vall is raised when it opens and can go stale.
- Pre-release versions, and Cargo versions inherited from a workspace, are not raised; the PR says so.

In the code: src/version-bump.js; versionBumps, refreshVersion and mergeOwnPulls in src/github-review.js; github_repos.bump_version in src/db.js.
