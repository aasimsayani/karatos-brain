# Brain A instance image. One running container serves one client.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/store-postgres/package.json packages/store-postgres/
COPY packages/retail/package.json packages/retail/
COPY packages/manufacturing/package.json packages/manufacturing/
COPY packages/server/package.json packages/server/
COPY packages/testkit/package.json packages/testkit/
COPY packages/connectors/package.json packages/connectors/
# --ignore-scripts also skips ssh2's optional native crypto addon (SFTP export pickup): it runs on Node's own crypto.
RUN npm ci --ignore-scripts
COPY packages packages
RUN npm run build -w @karatos/core -w @karatos/store-postgres \
 && npm run build -w @karatos/retail -w @karatos/connectors \
 && npm run build -w @karatos/manufacturing \
 && npm run build -w @karatos/server \
 && npm prune --omit=dev --omit=optional

FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/store-postgres/package.json packages/store-postgres/
COPY --from=build /app/packages/store-postgres/dist packages/store-postgres/dist
COPY --from=build /app/packages/retail/package.json packages/retail/
COPY --from=build /app/packages/retail/dist packages/retail/dist
COPY --from=build /app/packages/manufacturing/package.json packages/manufacturing/
COPY --from=build /app/packages/manufacturing/dist packages/manufacturing/dist
COPY --from=build /app/packages/connectors/package.json packages/connectors/
COPY --from=build /app/packages/connectors/dist packages/connectors/dist
COPY --from=build /app/packages/server/package.json packages/server/
COPY --from=build /app/packages/server/dist packages/server/dist
COPY supabase/migrations supabase/migrations
# The secrets manifest, which the self-hosted installer writes instance.env from (packages/server/dist/self-host-env.js).
COPY secrets/manifest.json secrets/manifest.json
# The docs, for documentation search (GET /v1/docs/search). Plans and research under docs/ are left out when indexing.
COPY docs docs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${PORT:-8080}/healthz || exit 1
CMD ["node", "packages/server/dist/main.js"]
