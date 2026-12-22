# Pipeline alerts: PipelineFreshnessSlow, PipelineBatchesFailing

**Meaning.**
- *Freshness:* a consumer group is processing records more than 5 s after they were produced, at
  p95, for 10 minutes.
- *Batches failing:* a group keeps throwing on a batch. Batches are redelivered, so the group isn't
  advancing.

**Impact.** Dashboards and APIs show stale numbers. No data is lost: Kafka retains the records, and
processing is idempotent (ADR 0006), so catching up is safe.

## Diagnose
1. Which group? The alert's `group` label: ingestion, charging or health.
2. Errors: `docker compose -p csp logs --tail=300 pipeline | grep -i error`. Typical causes:
   - Postgres down or slow (`statement timeout`);
   - a `ConcurrencyConflict` storm, which suggests two consumers own one partition;
   - a poison message. Contract-invalid messages are counted and skipped, so a poison message that
     throws is a bug.
3. Is Postgres healthy? `docker compose -p csp ps postgres`. Look for slow queries in
   `pg_stat_activity`.
4. Batch time: `csp_pipeline_batch_ms` per group. Is each batch just slow, or failing?

## Mitigate
- Postgres down: restore it. The pipeline waits for the database at start (`waitForDatabase`) and
  resumes from committed offsets.
- Slow but healthy: scale pipeline instances, up to the partition count. Each aggregate is keyed by
  charger, so ordering is kept.
- A poison message that throws: fix forward. Never skip offsets by hand; that would silently drop
  facts.

## Follow up
- Re-run `make demo`-style verification (completeness and equivalence) on an affected window if
  there is any doubt about correctness.
