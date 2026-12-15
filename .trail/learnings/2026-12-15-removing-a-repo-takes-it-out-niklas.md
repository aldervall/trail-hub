---
title: "Removing a repo takes it out of the project everywhere, GitHub included, until it is restored"
author: Niklas
date: 2026-12-15
branch: fix/repo-list-restore
cost: { minutes: 6, tokens: 72698 }
id: l-5feaf729
scope: repo
status: active
src: agent
touches:
  - src/memory.js
  - src/integrations-api.js
  - public/js/app.js
  - public/js/graph.js
---

## Decided
On 2026-12-15 Niklas saw trail-hub listed twice in "Manage repos" and removed the short-name entry. That wasn't really a duplicate: the GitHub App adds the short name (trail-hub), while CLI memories carry github.com/aldervall/trail-hub. Remove matches by repo identity (the last path part), so it deleted the GitHub connection too and put the repo on the project's ignore list. That made the TV folder map, PR reviews, sweeps and fixes stop for trail-hub, and nothing could bring it back.
Now the dialog shows one row per repo under its fullest name. Remove warns that it disconnects GitHub. Removed repos are listed with a Restore button, which takes the repo off the ignore list and reads the GitHub App installations again.
On 2026-12-15 Niklas pointed out that a repo that exists only in memories shouldn't show the GitHub logo, and that a memory repo that is the same as a GitHub repo should be joined with it.
Now the graph builds one repo node per repo identity, named by the GitHub full name when connected (otherwise its fullest spelling). It shows the GitHub mark only when the project has the repo connected to GitHub, and a brain when it exists only in memories.

## Watch out
A restored GitHub repo comes back as a new connection with the default switches (sweep off). Turn sweeps on again in GitHub & tools if it should be swept.
Any list of a project's repos must group by repo identity, not by the raw name.

In the code: repoIdentity, removeRepoFromWorkspace and restoreRepoToWorkspace in src/memory.js; resyncGitHub in src/integrations-api.js; POST /api/v1/workspaces/:slug/repos/:name/restore; openReposModal in public/js/app.js.
Repo node ids are repo:<workspace id>:<repo identity>, the lowercased last path part. Build them with repoNodeIdFor, never from the raw repo string, or live pulses won't find the node.

In the code: repoNodeIdFor and buildGraph's repo grouping in src/memory.js; BRAIN_MARK in public/js/graph.js.
