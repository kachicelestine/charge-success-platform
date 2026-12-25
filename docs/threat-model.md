# Threat model

A STRIDE review of the gateway and the data plane **as built today**, not as planned. Each threat
says whether the current code mitigates it, and if not, what will. Reviewed 2026-12-22 against
`main`.

The short version: the design keeps charging safe from the analytics (fail-open relay, bounded
write-ahead log), but **the gateway does not yet protect chargers or their credentials on the
wire**. It accepts plain `ws://` connections and leaves authentication to the CSMS behind it. That
is acceptable for a local, simulated stack and not for a real charger network. OCPP security
profiles are milestone M4.

## Scope and assets

| Asset | Why it matters |
|---|---|
| Charging continuity (the charger ↔ CSMS path) | The gateway sits in the charging path. If it breaks, drivers can't charge. |
| Frame evidence (WAL, Kafka `ocpp.frames.v1`, `ingestion.frames`) | Every metric and every NEVI exclusion rests on it. Tampering falsifies reports. |
| Charger credentials | Basic-auth passwords (OCPP security profiles 1 and 2) travel in the WebSocket `Authorization` header. |
| Driver identifiers | `idTag` / `idToken` values (card UIDs, contract IDs, a car's own MAC address with Autocharge) appear in frames and can identify a person. |
| Metrics and API data | Uptime and success per charger: commercially sensitive for an operator. |
| Real open data (the `csp-open-data` volume) | Public, but collected over days and impossible to re-collect. Reports built from it must not name or rank operators. |

## Trust boundaries

```
 Chargers (untrusted network) ──ws──▶ gateway ──ws──▶ CSMS (external)
                                        │
                                   WAL on local disk
                                        ▼
                     Kafka ◀──▶ pipeline ◀──▶ Postgres ──▶ API ──▶ dashboard ──▶ browser
                     └──────── inside the Compose network; host ports on 127.0.0.1 only ────────┘
```

## Threats

Status: **Mitigated** (the code or configuration handles it today), **Partly**, or **Open** (with
the milestone that closes it).

| | Threat | Status | What exists today | What closes it |
|---|---|---|---|---|
| **S** | An attacker who knows a station ID connects as that charger (the CVE-2026-27772 class) | **Open** | The charger ID is the last path segment. The `Authorization` header is forwarded and the CSMS decides (ADR 0001). The gateway does not detect two live connections under one identity. | M4: security profiles 2 and 3 terminated at the gateway, per-charger client certificates, and an `ImpersonationSuspected` signal on concurrent identities |
| **S** | The gateway is pointed at a rogue CSMS, or the upstream link is intercepted | **Open** | The upstream URL is configuration; the upstream link is `ws://`. | M4: `wss://` upstream with certificate verification |
| **S** | A forged payment fact (a hold, capture or refund that never happened) raises a false finding or hides a real one | **Partly** | The only payment source today is the simulated provider, on the Compose network. Findings are advice: payment-assurance moves no money and calls no provider (ADR 0015), so a forged fact can mislead a report but can't take or return money. Kafka has no authentication, as for every topic. | Before a real source: its adapter verifies the provider's webhook signature (or the charger's OCPP security profile, for `NotifySettlement`) before it publishes; Kafka ACLs so only that adapter can write `payment-events.v1` |
| **T** | Frames modified in transit between charger and gateway | **Open** | Nothing on the wire: plain WebSocket. | M4: TLS (profile 2 or 3) |
| **T** | Evidence altered at rest | **Partly** | WAL entries carry a CRC32, so torn or corrupted tails are detected after a crash. That catches accidents, not an attacker with disk access. Kafka and Postgres are reachable only inside the Compose network and on `127.0.0.1`. | Later: Kafka SASL and ACLs, a hash chain over stored frames |
| **T** | A public feed sends hostile or broken data to the open-data collector | **Mitigated** | Every field is checked and bounded before it becomes a fact; unreadable records are rejected with a reason, never guessed. Each poll is capped (400 pages, 16 MiB a page, 96 MiB a poll, 120 s a page). The collector follows OCPI `next` links on the feed's own origin only, reads a DATEX II feed's two documents from catalogue URLs only, and follows no redirects, so a feed can't steer it to another host. Raw bodies are stored gzipped under their SHA-256, never executed or rendered (ADR 0014). | — |
| **T** | A payment webhook is replayed, duplicated or delivered out of order, so a hold is counted twice or settled in the wrong order | **Mitigated** | Each fact is deduplicated by its provider event ID within its hold, and a hold's totals are a function of its set of facts, read by their own time, so a replay or a reordering changes no answer. Amounts must be whole minor units up to 10^9 with a three-letter currency code, and a fact that isn't is rejected with a reason. A hold takes at most 1,000 distinct facts, so a feed looping on one payment can neither grow the aggregate without bound nor push a sum past exact integers; the rest are refused and counted. A late fact for a pruned hold is counted, never applied. Property tests over duplicated, reordered and re-batched facts (`docs/specs/payment-assurance.md` §3, §8). | — |
| **R** | An operator disputes what a charger reported | **Partly** | Frames are stored append-only with per-connection sequence numbers, and live results are re-derived from them on every demo run (live equals replay). Nothing is signed. | Later: signed export bundles for compliance evidence |
| **I** | Charger passwords read on the wire | **Open** | Basic-auth credentials cross the gateway in clear text over `ws://`. The logger redacts `authorization` and `password` fields. | M4: TLS |
| **I** | Driver identifiers exposed | **Partly** | The logger redacts `idTag` and `idToken`. Derived data carries only a keyed hash of each token (`tokenHash`). A vehicle ID (an Autocharge `VID:` MAC address, or a 2.0.1 `MacAddress` token) is pseudonymised before a frame is stored or read: `ingestion.frames` and every topic after it keep only the vendor prefix and a keyed digest (ADR 0013). The address stays in transit only: the gateway WAL until mirrored, and `ocpp.frames.v1` for 30 days. Card UIDs are still stored in `ingestion.frames` as received. | Pseudonymise card UIDs in stored frames, which needs payment matching to read the same pseudonym (its own ADR); move pseudonymising into the gateway if the transit copies matter (M4) |
| **I** | Payment data exposed: card details, or a payment reference that links a charge to a driver | **Partly** | The contract has no field for card data: a hold carries a payment reference, an amount, a currency, the EVSE and a keyed hash of the driver's token, never the token itself (`docs/specs/payment-assurance.md` §3). A payment reference is opaque to us but the provider can tie it to a driver, so it is treated like a driver identifier. Findings are kept in the read model with no retention limit. The API serves them (`/v1/payments/findings`, with each hold's payment reference) with no authentication, like every route (the row below). | The OIDC sign-in below before any real payment data; a retention limit on findings, with the one on raw frames |
| **I** | Stack services reachable from the local network | **Mitigated** | Every Compose port is published on `127.0.0.1` only. Kafka (no authentication) and Postgres (development-only password) are not exposed to other machines. | — |
| **I** | Per-charger metrics read by anyone who can reach the API | **Open** | The API has no authentication. It is read-only (GET routes only), and CORS limits browsers to the dashboard's origin. | Before any hosted deployment with real data: OIDC sign-in in front of the API and dashboard |
| **D** | Analytics failure stops charging | **Mitigated** | Relay first, mirror second: frames are forwarded before they are mirrored, and a slow or failed sink never blocks the relay. The WAL is bounded; a refusal becomes a `MirrorGap` record, never a dropped charger connection. One limit: if the WAL stays full until a connection closes, that connection's last refusals have no later record to carry their gap, so they're counted in `csp_gateway_mirror_unreported_gap_total` instead (ADR 0007). Not every missing frame has an evidence record. | An alert rule fires on any increase of that counter (`infra/observability/alerts.yaml`); the rules aren't evaluated yet (see `docs/slo.md`, Known gaps) |
| **D** | Oversized frames or connection floods exhaust the gateway | **Partly** | Frames are capped at 4 MiB. There is no per-source rate limit and no cap on connections. | M4: per-IP connection and message rate limits |
| **D** | The collector overloads a public feed, or is blocked by it | **Mitigated** | Intervals of 5 to 60 minutes; pages read one at a time and spaced out; ETag revalidation where the feed supports it, and the EU access point's static table read only hourly, since its documents change every minute (ADR 0017); Retry-After honoured; exponential backoff to 6 h after any poll that didn't complete, kept across restarts. One feed answered 403 after 70 quick pages and again after 6 slow ones, so it was paused by hand in the catalogue; the collector itself only backs off from a refusal. | Alert on a feed's refusals, so a person reviews them sooner than the metrics are read. |
| **E** | A compromised dependency runs code at install or in a container | **Partly** | Install scripts are off, new versions wait 24 h, images and Actions are pinned, containers run as a non-root user with read-only application code; OSV-Scanner, gitleaks and SBOMs run in CI (ADR 0010). The optional `obs` image (`grafana/otel-lgtm`) is pinned by tag only. | Pin the `obs` image by digest; add image signing |

## What this means for a real deployment

Before a real charger connects, five things must exist:

1. TLS at the gateway (security profile 2 at least).
2. Charger authentication. Today the gateway forwards credentials and the upstream CSMS decides, and
   the stack's stub CSMS accepts every charger. So either point the gateway at a CSMS that
   authenticates chargers, or terminate authentication at the gateway (M4).
3. Encrypted, verified transport to that CSMS (`wss://` with certificate checks), because the
   gateway forwards charger credentials upstream.
4. Authentication in front of the API and dashboard.
5. Rate limits on the charger port.

Until then the stack is for local, simulated use, which is how the README presents it.

## Review

Re-run this review when the gateway's network behaviour changes, when a new external interface is
added (for example the open-data collector or a payment feed), and before any hosted
deployment.

Reviewed for the open-data collector on 2026-12-22. It makes outbound HTTPS requests to the public
feeds in its catalogue and accepts no inbound traffic except its ops port on `127.0.0.1`. Its
User-Agent names the software, not a person. Its two threats are in the table above. Since ADR 0016
it also publishes to this project's Kafka over the compose network, as the pipeline does. It reads
nothing from Kafka, so nothing on the broker can change what it collects or records.

Reviewed again on 2026-12-23 for the EU access point (ADR 0017). The shape is the same: outbound
HTTPS to two catalogue URLs per feed. The one addition is a header the access point asks clients
to name themselves in; it carries the same generic name as the User-Agent, and the catalogue
refuses a standard or credential header there.

Reviewed on 2026-12-25 for the real-charger run (ADR 0024). It adds no interface to the main stack:
it runs as its own Compose project, `csp-real-charger`, with no host ports at all, and only in CI or
by `make real-charger`. Inside it, CitrineOS's port 8081 commissions any station that connects
(security profile 0), which its maintainers mark as for testing only, and the gateway relays to it
over `ws://`. That is the same open spoofing and tampering as the table's first rows, on networks
with no published ports: no other machine can reach them, though the Docker host itself can. The
run seeds one public demo token (`DEADBEEF`) into CitrineOS, and its third-party images are pinned
by digest. Nothing from this stack belongs in a deployment: the five steps above still apply.

Reviewed on 2026-12-25 for the payment feed (ADR 0015). It adds a topic, `payment-events.v1`, and
no network interface: the only source today is the simulated provider, inside the stack. Its three
threats are in the table above. The design limits what a bad fact can do: payment-assurance only
reads, and its findings recommend refunds and releases that a person or the operator's own system
would carry out; nothing in this repository moves money or holds card data. A real source (a
provider's webhooks, OCPP 2.1 `NotifySettlement`, OCPI CDRs) needs its own review before it
connects, starting with how it proves where a fact came from.
