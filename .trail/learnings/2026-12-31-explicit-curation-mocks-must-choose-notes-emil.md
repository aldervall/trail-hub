---
title: Explicit curation mocks must choose notes independently of batch order
author: Emil
date: 2026-12-31
branch: test-curation-explicit-target
id: l-86f7f7ee
scope: repo
status: active
src: agent
touches:
  - tests/continuous-improvement.test.js
  - src/curation.js
---

## Decided
The explicit-apply curation test must name its target note rather than choose the first id in the prompt. Batch rotation orders by last_curated_at then updated_at; notes created within one millisecond can tie and leave the higher-reuse coffee note first. The assertion expects the deployment note, so the old mock failed intermittently.

## Tried and ruled out
Always returning the deployment note fixes the first assertion but breaks the second pass: curation correctly ignores an unchanged title/body. Target coffee on the second pass so dismissal still tests a real suggestion.

## Watch out
In the code: tests/continuous-improvement.test.js sets distinct last_curated_at values with coffee first to reproduce the old failure deterministically, then explicitly targets deploy and coffee. src/curation.js runCurationForWorkspace owns batch rotation and no-op filtering; do not change production ordering to satisfy this test.
