import { describe, expect, it } from 'vitest';
import { ConfigError, type EnvReader, readConfig } from '../src/config.ts';
import { pendingTopics, type TopicSpec, waitForTopics } from '../src/kafka.ts';
import { createLogger } from '../src/logger.ts';
import { MetricsRegistry, trackEventLoopDelay } from '../src/metrics.ts';
import { assertIdentifier, type Sql, waitForDatabase } from '../src/postgres.ts';

describe('readConfig', () => {
  it('reads typed values with defaults', () => {
    const cfg = readConfig(
      (env) => ({ port: env.int('PORT', 8080), brokers: env.list('BROKERS'), on: env.bool('ON', false) }),
      {
        BROKERS: 'a:9092, b:9092',
        ON: 'true',
      },
    );
    expect(cfg).toEqual({ port: 8080, brokers: ['a:9092', 'b:9092'], on: true });
  });

  it('fails fast listing every problem at once', () => {
    const attempt = () =>
      readConfig(
        (env) => ({ url: env.str('DATABASE_URL'), port: env.int('PORT'), pepper: env.secret('PEPPER', 16) }),
        {
          PORT: 'eighty',
          PEPPER: 'short',
        },
      );
    expect(attempt).toThrow(ConfigError);
    expect(attempt).toThrow(
      /DATABASE_URL is required[\s\S]*PORT must be an integer[\s\S]*PEPPER must be at least 16/,
    );
  });

  it('refuses a retired variable that is still set, naming its replacement', () => {
    const build = (env: EnvReader) => {
      env.retired('OLD_PATH', 'NEW_PATHS');
      return { paths: env.list('NEW_PATHS', 'a') };
    };
    expect(readConfig(build, {})).toEqual({ paths: ['a'] });
    expect(readConfig(build, { OLD_PATH: '' })).toEqual({ paths: ['a'] });
    expect(() => readConfig(build, { OLD_PATH: 'b', NEW_PATHS: 'b' })).toThrow(
      'OLD_PATH is no longer read; set NEW_PATHS instead',
    );
  });
});

describe('MetricsRegistry', () => {
  it('renders Prometheus text format with labels, escaping and cumulative buckets', () => {
    const m = new MetricsRegistry('csp');
    m.counter('frames_total', 'Frames').inc({ dir: 'in"x' }, 2);
    m.gauge('connections', 'Open connections').set(3);
    const h = m.histogram('latency_ms', 'Latency', [1, 5]);
    h.observe(0.5);
    h.observe(3);
    h.observe(9);
    const text = m.render();
    expect(text).toContain('# TYPE csp_frames_total counter\ncsp_frames_total{dir="in\\"x"} 2');
    expect(text).toContain('csp_connections 3');
    expect(text).toContain('csp_latency_ms_bucket{le="1"} 1');
    expect(text).toContain('csp_latency_ms_bucket{le="5"} 2');
    expect(text).toContain('csp_latency_ms_bucket{le="+Inf"} 3');
    expect(text).toContain('csp_latency_ms_sum 12.5');
  });
});

describe('trackEventLoopDelay', () => {
  it('publishes p50, p99 and max loop delay per interval, in milliseconds', async () => {
    const metrics = new MetricsRegistry('t');
    const stop = trackEventLoopDelay(metrics, 200);
    await new Promise((r) => setTimeout(r, 30)); // let sampling start: a delay needs a previous sample
    const busyUntil = performance.now() + 40;
    while (performance.now() < busyUntil) {
      // block the loop for 40 ms: the first interval (0–200 ms) must report it
    }
    await new Promise((r) => setTimeout(r, 220));
    stop();
    const text = metrics.render();
    for (const q of ['0.5', '0.99', 'max']) {
      expect(text).toMatch(new RegExp(`t_event_loop_delay_ms\\{quantile="${q}"\\} [0-9.]+`));
    }
    const max = Number(/quantile="max"\} ([0-9.]+)/.exec(text)?.[1]);
    expect(max).toBeGreaterThanOrEqual(15); // 40 ms busy, minus the 10 ms resolution, with slack
    expect(max).toBeLessThan(10_000);
  });
});

describe('assertIdentifier', () => {
  it('rejects anything that could inject SQL', () => {
    expect(assertIdentifier('charging')).toBe('charging');
    expect(() => assertIdentifier('x; DROP TABLE y')).toThrow();
  });
});

describe('waitForDatabase', () => {
  const log = createLogger('test', 'silent');
  /** A database that refuses `failures` times, on a virtual clock advanced by `sleep`. */
  const flaky = (failures: number) => {
    let t = 0;
    let calls = 0;
    const sleeps: number[] = [];
    const db = {
      query: async () => {
        calls++;
        if (calls <= failures) throw new Error('connect ECONNREFUSED');
        return { rows: [], rowCount: 1 };
      },
    } as unknown as Sql;
    const clock = {
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    };
    return { db, clock, sleeps, calls: () => calls };
  };

  it('retries with capped exponential backoff until the database answers', async () => {
    const f = flaky(7);
    await waitForDatabase(f.db, log, f.clock);
    expect(f.calls()).toBe(8);
    expect(f.sleeps).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  it('gives up at the deadline with the last reason', async () => {
    const f = flaky(Number.POSITIVE_INFINITY);
    await expect(waitForDatabase(f.db, log, { ...f.clock, timeoutMs: 10_000 })).rejects.toThrow(
      /not reachable after \d+ attempts: connect ECONNREFUSED/,
    );
    expect(f.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
  });
});

describe('pendingTopics', () => {
  const spec = (topic: string, partitions = 2): TopicSpec => ({ topic, partitions, replicationFactor: 1 });
  const led = (n: number, leader = 1) => Array.from({ length: n }, () => ({ partitionErrorCode: 0, leader }));

  it('names a topic the broker does not list yet', () => {
    expect(
      pendingTopics([spec('a'), spec('b')], new Set(['a']), [{ name: 'a', partitions: led(2) }]),
    ).toEqual(['b']);
  });

  it('names a listed topic until every partition shows, each with a leader and no error', () => {
    const listed = new Set(['a', 'b', 'c']);
    const metadata = [
      { name: 'a', partitions: led(1) },
      { name: 'b', partitions: [...led(1), { partitionErrorCode: 0, leader: -1 }] },
      { name: 'c', partitions: [...led(1), { partitionErrorCode: 5, leader: 1 }] },
    ];
    expect(pendingTopics([spec('a'), spec('b'), spec('c')], listed, metadata)).toEqual(['a', 'b', 'c']);
  });

  it('is empty once every topic shows in full', () => {
    expect(
      pendingTopics([spec('a'), spec('b', 6)], new Set(['a', 'b']), [
        { name: 'b', partitions: led(6) },
        { name: 'a', partitions: led(2) },
      ]),
    ).toEqual([]);
  });
});

describe('waitForTopics', () => {
  /**
   * `pending` answers from a script, one entry per poll, and each poll takes `pollMs` of a virtual
   * clock, or the time left if that is less, as a request bounded by it would; `sleep` advances it.
   */
  const scripted = (answers: readonly (readonly string[])[], pollMs = 0) => {
    let t = 0;
    let polls = 0;
    const sleeps: number[] = [];
    const given: number[] = [];
    return {
      pending: async (remainingMs: () => number) => {
        given.push(remainingMs());
        t += Math.min(pollMs, remainingMs());
        return answers[Math.min(polls++, answers.length - 1)] ?? [];
      },
      clock: {
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
      },
      sleeps,
      given,
      polls: () => polls,
      elapsed: () => t,
    };
  };

  it('returns at once when nothing is pending', async () => {
    const s = scripted([[]]);
    await waitForTopics(s.pending, s.clock);
    expect(s.polls()).toBe(1);
    expect(s.sleeps).toEqual([]);
  });

  it('polls until the broker shows every topic', async () => {
    const s = scripted([['a', 'b'], ['b'], []]);
    await waitForTopics(s.pending, { ...s.clock, intervalMs: 100 });
    expect(s.polls()).toBe(3);
    expect(s.sleeps).toEqual([100, 100]);
  });

  it('gives up after the timeout, naming the topics still missing', async () => {
    const s = scripted([['attempts.v1', 'signals.v1']]);
    await expect(waitForTopics(s.pending, { ...s.clock, intervalMs: 250, timeoutMs: 1_000 })).rejects.toThrow(
      'topics created but not visible after 1000 ms: attempts.v1, signals.v1',
    );
    expect(s.elapsed()).toBe(1_000);
  });

  it('counts slow polls against the timeout, and bounds each by the time left', async () => {
    const s = scripted([['a']], 400);
    await expect(waitForTopics(s.pending, { ...s.clock, intervalMs: 250, timeoutMs: 1_000 })).rejects.toThrow(
      'not visible after 1000 ms: a',
    );
    // Polls at 0 (400 ms), 650 (350 ms left, so 350 ms): over at exactly 1,000 ms.
    expect(s.given).toEqual([1_000, 350]);
    expect(s.sleeps).toEqual([250]);
    expect(s.elapsed()).toBe(1_000);
  });
});
