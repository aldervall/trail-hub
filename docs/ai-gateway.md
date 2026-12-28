# AI gateway (ai.aldervall.se)

The gateway speaks the OpenAI API and needs an API key. Set it up in either place,
or both:

- **Background AI** (memory cleanup, GitHub review, `/api/llm/v1`): set
  `LOCAL_LLM_GATEWAY_API_KEY` in `.env`, then run
  `docker compose up -d --force-recreate trail-hub` (a plain restart keeps the old
  values). It is the only built-in chat server; self-hosted servers join it only
  when `LOCAL_LLM_PRIMARY_URL` / `LOCAL_LLM_PEER_URLS` are set. Each has its own
  Stop/Start button in **AI-vall**.
- **Slide studio**: **AI providers → Add AI provider** → **Aldervall AI Gateway**, and paste the key.

The default model id is `qwen4-35b-a3b-balanced`. If the gateway lists another id at `/v1/models`,
set `LOCAL_LLM_GATEWAY_MODEL`, and the Model ID field in the slide studio.

## Claude Code Setup Token inside the app

Admins can also power Trail Hub's system functions directly with a Claude
subscription — no `.env` edit or container restart needed.

**Only for a hub you use alone.** Anthropic does not allow one person's
subscription to serve other people ([rules](https://code.claude.com/docs/en/legal-and-compliance)).
For a team, add an Anthropic API key under **AI providers** for the slides, and
run the background AI on your own server or gateway.

1. On a machine signed in to Claude Code, run `claude setup-token` and copy the
   token (`sk-ant-oat01-...`).
2. In Trail Hub, open **AI providers → Claude Code for the whole hub**.
3. Paste the token, pick a model (`sonnet`, `haiku`, or `opus`), choose which
   functions route directly to Claude Code:
   - **Memory improver** — sharpen, merge, link, and clean up project memories.
   - **GitHub issue creator & reviewer** — sweep repos for bugs & cleanup
     issues, review PRs, open fix PRs, and handle `@AI-vall` requests.
   - **AI Gateway (`/api/llm/v1`)** — serve `trail build --deep` and gateway
     API calls.
4. Click **Save Setup Token** and **Test Connection** to run a quick `claude -p`
   check.

Enabled functions route directly to Claude Code rather than round-robining with
the gateway pool; unchecked functions fall back to the configured AI gateway.
The token is encrypted at rest with AES-256-GCM in SQLite and also acts as a
fallback for Slide Studio **Claude Code CLI** providers that leave their own
key blank. Use **Remove Token** to delete it or uncheck all functions to pause
it without deleting the token. You can also supply `CLAUDE_CODE_OAUTH_TOKEN`
(with `LOCAL_LLM_CLAUDE_ENABLED=1` and optional `LOCAL_LLM_CLAUDE_MODEL=sonnet`)
via `.env`.

---
