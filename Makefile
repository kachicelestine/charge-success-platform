# Charge Success Platform — developer entry points. Works from Git Bash, WSL, macOS
# and Linux. Every recipe is a single portable command line (node, pnpm, docker), no shell tricks.
#   Docker only:  docker compose up -d --wait   (what `make up` runs, after its preflight)
#   Developing:   make bootstrap && make up && make verify

PROFILES ?=
SCENARIO ?= smoke
SEED     ?= 42
# Compose reads these for the seed service (infra/compose/compose.yaml).
export SCENARIO SEED
# The dashboard opens on the scenario's dates: smoke covers 2 days, baseline 14 (scenarios/src/catalog.ts).
ifeq ($(SCENARIO),baseline)
DEFAULT_TO ?= 2026-03-16
export DEFAULT_TO
endif
COMPOSE  := docker compose $(foreach p,$(PROFILES),--profile $(p))

.DEFAULT_GOAL := help
.PHONY: help bootstrap doctor install up down stop reset logs logs-once ps top demo demo-offline \
        accuracy real-charger real-charger-down test test-int mutation typecheck lint fix arch contracts verify

help: ## List targets
	@node scripts/make-help.mjs Makefile

bootstrap: ## Install every tool this project needs (pinned), then dependencies
ifeq ($(OS),Windows_NT)
	powershell -NoProfile -ExecutionPolicy Bypass -File scripts/bootstrap.ps1
else
	bash scripts/bootstrap.sh
endif

doctor: ## Check tool versions and Docker
	node scripts/doctor.mjs

install: ## Install workspace dependencies from the lockfile
	pnpm install --frozen-lockfile

up: ## Preflight (exclusive mode), then build and start the stack (+ PROFILES, e.g. obs); loads the demo fleet once
	node scripts/preflight.mjs
	$(COMPOSE) up --detach --build --wait

down: ## Stop and remove this project's containers (volumes kept)
	$(COMPOSE) down

stop: ## Stop containers without removing them
	$(COMPOSE) stop

reset: ## DESTRUCTIVE: remove containers AND volumes (Postgres, Kafka, WAL data)
	$(COMPOSE) down --volumes

logs: ## Follow logs
	$(COMPOSE) logs --follow --tail=100

logs-once: ## Print recent logs and exit (CI failure reports)
	$(COMPOSE) logs --no-color --tail=200

ps: ## Container status
	$(COMPOSE) ps

top: ## Live resource use per container (record ceilings in docs/capacity.md)
	$(COMPOSE) stats --no-stream

demo: ## Reload from empty: removes this stack's (simulated) data, then loads SCENARIO through the gateway and verifies it
	node scripts/preflight.mjs
	$(COMPOSE) run --rm --no-deps --build --env SEED_CHECK=1 seed
	$(COMPOSE) down --volumes
	$(COMPOSE) up --detach --build --wait

demo-offline: ## The same scenario through the real bounded contexts, in memory (no Docker)
	node scenarios/src/cli/offline.ts $(SCENARIO) $(SEED)

accuracy: SCENARIO = mixed-faults
accuracy: SEED =
accuracy: ## Grade the pipeline's attempts against the simulator's hidden labels (default: mixed-faults)
	node scenarios/src/cli/accuracy.ts $(SCENARIO) $(if $(SEED),--seed=$(SEED))

real-charger: ## Opt-in, pulls about 4.3 GiB of images once: EVerest → gateway → CitrineOS, five graded scenarios (ADR 0024; CI runs it)
	bash infra/real-charger/run.sh

real-charger-down: ## Remove the real-charger stack and its volumes (its own Compose project: the main stack is untouched)
	docker compose -p csp-real-charger -f infra/compose/compose.yaml -f infra/compose/real-charger.yaml down --volumes

test: ## Unit, property and contract tests (in-memory)
	pnpm test

test-int: ## Integration tests against real Postgres (Testcontainers)
	pnpm test:int

mutation: ## Mutation testing of the diagnostics and payment-assurance domains (Stryker; each fails below 80%; slow on two cores, CI runs it)
	pnpm --filter @csp/diagnostics mutation
	pnpm --filter @csp/payment-assurance mutation

typecheck: ## TypeScript 7 (native) per package
	pnpm typecheck

lint: ## Biome lint + format check
	pnpm lint

fix: ## Biome autofix
	pnpm fix

arch: ## Architecture fitness functions (dependency-cruiser, module READMEs, context map)
	pnpm arch

contracts: ## Event-contract backward-compatibility check against the baseline
	pnpm contracts:check

verify: ## The quality gate CI runs (lint, arch, contracts, typecheck, unit + property tests)
	pnpm run verify
