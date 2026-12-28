---
title: "The TV shows all projects all the time in slightly smaller text, instead of zooming in on the busy one"
author: Niklas
date: 2026-12-28
branch: feature/tv-smaller-text
cost: { minutes: 1, tokens: 14779 }
id: l-db54e0e1
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/js/graph.js
---

## Decided
On 2026-12-28 Niklas looked at the new TV page on the real TV and asked for smaller text and a view that is zoomed out a bit. Text is now about a sixth smaller, and with all projects shown the camera stays still. The busy project already gets the biggest cell, so nothing needs to move to show where the work is.

In the code: the root font size in `public/css/tv.css` scales the page and the map text together. `triggerLiveEvent` in `public/js/graph.js` follows activity only when one project is shown.

## Tried and ruled out
- Moving the camera in on the project that had an event: the hub sends events all the time, so the other projects were nearly always partly off the screen.
