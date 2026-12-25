# Developer setup

Running the stack needs only Docker: `docker compose up -d --wait` from the repo root builds it,
starts it and loads a verified demo fleet. Developing needs the tools below, from a fresh machine:
`make bootstrap && make up`. This page lists every tool that installs, why each one is pinned, and
the problems we hit on Windows and how we got past them. `make doctor` checks it all; it reads only
and changes nothing.

## Tools

| Tool | Version | Installed by | Why this version |
|---|---|---|---|
| Node.js | **26.15.1** (`.node-version`) | fnm | Node 26 LTS. It strips TypeScript types natively, so there is no build step (ADR 0005). The Kafka client has a Node 26 (ABI 147) binary (ADR 0004). |
| fnm | 1.39.0 | winget `Schniz.fnm` · GitHub release (Linux) · Homebrew (macOS) | Per-user Node versions, no admin rights. |
| pnpm | **12.25.1** (`packageManager`) | `npm i -g --ignore-scripts pnpm@12.25.1` | Corepack is no longer bundled from Node 25, so pnpm is pinned through npm with install scripts off. |
| GNU Make | 4.4.1 | winget `ezwinports.make` | The developer entry points. Optional: every target is a single `node`, `pnpm` or `docker` command you can run yourself. |
| Docker Engine + Compose | ≥ 29.0 · ≥ 2.30 | Docker Desktop (Windows, macOS) or Docker Engine | The local stack. Installing Docker Desktop needs admin rights, so bootstrap never installs it silently. |
| Git | ≥ 2.40 | — | — |
| gh | any | — | Optional: pull requests and CI from the terminal. |

Python isn't needed: none of this project's tools are written in Python.

The workspace pins the rest itself: TypeScript 7 (native compiler), Biome, Vitest, fast-check,
Stryker, dependency-cruiser and Turborepo all come from the `pnpm-workspace.yaml` catalog.
`pnpm install --frozen-lockfile` gives every machine the same versions.

### Container images

| Image | Pin | Use |
|---|---|---|
| `apache/kafka-native:4.4.0` | sha256 digest in `compose.yaml` | Event backbone (KRaft, GraalVM native image: about 200 MiB idle) |
| `timescale/timescaledb:2.32.3-pg18` | sha256 digest | PostgreSQL 18 + TimescaleDB |
| `node:26-bookworm-slim` | digest in `infra/docker/node-app.Dockerfile` | Base for the five app images (glibc, needed for the Kafka client's native addon) |
| `grafana/otel-lgtm:0.43.0` | tag only, `obs` profile | Local traces, metrics and logs. Development use only, per Grafana. |

The real-charger run (ADR 0024) adds five more, all pinned by digest in
`infra/compose/real-charger.yaml` and pulled only by `make real-charger`. Sizes are compressed, for
linux/amd64, read from the registries on 2026-12-25:

| Image | Size | Use |
|---|---|---|
| `ghcr.io/everest/everest-demo/manager:2025.6.1-dt-esdp` | 3,963 MiB | EVerest, the charger software, as software-in-the-loop |
| `ghcr.io/everest/everest-demo/mqtt-server:2025.6.1-dt-esdp` | 4 MiB | EVerest's MQTT broker, which the driver also uses to inject faults |
| `ghcr.io/citrineos/citrineos-server:v2.1.0` | 103 MiB | CitrineOS, the CSMS behind the gateway |
| `rabbitmq:3-management` | 109 MiB | CitrineOS's message broker |
| `postgis/postgis:16-3.5` | 207 MiB | CitrineOS's database |

### The Kafka client's native binary

`@confluentinc/kafka-javascript` wraps librdkafka through a native addon. Its npm tarball doesn't
include the binary, and pnpm runs no install scripts here (ADR 0010). So the image build runs
`infra/docker/fetch-native.mjs`, which:

1. downloads the Node 26 (ABI 147) glibc build for the image's architecture from the package's
   GitHub release, as pinned in `infra/docker/native-binaries.json`, once for every image, in a build
   stage of its own that stays cached until the pins change;
2. checks it against the pinned sha256 and refuses anything else;
3. extracts it into the package and loads it once, so a broken binary fails the build, not the
   first Kafka call.

Updating the client means re-pinning that file. Renovate's PR note says so.

On a Windows host the client isn't needed outside containers. Unit tests never load it (it is
imported lazily), and integration tests use Postgres only.

## Windows notes (what we hit and how we got past it)

| Symptom | Cause | Fix |
|---|---|---|
| `make: command not found` after bootstrap | winget installs Make without always linking it onto PATH | `bootstrap.ps1` adds Make's directory to your user PATH. Open a new terminal. |
| `turbo.exe` blocked: "An Application Control policy has blocked this file" | Windows Smart App Control | `scripts/tasks.mjs` falls back to `pnpm -r` (ADR 0011). Never turn off Smart App Control to work around it. Turborepo has since been allowed on the development laptop, and both paths stay supported. |
| Preflight reports "0 CPUs" | cmd.exe split an unquoted `docker info --format` template | Fixed in `scripts/lib/run.mjs`: it spawns directly, and on Windows falls back to a single quoted command line |
| `pnpm ci` runs a clean install instead of the quality gate | pnpm 12 has a built-in `ci` command (clean install), and it shadows a script with that name | The gate is `pnpm run verify` (`make verify`) |
| Compose `bake` fails from the repo root | Compose resolves build contexts from the compose file | The root `compose.yaml` *includes* `infra/compose/compose.yaml`, so contexts still resolve from there. Run `docker compose` from the repo root. |
| `node` is v24 though fnm installed v26 (`make doctor` fails) | Windows searches the machine PATH before the user PATH, so a system-wide Node install wins over fnm's | Load fnm in your shell. PowerShell: add `fnm env --use-on-cd --version-file-strategy=recursive --shell powershell \| Out-String \| Invoke-Expression` and `fnm use --silent-if-unchanged *> $null` to `$PROFILE`. Git Bash: add `eval "$(fnm env --use-on-cd --version-file-strategy=recursive --shell bash)"` to `~/.bashrc`, from Git Bash itself (PowerShell 5.1's `>>` writes UTF-16, which bash can't read). Then open a new terminal. Running the stack doesn't need this. |
| Image builds take 12+ minutes on a slow link | pnpm's release-age gate fetched metadata for every package in the lockfile | The image install is frozen to the lockfile, so the gate is off for that step only (`--config.minimum-release-age=0`). CI re-checks the lockfile against the gate. |
| `up --wait` fails and the `seed` log says a load "did not finish" or the stack holds data "this service did not load and verify" | A load was stopped or failed, or the data came from outside the seed service. The seed refuses to load over it, because every frame would be stored twice and verification would fail | Reload from empty: `make demo`, or `docker compose down --volumes` and then `docker compose up -d --wait`. All of it is simulated data |
| First image build fails with `fetch-native: … fetch failed` | GitHub's release-download host was unreachable; the Kafka client's native binary comes from there, pinned by sha256 | Run the same command again. Once one build has it, the verified binary stays in the build cache, so rebuilds don't need GitHub |

Keep the repo on a local disk. A clone inside the WSL2 filesystem is faster for Docker bind mounts,
but the stack doesn't need any: images bake their code in.

## Machine and WSL2

The stack is sized for a 4-thread, 32 GB laptop that runs one portfolio project at a time
(docs/capacity.md). `%UserProfile%\.wslconfig`:

```ini
[wsl2]
memory=24GB
processors=4
swap=8GB
```

`make up` and `make demo` run `scripts/preflight.mjs` first. It checks Docker (`doctor.mjs --stack`:
the stack needs nothing else on the host), stops any sibling portfolio stack (`osw`, `bhc`, `bph`;
containers and volumes are kept), warns about other heavy containers, and prints the resource tier
it detected. Measured resource use is in [capacity.md](capacity.md).

## Day to day

| Command | What it does |
|---|---|
| `make up` / `make down` | Preflight, then start the stack and wait until the demo fleet is loaded and verified (first start only; data is kept) / stop and remove containers (volumes kept) |
| `make up PROFILES=obs` | Add Grafana LGTM at http://localhost:10300 |
| `make demo SCENARIO=baseline SEED=42` | Reload from empty: checks the scenario name, removes this stack's data (all simulated), then plays the scenario through the live gateway and verifies completeness and equivalence. `SCENARIO=none` starts empty. With Docker alone: `docker compose down --volumes`, then `SCENARIO=baseline docker compose up -d --wait` |
| `make demo-offline SCENARIO=baseline` | The same scenario through the real bounded contexts, in memory (no Docker) |
| `make verify` | Lint, architecture rules, contract compatibility, typecheck, unit and property tests (what CI runs first) |
| `make test-int` | Integration tests against real Postgres (Testcontainers) |
| `make mutation` | Mutation testing of the diagnostics and payment-assurance domains (Stryker); each fails below a score of 80%. Slow on two cores, so CI runs it on every PR, one job per domain; the reports are in `modules/<module>/reports/mutation/` |
| `make real-charger` | Opt-in. Charger software and a CSMS written by others around our gateway and pipeline: EVerest → gateway → CitrineOS, five scenarios graded against fixed answers, every frame printed (ADR 0024). Pulls about 4.3 GiB of images the first time. The scenarios play in real time, about 10 minutes, and CI's runner takes 14 minutes in all; CI runs it on every PR. It runs as its own Compose project (`csp-real-charger`) with no host ports, so it can't touch the main stack, but on two cores stop the main stack first (`make stop`). Remove it with `make real-charger-down` |
| `make top` | `docker stats` for this project's containers |
| `docker volume create csp-open-data && docker compose --profile open-data up -d open-data-collector` | Start collecting real UK and EU open data (ADR 0014, ADR 0017). While the core stack runs, it also publishes the facts to Kafka as `status-observations.v1`, catching up from its log whenever Kafka returns (ADR 0016). Metrics at http://localhost:10040/metrics; logs with `docker compose logs -f open-data-collector`. Stop: `docker compose stop open-data-collector`. The data lives in the external volume `csp-open-data`, which no compose or make command removes |
| `make reset` | **Destructive:** removes containers **and** volumes (Postgres, Kafka, the gateway WAL). Not `csp-open-data`: the collector notices the new topic and publishes its whole log to it again |

Ports, all in this project's block (10000–10999). Every port is published on `127.0.0.1` only, so
nothing in the stack is reachable from other machines on your network: Kafka and Postgres run
without authentication and with a development-only password. TLS alone isn't enough to connect a
real charger from another device. The gateway doesn't authenticate chargers itself: it forwards
their credentials to the upstream CSMS, and the stack's stub CSMS accepts every charger. Before
publishing the gateway port, point the gateway at a CSMS that authenticates chargers, reach that
CSMS over `wss://`, and put TLS in front of the gateway (see the [threat model](threat-model.md)).

| Port | Service |
|---|---|
| 10000 | Gateway: OCPP-J WebSocket (`ws://localhost:10000/ocpp/<chargerId>`) |
| 10001 · 10002 | Gateway · pipeline Prometheus metrics and health (`/metrics`, `/healthz`, `/readyz`) |
| 10010 | Query API (OpenAPI 3.1 at `/docs`) |
| 10020 | Stub CSMS (accept-all test double behind the gateway) |
| 10030 | Dashboard |
| 10040 | Open-data collector metrics and health (`open-data` profile) |
| 10092 · 10432 | Kafka · Postgres, for local tools (credentials in `compose.yaml` are development-only) |
| 10300 · 10317 · 10318 | Grafana · OTLP gRPC · OTLP HTTP (`obs` profile) |
