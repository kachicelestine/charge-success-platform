// Usage: node scenarios/src/cli/live.ts [scenario=smoke] [--seed=42]
//          [--gateway=ws://localhost:10000/ocpp] [--concurrency=8] [--reply-timeout-ms=1500] [--no-manifest]
//          [--kafka=localhost:10092] [--no-payments]
// Plays a seeded scenario's fleet over real WebSockets through the gateway, into the live stack.
// Charger timestamps come from the simulation clock; SIMULATED DATA.
// A scenario with card payments also publishes the simulated provider's webhooks to
// payment-events.v1 (env KAFKA_BROKERS, TOKEN_PEPPER: the stack's), each as its charger's clock
// passes it (src/live-payments.ts). --no-payments plays the frames alone.
// --no-manifest: a measurement run (for example straight at the stub CSMS, to time the path without
// the gateway) that must not replace the manifest verify.ts checks the stored evidence against. It
// publishes no payments.
import { mkdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { hmacTokenHasher } from '@csp/ocpp-ingestion';
import { connectKafka, createLogger, type EventProducer } from '@csp/platform';
import { ManualClock, VirtualCharger } from '@csp/testing';
import {
  DEV_TOKEN_PEPPER,
  type LiveManifest,
  type PlannedPayments,
  planFleet,
  planPayments,
  playCharger,
  SCENARIOS,
  withWebhooks,
} from '../index.ts';
import { webSocketTransport } from '../live-transport.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const name = args.find((a) => !a.startsWith('--')) ?? 'smoke';
const base = SCENARIOS[name];
if (!base) {
  console.error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}`);
  process.exit(2);
}
const seed = flag('seed', String(base.seed));
const spec = { ...base, seed: Number(seed) };
const gateway = flag('gateway', process.env['GATEWAY_URL'] ?? 'ws://localhost:10000/ocpp');
const concurrency = Number(flag('concurrency', '8'));
const replyTimeoutMs = Number(flag('reply-timeout-ms', '1500'));
const writeManifest = !args.includes('--no-manifest');
const payments = spec.payments !== undefined && writeManifest && !args.includes('--no-payments');

// The provider's webhooks, drawn from the same play the fleet is about to make, with tokens hashed as
// the stack's ingestion hashes them, so payment-assurance can match a hold to its attempt by token.
const planned = payments
  ? await planPayments(spec, hmacTokenHasher(process.env['TOKEN_PEPPER'] || DEV_TOKEN_PEPPER).hash)
  : new Map<string, PlannedPayments>();
let producer: EventProducer | null = null;
if (payments) {
  const brokers = flag('kafka', process.env['KAFKA_BROKERS'] ?? 'localhost:10092').split(',');
  const kafka = await connectKafka({
    brokers,
    clientId: 'csp-scenarios-live',
    log: createLogger('live', 'warn'),
  });
  // The pipeline creates the topic when it starts; the API can be ready a moment before.
  for (let tries = 1; (await kafka.partitionCount('payment-events.v1')) === null; tries++) {
    if (tries >= 60) throw new Error('payment-events.v1 does not exist: is the pipeline running?');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  producer = await kafka.producer();
}
let webhooksSent = 0;
const publish = async (events: readonly { chargerId: string }[]) => {
  await producer?.send(
    events.map((e) => ({ topic: 'payment-events.v1', key: e.chargerId, value: JSON.stringify(e) })),
  );
  webhooksSent += events.length;
};

const plans = planFleet(spec);
let next = 0;
let frames = 0;
let intents = 0;
const roundTrips: number[] = [];
const manifest: LiveManifest['chargers'][number][] = [];
const started = performance.now();
console.log(
  `Playing "${spec.name}" (seed ${spec.seed}, ${plans.length} simulated chargers) through ${gateway}`,
);

const worker = async () => {
  for (let i = next++; i < plans.length; i = next++) {
    const plan = plans[i];
    if (!plan) return;
    const transport = webSocketTransport({
      url: gateway,
      chargerId: plan.chargerId,
      subprotocol: plan.version === '1.6' ? 'ocpp1.6' : 'ocpp2.0.1',
      replyTimeoutMs,
      onRoundTrip: (ms) => roundTrips.push(ms),
    });
    const clock = new ManualClock(spec.start);
    const plannedHere = planned.get(plan.chargerId);
    const paid = plannedHere
      ? withWebhooks(transport, () => clock.now(), plannedHere.webhooks, publish)
      : null;
    const charger = new VirtualCharger(plan.chargerId, plan.version, paid ?? transport, clock);
    const played = await playCharger(spec, plan, charger);
    if (plannedHere && !isDeepStrictEqual(played.manifest, plannedHere.manifest))
      throw new Error(`${plan.chargerId} played other intents than its payments were drawn from`);
    await paid?.drain();
    await transport.close(1000, 'scenario done');
    intents += played.intents;
    frames += transport.sent();
    manifest.push({
      chargerId: plan.chargerId,
      version: plan.version,
      connections: transport.opened(),
      callsSent: transport.sent(),
      ...(paid ? { webhooks: paid.published() } : {}),
    });
    process.stdout.write(`  ${plan.chargerId} (${plan.version}) done: ${played.intents} driver intents\n`);
  }
};
await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
const s = (performance.now() - started) / 1000;
console.log(
  `\nSent ${frames} charger CALLs for ${intents} driver intents in ${s.toFixed(1)} s (${Math.round(frames / s)} CALL/s).`,
);

// Nearest-rank percentiles of the charger-side round trip (CALL out → CALLRESULT back), so the same
// run straight at the CSMS gives the latency the gateway adds.
roundTrips.sort((a, b) => a - b);
const rank = (q: number) => roundTrips[Math.max(0, Math.ceil(q * roundTrips.length) - 1)] ?? Number.NaN;
const ms = (v: number) => `${v.toFixed(2)} ms`;
console.log(
  `Round trip over ${roundTrips.length} answered CALLs: p50 ${ms(rank(0.5))} · p95 ${ms(rank(0.95))} · ` +
    `p99 ${ms(rank(0.99))} · max ${ms(rank(1))} (concurrency ${concurrency}).`,
);

if (producer) {
  await producer.close();
  console.log(`Published ${webhooksSent} payment webhooks to payment-events.v1 (simulated provider).`);
}

if (!writeManifest) process.exit(0);
// What the driver did, for verify.ts to check the stored evidence against (reports/ is gitignored).
mkdirSync('reports/live', { recursive: true });
const manifestPath = `reports/live/${spec.name}-${spec.seed}.json`;
const sorted = manifest.sort((a, b) => (a.chargerId < b.chargerId ? -1 : 1));
writeFileSync(
  manifestPath,
  `${JSON.stringify({ scenario: spec.name, seed: spec.seed, chargers: sorted } satisfies LiveManifest, null, 2)}\n`,
);
console.log(`Manifest: ${manifestPath}`);
console.log(`Now verify:  node scenarios/src/cli/verify.ts ${name} --seed=${spec.seed}`);
