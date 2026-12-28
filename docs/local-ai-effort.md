# Local AI effort

The continuous-improvement worker is tuned through `.env` (no code changes
needed). Defaults are conservative; these are the higher-effort values used on
the production hub:

```bash
EMBEDDINGS_INTERVAL_MS=120000       # vector refresh every 2 min
CURATION_INTERVAL_MS=900000         # memory pass every 15 min
CURATION_BATCH_SIZE=50              # notes reviewed per project per pass
CURATION_PROMPT_CHARS=16000         # note text budget for the local model
CURATION_AUTO_CONFIDENCE=0.85       # auto merge threshold (sharpened notes are always applied)
CURATION_STALE_CONFIDENCE=0.90      # auto archive threshold
CURATION_LINK_THRESHOLD=0.75        # cosine similarity for auto links
CURATION_MERGE_THRESHOLD=0.92       # cosine similarity for merge candidates
CURATION_MAX_AUTO_PER_PASS=10       # auto edits per project per pass
CURATION_MAX_LINKS_PER_PASS=20      # auto links per project per pass
```

Admins can turn the memory and GitHub checks on or off, and set how often each
runs, in **Memories & skills → AI suggestions**. That choice covers the whole hub
and wins over `CURATION_INTERVAL_MS` and `GITHUB_SWEEP_INTERVAL_MS`. Every check
that is on also runs when the hub starts.

**Accept improvements** (on by default) also applies suggestions that did not pass
the strict limits above. Rules, skills and changes that could lose something still
wait for a person. `CURATION_AUTO_APPLY=0` turns all automatic changes off.

Admins and team owners can also turn **Improve memories** and **Solve GitHub
issues** off for one project. These switches never turn on something that is off
for the whole hub.

Every automatic change is recorded in the activity feed and can be undone from
the web UI. The effective settings are shown in the **Local AI** status line and
at `GET /api/v1/workspaces/:slug/curation/status`.

---
