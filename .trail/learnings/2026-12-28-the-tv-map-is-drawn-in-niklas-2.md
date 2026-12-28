---
title: "The TV map is drawn in full HD, and busy moments are made faster by redrawing less, not by lowering the resolution"
author: Niklas
date: 2026-12-28
branch: feature/tv-shows-hub-status
cost: { minutes: 19, tokens: 139434 }
id: l-530590cd
scope: repo
status: active
replaces: l-8f23f32a
src: agent
touches:
  - public/js/graph.js
---

## Decided
On 2026-12-28 Niklas said the TV looked like 720p: the text was sharp, but the project maps were drawn smaller than the screen and stretched. They are now drawn in full HD, which is the most this TV gives an app although its panel is 4K. The resolution drops only while things move and drawing is slow.
When many events arrive with all projects shown, the background and the plain links are kept as a stored picture, and only the glowing dots and lit links are drawn on top. While the camera moves, links are thin solid lines, because dashes are expensive.
Measured on the real TV with the same burst of 11 events: the old page drew 191 frames and fell to about 9 per second; the new one drew 390 and stayed near 17. Quiet or steady work runs at about 60.

In the code: `pixelRatio`, `chooseRenderScale`, `drawBottom`, `drawTop` and `drawKept` in `public/js/graph.js`. The TV limit is `ro.vendor.max_ui_width` = 1920.

## Tried and ruled out
- Lower resolution as the cure for slow bursts: the burst was equally slow at the old and the new resolution, and GPU time stayed near 16 ms. The time goes to drawing hundreds of links on the main thread.
- Storing the dots in the kept picture too: it changes what lies on top of what.

## Watch out
- Measure bursts with all projects shown. With one project the old page looked fine (55 frames per second), which hid the problem.
- The page reports 1600x900 with a device ratio of 2 on this TV, so the ratio that fills the screen is 1.2, not 2.
- The first 10-20 seconds after starting the app are choppy; wait before measuring.
- The app was also slower after about 12 hours than after a restart. The cause is not proven.
