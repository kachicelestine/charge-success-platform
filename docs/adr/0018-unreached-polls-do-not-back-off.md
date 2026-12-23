# 0018 · Polls that never reach the server don't back off

- Status: Accepted · 2026-12-23
- Amends: [ADR 0014](0014-open-data-collection.md), decision 4 (courtesy)
- Context: the 7-day measurement in [design doc 0002](../design/0002-m2-why-charging-fails.md) §7,
  exit criterion 2

## Context

ADR 0014 backs off exponentially after any poll that didn't complete, up to 6 hours, because the
feeds are public servers that owe us nothing: a server that refuses us or cuts us off wants less
traffic, not more.

On 2026-12-23 the collector's host lost its internet in a power cut. From 11:26 to 13:56 UTC every
feed failed at once, each with a failed DNS lookup (`getaddrinfo ENOTFOUND` or `EAI_AGAIN`). None of
those requests reached a server, yet each failure doubled the wait: 10, 20, 40, then 80 minutes for
a feed polled every 5. The laptop was back on mains power at 12:57 UTC (Windows' power log), but
polling resumed only at 13:56–13:58, when the 80-minute waits ran out. Every feed lost up to an hour
of coverage that courtesy didn't require. With power cuts common where the host runs, this would
recur through the measurement.

## Decision

1. **A new failure kind, `Unreachable`:** the request never left this machine's network. That
   means the DNS lookup failed (`ENOTFOUND`, `EAI_AGAIN`) or there was no route out (`ENETUNREACH`,
   `ENETDOWN`). When several addresses were tried, every one must have failed that way. Anything
   that may have reached the server stays `Network`: a refused or reset connection, a timeout, a
   body that broke off.
2. **It doesn't change the backoff.** Such a poll is logged as failed, and its `FeedPolled` fact is
   marked `unreached`. It neither adds to the run of failures that sets the backoff nor ends it.
   The next poll comes at the normal interval, or at the backoff a server's refusal had already
   set. Every other failure backs off exactly as before, and Retry-After still wins.
3. **It is recorded, not inferred.** The mark is in the poll log, so a restart rebuilds the same
   schedule. Records written before this change have no mark and replay as before.

## Consequences

- After the host's own outage, coverage returns within one polling interval of the connection.
- Nothing reaches a server during such an outage. The DNS queries go to the host's own resolver.
- A feed whose name stops resolving for good is tried at its normal interval. It shows as
  `Unreachable` in `poll_failures_total`, and pausing it is a person's decision, as ADR 0014 says.
- `status-observations.v1` is unchanged: the failure text already starts with the kind
  (`Unreachable: …`), and the mark stays internal to the log. Status time still counts such
  periods as unobserved ([status-time spec](../specs/status-time.md), rule 4).

## Alternatives considered

- **A lower backoff ceiling for every failure.** It would also poll servers that refused us more
  often, which is what decision 4 of ADR 0014 exists to prevent.
- **Inferring the host's outage from every feed failing at once.** It needs coordination across
  feeds, and it guesses at what each request's own error code already says.
- **A connectivity probe to a well-known host.** It sends traffic to a party that isn't in any
  catalogue, for something the error codes already tell us.
