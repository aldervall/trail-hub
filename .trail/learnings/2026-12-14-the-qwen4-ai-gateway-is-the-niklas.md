---
title: The qwen4 AI gateway is the only built-in chat server; the old LM Studio boxes are retired
author: Niklas
date: 2026-12-14
branch: feature/aldervall-ai-gateway
cost: { minutes: 12, tokens: 180508 }
id: l-87b54559
scope: repo
status: active
replaces: l-d42cb3a6
src: agent
touches:
  - src/config.js
  - src/local-llm.js
  - src/ai.js
  - public/js/app.js
  - src/github-review.js
  - src/prompts.js
  - src/db.js
  - ".env.example"
  - README.md
  - public/index.html
---

## Decided
On 2026-12-14 the old LM Studio boxes (gemma-4-12b-qat, qwen3.8-4b-heretic) were retired. The background chat pool has no built-in servers any more: the gateway (qwen4-35b-a3b-balanced at ai.aldervall.se) joins when it has a key, and self-hosted servers join only when their URL and model are set in the environment. With neither, the pool is empty and the worker skips its chat passes. The Ollama embedder for semantic recall is kept, because the gateway serves no embedding model.
The hub still has two unrelated AI paths: the background pool (env config) and the slide studio providers (per team, encrypted in the database). The gateway is set up in both.

In the code: LOCAL_LLM_* in src/config.js, the pool in src/local-llm.js (ids `primary`, `peer-N`, `gateway`), the `aldervall-gateway` preset in src/ai.js and public/js/app.js. /api/llm/v1 with the local backend advertises the label `local` (HUB_LLM_MODELS), and the pool picks the real model.
On 2026-12-15 Niklas asked the local AI to always report problems as issues, fix them, commit and merge, and clean up old and unused code. The rules that came out of it:
- It squash-merges only PRs it opened itself (recorded as its own issue_fix and on a `trail-local-ai/` branch), and only once every check run and commit status on the head commit passed. A repo with no CI is never merged automatically. Failed CI, a conflict or no CI gets one comment, and the PR is left to a person. It never merges, approves or blocks a PR a person opened. Why: the fixes come from a mid-size local model, and green CI is the only independent check before code reaches main.
- Unused code becomes a `cleanup` issue first, and the normal fixer turns it into a PR. A cleanup that touches more than two files is labelled `needs-human`, and the fixer skips it.
- Every project has an AI brief (prod site, prod server, directory, extra instructions) that goes into every GitHub prompt with the repo. The sweep and fix prompts also get the standing orders; reviews get only the context, so the orders don't turn reviews into style nitpicks.

In the code: mergeOwnPulls / ciState and the cleanup branch of sweepRepo in src/github-review.js, projectBrief / fixSystem in src/prompts.js, workspaces.ai_brief_json and github_repos.auto_merge in src/db.js, GITHUB_AUTO_MERGE / GITHUB_CLEANUP_CONFIDENCE / GITHUB_MAX_CLEANUP_ISSUES_PER_DAY in src/config.js.
Prod (10.10.0.21:/opt/trail, reached as root, runs `main`) had its primary server pointed at the gateway URL. The primary sends no API key, so on 2026-12-15 every local AI pass for all projects failed with "Invalid API key provided": no reviews, sweeps or fixes. The gateway must be configured only through LOCAL_LLM_GATEWAY_*, which is the only path that sends the key.

In the code: LOCAL_LLM_GATEWAY_API_KEY / _URL / _MODEL in src/config.js; primary and peers never get an Authorization header (src/local-llm.js).
The Stop/Start buttons in the Local AI panel are saved per model id (`primary`, `peer-N`, `gateway`) in the database and reloaded on startup. Changing .env and recreating the container does not turn a switched-off model back on. On 2026-12-15 prod's gateway had been switched off since Dec 5, so after the .env fix the worker still only tried the dead primary.

In the code: table local_ai_switches, loadLocalAiSwitches in src/local-ai-switches.js, POST /curation/switch (admins).

## Tried and ruled out
Finding the model id without a key: every path (/, /v1/models, /api/tags, /health) answers 401.

## Watch out
- A prod .env that still sets LOCAL_LLM_PRIMARY_URL / PEER_URLS keeps sending calls to the retired boxes. Remove those lines, then recreate the container.
- Existing slide studio providers keep their stored Model ID (gemma12b) and must be edited in the UI.
- qwen4 thinks unless reasoning_effort is `none`, and its answer stays in `content`. Tool calls and long prompts are untested.
- The GitHub App needs Checks: Read and Commit statuses: Read. Without them, reading CI fails, the error appears in the worker's errors, and nothing is merged.
- A PR younger than 10 minutes with no checks counts as "CI not started yet", not "no CI".
- The brief is sent to the AI gateway: no secrets in it. The model has no shell access; the server and directory are only context.
- The fix daily cap counts every non-handoff issue_fix row, so merged PRs still count toward GITHUB_MAX_FIXES_PER_DAY.
- Check prod with `docker logs trail-hub | grep "local-ai\] pass finished"`: "All local chat endpoints failed ... Invalid API key" means a keyless server is pointed at the gateway.
- Prod's .env still had LOCAL_LLM_FALLBACK_* (no longer read) and a model id the gateway doesn't serve. Ask the gateway for its model list (/v1/models with the key) before setting any model id.
- Feature branches here fall behind `main` quickly. Bring `main` in before deploying, because prod runs `main`.
- After pointing the pool somewhere new, check the panel (or local_ai_switches) and press Start on the model that should run. Ids are positions, not servers: a switch saved for `primary` applies to whatever the primary is now.
- A direct callLocalChat from a script ignores the saved switches, so it can succeed while the worker fails. Check the worker's "[local-ai] pass finished" log line instead.
