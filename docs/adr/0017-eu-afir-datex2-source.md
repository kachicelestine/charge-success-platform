# 0017 · EU AFIR data: DATEX II from a national access point

- Status: Accepted · 2026-12-23
- Context: [ADR 0014](0014-open-data-collection.md) (open-data collection, decision 7);
  [ADR 0016](0016-poll-log-as-outbox.md) (publishing); [design doc 0002](../design/0002-m2-why-charging-fails.md) §3

## Context

ADR 0014 collects the UK feeds and left the EU source for this change. The EU rules, read on
EUR-Lex on 2026-12-22:

- **AFIR (Regulation (EU) 2023/1804), Article 20.** Each operator's API must give "free and
  unrestricted access" to the static and dynamic data (paragraph 3). Member States make it
  accessible "on an open and non-discriminatory basis" through their national access points
  (paragraph 4), and the Commission sets up a common European access point by 31 December 2026
  (paragraph 5).
- **Implementing Regulation (EU) 2025/655**, applying from 14 April 2025. The data must be available
  in DATEX II, "including at least CEN/TS 16157-10:2022", from 14 April 2026 (Article 1(1)(b)).
  Static data is updated no later than 24 hours after a change, dynamic data no later than one
  minute after (Article 2). Its annex defines the dynamic data per recharging point: operational
  status (operational or not) and availability (in use, reserved or not in use), plus an ad hoc
  price.

So, unlike the UK, the EU names a format (DATEX II) and a path (national access points), but no
reliability target: AFIR sets data duties. Access points considered on 2026-12-22 (the first two
read in a browser; the rest from search results only, not verified):

| Access point | Access | Format | Result |
|---|---|---|---|
| Finland | open, no key, CC BY 4.0 | DATEX II 3.7 (JSON), filterable by power | **chosen** |
| Netherlands | open, CC0 | OCPI and GeoJSON, not DATEX II | a later candidate through the OCPI adapter |
| Belgium | API key (unverified) | — | left out (ADR 0014: no keys or sign-ups) |
| Denmark | login (unverified) | — | left out |
| Germany | registration (unverified) | — | not checked further |
| France | open (unverified) | a national schema, not DATEX II | not this format |

## Decision

1. **Source: Finland's national access point, feed `fi-1`, rapid only.** The request asks for
   charging points of 50 kW and above (`minPower=50000`, in watts), the scope UK regulation 7 uses.
   That keeps each poll small: about 73 KB gzipped for the statuses and 315 KB for the table,
   against 448 KB and 3.4 MB for the whole network (19 MB and 132 MB of JSON, both over the 16 MiB
   page cap).
2. **A second anti-corruption layer, for DATEX II 3.7, profile AFIR Energy Infrastructure, JSON.**
   It reads the status publication (`EnergyInfrastructureStatusPublication`) and the table
   publication (`EnergyInfrastructureTablePublication`) and joins them on site and charging point.
   A charging point the table doesn't describe is still reported, with power and hours unknown. No
   DATEX II type leaves the module. Each feed in the catalogue declares its format, and the
   collector routes it to that format's source.
3. **Statuses map only where the words match.** The published 3.7 JSON schema gives
   `RefillPointStatusEnum` fourteen values: OCPI's nine EVSE statuses in camel case, which map one
   to one, and `faulted`, `occupied`, `outOfStock`, `unavailable` and `extendedG`, which OCPI has no
   word for. Those five stay unrecognised with their raw text (`extendedG:<value>` for an extended
   one) and are reported once per feed as `NonStandardStatus`, as the UK feeds' own words are. A
   later, versioned mapping can decide what they mean. So that a value spelt the OCPI way in a DATEX
   II feed can't pass for a standard status, the anti-corruption layer now decides what is
   standard: an `EvseReport` carries a `PublishedStatus`, not raw text.
4. **Timestamps are the charging point's own, or none.** DATEX II gives each charging point status
   an optional `lastUpdated`. It is read when present; a time without a zone (allowed by
   `xs:dateTime`) is unparseable, never assumed UTC. The Finnish feed doesn't fill it, so each
   charging point gets one `MissingTimestamp`, and freshness can't be measured from this feed. The
   document's `publicationTime` is not used instead: it is the newest change anywhere in the
   document, tariffs included, not any one point's.
5. **Two documents, two rates.** Statuses are read every 5 minutes. As in the UK, a poller can't
   verify the one-minute rule below its own interval, and the report must say so. The table is
   read hourly (`tableRefreshSeconds: 3600`), well inside the 24 hours static data may lag. Both
   documents are regenerated every minute: a request with an ETag 90 seconds old got a 200 and a new
   ETag (2026-12-22), so revalidation saves nothing, and reading the table less often is the
   courtesy instead. Between reads, each poll lists the table it used as a reused page
   (`reused: true`, not counted as bytes received), so the log still names every body a poll's facts
   came from. A table that fails, that lists no tables (DATEX II 3.7 requires at least one), or that
   the publisher marks incomplete, is not taken up: the poll keeps the last good one, is **Partial**
   with the reason, and tries the table again next poll.
6. **The envelope is checked, not trusted.** Another version or profile is read and reported as
   `NonStandardEnvelope`. A status publication marked incomplete (`completedPaylod: false`, as DATEX
   II spells it) makes the poll Partial, so no charging point is taken to have vanished on it.
7. **Client behaviour.** Compression is required (the access point answers 406 without it). The
   access point asks for a `Digitraffic-User` header naming the application. The collector sends
   the same generic name as its User-Agent, `csp-open-data-collector/0.1`, never a person. The
   catalogue's `clientNameHeader` holds the header's name and must not be a standard or credential
   header. That is about 312 requests a day, far inside the published limits.
8. **Licence and attribution travel with the data.** The access point licenses its data CC BY 4.0
   and asks for the attribution "Source: Fintraffic / digitraffic.fi, license CC 4.0 BY". The
   catalogue records both, against the feed ID that every fact on `status-observations.v1` carries,
   so a consumer resolves them from the catalogue rather than from a copy in each of the 18,787
   facts a poll yields; that topic is internal, not a publication. Anything published from `fi-1`
   data (the README, the slice 2 reports) carries them, links the licence, and says what changed:
   filtered to 50 kW and above, statuses translated to OCPI's words.
9. **One catalogue per regulation.** `feeds/uk.json` and `feeds/eu.json`, read together
   (`FEEDS_FILES`). A feed ID is unique across them.

## Consequences

- The saved responses of 2026-12-22 (23:39 UTC) translate cleanly: 1,369 sites and 6,262 charging
  points, every status joined to the table, nothing rejected, and every status one of OCPI's nine.
  The whole network has 33,665 charging points, nine of them under a repeated ID, which the domain
  reports as `DuplicateEvse`.
- A first poll records about three facts per charging point (status, description, missing
  timestamp); later polls record only changes. Measured live on 2026-12-23 against a throwaway data
  folder: the first poll (00:05 UTC) read both documents in 12.3 s and recorded 18,787 facts for
  6,262 charging points. The second (00:10 UTC) read only the statuses, in 4.2 s, listed the same
  table (same SHA-256) as reused, and recorded 46 status changes.
- The archive grows by about 21 MB a day of statuses and 8 MB of tables: each hourly table is a new
  body, because its publication time changes every minute.
- Only `afacOpenAllHours` is read. Other forms of opening hours (a specification, or a reference to
  one) read as not published, as the UK adapter's exceptional hours do. The Finnish table uses no
  other form.
- Slice 2 doesn't apply the UK reliability formula to EU data. The AFIR rule pack measures what AFIR
  requires: whether the dynamic data is published, complete and fresh.

## Alternatives considered

- **The access point's MQTT stream** (per-change messages with a time). It is more timely, but it
  is the access point's own format, not the regulated one, and needs a long-lived connection whose
  gaps must be reconciled against snapshots. A possible later freshness probe.
- **The access point's own JSON endpoint**, which has a per-EVSE `lastUpdatedAt` in OCPI's spelling.
  Rejected for the same reason: the project measures what AFIR makes public, in the format AFIR
  requires.
- **The whole network.** Over the page cap, and 19 MB of JSON every 5 minutes for statuses alone.
- **Revalidating with ETags.** Tried; the documents change every minute.

## Sources (read 2026-12-22)

- AFIR, consolidated text of 14 April 2025: https://eur-lex.europa.eu/eli/reg/2023/1804/2025-04-14/eng
- Implementing Regulation (EU) 2025/655: https://eur-lex.europa.eu/eli/reg_impl/2025/655/oj/eng
- Delegated Regulation (EU) 2025/671: https://eur-lex.europa.eu/eli/reg_del/2025/671/oj/eng
- DATEX II 3.7 documentation, Energy namespace: https://docs.datex2.eu/v3.7/levels/mastering/energy/
- DATEX II 3.7 AFIR JSON schemas: https://docs.datex2.eu/_static/data/v3.7/DATEXII_3_AfirEnergyInfrastructure.json
  and https://docs.datex2.eu/_static/data/v3.7/DATEXII_3_AfirFacilities.json
- Finland's access point: https://www.digitraffic.fi/en/road-traffic/afir/ · API description:
  https://afir.digitraffic.fi/swagger/ · client instructions (compression, `Digitraffic-User`):
  https://www.digitraffic.fi/en/support/instructions/ · terms and attribution:
  https://www.digitraffic.fi/en/terms-of-service/
- Netherlands' access point: https://docs.ndw.nu/en/data-uitwisseling/interface-beschrijvingen/dafne-api/
