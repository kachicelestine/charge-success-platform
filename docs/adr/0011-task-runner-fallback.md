# 0011 · Task runner falls back to pnpm when Turborepo cannot run

- Status: Accepted · 2026-12-22

## Context

On the development laptop, Windows Smart App Control blocks the `turbo.exe` binary
("An Application Control policy has blocked this file"). Weakening that policy is not acceptable.

## Decision

`scripts/tasks.mjs` runs `turbo run <task>` when the binary works and otherwise falls back to
`pnpm -r --workspace-concurrency=3 --if-present run <task>`, which respects workspace dependency
order. `turbo.json` stays the source of truth for the task graph, and CI (Linux) uses Turborepo.

## Consequences

- Local runs lose Turborepo's cache on that machine; TS 7 and Vitest are fast enough that a full run takes seconds.
