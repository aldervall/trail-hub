---
title: "Keep the TV log's newest text in view: scroll clipped boxes to the end and lift the log off the screen edge"
author: Niklas
date: 2026-12-15
branch: fix/tv-thinking-cut-off
cost: { minutes: 15, tokens: 56447 }
id: l-1b8deaf0
scope: repo
status: active
src: agent
touches:
  - public/css/tv.css
  - public/index.html
  - public/js/app.js
  - public/js/tv.js
  - public/tv.html
  - src/ai-intent.js
  - src/curation.js
  - src/github-review.js
  - tests/ai-intent.test.js
  - tests/continuous-improvement.test.js
---

## Decided
On 2026-12-15 Niklas reported that the live thinking on the TV got cut off and the newest words were not visible. Three fixes, because the cause on the real TV could not be reproduced on a desktop browser:
- Boxes that clip (the log, each live thinking block) are scrolled to their end after every redraw and typing frame. Bottom-aligned flex content that overflows a clipping box ends up at the top in some Chrome versions and at the bottom in others ("safe" alignment), so CSS alone is not reliable.
- The log sits at least 4vh above the bottom edge, because TVs crop a few percent of the picture (overscan), which would hide exactly the newest row. Its height is capped under the top bar.
- The status line and the line list must not shrink: the status clips its own text, so a full log squeezed it to zero height.

In the code: pinLogBottom in public/js/tv.js; .tv-log bottom / max-height and flex-shrink on .tv-log-status / .tv-log-lines in public/css/tv.css.

## Watch out
Test the TV log at a 960x540 viewport (Android TV WebView size) with thinking long enough to overflow, not only at desktop size.
