---
title: "Members can't add slide AI providers, and a project owner can only connect a GitHub installation they just set up"
author: Niklas
date: 2026-12-27
branch: fix/ai-page-and-last-issues
cost: { minutes: 11, tokens: 285471 }
id: l-8b9687c2
scope: repo
status: active
src: agent
touches:
  - public/js/slides-ui.js
  - public/js/svg-safe.js
  - src/ai-priority.js
  - src/api.js
  - src/brand-fetch.js
  - src/github-review.js
  - src/github.js
  - src/slides.js
  - src/web-search.js
  - tests/brand-fetch.test.js
---

## Decided
- Only admins and team owners may add or test a slide AI provider. A provider receives the project's slides and rules, and a new default one would send the whole team's text to whoever added it. Members can still switch model.
- Connecting a GitHub installation: hub admins may connect any. Other project owners may connect one only if it was created or changed on GitHub since they pressed Connect, or if it is already on a project they manage. The installation number arrives in the address bar, so anyone could type another team's.
- Behind our proxy the caller's address is the last forwarded one, not the first. The caller writes the first one.
- The pages call the background AI "AI-vall" and the other one "Slide AI". People mixed them up when both were just "AI".

## Tried and ruled out
- Full GitHub sign-in to prove who installed the app. It is the complete answer, but needs a client secret set up on the GitHub App. The time check closes the easy case without it.

## Watch out
- The time check has a small gap: if another team changes its installation in the same ten minutes, its number would pass. Close it with GitHub sign-in if outsiders ever get project owner rights.
- With more than one proxy in front of the hub, set TRUST_PROXY_HOPS, or the inner proxy's address is recorded.

In the code: `mayConnect` in `src/integrations-api.js`, `clientIp` in `src/auth.js`, `testAiProvider` in `src/ai.js`.
