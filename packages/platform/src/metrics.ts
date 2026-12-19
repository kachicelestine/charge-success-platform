/**
 * A dependency-free Prometheus registry (text exposition format 0.0.4): counters, gauges and
 * fixed-bucket histograms with labels. Enough for RED/USE metrics on every service.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

type Labels = Readonly<Record<string, string>>;
const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
    .join(',');

class Counter {
  readonly values = new Map<string, number>();
  inc(labels: Labels = {}, by = 1): void {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
}
class Gauge {
  readonly values = new Map<string, number>();
  set(value: number, labels: Labels = {}): void {
    this.values.set(key(labels), value);
  }
}
class Histogram {
  readonly series = new Map<string, { counts: number[]; sum: number; count: number }>();
  readonly buckets: readonly number[];
  constructor(buckets: readonly number[]) {
    this.buckets = buckets;
  }
  observe(value: number, labels: Labels = {}): void {
    const k = key(labels);
    const s = this.series.get(k) ?? { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    this.buckets.forEach((b, i) => {
      if (value <= b) s.counts[i] = (s.counts[i] ?? 0) + 1;
    });
    s.sum += value;
    s.count += 1;
    this.series.set(k, s);
  }
}

type Metric = { name: string; help: string } & (
  | { type: 'counter'; m: Counter }
  | { type: 'gauge'; m: Gauge }
  | { type: 'histogram'; m: Histogram }
);

export class MetricsRegistry {
  private readonly metrics: Metric[] = [];
  private readonly prefix: string;
  constructor(prefix: string) {
    this.prefix = prefix;
  }
  counter(name: string, help: string): Counter {
    const m = new Counter();
    this.metrics.push({ name: `${this.prefix}_${name}`, help, type: 'counter', m });
    return m;
  }
  gauge(name: string, help: string): Gauge {
    const m = new Gauge();
    this.metrics.push({ name: `${this.prefix}_${name}`, help, type: 'gauge', m });
    return m;
  }
  histogram(name: string, help: string, buckets: readonly number[]): Histogram {
    const m = new Histogram(buckets);
    this.metrics.push({ name: `${this.prefix}_${name}`, help, type: 'histogram', m });
    return m;
  }
  render(): string {
    const lines: string[] = [];
    for (const metric of this.metrics) {
      lines.push(`# HELP ${metric.name} ${metric.help}`, `# TYPE ${metric.name} ${metric.type}`);
      if (metric.type === 'histogram') {
        for (const [k, s] of metric.m.series) {
          const sep = k ? `${k},` : '';
          for (const [i, b] of metric.m.buckets.entries()) {
            lines.push(`${metric.name}_bucket{${sep}le="${b}"} ${s.counts[i] ?? 0}`);
          }
          lines.push(`${metric.name}_bucket{${sep}le="+Inf"} ${s.count}`);
          lines.push(
            `${metric.name}_sum${k ? `{${k}}` : ''} ${s.sum}`,
            `${metric.name}_count${k ? `{${k}}` : ''} ${s.count}`,
          );
        }
      } else {
        for (const [k, v] of metric.m.values) lines.push(`${metric.name}${k ? `{${k}}` : ''} ${v}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/** Latency buckets in milliseconds, tuned for a sub-20 ms p99 gateway SLO. */
export const LATENCY_MS_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 250, 1000] as const;

/**
 * Event-loop delay (a USE saturation signal for a Node service): how late timers fire because the
 * loop was busy. Every frame or batch queued behind busy work waits at least this long, so on the
 * gateway it is the queueing part of the latency added to charging traffic. Published as
 * `<prefix>_event_loop_delay_ms{quantile="0.5"|"0.99"|"max"}` over each interval, then reset.
 */
export const trackEventLoopDelay = (metrics: MetricsRegistry, intervalMs = 5_000): (() => void) => {
  const gauge = metrics.gauge('event_loop_delay_ms', 'Event-loop delay over the last interval');
  const resolutionMs = 10;
  const h = monitorEventLoopDelay({ resolution: resolutionMs });
  h.enable();
  // Node records the whole time between samples, so an idle loop reads ≈ the resolution (measured on
  // Node 26: min 10.19 ms at resolution 10). Subtract it to publish the delay alone.
  const delay = (ns: number) => Math.max(0, ns / 1e6 - resolutionMs);
  const timer = setInterval(() => {
    if (h.count > 0) {
      gauge.set(delay(h.percentile(50)), { quantile: '0.5' });
      gauge.set(delay(h.percentile(99)), { quantile: '0.99' });
      gauge.set(delay(h.max), { quantile: 'max' });
    }
    h.reset();
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    h.disable();
  };
};
