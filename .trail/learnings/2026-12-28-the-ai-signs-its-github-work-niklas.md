---
title: The AI signs its GitHub work as Trail AI and says it came from trail.aldervall.se
author: Niklas
date: 2026-12-28
branch: main
cost: { minutes: 5, tokens: 82440 }
id: l-62a7f9a7
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
---

## Decided
On 2026-12-28 Niklas asked that issues and pull requests the AI opens start with "[Trail AI]", and that anything it writes on GitHub says it was generated from trail.aldervall.se. The texts no longer say "local" or "small model", because the AI now also runs on large models such as Opus. A short "it can be wrong" warning stays.

In the code: TITLE_TAG, HEADER, SIGNATURE and postComment in src/github-review.js.

## Tried and ruled out
- "[trail.aldervall.se]" as the title tag: Niklas found "[Trail AI]" cuter, so the address went into the text instead.

## Watch out
- Older issues still start with "[local AI]". Duplicate checks compare titles without the tag and must keep recognising the old one, or the AI files the same issues again. In the code: bareTitle.
- New comments on issues and PRs should go through postComment, or they miss the source line.
- The trail-local-ai label and branch prefix were kept on purpose: the code uses them to recognise its own work.
