---
title: "A release still goes out when the last version tag is from before the repo's history was rewritten"
author: Niklas
date: 2026-12-31
branch: fix/release-after-new-history
cost: { minutes: 5, tokens: 53045 }
id: l-ff864cca
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/cli-api.js
---

## Decided
On 2026-12-31 Niklas saw that Small Hours published no releases although the switch was on and 100 merged fixes were waiting. Its newest plain version tag came from an older, unrelated history, so GitHub refused to compare it with main and every try ended there. The tag now only sets the lowest number for the next version; the notes list the waiting fixes and leave out the "All changes" link, which GitHub could not show.

## Tried and ruled out
- Treating every "not found" from the comparison as "no last tag": a wrong repo name or lost access would then publish a release with incomplete notes.
- Deleting the old tags in the repo: it fixes one repo, and the next one with rewritten history stops the same way.

## Watch out
- A release also waits for green checks on main, silently. Small Hours runs its tests only after a merge, not on pull requests, so the AI merged a fix whose test had never run, and main went red.
- Small Hours also has tags per game and for its command line tool. Only plain x.y.z tags count as the last release.

In the code: publishRelease in src/github-review.js; GitHub answers 404 "No common ancestor between ..." from /compare. The worker's log line "[local-ai] pass finished with 1 error(s): ... release: ..." shows it.
