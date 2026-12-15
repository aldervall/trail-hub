---
title: "AI-vall searches the web through SearXNG, reads public pages only, and cites only sources it really saw"
author: Niklas
date: 2026-12-15
branch: feature/web-search
cost: { minutes: 6, tokens: 80697 }
id: l-a2a36844
scope: repo
status: active
src: agent
touches:
  - public/index.html
  - public/js/app.js
  - public/js/graph.js
  - public/js/tv.js
  - public/tv.html
  - src/api.js
  - src/db.js
  - src/github-review.js
  - src/integrations-api.js
  - src/mcp.js
---

## Decided
On 2026-12-15 Niklas wanted AI-vall to go out and look for better ways to do things, using his SearXNG. Every GitHub task (review, sweep, fix, @AI-vall change) now gets search_web and read_web_page when WEB_SEARCH_URL is set. A ranked task, "Researching improvements", takes one topic per pass (dependency/build files first, then top-level folders) and opens an "improvement" issue that the fix flow can then solve.
Engines default to duckduckgo, bing, stackoverflow, github and mdn. On that instance Brave returns host-less tracking links (http:///go/...) and Google answers "access denied".
Page reads go only to http(s) hosts that resolve to public IPs, re-checked on every redirect, with size and time caps. The hub sits in the LAN, so a model-chosen URL must never reach 10.x and the like. Page text is labelled untrusted.
An improvement issue needs at least one source link that the web tools really returned in that run (tools.seenUrls). The model can't invent sources.

## Tried and ruled out
Pinning the resolved IP for the fetch itself (against DNS rebinding) would need undici's dispatcher, which isn't available without a dependency. The check runs before each hop instead.

## Watch out
Stack Overflow answers 403 to page reads; only its search snippets are usable.
Searches are refused if they contain a secret (memory-guard secretReason) and are capped at 200 characters, because a search leaves the building.

In the code: src/web-search.js; projectTools in src/tool-agent.js; researchRepo in src/github-review.js; researchSystem and WEB_HINT in src/prompts.js; research in src/ai-priority.js.
