# 0004 · Node 26 LTS, after a native-module spike

- Status: Accepted · 2026-12-22

## Context

Node 26 became Active LTS in October 2026 (EOL April 2029). Two dependencies ship native code:
the Kafka client (librdkafka) and, from M3, the Temporal worker (Rust core bridge). Node 24 is the
fallback if either lacks Node 26 binaries.

## Spike (M0, 2026-12-22)

On `node:26-bookworm-slim` (Node 26.15.1, glibc), with install scripts blocked:

| Module | Version | Result |
|---|---|---|
| `@confluentinc/kafka-javascript` | 1.11.1 (librdkafka 2.16.0) | Node 26 (ABI 147) binaries for glibc x64 and arm64 are published on the GitHub release; the npm tarball carries **none** |
| `@temporalio/worker` core bridge | 1.28.0 | loads |

On the Windows host the Kafka client has no binding at all ("Could not locate the bindings file").

**Correction before merge (2026-12-22).** The first version of this spike said the Linux binary was
inside the npm tarball. It isn't: the package's install script (`node-pre-gyp install`) downloads it
from the GitHub release, and that script is blocked (ADR 0010). The first live run of the pipeline
container failed at startup with "Could not locate the bindings file". The spike had loaded the module
in a tree where the script had run. The fix is below. The lesson, now in the image build: a native
module is proven by loading it in the image that ships, not elsewhere.

## Decision

Node 26.15.1 everywhere (`.node-version`, `engines`, images). Kafka-using processes run in Linux
containers.

The Kafka client's binary is placed by [`infra/docker/fetch-native.mjs`](../../infra/docker/fetch-native.mjs)
from [`native-binaries.json`](../../infra/docker/native-binaries.json): the exact release asset per
architecture, verified against a pinned sha256 and then loaded once during the image build. A Node
upgrade changes the ABI and fails that step until the manifest is re-pinned. This keeps install scripts
off and makes the binary content-addressed, like the base image. `packages/platform` loads the Kafka client with a dynamic import, so tests and tools that
merely import the platform package never load the native module.

## Consequences

- Images use Debian slim (glibc), not Alpine, for native modules.
- Unit and integration tests run on Windows, macOS and Linux; Kafka paths are exercised in Compose and CI.
