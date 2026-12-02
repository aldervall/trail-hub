---
title: The AI gateway needs setting up in two places and joins the background pool only when it has a key
author: Niklas
date: 2026-12-02
branch: feature/aldervall-ai-gateway
cost: { minutes: 1, tokens: 86129 }
id: l-642190c9
scope: repo
status: active
src: agent
touches:
  - src/config.js
  - src/local-llm.js
  - src/ai.js
---

## Decided
The hub has two unrelated AI paths: the background pool (env config) and the slide studio providers (encrypted in the database, per team). The gateway was added to both. In the pool it is its own member instead of one more peer, because peers share one model and send no key, and the gateway needs its own model id and key. It joins only when a key is set, so nothing leaves the LAN by default.

In the code: LOCAL_LLM_GATEWAY_API_KEY / _URL / _MODEL in src/config.js, pool id `gateway` in src/local-llm.js, preset `aldervall-gateway` in src/ai.js.

## Tried and ruled out
Calling the gateway without a key: every path tried (/, /v1/models, /api/tags, /health) answers 401, so the model list could not be read.

## Watch out
Not verified with a real key as of 2026-12-02: the model id `gemma12b` comes from the user's message, and it is unknown whether the gateway accepts reasoning_effort, which is sent on JSON and tool calls. The reasoning setting applies to the whole pool. If the gateway fronts the same machines as the primary and peers, they get extra load.
