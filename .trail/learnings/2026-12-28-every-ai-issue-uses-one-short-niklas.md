---
title: "Every AI issue uses one short layout: place and code, problem, example, fix, and a done-when checklist"
author: Niklas
date: 2026-12-28
branch: feature/issue-template
cost: { minutes: 7, tokens: 93571 }
id: l-9426fa2c
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - tests/combine-pulls.test.js
  - tests/github.test.js
  - tests/recheck-findings.test.js
  - tests/waiting-findings.test.js
---

## Decided
On 2026-12-28 Niklas asked that issues the AI opens follow a good template that AI can read as easily as people. No ready-made one was found, so ours combines GitHub's advice for coding agents (acceptance criteria) with studies of what helps agents fix issues: naming the file and suggesting a fix help most, long text hurts. Issues are capped at about 2,500 characters, and only the problem text is ever shortened.

The hub quotes the code line and links it at a fixed commit, not the model, so the quote is always real. A line that looks like a secret is left out.

In the code: src/issue-template.js; the model gets its guidance mostly from the schema descriptions there, because the prompts must stay under 1500 characters.

## Tried and ruled out
- Filling in each repo's own issue template: the duplicate check and the fixer need one fixed layout.
- Quoting several lines of code: the duplicate check matches on quoted code, so it would hide a different problem on a nearby line.

## Watch out
- Keep the first line's format (severity in bold, then the place): the duplicate check reads it back. In the code: alreadyReported.
- Do not rewrite the text of existing issues: the AI sees a changed issue as new and tries to solve it again. In the code: issueHash.
