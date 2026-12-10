FROM node:24-alpine

WORKDIR /app

# Create non-root runtime user and writable data directory
RUN mkdir -p /app/data && chown -R node:node /app

COPY --chown=node:node package.json package-lock.json icon.svg LICENSE NOTICE ./
RUN npm ci --omit=dev && chown -R node:node /app/node_modules

COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3080 \
    DATA_DIR=/app/data \
    WORKERS=auto \
    UV_THREADPOOL_SIZE=32 \
    NODE_OPTIONS=--max-semi-space-size=64

EXPOSE 3080

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--use-env-proxy", "src/server.js"]
