---
title: "Every hub menu draws from one shared action list, and coral is too light to sit behind white text"
author: Niklas
date: 2026-12-02
branch: claude/trail-hub-frontend-ux-c4820a
cost: { minutes: 8, tokens: 292331 }
id: l-fde87e44
scope: repo
status: active
src: agent
touches:
  - public/js/app.js
  - public/style.css
  - public/index.html
---

## Decided
Each menu action is defined once and reused by the page header, More menus, page buttons and Find anything, because project controls and deck actions had drifted into several places. Project things live in the project menu, personal things in the account menu, page things in More. Primary buttons use a darker coral than the brand accent because white on the brand coral fails 4.5:1 contrast.

In the code: ACTIONS in public/js/app.js, PAGES in public/js/nav.js, drawing in public/js/menu.js, --accent-fill in public/style.css.

## Tried and ruled out
Equal `1fr` columns on the brand page: inputs have a minimum width, so the page ran off the edge. Wrapping rows and `minmax(0, 1fr)` fit.

## Watch out
Static files are cached for 5 minutes; change the ?v= value in public/index.html or an old stylesheet shows. The menu modules are imported without ?v=.
Escape handlers for dialogs and menus run in the capture phase so closing one does not also exit the TV map.
`trail check` flags the Find anything shortcut against the AI gateway note; that match is on words only.
