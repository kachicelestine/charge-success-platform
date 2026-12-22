# 0005 · TypeScript without a build step; package exports instead of project references

- Status: Accepted · 2026-12-22

## Context

The initial plan asked for TypeScript project references. Node 26 runs TypeScript directly (type
stripping), and TypeScript 7's native compiler typechecks a package in under a second. A build
step would add an artefact per package, source maps and a watch mode, and slow the laptop.

## Decision

- No emit. `tsconfig.base.json` sets `noEmit`, `erasableSyntaxOnly` (no enums, namespaces or
  constructor parameter properties), `verbatimModuleSyntax` and `allowImportingTsExtensions`;
  imports use explicit `.ts` extensions; Node runs `src/main.ts` directly.
- Every workspace package exports `./src/index.ts` (the internal-packages pattern). Package
  boundaries come from `exports` plus dependency-cruiser, replacing project references.
- `tsc -p .` per package (TS 7 native) is the type gate; Biome lints and formats.
- The web app is the exception: Next.js compiles its own code.

## Consequences

- Node refuses to strip types under `node_modules`, so images keep the pnpm workspace layout
  (workspace packages are symlinks to real paths), not `pnpm deploy` copies.
- Supersedes the planned project references; the intent (enforced boundaries,
  a task graph that mirrors dependencies) is kept.
