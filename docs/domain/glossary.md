# Glossary (ubiquitous language)

One meaning per term per context. A new term enters this page in the same PR that introduces it
in code. Terms that mean different things in different places are named apart.

| Term | Context | Meaning |
|---|---|---|
| Charging station / EVSE / connector | all | The OCPP 2.0.1 hierarchy. OCPP 1.6 "charge point / connector" maps into it inside ocpp-ingestion (1.6 connector N → EVSE N, connector 1) |
| Charger event | ocpp-ingestion (published) | One canonical, version-neutral fact about a charger (`charger-events.v1`), with a gap-free per-charger `seq` |
| Frame stream | ocpp-ingestion | The aggregate holding what ingestion remembers about one charger: connection high-water marks, recent message keys, pending calls, transaction context, clock skew |
| Mirror gap | gateway, ocpp-ingestion | Mirrored records that were lost or refused (WAL full). Always reported, never silent |
| `OcppTransactionId` | ocpp-ingestion | OCPP's transaction identifier. Not a session |
| Event time | all | When something happened at the charger. The charger's timestamp, or `receivedAt − skew` when the message has none |
| Attempt | charging-sessions | A driver's intent to charge at a connector, whether or not a transaction ever starts |
| First attempt | charging-sessions | An attempt that is not a retry (FirstAttemptPolicy v1: no failed attempt decided on the same station in the previous 10 minutes) |
| Successful attempt | charging-sessions | Meets SuccessPolicy v1: ≥ 200 Wh and ≥ 2 min charging within 15 min of the attempt start |
| Failure reason | charging-sessions | Why an attempt failed, from a closed list (`AuthorizationRejected`, `NoTransaction`, `ConnectorFaulted`…). Root causes (MREC) belong to diagnostics |
| Session | charging-sessions | Our record of energy delivery, referencing attempts by ID |
| FTCSR | charging-sessions | First-time charge success rate: successful first attempts ÷ decided first attempts |
| Attempt success rate | charging-sessions | Successful attempts ÷ decided attempts, retries included |
| Uptime | charger-health | Port availability by the NEVI formula, and only that |
| Port state | charger-health | `Up`, `Down`, `Offline` or `Unknown` |
| Reported status | charger-health | What the charger said about a connector. Never bare "status" |
| Observed availability | charger-health (M2) | What sessions show about a connector. A mismatch with reported status is a **status discrepancy** |
| Outage / excluded outage | compliance (M2) | A downtime interval; excluded only with a permitted category **and** evidence |
| Evidence | all | The charger-event `seq`s (and, behind them, the raw frames) that justify a decision |
| Acknowledged frame | gateway | A mirrored record written and fsynced to the WAL (ADR 0007) |
