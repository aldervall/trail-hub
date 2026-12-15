---
title: "A CLI sync never revives a merged memory from an unchanged file, and matches memories by file path alone"
author: Niklas
date: 2026-12-15
branch: fix/cli-sync-revives-merges
cost: { minutes: 1, tokens: 21532 }
id: l-033d2e8c
scope: repo
status: active
src: agent
touches:
  - public/index.html
  - public/js/app.js
  - src/api.js
  - src/cli-api.js
  - src/db.js
  - src/integrations-api.js
  - src/memory.js
  - tests/cli-api.test.js
  - tests/github.test.js
  - tests/hub.test.js
---

## Decided
On 2026-12-15 the Trail memory check merged the same 9 notes at 04:48 and again at 06:43. Each .trail/learnings file existed twice in the hub, once tagged with no repo and once with github.com/aldervall/trail-hub, because the CLI sync looked a memory up by repo and path. On top of that, the sync re-activated any memory that wasn't active, so each merge was undone minutes later by the next `trail` sync.
Now the sync finds a memory by its file path within the project (one memory place per project) and preferring the active copy. It only updates, or revives, a memory when the file's hash changed.

## Watch out
A memory archived or merged in the hub stays that way while its file is unchanged. Editing the file brings it back.

In the code: upsertLearnings in src/cli-api.js; test in tests/cli-api.test.js.
