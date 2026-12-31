---
title: A Trail CLI upgrade needs a server change only when the calls it makes to the hub change
author: Niklas
date: 2026-12-31
branch: feature/tv-app-retries-hung-load
cost: { minutes: 2, tokens: 93142 }
id: l-4ae519ab
scope: repo
status: active
src: agent
touches:
  - src/cli-api.js
---

## Decided
On 2026-12-31 the CLI went from 0.29.0 to 0.35.2 and the hub needed no change for it: sign-in, repos and learnings sync use the same calls. The hub reimplements the CLI's server side, so after an upgrade compare the calls the two CLI versions make with the hub's routes.

## Tried and ruled out
Blaming the upgrade for the crashing team command: 0.29.0 reads the same response fields, so the mismatch is older than the upgrade.

## Watch out
- The team command crashes against the hub because the response has the wrong shape. Not fixed as of this note.
- Session sharing needs routes the hub does not have.
- The hub accepts the CLI's activity events but does not store them, so it has no session counts to show.
- Sync now also sends which code a learning names that is gone; the hub ignores it.

In the code:
- Hub routes: src/cli-api.js. CLI client: dist/cloud/workspace.js, workspace-sync.js and shares.js in @trailhq/trail-code; get an old version with `npm pack @trailhq/trail-code@<version>`.
- GET /api/cli/team returns { workspace: {...}, overview, repos }; the CLI reads workspace or repo as a name, people, sessions, new_learnings, reused, members[{name, topics, learnings, reused}], overlaps[{text}], url.
- Missing: /api/cli/shares and the routes under it.
