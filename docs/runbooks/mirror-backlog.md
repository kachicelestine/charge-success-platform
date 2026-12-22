# Mirror alerts: MirrorBacklogGrowing, MirrorRefusingRecords, MirrorUnreportedGap

The gateway writes every frame to a local WAL after relaying it, then ships it to Kafka (ADR 0007).

| Alert | Meaning | At risk |
|---|---|---|
| MirrorBacklogGrowing | Over 100 MiB acknowledged but unshipped, and growing | Nothing yet; the WAL is absorbing a Kafka problem |
| MirrorRefusingRecords | The WAL is full (`WAL_MAX_BYTES`, 1 GiB by default) or failed, and is refusing records | **Evidence.** Charging continues. Lost records are reported downstream as `MirrorGap`, so metrics show the hole rather than silently undercounting |
| MirrorUnreportedGap | Records were lost **without** a `MirrorGap` | **A bug.** The loss is invisible downstream |

## Diagnose
1. Can the gateway reach Kafka? `docker compose -p csp logs --tail=200 gateway | grep -i kafka`,
   and `csp_gateway_mirror_ship_failures_total`.
2. Is Kafka healthy? `docker compose -p csp ps kafka` and its logs. Check disk space on the broker
   volume.
3. Is the shipper moving? `csp_gateway_mirror_shipped_total` should rise while
   `csp_gateway_wal_backlog_bytes` falls.

## Mitigate
- Fix Kafka first. The shipper drains the backlog without help once Kafka accepts writes again.
- If the backlog is about to fill the WAL and Kafka can't be fixed in time, raise `WAL_MAX_BYTES`
  on a volume with space. **Never delete WAL segments by hand**: they are acknowledged records.
- MirrorUnreportedGap: capture the gateway logs and metrics and open a P1 bug. The invariant
  "every loss is reported" is broken.

## Follow up
- After recovery, downstream gaps appear as `MirrorGapDetected` notes in ingestion. Any FTCSR or
  uptime figure covering that window should carry a data-quality caveat.
