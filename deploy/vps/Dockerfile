FROM node:22-alpine AS builder
WORKDIR /app

COPY config.json ./
COPY static ./static
COPY community-plugins ./community-plugins
COPY cloudflare/package.json cloudflare/package-lock.json ./cloudflare/
RUN cd cloudflare && npm ci --no-audit --no-fund

COPY cloudflare ./cloudflare
RUN cd cloudflare && npm run build:assets

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8788
ENV DATA_DIR=/data
ENV ASSETS_DIR=/app/cloudflare/.assets
ENV MIGRATIONS_DIR=/app/cloudflare/migrations

RUN addgroup -S bookbridge && adduser -S bookbridge -G bookbridge \
  && mkdir -p /data/blobs && chown -R bookbridge:bookbridge /data

COPY --from=builder /app/cloudflare/.assets ./cloudflare/.assets
COPY --from=builder /app/cloudflare/migrations ./cloudflare/migrations
COPY deploy/vps/server.mjs ./deploy/vps/server.mjs

USER bookbridge
EXPOSE 8788
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8788/api/health || exit 1

CMD ["node", "deploy/vps/server.mjs"]
