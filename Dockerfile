FROM node:24-slim

WORKDIR /app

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

CMD ["sh", "-c", "mkdir -p /data/uploads && chown -R node:node /data && exec runuser -u node -- node src/server.js"]
