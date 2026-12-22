# One image recipe for every Node deployable (gateway, pipeline, api, stub-csms, open-data-collector):
# `--build-arg APP=<name>`.
# APP=scenarios builds the demo seeder; compose runs its CLI instead of ENTRY.
# No build step: Node 26 runs the TypeScript sources directly (ADR 0005). Workspace packages stay
# symlinked outside node_modules, which Node's type stripping requires.
ARG NODE_IMAGE=node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
# Corepack is not bundled with Node 25+; pin pnpm explicitly, install scripts off.
RUN npm install --global --ignore-scripts pnpm@12.25.1 && npm cache clean --force
WORKDIR /repo

# The pinned native addons, downloaded and verified once for every image: this stage depends only on
# the two files it copies, so BuildKit runs it once per build and keeps it until the pins change. A
# rebuild after a source edit never needs GitHub, and the images never race each other for it.
FROM base AS native
COPY infra/docker/fetch-native.mjs infra/docker/native-binaries.json infra/docker/
RUN node infra/docker/fetch-native.mjs --download /native

FROM base AS install
ARG APP
COPY . .
# Production dependencies of this app and its workspace packages only: --filter-prod does not follow
# devDependency workspace links such as @csp/scenarios. (No `pnpm fetch` layer: it fills the virtual
# store with every package in the lockfile, and the BuildKit store cache already avoids re-downloads.)
# Install scripts stay off (pnpm allowBuilds, ADR 0010); native addons are placed from sha256-pinned
# release assets instead.
# The release-age gate is off for this frozen install only. It guards the moment a version enters the
# lockfile (dev machines, Renovate), and CI re-checks the committed lockfile with it on. Here it would
# only make pnpm fetch registry metadata for every locked package, to re-approve versions whose
# tarballs are already pinned by integrity hash.
RUN --mount=type=cache,id=csp-pnpm-store,target=/pnpm/store \
    --mount=type=bind,from=native,source=/native,target=/native \
    pnpm install --prefer-offline --frozen-lockfile --prod --filter-prod "@csp/${APP}..." \
      --config.minimum-release-age=0 \
 && NATIVE_DIR=/native node infra/docker/fetch-native.mjs

FROM ${NODE_IMAGE} AS runtime
ARG APP
ENV NODE_ENV=production ENTRY=apps/${APP}/src/main.ts
WORKDIR /repo
RUN mkdir -p /var/lib/csp/wal /var/lib/csp/open-data && chown -R node:node /var/lib/csp
# Code stays root-owned and read-only to the app user; only /var/lib/csp (the WAL, the open-data
# archive) is writable.
COPY --from=install /repo /repo
USER node
STOPSIGNAL SIGTERM
CMD ["sh", "-c", "exec node \"$ENTRY\""]
