---
title: "The AI gateway now serves qwen4 instead of gemma, set up in two places, and joins the background pool only with a key"
author: Niklas
date: 2026-12-14
branch: feature/aldervall-ai-gateway
cost: { minutes: 1, tokens: 42472 }
id: l-d42cb3a6
scope: repo
status: active
replaces: l-ddc3c3bb
src: agent
touches:
  - src/config.js
  - src/local-llm.js
  - src/ai.js
  - public/js/app.js
  - README.md
  - tests/local-llm.test.js
---

## Decided
The hub has two unrelated AI paths: the background pool (env config) and the slide studio providers (encrypted in the database, per team). The gateway is in both. In the pool it is its own member, not one more peer, because peers share one model and send no key, while the gateway needs its own model id and key. It joins only when a key is set, so nothing goes to it by default.
On 2026-12-14 the gateway replaced gemma12b with qwen4-35b-a3b-balanced (its only model), so the default id moved to that. gemma12b no longer exists there.

In the code: LOCAL_LLM_GATEWAY_API_KEY / _URL / _MODEL in src/config.js, pool id `gateway` in src/local-llm.js, preset `aldervall-gateway` in src/ai.js and in the provider form presets in public/js/app.js; the default id also appears in .env.example, README.md and tests/local-llm.test.js.

## Tried and ruled out
Finding the model id without a key: every path (/, /v1/models, /api/tags, /health) answers 401.

## Watch out
- Slide studio providers that already exist keep their stored Model ID (gemma12b) and must be edited in the UI. A prod .env that sets LOCAL_LLM_GATEWAY_MODEL overrides the new default.
- qwen4 thinks by default: with reasoning_effort unset or `low` it returns reasoning in `reasoning_content` (about 15-20 tokens on a trivial prompt), and with `none` it skips thinking. The answer stays in `content` in all three cases. Prod uses `low` for the whole pool. Tool calls and long prompts are untested.
