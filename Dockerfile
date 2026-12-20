# Tripics: Node API + built React client. Multi-arch (builds natively for arm64 on Oracle Ampere).
FROM node:22-bookworm-slim AS client
WORKDIR /app/client
COPY client/package.json client/package-lock.json* ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    TZ=Asia/Kolkata \
    DATA_DIR=/data \
    PORT=3000
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY scripts ./scripts
COPY --from=client /app/client/dist ./client/dist
RUN mkdir -p /data /app/models && chown -R node:node /data /app/models
USER node
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 CMD curl -fsS http://localhost:3000/healthz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]
