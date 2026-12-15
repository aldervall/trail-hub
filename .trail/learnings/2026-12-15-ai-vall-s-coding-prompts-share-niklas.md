---
title: "AI-vall's coding prompts share one method, and its handoff prompt is a playbook for the hub's tools"
author: Niklas
date: 2026-12-15
branch: feature/better-coding-prompts
cost: { minutes: 4, tokens: 48365 }
id: l-935813ba
scope: repo
status: active
src: agent
touches:
  - tests/prompts.test.js
  - src/prompts.js
  - src/github-review.js
---

## Decided
On 2026-12-15 Niklas asked for the best coding prompt for the GitHub improvement, cleanup and fix work. The local model's sweep, fix and change prompts now share one METHOD:
- Gather in ONE turn (search_memories, read_repo_file, list_repo_files), because sweeps get only 4 steps.
- Follow the project playbook (skills) when one is attached.
- Check uses before calling code unused.
- Never touch unread code, and prefer the simplest change in the file's own style.
With web search on, a sweep may also report kind "improvement" (deprecated API, a built-in that replaces code). Like the research pass, it needs a source the web tools really returned, and it shares the research issue cap. Web use is "when unsure" only, by Niklas's choice, so sweeps stay fast.
The handoff prompt for Claude Code / Antigravity is a 7-step playbook: get_context, trail ask/grep/callers, use_skill, official docs, a failing test first, check_diff or trail check, then a PR with Fixes #n and save_learning.

## Watch out
The local prompts must stay under 1500 characters without web (tests/prompts.test.js). Add rules by tightening existing ones, not by appending.

In the code: METHOD, sweepSystem, fixSystem and changeSystem in src/prompts.js; handoffPrompt and the improvement branch of sweepRepo in src/github-review.js.
