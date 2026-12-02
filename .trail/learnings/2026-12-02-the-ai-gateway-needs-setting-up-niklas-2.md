---
title: The AI gateway needs setting up in two places and joins the background pool only when it has a key
author: Niklas
date: 2026-12-02
branch: feature/aldervall-ai-gateway
cost: { minutes: 5, tokens: 28788 }
id: l-ddc3c3bb
scope: repo
status: active
replaces: l-642190c9
src: agent
touches:
  - ".env.example"
  - README.md
  - public/js/app.js
  - src/ai.js
  - src/api.js
  - src/config.js
  - src/local-llm.js
  - tests/local-llm.test.js
---

## Decided
The hub has two unrelated AI paths: the background pool (env config) and the slide studio providers (encrypted in the database, per team). The gateway was added to both. In the pool it is its own member instead of one more peer, because peers share one model and send no key, and the gateway needs its own model id and key. It joins only when a key is set, so nothing goes to it by default.

In the code: LOCAL_LLM_GATEWAY_API_KEY / _URL / _MODEL in src/config.js, pool id `gateway` in src/local-llm.js, preset `aldervall-gateway` in src/ai.js.

## Tried and ruled out
Finding the model id without a key: every path tried (/, /v1/models, /api/tags, /health) answers 401.

## Watch out
Checked with a real key from the hub container on 2026-12-02: the only model listed is `gemma12b`, and small requests work without reasoning_effort and with `none` or `low`. In one small sample `none` skipped thinking and took 0.8 s, against 2.3-2.7 s for `low` or unset; prod uses `low`, and that setting applies to the whole pool. Tool calls and long prompts were not tested. If the gateway fronts the same machines as the primary and peers, they get extra load.
