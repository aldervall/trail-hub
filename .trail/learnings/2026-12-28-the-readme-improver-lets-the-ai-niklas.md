---
title: "The README improver lets the AI plan and code do the editing, and a person always merges"
author: Niklas
date: 2026-12-28
branch: feature/readme-improver
cost: { minutes: 26, tokens: 174858 }
id: l-ae287ed3
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/prompts.js
  - src/db.js
---

## Decided
On 2026-12-28 Niklas asked for a module that improves the READMEs of connected repos, following the best public README guidance. Per repo it is a switch that is off by default, plus a button that puts the repo first.
The model only plans: per section keep, rewrite, move or new. Code does the copying, moving and link mending, because a model that rewrites a whole README drops commands and settings without anyone noticing, and a long README does not fit in one timed answer.
A rewritten section is used only if every command, code word, link and number of the old one is still there and nothing new is stated that the repo's files do not back up. Else the old text stays.
A fixed checklist decides if a README needs work at all. Our best one, Small Hours, scores 100, so the pass mark never makes the AI polish what is already good.
A person merges README changes even where the AI merges its own fixes, because looks are a matter of taste and no test can check them.

## Tried and ruled out
- Letting the normal fix flow edit Markdown: it would then also change docs as a side effect of bug fixes.
- Badges with version numbers: they go stale, and shields.io cannot read private repos.

## Watch out
- A moved section keeps its heading in the README, so links from elsewhere to that heading still work.
- A top with its own centred title or image is left alone completely.
- Missing screenshots and licenses are listed for a person, never made up.

In the code: src/readme.js (assessReadme, composeReadme, lostFacts, unbackedFacts); improveReadme and followReadmePull in src/github-review.js; readmeSystem in src/prompts.js; github_repos.improve_readme and readme_json in src/db.js.
