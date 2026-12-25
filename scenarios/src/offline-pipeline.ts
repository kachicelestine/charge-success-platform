import {
  applyHealthEvents,
  applyPowerEvents,
  createHealthBatchHandler,
  createPowerBatchHandler,
  healthQueries,
  InMemoryHealthStore,
  InMemoryPowerStore,
  POWER_POLICY_V1,
  powerQueries,
} from '@csp/charger-health';
import {
  applyChargerEvents,
  chargingQueries,
  createChargerEventsBatchHandler,
  DEFAULT_POLICIES,
  InMemoryChargingStore,
} from '@csp/charging-sessions';
import { neviQueries } from '@csp/compliance';
import {
  type AttributionPolicy,
  createDiagnosisAttemptsHandler,
  createDiagnosisChargerEventsHandler,
  createDiagnosisSignalsHandler,
  DEFAULT_ATTRIBUTION_POLICY,
  diagnose,
  diagnosisQueries,
  flushAll,
  InMemoryDiagnosisStore,
} from '@csp/diagnostics';
import { createContractValidator, type OcppFrameRecordV1, type PaymentEventV1 } from '@csp/event-contracts';
import {
  type ChargerEvent,
  createFramesBatchHandler,
  DEFAULT_INGESTION_POLICY,
  InMemoryIngestionStore,
  ingestFrames,
  silentObserver,
  simulatedPseudonym,
  toChargerEventV1,
} from '@csp/ocpp-ingestion';
import {
  assurePayments,
  createPaymentAttemptsHandler,
  createPaymentEventsHandler,
  createPaymentSessionsHandler,
  flushAllPayments,
  InMemoryPaymentsStore,
  PAYMENT_POLICY_V1,
  paymentQueries,
} from '@csp/payment-assurance';
import { ChargerId, fnv1a64, type Instant } from '@csp/shared-kernel';
import { offlineCharger } from '@csp/testing';
import { type ManifestEntry, planFleet, playCharger } from './fleet.ts';
import { type PaymentEntry, simulatePayments, type Webhook } from './payments.ts';
import type { ScenarioSpec } from './spec.ts';

/**
 * The production topology, in memory: gateway mirror → ocpp-ingestion → charger-events.v1 →
 * charging-sessions, charger-health (uptime and power signals) and diagnostics; charging-sessions →
 * attempts.v1 → diagnostics and payment-assurance; charging-sessions → sessions.v1 →
 * payment-assurance; charger-health → signals.v1 → diagnostics; a payment source →
 * payment-events.v1 → payment-assurance.
 * Every hop serialises to JSON and is validated against the published contract, exactly as over
 * Kafka. Used by tests, the CLI and the case study. `policy` picks the attribution policy, so the
 * accuracy CLI can still measure v1 (the "before" of attribution/v2). `hashToken` replaces the
 * offline token hasher: verifying a live run replays it with the live stack's keyed hash, so a
 * replayed payment matches its attempt by token as it did live.
 */
export const createOfflinePipeline = (
  opts: { readonly policy?: AttributionPolicy; readonly hashToken?: (raw: string) => string } = {},
) => {
  const contracts = createContractValidator();
  const ingestion = new InMemoryIngestionStore();
  const sessions = new InMemoryChargingStore(DEFAULT_POLICIES.success.version);
  const health = new InMemoryHealthStore();
  const power = new InMemoryPowerStore();
  const diagnostics = new InMemoryDiagnosisStore();
  const payments = new InMemoryPaymentsStore(PAYMENT_POLICY_V1);
  const relayed: ChargerEvent[] = [];
  /** The token hasher ingestion uses offline: a payment source hashes the card token the same way. */
  const hashToken = opts.hashToken ?? ((raw: string) => `tk_${fnv1a64(raw)}`);
  let attemptsRelayed = 0;
  ingestion.onCommit((events) => relayed.push(...events));

  const ingest = createFramesBatchHandler({
    ingest: ingestFrames({
      uow: ingestion,
      tokens: { hash: hashToken, pseudonym: simulatedPseudonym },
      observer: silentObserver,
      policy: DEFAULT_INGESTION_POLICY,
    }),
    contracts,
  });
  const toSessions = createChargerEventsBatchHandler({
    apply: applyChargerEvents({ uow: sessions, policies: DEFAULT_POLICIES }),
    contracts,
  });
  const toHealth = createHealthBatchHandler({ apply: applyHealthEvents({ uow: health }), contracts });
  const toPower = createPowerBatchHandler({
    apply: applyPowerEvents({ uow: power, policy: POWER_POLICY_V1 }),
    contracts,
  });
  let signalsRelayed = 0;
  const diagnosis = { uow: diagnostics, policy: opts.policy ?? DEFAULT_ATTRIBUTION_POLICY };
  const evidenceToDiagnostics = createDiagnosisChargerEventsHandler({
    apply: diagnose(diagnosis),
    contracts,
  });
  const signalsToDiagnostics = createDiagnosisSignalsHandler({ apply: diagnose(diagnosis), contracts });
  const attemptsToDiagnostics = createDiagnosisAttemptsHandler({ apply: diagnose(diagnosis), contracts });
  const assurance = { uow: payments, policy: PAYMENT_POLICY_V1 };
  const paymentFacts = createPaymentEventsHandler({ apply: assurePayments(assurance), contracts });
  const attemptsToPayments = createPaymentAttemptsHandler({ apply: assurePayments(assurance), contracts });
  const sessionsToPayments = createPaymentSessionsHandler({ apply: assurePayments(assurance), contracts });
  let paymentsRelayed = 0;

  const queries = {
    charging: chargingQueries(sessions),
    health: healthQueries(health),
    power: powerQueries(power),
    diagnosis: diagnosisQueries(diagnostics),
    payments: paymentQueries(payments),
  };
  return {
    stores: { ingestion, sessions, health, power, diagnostics, payments },
    hashToken,
    queries: { ...queries, nevi: neviQueries({ ports: queries.health, failures: queries.diagnosis }) },
    /** Feeds mirror records in Kafka-sized batches and relays the outbox downstream. */
    async push(records: readonly OcppFrameRecordV1[], batchSize = 500): Promise<void> {
      for (let i = 0; i < records.length; i += batchSize) {
        await ingest(
          records.slice(i, i + batchSize).map((r) => ({ key: r.chargerId, value: JSON.stringify(r) })),
        );
        const out = relayed
          .splice(0)
          .map((e) => ({ key: e.chargerId, value: JSON.stringify(toChargerEventV1(e)) }));
        await toSessions(out);
        await toHealth(out);
        await toPower(out);
        await evidenceToDiagnostics(out);
        // Each batch's summaries reach diagnostics before the attempts decided in it, as they do
        // live when charger-health's relay keeps up: no attempt here waits for its verdict.
        const signals = power.outbox
          .slice(signalsRelayed)
          .map((m) => ({ key: m.key, value: JSON.stringify(m.value) }));
        signalsRelayed = power.outbox.length;
        const relayedSignals = await signalsToDiagnostics(signals);
        if (relayedSignals.invalid > 0)
          throw new Error(`${relayedSignals.invalid} signals.v1 event(s) broke the contract`);
        const attempts = sessions.outbox
          .slice(attemptsRelayed)
          .filter((m) => m.topic === 'attempts.v1')
          .map((m) => ({ key: m.key, value: JSON.stringify(m.value) }));
        attemptsRelayed = sessions.outbox.length;
        await attemptsToDiagnostics(attempts);
        // payment-assurance reads both of charging-sessions' topics, each with its own handler.
        const fresh = sessions.outbox.slice(paymentsRelayed);
        paymentsRelayed = sessions.outbox.length;
        const of = (topic: string) =>
          fresh.filter((m) => m.topic === topic).map((m) => ({ key: m.key, value: JSON.stringify(m.value) }));
        await attemptsToPayments(of('attempts.v1'));
        await sessionsToPayments(of('sessions.v1'));
      }
    },
    /** Feeds a payment source's webhooks, in the order they were delivered. */
    async pushPayments(events: readonly PaymentEventV1[], batchSize = 500): Promise<void> {
      for (let i = 0; i < events.length; i += batchSize) {
        const r = await paymentFacts(
          events.slice(i, i + batchSize).map((e) => ({ key: e.chargerId, value: JSON.stringify(e) })),
        );
        if (r.invalid > 0) throw new Error(`${r.invalid} payment-events.v1 event(s) broke the contract`);
      }
    },
    /**
     * Moves one station's audit clock on to `at`, as the live stack's timer does for a quiet
     * station: holds due by then are checked. A tick at or before the station's clock changes nothing.
     */
    async tickPayments(chargerId: string, at: string): Promise<void> {
      const id = ChargerId(chargerId);
      if (!id.ok) throw new Error(`not a charger ID: ${chargerId}`);
      const tick = { kind: 'Tick', at: Date.parse(at) as Instant } as const;
      const r = await assurePayments(assurance)({ chargerId: id.value, inputs: [tick] });
      if (!r.ok) throw new Error(`StationPayments ${chargerId} was saved by another writer`);
    },
    /** End of input: diagnostics classifies what is still waiting for its window to complete. */
    async finish(): Promise<void> {
      const r = await flushAll(diagnosis)();
      if (!r.ok) throw new Error(`StationDiagnosis ${r.error.chargerId} was saved by another writer`);
      const p = await flushAllPayments(assurance)();
      if (!p.ok) throw new Error(`StationPayments ${p.error.chargerId} was saved by another writer`);
    },
  };
};

export type OfflinePipeline = ReturnType<typeof createOfflinePipeline>;

export type ScenarioReport = {
  readonly scenario: string;
  readonly seed: number;
  readonly chargers: number;
  readonly frames: number;
  readonly intents: number;
  readonly attempts: number;
  readonly ftcsr: number | null;
  readonly attemptSuccessRate: number | null;
  readonly reportedUptimePct: number | null;
  readonly failureReasons: Readonly<Record<string, number>>;
  readonly perCharger: readonly { chargerId: string; ftcsr: number | null; uptimePct: number | null }[];
};

const DAY = 86_400_000;

/**
 * Plays a scenario's whole fleet through the in-memory pipeline. Deterministic. The manifest, and
 * the payment provider's ledger when the scenario has card payments, are returned to the caller
 * and never given to the pipeline. Each charger's webhooks reach the pipeline among its frames, when
 * they were delivered: up to three minutes after the fact, a redelivery up to ten more, so many
 * arrive after the attempts they paid for, as late webhooks do.
 */
export const playOffline = async (spec: ScenarioSpec, opts: { readonly policy?: AttributionPolicy } = {}) => {
  const pipeline = createOfflinePipeline(opts);
  let frames = 0;
  let intents = 0;
  const manifest: ManifestEntry[] = [];
  const ledger: PaymentEntry[] = [];
  const webhooks: Webhook[] = [];
  for (const plan of planFleet(spec)) {
    const sim = offlineCharger({ chargerId: plan.chargerId, version: plan.version, start: spec.start });
    const played = await playCharger(spec, plan, sim.charger);
    intents += played.intents;
    manifest.push(...played.manifest);
    frames += sim.recorder.records.length;
    if (spec.payments) {
      const paid = simulatePayments(
        spec.payments,
        plan.seed,
        plan.chargerId,
        played.manifest,
        pipeline.hashToken,
      );
      ledger.push(...paid.ledger);
      webhooks.push(...paid.webhooks);
      await deliverAmong(pipeline, sim.recorder.records, paid.webhooks);
    } else await pipeline.push(sim.recorder.records);
  }
  await pipeline.finish();
  return {
    pipeline,
    frames,
    intents,
    /** Every webhook, each charger's in the order it was delivered. */
    webhooks: webhooks as readonly Webhook[],
    manifest: manifest as readonly ManifestEntry[],
    ledger: ledger as readonly PaymentEntry[],
  };
};

/**
 * One charger's frames and webhooks, merged by the time each reached the platform: a webhook goes in
 * after every frame recorded up to its delivery. Consecutive frames and webhooks go in batches.
 */
const deliverAmong = async (
  pipeline: OfflinePipeline,
  records: readonly OcppFrameRecordV1[],
  webhooks: readonly Webhook[],
): Promise<void> => {
  let next = 0;
  let due: PaymentEventV1[] = [];
  for (const w of webhooks) {
    const at = Date.parse(w.deliveredAt);
    let end = next;
    while (end < records.length && Date.parse((records[end] as OcppFrameRecordV1).at) <= at) end++;
    if (end > next) {
      await pipeline.pushPayments(due);
      due = [];
      await pipeline.push(records.slice(next, end));
      next = end;
    }
    due.push(w.event);
  }
  await pipeline.pushPayments(due);
  await pipeline.push(records.slice(next));
};

/** Runs a scenario end to end, offline, and reports the headline metrics. Deterministic. */
export const runOffline = async (spec: ScenarioSpec): Promise<ScenarioReport> => {
  const { pipeline, frames, intents } = await playOffline(spec);
  return reportOf(pipeline, spec, { frames, intents });
};

/** The headline metrics of a pipeline that has processed a scenario's traffic. */
export const reportOf = async (
  pipeline: OfflinePipeline,
  spec: ScenarioSpec,
  played: { readonly frames: number; readonly intents: number },
): Promise<ScenarioReport> => {
  const { frames, intents } = played;
  const from = spec.start;
  const to = new Date(Date.parse(spec.start) + spec.days * DAY).toISOString();
  const days = { fromDay: from.slice(0, 10), toDay: to.slice(0, 10) };
  const fleet = await pipeline.queries.charging.fleet({ from, to });
  const uptime = await pipeline.queries.health.fleet(days);
  const byChargerUptime = new Map(
    (await pipeline.queries.health.byCharger(days)).map((r) => [r.chargerId, r.uptimePct]),
  );
  const perCharger = (await pipeline.queries.charging.byCharger({ from, to })).map((r) => ({
    chargerId: r.chargerId,
    ftcsr: r.ftcsr,
    uptimePct: byChargerUptime.get(r.chargerId) ?? null,
  }));
  const failed = await pipeline.queries.charging.attempts({ from, to, status: 'Failed', limit: 1_000_000 });
  const failureReasons: Record<string, number> = {};
  for (const a of failed)
    failureReasons[a.failureReason ?? 'Unknown'] = (failureReasons[a.failureReason ?? 'Unknown'] ?? 0) + 1;
  const c = fleet.counts;
  return {
    scenario: spec.name,
    seed: spec.seed,
    chargers: spec.chargers,
    frames,
    intents,
    attempts: c.succeeded + c.failed + c.open,
    ftcsr: fleet.ftcsr,
    attemptSuccessRate: fleet.attemptSuccessRate,
    reportedUptimePct: uptime.uptimePct,
    failureReasons: Object.fromEntries(
      Object.entries(failureReasons).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    perCharger,
  };
};
