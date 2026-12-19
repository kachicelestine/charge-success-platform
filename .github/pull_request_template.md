## What and why

<!-- One paragraph. Link the issue, ADR or spec this implements. -->

## Risk

- [ ] Touches the charging path (`apps/gateway`): fail-open and WAL behaviour re-checked
- [ ] Changes a published contract (`packages/event-contracts`): `pnpm contracts:check` passes, or a new version is added
- [ ] Changes a metric rule: new policy version, spec revised in `docs/specs/`
- [ ] Changes a context boundary or a significant choice: ADR added

Blast radius if wrong:

## Test evidence

<!-- Which tests prove it (unit, property, contract, integration, e2e)? Paste the relevant output or numbers. -->

## Rollback

<!-- How to undo it safely: revert, flag, or data repair. "Revert" is fine when nothing persistent changed. -->
