---
title: "One file the model fails on is skipped, so a sweep never stalls on it"
author: Niklas
date: 2026-12-15
branch: fix/sweep-skips-failed-file
cost: { minutes: 2, tokens: 25378 }
id: l-146e5254
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
---

## Decided
On 2026-12-15 prod showed Trail and Incident Hub ranked "never swept" pass after pass, and Small Hours stuck at "last swept 12 d ago", even though files were audited each time. One file's model error ("did not return JSON", out of steps) threw out of the whole sweep. The cursor stayed before that file and last_sweep_at was never written. So the ranking picked the same sweep again and the same file failed again (incident-hub api.js, trail-hub cli-bridge.js, smallhours ai-stage.js).
Now a failed file is recorded in the sweep's errors, the cursor moves past it, and the batch completes. When the gateway is down or the local AI is switched off, the sweep still stops without moving the cursor or marking itself done, so no file is skipped unaudited.

## Watch out
Restarting the container wipes `docker compose logs`, so the pass errors from before a deploy are gone. Check the cursor (github_repos.last_sweep_path / last_sweep_at) instead.

In the code: sweepRepo and runTaskInner in src/github-review.js.
