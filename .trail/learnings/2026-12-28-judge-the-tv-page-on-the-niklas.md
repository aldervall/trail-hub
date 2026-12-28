---
title: "Judge the TV page on the real TV, because a desktop browser hides how slow and hard to read it is"
author: Niklas
date: 2026-12-28
branch: feature/tv-shows-hub-status
cost: { minutes: 1, tokens: 1416 }
id: l-928d38c7
scope: repo
status: active
src: agent
touches:
  - public/js/tv.js
  - public/js/graph.js
  - public/css/tv.css
  - android-tv/src/se/aldervall/trail/tv/MainActivity.java
---

## Decided
On 2026-12-28 Niklas said the real TV may be checked directly over adb for visible problems and frame rate, instead of judging only from desktop screenshots.
The first look settled why the screen seemed dead: the hub was working, but its log was nearly invisible and lay on top of the project maps. The page drew about 5 frames per second when quiet and 11 during activity.

In the code: the page is `public/js/tv.js`, `public/js/graph.js` and `public/css/tv.css`; the app is `android-tv/src/se/aldervall/trail/tv/MainActivity.java`, package se.aldervall.trail.tv. Reset with `dumpsys gfxinfo <package> reset`, wait, then read `dumpsys gfxinfo <package>`; `screencap -p` gives the picture.

## Tried and ruled out
- Opening a test page in the TV's built-in browser: it is switched off on this TV, and that setting was left alone.
- Pointing the installed app at a test server: it only opens the hub's own TV page.

## Watch out
- Sample data needs as many links between memories as the real hub, or the map looks much cheaper to draw than it is.
- Frames are only drawn when something changes, so a low count while quiet is partly by design. Compare the time per frame too.
- Put the TV back on its home screen afterwards, and remove any adb port forwarding.
