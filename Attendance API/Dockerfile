# syntax=docker/dockerfile:1
ARG NODE_VERSION=24.18.0

# All dependencies; openssl lets Prisma pick the right schema-engine binary for migrations.
FROM node:${NODE_VERSION}-trixie-slim AS deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma/migrations ./prisma/migrations
COPY src ./src
COPY scripts ./scripts
RUN DATABASE_URL=file:/tmp/schema-only.db node_modules/.bin/prisma generate \
 && node_modules/.bin/tsc

# One-shot job image: applies migrations (default) and runs provisioning.
FROM build AS migrate
ENV NODE_ENV=production CHECKPOINT_DISABLE=1
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# @prisma/client lists prisma/typescript as optional peers, so a plain prune keeps them;
# dropping devDependencies (in this stage only) lets npm treat them as extraneous.
FROM deps AS prod-deps
RUN npm pkg delete devDependencies \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:${NODE_VERSION}-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/generated ./generated
COPY --from=build /app/dist/src ./dist/src
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 1010
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/src/server.js"]
