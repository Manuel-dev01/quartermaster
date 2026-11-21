# syntax=docker/dockerfile:1.7
# Quartermaster images. Build context = repo root (see /.dockerignore: no keys, .env, vaults, SQLite or caches).
#
#   docker build -f deploy/Dockerfile --target services       -t quartermaster/services .   # one service per container
#   docker build -f deploy/Dockerfile --target services-cast  -t quartermaster/services-cast .  # + Foundry `cast` (gateway)
#   docker build -f deploy/Dockerfile --target console        -t quartermaster/console .
#   docker build -f deploy/Dockerfile                          -t quartermaster/all .        # default (last) target: Fly / Railway
#
# Services run TypeScript directly (tsx in-process, or Node's type stripping), so there is no compile step; the
# image carries the workspace sources and the pnpm-installed node_modules of packages/* and services/*.
# Secrets never enter an image: keystores, password files and tokens are mounted (compose) or materialized from
# platform secrets at boot (deploy/supervisor.mjs, QM_FILE_*_B64). The vault lives on the data volume.

ARG NODE_IMAGE=node:22.23.4-bookworm-slim
ARG FOUNDRY_IMAGE=ghcr.io/foundry-rs/foundry:v1.7.1
ARG PNPM_VERSION=11.1.2

# ---- toolchain --------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
ENV CI=1 NEXT_TELEMETRY_DISABLED=1 \
    npm_config_fetch_retries=6 npm_config_fetch_retry_mintimeout=10000 npm_config_fetch_retry_maxtimeout=120000
RUN npm install -g "pnpm@${PNPM_VERSION}" --no-audit --no-fund --loglevel=error
WORKDIR /app

# ---- backend workspace: packages/* + services/* (no console, spikes or examples) -------------------------------
# Filtered install straight from a persistent store cache: each target downloads only its own dependencies (a
# whole-workspace `pnpm fetch` would also pull Next.js and its ~100 MB swc binary for every service build), and a
# re-run after a source edit reuses the store, so it's offline in practice.
# Cache ids carry the Railway service prefix (s/<service-id>-…), which Railway requires; any BuildKit accepts it.
FROM base AS build-services
COPY . .
RUN --mount=type=cache,id=s/5ec7f314-63cd-4cfb-9357-8e5be2811f77-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline --network-concurrency 4 --store-dir /pnpm/store \
      --package-import-method copy --filter "./packages/**" --filter "./services/**" \
 && chmod +x deploy/bin/*.sh

# ---- runtime: one service per container (compose) --------------------------------------------------------------
FROM ${NODE_IMAGE} AS services
ENV NODE_ENV=production QM_DATA_DIR=/data QM_SECRETS_DIR=/run/qm-secrets NODE_NO_WARNINGS=1
WORKDIR /app
COPY --from=build-services --chown=node:node /app /app
RUN mkdir -p /data /run/qm-secrets \
 && chown node:node /data /run/qm-secrets \
 && chmod 0700 /run/qm-secrets
USER node
ENTRYPOINT ["sh", "/app/deploy/bin/qm-run.sh"]
CMD ["facilitator"]

# ---- Foundry's cast (the agent runtime's castSigner and fork tooling shell out to it) --------------------------
FROM ${FOUNDRY_IMAGE} AS foundry

FROM services AS services-cast
COPY --from=foundry /usr/local/bin/cast /usr/local/bin/cast

# ---- console (Next.js 16). Vercel is the real host; this target is for `docker compose up` ---------------------
FROM base AS build-console
COPY . .
RUN --mount=type=cache,id=s/5ec7f314-63cd-4cfb-9357-8e5be2811f77-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline --network-concurrency 4 --store-dir /pnpm/store --package-import-method copy \
      --filter "@quartermaster/console..."
# NEXT_PUBLIC_* values are inlined at build time. Names other than these are passed by the console itself.
ARG NEXT_PUBLIC_GATEWAY_URL=http://localhost:18080
ARG NEXT_PUBLIC_NETWORKS=aevum
ARG NEXT_PUBLIC_REPO_URL=
ARG NEXT_PUBLIC_WC_PROJECT_ID=
ENV NEXT_PUBLIC_GATEWAY_URL=${NEXT_PUBLIC_GATEWAY_URL} NEXT_PUBLIC_NETWORKS=${NEXT_PUBLIC_NETWORKS} \
    NEXT_PUBLIC_REPO_URL=${NEXT_PUBLIC_REPO_URL} NEXT_PUBLIC_WC_PROJECT_ID=${NEXT_PUBLIC_WC_PROJECT_ID}
RUN pnpm --filter @quartermaster/console build

FROM ${NODE_IMAGE} AS console
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build-console --chown=node:node /app /app
USER node
WORKDIR /app/apps/console
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start"]

# ---- all-in-one (default target): supervisor + edge on one machine (Fly / Railway) -----------------------------
# Starts as root only to chown the platform's root-owned volume and the materialized secrets, then drops to `node`.
FROM services-cast AS all
USER root
ENV PORT=8080
EXPOSE 8080
CMD ["all"]
