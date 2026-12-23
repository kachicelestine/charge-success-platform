import { describe, expect, it } from 'vitest';
import { ConfigError, type EnvReader, readConfig } from '../src/config.ts';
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
