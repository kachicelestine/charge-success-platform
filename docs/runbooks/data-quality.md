# DataQualitySpike

**Meaning.** In the last 30 minutes, ingestion raised more than 50 data-quality notes of one type:

| Note | Usually means |
|---|---|
| `SequenceGapDetected` | OCPP 2.0.1 `TransactionEvent` `seqNo` values are missing: a charger lost or failed to send messages |
| `MirrorGapDetected` | The gateway WAL refused records (see [mirror-backlog.md](mirror-backlog.md)) |
| `UncorrelatedResponse` | Replies whose calls were never mirrored: frames lost between charger and gateway, or a CSMS answering twice |

**Impact.** Metrics for the affected chargers may undercount. Nothing is wrong in the platform
itself, unless the notes cluster on every charger at once.

## Diagnose
1. One charger or many? Notes carry the charger ID in the pipeline logs. One charger points to
   firmware or connectivity. All chargers point to the gateway or WAL.
2. Did the spike line up with a gateway restart or a mirror alert?

## Mitigate
- One charger: no action in the platform. Hand it to the operator with the evidence. (From M2,
  diagnostics will raise this as a finding.)
- Every charger: treat it as a mirror incident.

## Follow up
- Mark any report covering the window with a data-quality caveat.
