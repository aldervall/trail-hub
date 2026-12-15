---
title: "The tool agent's last step has no tools, so it tells the model and still allows one JSON retry"
author: Niklas
date: 2026-12-15
branch: fix/agent-final-json
cost: { minutes: 2, tokens: 23239 }
id: l-cd970ce3
scope: repo
status: active
src: agent
touches:
  - src/tool-agent.js
  - tests/mcp-client.test.js
---

## Decided
On 2026-12-15 a Small Hours sweep failed with "Local model did not return a JSON object". The model had used 3 of its 4 steps reading files, so step 4 was sent without tools. It wasn't told that, so it carried on in prose ("let me read …"). The "reply with JSON only" retry was skipped on the last step (`if (nudged || last) throw`), which is exactly where it's needed.
Now the final step adds a user turn saying no more tool calls are possible, and a failed parse gets one retry even on the last step. So the agent makes at most maxSteps + 1 model calls.

## Watch out
Raw model replies aren't stored anywhere (llm-trace only streams to the TV), so the error message carries the reply's length and last 80 characters. Read those before guessing.

In the code: runToolAgent in src/tool-agent.js; test in tests/mcp-client.test.js.
