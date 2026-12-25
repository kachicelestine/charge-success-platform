import type { OcppFrameRecordV1, PaymentEventV1 } from '@csp/event-contracts';
import type { FindingView } from '@csp/payment-assurance';
import { type ChargerTransport, ManualClock, offlineCharger } from '@csp/testing';
import { describe, expect, it } from 'vitest';
import {
  createOfflinePipeline,
  deliveryOrder,
  type LiveManifest,
  PAYMENT_FAULTS,
  type PublishedWebhook,
  planFleet,
  planPayments,
  playCharger,
  playOffline,
  type Webhook,
  withWebhooks,
} from '../src/index.ts';

const T0 = Date.parse('2026-03-02T00:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const event = (id: string): PaymentEventV1 =>
  ({ id, chargerId: 'SIM-001', type: 'HoldReleased' }) as unknown as PaymentEventV1;
const hook = (id: string, s: number): Webhook => ({ deliveredAt: at(s), event: event(id) });

/** A transport that answers every CALL and counts them, as the WebSocket transport does. */
const counting = (): ChargerTransport & { sent: () => number } => {
  let sent = 0;
  return {
    open: async () => undefined,
    close: async () => undefined,
    call: async () => {
      sent++;
      return {};
    },
    sent: () => sent,
  };
};

describe('publishing webhooks as a charger plays (live)', () => {
  it("publishes each webhook before the first CALL after its delivery, and the rest when it's drained", async () => {
    let now = T0;
    const batches: string[][] = [];
    const t = withWebhooks(
      counting(),
      () => now,
      [hook('a', 10), hook('b', 20), hook('c', 30), hook('d', 40)],
      async (events) => void batches.push(events.map((e) => e.id)),
    );
    await t.call('1', 'Heartbeat', {}); // at T0: nothing is due
    now = T0 + 25_000;
    await t.call('2', 'Heartbeat', {}); // a and b were delivered before it
    now = T0 + 30_000;
    await t.call('3', 'Heartbeat', {}); // c at exactly 30 s goes after this CALL, as offline
    await t.drain();
    expect(batches).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(t.published().map((p) => [p.event.id, p.afterCalls])).toEqual([
      ['a', 1],
      ['b', 1],
      ['c', 3],
      ['d', 3],
    ]);
  });

  it("doesn't count a webhook as published until its publish resolves", async () => {
    const t = withWebhooks(
      counting(),
      () => T0 + 60_000,
      [hook('a', 1)],
      async () => {
        throw new Error('broker down');
      },
    );
    await expect(t.call('1', 'Heartbeat', {})).rejects.toThrow('broker down');
    expect(t.published()).toEqual([]);
  });
});

/** A frame record of one charger: a CALL it sent, or anything else. */
const frame = (chargerId: string, seq: number, isCall: boolean): OcppFrameRecordV1 => ({
  v: 1,
  chargerId,
  connectionId: `${chargerId}-c1`,
  seq,
  at: at(seq),
  kind: 'Frame',
  direction: isCall ? 'ChargerToCsms' : 'CsmsToCharger',
  raw: JSON.stringify(isCall ? [2, `m${seq}`, 'Heartbeat', {}] : [3, `m${seq}`, {}]),
});
const manifestOf = (hooks: Record<string, PublishedWebhook[]>): LiveManifest => ({
  scenario: 'test',
  seed: 1,
  chargers: Object.entries(hooks).map(([chargerId, webhooks]) => ({
    chargerId,
    version: '2.0.1',
    connections: 1,
    callsSent: 0,
    webhooks,
  })),
});
const describeSteps = (steps: ReturnType<typeof deliveryOrder>) =>
  steps.map((s) =>
    'frames' in s
      ? s.frames.map((f) => `${f.chargerId}#${f.seq}`).join(' ')
      : s.payments.map((e) => e.id).join(' '),
  );

describe('replaying frames and webhooks in the order a live run sent them', () => {
  it('puts each webhook just before the CALL that followed it, charger by charger', () => {
    const records = [
      frame('A', 0, true),
      frame('A', 1, false),
      frame('A', 2, true),
      frame('A', 3, false),
      frame('B', 0, true),
      frame('B', 1, false),
    ];
    const steps = deliveryOrder(
      records,
      manifestOf({
        A: [
          { afterCalls: 0, event: event('a0') },
          { afterCalls: 1, event: event('a1') },
          { afterCalls: 2, event: event('a2') },
        ],
        B: [{ afterCalls: 1, event: event('b1') }],
      }),
    );
    expect(describeSteps(steps)).toEqual(['a0', 'A#0 A#1', 'a1', 'A#2 A#3', 'a2', 'B#0 B#1', 'b1']);
  });

  it('replays frames alone when the run published no webhooks', () => {
    const records = [frame('A', 0, true), frame('B', 0, true)];
    expect(describeSteps(deliveryOrder(records, manifestOf({})))).toEqual(['A#0 B#0']);
  });
});

describe('a live run, replayed from what it sent', () => {
  it('gives the answers the offline pipeline gives, with no fact too late to count', async () => {
    // Seven days: past the retention period, so a replay that put webhooks after their frames
    // would count early facts as late and lose findings.
    const spec = { ...PAYMENT_FAULTS, chargers: 4, days: 8 };
    const offline = await playOffline(spec);
    const planned = await planPayments(spec, offline.pipeline.hashToken);
    const records: OcppFrameRecordV1[] = [];
    const chargers: LiveManifest['chargers'][number][] = [];
    for (const plan of planFleet(spec)) {
      const clock = new ManualClock(spec.start);
      const hooks = planned.get(plan.chargerId)?.webhooks ?? [];
      let paid: ReturnType<typeof withWebhooks> | null = null;
      const sim = offlineCharger({
        chargerId: plan.chargerId,
        version: plan.version,
        start: spec.start,
        clock,
        wrap: (inner) => {
          let sent = 0;
          const counted = {
            ...inner,
            call: (...a: Parameters<ChargerTransport['call']>) => {
              sent++;
              return inner.call(...a);
            },
            sent: () => sent,
          };
          paid = withWebhooks(
            counted,
            () => clock.now(),
            hooks,
            async () => undefined,
          );
          return paid;
        },
      });
      await playCharger(spec, plan, sim.charger);
      const published = paid as ReturnType<typeof withWebhooks> | null;
      await published?.drain();
      expect(published?.published().map((p) => p.event)).toEqual(hooks.map((h) => h.event));
      records.push(...sim.recorder.records);
      chargers.push({
        chargerId: plan.chargerId,
        version: plan.version,
        connections: 1,
        callsSent: 0,
        webhooks: published?.published() ?? [],
      });
    }
    const replay = createOfflinePipeline();
    for (const step of deliveryOrder(records, { scenario: spec.name, seed: spec.seed, chargers }))
      'frames' in step ? await replay.push(step.frames) : await replay.pushPayments(step.payments);
    await replay.finish();

    const window = { from: spec.start, to: '2030-01-01T00:00:00.000Z', limit: 1e6 };
    const answers = (fs: readonly FindingView[]) =>
      fs.map(({ revision: _, evidence: __, ...answer }) => JSON.stringify(answer)).sort();
    const live = await replay.queries.payments.findings(window);
    expect(live.length).toBeGreaterThan(10);
    expect(answers(live)).toEqual(answers(await offline.pipeline.queries.payments.findings(window)));
    expect([...replay.stores.payments.payments.values()].every((s) => s.lateFacts === 0)).toBe(true);
    // It plays the fleet twice, offline and replayed: a budget like the other whole-pipeline tests.
  }, 60_000);
});
