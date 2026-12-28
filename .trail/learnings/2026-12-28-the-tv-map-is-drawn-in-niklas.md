---
title: "The TV map is drawn in full HD, because lowering its resolution did not make busy moments faster"
author: Niklas
date: 2026-12-28
branch: worktree-tv-sharp-map
cost: { minutes: 10, tokens: 125745 }
id: l-8f23f32a
scope: repo
status: active
src: agent
touches:
  - public/js/graph.js
  - tests/tv-graph-sharp.test.js
  - public/css/tv.css
  - public/index.html
  - public/js/app.js
  - public/js/tv-status.js
  - public/js/tv.js
  - public/tv.html
  - tests/tv-graph-rest.test.js
  - tests/tv-page.test.js
---

## Decided
On 2026-12-28 Niklas said the TV looked like 720p. The text was sharp, but the project maps were drawn smaller than the screen and stretched. They are now drawn in full HD, and drop only while things move and drawing is slow. Measured on the real TV, a still map runs as fast as before, about 60 frames per second.
Full HD is the target although the panel is 4K: the TV limits apps to 1920 wide.

In the code: `pixelRatio`, `chooseRenderScale` and `adaptRenderScale` in `public/js/graph.js`. The TV limit is `ro.vendor.max_ui_width` = 1920.

## Tried and ruled out
- Low resolution as the cure for slow event bursts: with all projects shown, a burst of 11 events fell to about 7-12 frames per second at both the old and the new resolution. GPU time stayed near 16 ms.

## Watch out
- The page reports 1600x900 with a device ratio of 2 on this TV, so the ratio that fills the screen is 1.2, not 2.
- The burst slowdown remains. A likely but unproven cause: glowing dots count as movement for up to 8.6 seconds, so the whole map is redrawn every frame instead of reusing the stored picture (`isAnimating`, `nodePulses`).
- The first 10-20 seconds after starting the app are choppy; wait before measuring.
