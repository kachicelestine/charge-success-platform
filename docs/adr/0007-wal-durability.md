# 0007 · What "acknowledged" means for mirrored frames (the gateway WAL)

- Status: Accepted · 2026-12-22

## Context

The SLO says "zero lost acknowledged frames", while the gateway must never block charging
(ADR 0001). Both need a precise meaning of "acknowledged".

## Decision

A mirrored record is **acknowledged** when the group commit containing it has been written to the
local WAL **and fsynced**. Nothing is promised about records before that point.

- `offer()` is synchronous, never blocks and never throws. It appends to an in-memory group;
  a group commits every 5 ms (or at 1 MiB) with one positioned `writev` and one `fdatasync`.
- Entry format: `u32 length · u32 CRC32 · u16 keyLength · key · value`. On boot, the torn tail of the
  last segment (bad length or CRC) is truncated: those records were never acknowledged.
- **Bounded.** Disk bytes plus queued bytes never exceed `WAL_MAX_BYTES` (1 GiB default). When
  full, `offer()` returns false, the connection's mirror consumes the sequence numbers anyway, and
  the first record it can write afterwards is a `MirrorGap {fromSeq, toSeq}`. A disk error stops
  the WAL from accepting (gaps again) rather than pretending durability.
- **Shipping.** Readers only see acknowledged entries. The shipper sends a batch to Kafka
  (idempotent, `acks=all`) and only then commits its position (written atomically: temp file +
  rename). Fully shipped segments are deleted. Unshipped data survives restarts on the WAL volume.

## Consequences

- Charging latency is independent of Kafka, Postgres and disk fsync latency.
- The loss window is bounded and visible: at most the last ≤ 5 ms group on a host crash, which was
  never acknowledged, and every refused record is accounted for by a `MirrorGap`.
- Known limit: records refused at the very end of a connection (the WAL stays full until the socket
  closes) have no later record to carry their gap; they are counted in
  `csp_gateway_mirror_unreported_gap_total`.
- Verified by `apps/gateway/test/wal.test.ts` (round trip, every truncation and bit flip,
  rotation, restart from checkpoint, torn tail, bound) and `mirror.test.ts` (gap accounting, 300 runs).
