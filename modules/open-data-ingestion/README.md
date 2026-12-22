# open-data-ingestion

Bounded context · **anti-corruption layer** · owner: platform team (CODEOWNERS)

## Purpose

Reads real, public charge-point status data and turns it into facts the rest of the platform can
trust. UK operators must publish each EVSE's status as open data (The Public Charge Point
Regulations 2023, regulation 10; OCPI 2.2.1 Locations per the GOV.UK guidance). This context polls
those feeds, keeps every response body it reads as evidence, and records what changed. It makes no business
decisions: it translates, compares with what the feed said before, and flags data-quality problems.
No OCPI type leaves this context. Decisions and the gate result: [ADR 0014](../../docs/adr/0014-open-data-collection.md).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Feed | One operator's open-data endpoint, under a neutral ID (`uk-1`…). Reports never name or rank operators |
| Poll | One read of every page of a feed. **Complete**, **Partial** (stopped early, e.g. a 403 on page 71) or **Failed** |
| Published status | The status a feed gives an EVSE. OCPI 2.2.1 values are read exactly; anything else is kept as **unrecognised** with its raw text, never guessed |
| Status observation | `EvseStatusObserved`: the published status changed (or was seen for the first time), with the feed's own timestamp |
| Data-quality issue | A way the feed breaks its own rules: a non-OCPI status or envelope, a missing, unreadable or future timestamp, a status that changed without a new timestamp, a duplicate EVSE, an unreadable record |
| Freshness | How old the feed's own EVSE timestamps were when it was read (median, and the count older than a day) |

## Events

Domain facts of the `FeedSnapshot` aggregate, numbered gap-free per feed (`seq`) and stored in the
poll log: `EvseStatusObserved`, `EvseDescribed`, `EvseVanished`, `DataQualityIssueFound`,
`FeedPolled`.

- **Consumes** OCPI 2.2.1 Locations over HTTPS (an external Published Language), through
  `createHttpFeedSource`.
- **Publishes** nothing yet. The integration event `status-observations.v1`, replayed from the poll
  log into Kafka for `charger-health`, arrives in the next slice-1 pull request with its contract
  and compatibility baseline. Until then the log is the only output, so no collected data waits on it.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `FeedSource` | outbound | `createHttpFeedSource` (OCPI over HTTP: pagination, ETag, caps, Retry-After) |
| `RawArchive` | outbound | `createFileRawArchive` (gzip, content-addressed by SHA-256), `InMemoryRawArchive` |
| `FeedLog` | outbound | `createFileFeedLog` (NDJSON per feed per UTC day, fsync per poll), `InMemoryFeedLog` |
| `Clock`, `Rng` | outbound | shared-kernel ports; the collector passes the system clock and `Math.random` |
| `createFeedPoller` | inbound | the collector's scheduler (`apps/open-data-collector`) |

## Invariants (FeedSnapshot)

1. Facts are numbered once, gap-free, per feed. `evolve` ignores a fact at or below the high-water
   mark, so replaying the log never applies a fact twice, and replay rebuilds exactly the live state.
2. A status fact is recorded only when the published status changes, never on a repeat.
3. An EVSE vanishes only after a complete poll: a partial or failed poll proves nothing about what it didn't see.
4. A lasting issue is reported once: a missing timestamp once per EVSE, even if the EVSE vanishes
   and comes back; a non-standard status value, envelope or malformed record once per feed.
5. Order of a poll: fetch → archive raw bodies → decide → append to the log → move state. If
   archiving or appending fails, state does not move and nothing is half-recorded.
6. The schedule is state too: polls in a row that didn't complete, and the last Retry-After, are
   rebuilt from the log, so a restart neither forgets a backoff nor polls before the server asked.

## Storage

Local files under `DATA_DIR` (a Docker volume), not Postgres: the collector must keep working while
the core stack is down.

- `raw/<feed>/<aa>/<sha256>.json.gz`: every response body read in full, error pages included. An
  unchanged page is stored once. A body over the page or poll cap is abandoned unread and isn't
  here; the poll's `TooLarge` failure is.
- `log/<feed>/<YYYY-MM-DD>.ndjson`: one line per poll (format `v: 1`) with its pages (URL, HTTP
  status, bytes, SHA-256) and its facts. Start-up cuts off a half-written last line; any other
  unreadable line, or a gap or repeat in the fact numbers, stops the collector rather than being
  skipped. A record never goes into a day file older than the newest one, so the files read in name
  order are the log in append order even if the clock was set back.
- Durability: a write is acknowledged only after the file and each new directory entry are fsynced
  (Linux and macOS; Windows doesn't need the directory sync). An append that fails part-way is cut
  back before the error is reported; if that fails too, the writer refuses further appends
  (`FeedLogWriterStopped`), the collector exits, and start-up repairs the file.

Opening hours are read from `opening_times` (24/7 or weekly periods); exceptional openings and
closings are not modelled yet.

## Tests

`test/domain`: decider examples and properties (replay equals live state, gap-free numbering, a
repeated poll adds nothing, no vanish on partial or failed polls; 200 runs each), status table,
poll schedule (the cap holds after jitter) · `test/application`: the poller with in-memory fakes
(archive or log failure leaves state unchanged, restart rebuilds state and keeps the backoff and
Retry-After, a gap inside a record is refused, backoff) · `test/adapters`: OCPI translation table,
the HTTP source against a local server (pagination, 304, 429 on the first page and mid-feed, 403
mid-feed, caps including cached pages, a bounded ETag cache, timeouts, other-origin and invalid next
links), one archive contract run against both the in-memory fakes and the file adapters (torn-line
recovery, append order when the clock goes back), and injected disk faults (a failed append is cut
back; a failed rollback stops the writer until a restart repairs the file).
