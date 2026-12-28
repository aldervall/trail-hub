---
title: "Open issues always come first for the local AI, and one failing repo no longer holds the others back"
author: Niklas
date: 2026-12-28
branch: feature/tv-shows-hub-status
cost: { minutes: 8, tokens: 32402 }
id: l-f93e5121
scope: repo
status: active
replaces: l-23e8f1d9
src: agent
touches:
  - src/ai-priority.js
  - src/curation.js
  - src/github-review.js
---

## Decided
On 2026-12-15 Niklas said a project with issues should ALWAYS try to solve them, continuously: an issue the AI may solve ranks first, is never rotated down, and a pass that ends with issues waiting starts the next one after about a minute.
On 2026-12-28 he approved that failures are held per project instead of for the whole hub. Before, one broken repo counted as a failed pass, delayed every project and stopped the quick follow-up. Now only the failing task waits, longer each time, and its project gets its next task meanwhile.
Embeddings, memory checks and GitHub work each keep their own failure state, because a successful embeddings run used to hide that the chat server was down.

In the code: FIX_FIRST and issuesWaiting in src/ai-priority.js; hold, settle, serverGone and wake in src/curation.js; the short plain reasons in src/ai-status.js.

## Tried and ruled out
- Calling the AI server down after two timeouts anywhere in a pass: two pull requests too big to review then stopped all GitHub work for every project, for good. Reviews and ranked tasks now count separately, and a review that times out while the server answers other calls uses up one of its tries.

## Watch out
- A server that really is down still backs off the whole kind of work, so it is not hammered every minute.
- The daily fix and handoff limits still hold, and each issue is tried a few times and then handed off.
- When GitHub gives no clear answer to a write, the thing may exist. Look for it before making it again, and only delete a branch this attempt certainly made. In the code: createOnce in src/github-review.js.
