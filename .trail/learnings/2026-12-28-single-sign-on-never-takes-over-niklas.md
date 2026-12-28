---
title: Single sign-on never takes over an account by username; the owner connects it while signed in
author: Niklas
date: 2026-12-28
branch: fix/sso-account-takeover
cost: { minutes: 22, tokens: 108741 }
id: l-209664a5
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/integrations-api.js
  - src/issue-template.js
  - src/prompts.js
  - tests/github.test.js
  - tests/issue-template.test.js
  - src/oidc.js
  - public/js/app.js
---

## Decided
On 2026-12-28 we closed a hole where a first single sign-on login was linked to any existing account with the same username, admins included. Names, nicknames and the part of an email before the @ do not prove who owns an account. A sign-in with a taken name is now refused with an explanation. The owner signs in with the password once and chooses "Connect Zitadel" in the account menu, which proves both sides.

In the code: provisionOrFindUser, linkIdentity and handleLink in src/oidc.js; POST /api/v1/auth/oidc/link; account.connect in public/js/app.js.

## Tried and ruled out
- Giving the newcomer a numbered username (anna-2): the real owner would silently end up in a second, empty account.
- A setting that turns name matching back on for migration: nobody needs it, since every production account was already connected.

## Watch out
- Connect must start with a POST and end in the same signed-in session that started it, or someone could attach their sign-in to another person's account.
- With password sign-in switched off, an unconnected account has no way in. Connect everyone before setting OIDC_DISABLE_LOCAL_LOGIN=1.
