---
title: "The CLI bridge never runs without its token, on any interface"
author: Niklas
date: 2026-12-15
branch: fix/cli-bridge-requires-token
cost: { minutes: 3, tokens: 86278 }
id: l-007312da
scope: repo
status: active
src: agent
touches:
  - scripts/cli-bridge.js
---

## Decided
On 2026-12-15 AI-vall's sweep flagged that the CLI bridge accepted every request when CLI_BRIDGE_TOKEN was empty. The November hardening only refused all-interface binds and merely warned on a specific one, such as the default 172.17.0.1. On the Docker bridge that still lets every container on the host run the logged-in agy/claude CLIs and spend the quota. Niklas chose to require the token everywhere: the bridge refuses to start without it, and a server created without one answers 401 on every API route (only /health stays open).
The prod service trail-cli-bridge was disabled the same day. It had looped about 349,500 restarts over ~12 days because /opt/trail/.cli-bridge.env was missing, and the hub's .env never pointed at it.

## Watch out
To use the bridge on prod again: create /opt/trail/.cli-bridge.env with a CLI_BRIDGE_TOKEN, give the hub the same token, then `systemctl enable --now trail-cli-bridge`.

In the code: tokenMatches, createBridgeServer's auth check and checkBridgeExposure in scripts/cli-bridge.js.
