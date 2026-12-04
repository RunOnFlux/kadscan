# syntax=docker/dockerfile:1

# ---- build stage ----
FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app

# Build-time settings. nuxt.config.ts reads these while building, so they are
# baked into the output. No values are set here; pass them with --build-arg.
ARG KADINDEXER_MAINNET_API_URL
ARG KADINDEXER_MAINNET_API_KEY
ARG KADINDEXER_TESTNET_API_URL
ARG KADINDEXER_TESTNET_API_KEY
# CG_* stay in the server bundle only; they are not sent to the browser. A key passed here is
# compiled into the image: prefer setting NUXT_CG_KEY (and NUXT_CG_*) on the running container.
ARG CG_KEY
ARG CG_IS_DEMO_API_KEY
ARG CG_URL

COPY package.json package-lock.json ./
# Lifecycle scripts are skipped here: `nuxt prepare` (postinstall) needs the
# sources, and `npm run build` runs it anyway.
RUN npm ci --ignore-scripts

COPY . .

# ARGs are visible to this command as environment variables. An ARG that is
# not passed stays unset, so the defaults in nuxt.config.ts apply.
RUN npm run build

# ---- runtime stage ----
FROM node:22.23.4-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# .output is self-contained (Nitro bundles its dependencies).
COPY --from=build --chown=node:node /app/.output ./.output

# Feature settings (HOSTED_BY_FLUX, EXPLORER_CONTENT_URL, EXPLORER_CONTENT_CACHE,
# ZELCORE_RATES_URL) are read at runtime: pass them with `docker run -e`.
# Writable home for EXPLORER_CONTENT_CACHE; a new named volume mounted at /data copies this ownership.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
