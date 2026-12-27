---
title: "The AI knows a repeated issue by its place and code, not its title, and slide drawings are rebuilt from a safe list"
author: Niklas
date: 2026-12-27
branch: fix/open-security-issues
cost: { minutes: 1, tokens: 2463 }
id: l-34dd810d
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - public/js/svg-safe.js
  - src/web-search.js
  - src/github.js
---

## Decided
The sweep filed one unused import four times because the model words the same problem differently each time and only exact titles were compared. A finding now counts as already reported when an AI issue of the same kind, in the same file, points at the same line (open issues), or quotes the code still on that line (any state). A closed issue whose code is unchanged means a person said no; if the code changed, it is a new problem.
Slide SVG is written anew from a list of allowed elements, by one filter shared by the page and the export. Removing bad parts with regexes kept missing forms such as a slash before the handler or an unquoted link.
Brand fetch uses the same public-address check as the web reader, on every redirect. Sites on the LAN can therefore not be used as a brand source.

## Tried and ruled out
- Matching nearby lines as the same issue: one sweep legitimately reports different problems two lines apart.
- A regex that finds whole tags with quoted values: quotes left open made it take over 8 seconds on 60 KB, enough to freeze the hub. A single-pass scanner takes milliseconds.

## Watch out
- A rate-limit reset header that is not a number gives NaN, so the "always true" wait check was not dead code. The sweep and its fix PR both got this wrong.

In the code: alreadyReported in src/github-review.js, safeSvg in public/js/svg-safe.js, fetchPublic in src/web-search.js, request in src/github.js.
