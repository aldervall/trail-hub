---
title: "The hub answers the Trail CLI's team page itself, from the uses each laptop reports"
author: Niklas
date: 2026-12-31
branch: fix/trail-team-response
cost: { minutes: 2, tokens: 29497 }
id: l-ac397ff2
scope: repo
status: active
replaces: l-4ae519ab
src: agent
touches:
  - src/cli-api.js
  - src/db.js
---

## Decided
On 2026-12-31 the crashing `trail team` was fixed in the hub: its answer had a different shape from what the CLI prints. The hub now also stores the uses the CLI reports, because without them the page would always say 0 sessions and 0 reuses. Uses are kept 90 days, the longest period the command accepts, and hold learning names, never a query. A learning counts as reused once per session, so one long session can't inflate it.
A Trail CLI upgrade needs a hub change only when the calls it makes to the hub change; 0.29.0 to 0.35.2 needed none.

## Tried and ruled out
Blaming the upgrade for the crash: 0.29.0 reads the same response fields.

## Watch out
- Uses sent before this was deployed were thrown away, so sessions and reuse start from zero.
- What Trail cloud counts as "reused" is not documented; once per session is our own reading, and it includes your own learnings.
- Session sharing needs routes the hub does not have.
- Sync also sends which code a learning names that is gone; the hub ignores it.

In the code:
- teamView and storeUses in src/cli-api.js, table cli_uses in src/db.js. The shape is TeamView in dist/cloud/workspace.d.ts of @trailhq/trail-code; `npm pack @trailhq/trail-code@<version>` gets an older one to compare.
- Missing: /api/cli/shares and the routes under it.
