FROM node:24-slim

WORKDIR /app

# Claude Code CLI for the "Claude Code CLI" AI provider (base URL `local`).
# Signed in with a long-lived token from `claude setup-token`, given as the
# provider's key or CLAUDE_CODE_OAUTH_TOKEN in .env. No auto-updates in the image.
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
  && npm cache clean --force \
  && claude --version
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# Semgrep: deterministic static analysis run before the local AI reviews a PR.
# Pinned; installed in its own venv. Disable with SEMGREP_ENABLED=0.
ARG SEMGREP_VERSION=1.187.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
  && python3 -m venv /opt/semgrep \
  && /opt/semgrep/bin/pip install --no-cache-dir semgrep==${SEMGREP_VERSION} \
  && ln -s /opt/semgrep/bin/semgrep /usr/local/bin/semgrep \
  && rm -rf /var/lib/apt/lists/* \
  && semgrep --version

# Create non-root runtime user and data mount point
RUN mkdir -p /data/uploads && chown -R node:node /app /data

COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3400
ENV DATA_DIR=/data

EXPOSE 3400
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3400) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["sh", "-c", "mkdir -p /data/uploads && chown -R node:node /data && exec runuser -u node -- env HOME=/home/node node src/server.js"]
