---
title: "Sharpened memories are always applied, without a confidence or fact check"
author: Niklas
date: 2026-12-14
branch: feature/always-apply-sharpen
cost: { minutes: 2, tokens: 33887 }
id: l-d2c4add9
scope: repo
status: active
src: agent
touches:
  - public/index.html
  - public/js/app.js
  - public/style.css
  - src/curation.js
---

## Decided
On 2026-12-15 Niklas decided that sharpened memories never wait for a person: on prod, 52 had been applied by hand while 35 went through on their own. A sharpen is now applied on every pass whatever its confidence, with no cap per pass, including the ones already waiting. Two protections stay: always-follow notes, rules and skills are never rewritten, and a note edited after the suggestion keeps the person's edit. Every change can be undone in the AI panel. Merges and archiving still need high confidence.

In the code: sharpenApplies, passesAutoGate and acceptPending in src/curation.js.

## Tried and ruled out
Keeping the old fact check (every number, flag, path and `code` span must survive) and the 60-160% length check: they held back exactly the sharpens Niklas kept applying by hand, so both went, along with the now-unused helper.

## Watch out
A rewrite can now drop a command or number from a note. If that happens, undo it in "Changes made by AI"; the AI won't propose that change again for a while.
