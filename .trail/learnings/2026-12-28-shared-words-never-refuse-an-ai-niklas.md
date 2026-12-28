---
title: "Shared words never refuse an AI fix; the AI must say how it breaks a team rule, and refusals no longer stop the other issues"
author: Niklas
date: 2026-12-28
branch: feature/clear-long-issue-lists
cost: { minutes: 8, tokens: 343689 }
id: l-039adc52
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/tv.html
  - src/github-review.js
  - src/ai-priority.js
---

## Decided
On 2026-12-28 Niklas asked why a repo with 55 open issues had got no fixes for 12 hours. The guard on AI fixes only compared words, so two always-follow rules about lobby design refused five good fixes that merely contained "lobby" and "game". Five handoffs was the daily limit, and reaching it stopped all issue fixing in that repo.
Now shared words or a shared file only pick the rules to ask about. The AI compares the change with those rules, and a fix is refused only with a stated reason. No clear answer means it is tried again, never that it is allowed.
After five handoffs in a day the AI goes on, but mentions and assigns nobody. A list of 20 or more issues gets three times the daily fix limit, serious issues go first, and above 10 the AI looks for no new problems in that repo.

In the code: `brokenRules` and `preparePatches` in `src/github-review.js`; `fixLimit` and `SOLVE_FIRST` in `src/ai-priority.js`.

## Tried and ruled out
- Making the word check itself milder: agents that call `check_diff` can judge a loose match themselves, so for them a warning too many is cheaper than a missed rule.

## Watch out
- A refused issue is never tried again unless its title or text changes, so a false refusal has to be cleared in the hub's database.
