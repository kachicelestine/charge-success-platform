# open-data-ingestion

Bounded context · **anti-corruption layer** · owner: platform team (CODEOWNERS)

## Purpose

Reads real, public charge-point status data and turns it into facts the rest of the platform can
trust. UK operators must publish each EVSE's status as open data (The Public Charge Point
Regulations 2023, regulation 10; OCPI 2.2.1 Locations per the GOV.UK guidance). In the EU, AFIR
(Regulation (EU) 2023/1804, Article 20) makes member states publish operators' static and dynamic
data through national access points, in DATEX II since 14 April 2026. This context polls those
sources, keeps every response body it reads as evidence, and records what changed. It makes no
business decisions: it translates, compares with what the feed said before, and flags data-quality
problems. No OCPI or DATEX II type leaves this context. Decisions and the gate result:
[ADR 0014](../../docs/adr/0014-open-data-collection.md); publishing:
[ADR 0016](../../docs/adr/0016-poll-log-as-outbox.md); the EU source:
[ADR 0017](../../docs/adr/0017-eu-afir-datex2-source.md).

## Ubiquitous language

| Term | Meaning here |
|---|---|
| Feed | One open-data source under a neutral ID: a UK operator's OCPI endpoint (`uk-1`…) or an EU national access point (`fi-1`). Reports never name or rank operators |
| Feed format | `OcpiLocations` (paginated OCPI 2.2.1 Locations) or `DatexAfir` (DATEX II 3.7, AFIR profile: a status publication joined to a table publication on site and charging point) |
| Poll | One read of a feed. **Complete**, **Partial** (stopped early, e.g. a 403 on page 71, or a DATEX II table that failed) or **Failed** |
| Published status | The status a feed gives an EVSE, in OCPI's nine words. OCPI values are read exactly and DATEX II's camel-case nine map one to one; anything else, DATEX II's other five values included, is kept as **unrecognised** with its raw text, never guessed |
| Reused document | A DATEX II table a poll used but didn't request, read by an earlier poll; listed in the log, marked `reused` |
| Status observation | `EvseStatusObserved`: the published status changed (or was seen for the first time), with the feed's own timestamp |
| Data-quality issue | A way the feed breaks its own rules: a non-OCPI status or envelope, a missing, unreadable or future timestamp, a status that changed without a new timestamp, a duplicate EVSE, an unreadable record |
| Freshness | How old the feed's own EVSE timestamps were when it was read (median, and the count older than a day) |
| Relay | Publishes the facts in the poll log to Kafka afterwards, in order, at least once; the log is the outbox |
| Checkpoint | The newest `seq` a feed has published, and the topic (by id) it was published to |

## Events

Domain facts of the `FeedSnapshot` aggregate, numbered gap-free per feed (`seq`) and stored in the
poll log: `EvseStatusObserved`, `EvseDescribed`, `EvseVanished`, `DataQualityIssueFound`,
`FeedPolled`.

- **Consumes** OCPI 2.2.1 Locations over HTTPS (an external Published Language), through
  `createHttpFeedSource`, and DATEX II 3.7 AFIR publications over HTTPS, through
  `createDatexFeedSource`. `routeByFormat` sends each feed to the source for its format.
- **Publishes** `status-observations.v1` (key `feedId`, id `<feedId>:<seq>`), one integration event
  per fact, mapped from the domain facts in `adapters/outbound/status-observations.ts`. The relay
  (`createObservationRelay`) reads the poll log after each poll and publishes what the checkpoint
  hasn't, so a broker that is down delays publishing, never collection (ADR 0016). Consumers
  deduplicate by `seq`: a crash, a broker timeout or a recreated topic re-sends.

## Ports

| Port | Kind | Adapters |
|---|---|---|
| `FeedSource` | outbound | `createHttpFeedSource` (OCPI over HTTP: pagination, ETag, caps, Retry-After), `createDatexFeedSource` (DATEX II over HTTP: statuses every poll, the table when due, gzip, caps, Retry-After), `routeByFormat` |
| `RawArchive` | outbound | `createFileRawArchive` (gzip, content-addressed by SHA-256), `InMemoryRawArchive` |
| `FeedLog` | outbound | `createFileFeedLog` (NDJSON per feed per UTC day, fsync per poll; reading never writes), `InMemoryFeedLog` |
| `ObservationPublisher` | outbound | `createKafkaObservationPublisher` (`status-observations.v1`; destination = topic + topic id), `InMemoryObservationPublisher` |
| `PublishCheckpoint` | outbound | `createFilePublishCheckpoint` (`published/<feed>.json`, replaced atomically), `InMemoryPublishCheckpoint` |
| `Clock`, `Rng` | outbound | shared-kernel ports; the collector passes the system clock and `Math.random` |
| `createFeedPoller` | inbound | the collector's scheduler (`apps/open-data-collector`) |
| `createObservationRelay` | inbound | the collector, after each poll and on a retry timer |
| `summariseDataQuality`, `pollCause` | query | the report job (`apps/open-data-report`): what each poll did, data quality, and until when the collector was backing off ([spec](../../docs/specs/open-data-quality.md)) |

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
7. A failed poll whose request never left this machine (no DNS answer, no route) is marked
   `unreached` and leaves the backoff as it is: the server saw nothing (ADR 0018).

Relay: facts leave in `seq` order, none skipped; only facts the poller has acknowledged leave; the
checkpoint is written after the publish it records and is set aside if the topic was recreated.

## Storage

Local files under `DATA_DIR` (a Docker volume), not Postgres: the collector must keep working while
the core stack is down.

- `raw/<feed>/<aa>/<sha256>.json.gz`: every response body read in full, error pages included. An
  unchanged page is stored once. A body over the page or poll cap is abandoned unread and isn't
  here; the poll's `TooLarge` failure is.
- `log/<feed>/<YYYY-MM-DD>.ndjson`: one line per poll (format `v: 1`) with its pages (URL, HTTP
  status, bytes, SHA-256, and `reused: true` for a DATEX II table an earlier poll read) and its
  facts. Readers skip a half-written last line and never change the
  file, so the relay can read while the poller appends; the poller's start-up (`repair`) cuts it
  off, and an append refuses a file that still ends mid-record. Any other unreadable line, or a gap
  or repeat in the fact numbers, stops the collector rather than being skipped. A record never goes into a day file older than the newest one, so the files read in name
  order are the log in append order even if the clock was set back.
- Durability: a write is acknowledged only after the file and each new directory entry are fsynced
  (Linux and macOS; Windows doesn't need the directory sync). An append that fails part-way is cut
  back before the error is reported; if that fails too, the writer refuses further appends
  (`FeedLogWriterStopped`), the collector exits, and start-up repairs the file.
- `published/<feed>.json`: `{"v":1,"seq":N,"destination":"status-observations.v1#<topic id>"}`,
  the relay's checkpoint. To republish a feed's whole log (consumers deduplicate): stop the
  collector, delete the file, start it again. A running relay keeps its position in memory, so
  deleting the file alone changes nothing until the next start.

Opening hours are read from OCPI `opening_times` (24/7 or weekly periods) and from DATEX II
`operatingHours` (`afacOpenAllHours` only; the charging point's own, else its station's, else its
site's). Exceptional openings and closings, and DATEX II hour specifications, are not modelled yet.

## Tests

`test/domain`: decider examples and properties (replay equals live state, gap-free numbering, a
repeated poll adds nothing, no vanish on partial or failed polls; 200 runs each), status table,
poll schedule (the cap holds after jitter) · `test/application`: the poller with in-memory fakes
(archive or log failure leaves state unchanged, restart rebuilds state and keeps the backoff and
Retry-After, a gap inside a record is refused, backoff, no backoff for a request that never left
the machine), the relay (catch-up, forward, broker down, crash before the checkpoint, batches,
unacknowledged facts held back, a recreated topic republished,
a checkpoint past the log refused) · `test/adapters`: OCPI translation table, DATEX II
translation (the status table, a property that no other spelling reads as standard, the join on
site and charging point, power and opening hours, envelope checks, a malformed top-level list
refused, rejected records), the DATEX II source against a local gzip server (table reuse and
refresh, a failed, malformed or incomplete table kept out, an incomplete status publication that
still carries a failed table's Retry-After, the client-name header), routing by format, the shared
GET (a rate limit keeps its Retry-After when its body is too large or breaks off),
the HTTP source against a local server (pagination, 304, 429 on the first page and mid-feed, 403
mid-feed, caps including cached pages, a bounded ETag cache, timeouts, other-origin and invalid next
links), one archive contract run against both the in-memory fakes and the file adapters (torn-line
repair, reading never writes, append order when the clock goes back), injected disk faults (a failed
append is cut back; a failed rollback stops the writer until a restart repairs the file), every fact
the decider emits validated against `status-observations.v1`, the Kafka publisher and the file
checkpoint.
