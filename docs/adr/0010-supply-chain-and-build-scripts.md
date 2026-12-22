# 0010 · Supply chain: pnpm build scripts off, release-age gate, pinned images

- Status: Accepted · 2026-12-22

## Context

npm worm attacks in 2025–26 spread through install scripts and freshly published versions.

## Decision

- pnpm 12 refuses unreviewed build scripts. Every package with one is decided in
  `pnpm-workspace.yaml` `allowBuilds`; all are currently **false**: `@confluentinc/kafka-javascript`
  (its install script would download a binary unpinned; images place a sha256-pinned copy instead,
  ADR 0004), `cpu-features`, `protobufjs`, `ssh2` (optional Testcontainers transitive dependencies).
- `minimumReleaseAge: 1440`: no dependency version younger than 24 hours is installed.
- Exact versions (`saveExact`) through a single pnpm catalog.
- Container images are pinned by digest in Compose and Dockerfiles; base image Debian slim; non-root users.
- Native binaries that would come from an install script are fetched explicitly, pinned by sha256
  (`infra/docker/native-binaries.json`), and smoke-loaded during the image build.
- Images install production dependencies only, with `--filter-prod` so devDependency workspace links
  (scenarios, testing) never reach a runtime image. Application code is root-owned and read-only to the
  runtime user; only the WAL directory is writable.
- CI (`.github/workflows/ci.yml`): GitHub Actions pinned by commit SHA, least-privilege permissions per
  job, OSV-Scanner on the lockfile, gitleaks over the full history, and an SPDX SBOM (Syft) per image.
  Renovate (`renovate.json`) applies the same 24-hour release-age gate and keeps digests pinned.

## Consequences

- A dependency that truly needs a build script requires an explicit, reviewed `allowBuilds: true`.
