# wolt-mcp in server mode: MCP streamable HTTP at :8000/mcp, Bearer-protected.
# See README "Server mode". Tokens and the saved location live in /data.
FROM node:22-slim

ENV NODE_ENV=production \
    PORT=8000 \
    WOLT_STATE_DIR=/data

WORKDIR /app
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY mcp/server.mjs mcp/server-http.mjs ./
COPY mcp/lib ./lib

# The image's built-in unprivileged user; /data must be writable by it for
# tokens.json and config.json (both written 0600).
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "server-http.mjs"]
