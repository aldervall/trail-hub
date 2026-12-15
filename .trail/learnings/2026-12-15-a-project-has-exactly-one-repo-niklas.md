---
title: "A project has exactly one repo: the GitHub repo it works on and the one place its memories sync to"
author: Niklas
date: 2026-12-15
branch: feature/one-repo-per-project
cost: { minutes: 31, tokens: 158725 }
id: l-242dbbf1
scope: repo
status: active
src: agent
touches:
  - src/github-review.js
  - src/prompts.js
  - tests/github.test.js
  - src/db.js
  - src/memory.js
  - src/integrations-api.js
  - src/cli-api.js
  - public/js/app.js
---

## Decided
On 2026-12-15 Niklas set the rule: one GitHub repo per project, and one memory place. Before, a GitHub account install (aldervall) was shared by every project linked to it, and each sync added every granted repo to every one of those projects. Incident Hub collected 25 repo names and Trail 15, and the CLI added more from every folder it ran in. Removing them one at a time through a dialog was the pain that led here.
Now `workspaces.project_repo` holds the one repo. GitHub sync connects only that repo among the granted ones, and a project without one gets the granted repo named like the project. The CLI's first sync claims it if it's empty; any other repo is refused with 409 and a message naming the right project. The graph shows one repo node and hangs every memory off it, whatever its old tag. Memories are never rewritten.
The repo is picked in a "Project repo" dropdown under GitHub & tools (PUT /github/repo, which only accepts repos the install grants). The remove/restore routes and the Manage repos dialog are gone.

## Watch out
On first start, foldProjectRepos picks each project's repo: its GitHub repo, else the one named like the project, else the most-used memory tag. It also deletes the other github_repos and workspace_repos rows and the removed list.
A laptop whose clone still points at an old repo name (e.g. small-hours vs smallhours) gets refused by the CLI until its remote is fixed.

In the code: foldProjectRepos in src/db.js; projectRepo, setProjectRepo, isProjectRepo and buildMemoryGraph in src/memory.js; syncRepos and the /github/available and /github/repo routes in src/integrations-api.js; ensureRepo in src/cli-api.js; renderGitHub in public/js/app.js.
