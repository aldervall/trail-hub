---
title: The test check on pull requests is what lets the AI merge its own fixes here
author: Niklas
date: 2026-12-28
branch: ci/run-tests
cost: { minutes: 25, tokens: 82716 }
id: l-9a65fe8e
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/test.yml"
  - src/local-llm.js
  - tests/local-llm.test.js
  - ".env.example"
  - README.md
  - public/index.html
  - public/js/app.js
  - src/ai-intent.js
  - src/config.js
  - src/db.js
---

## Decided
On 2026-12-28 Niklas asked for a check that runs the tests on every pull request, so the AI's fixes no longer wait for a person. The AI never merges in a repo without a check, so adding one is what turns on automatic merging here. The tests and the AI's own review are then the only gate before main.

## Watch out
- Removing the check, or making it skip, changes who merges: with no check, every AI fix waits for a person again; a skipped check counts as passed.
- A pull request opened before the check existed does not get it until its branch changes.
- Merging does not update the server; that is a separate step by hand.

In the code: .github/workflows/test.yml; ciState, CHECK_OK and mergeOwnPulls in src/github-review.js.
