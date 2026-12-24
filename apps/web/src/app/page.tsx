import Link from 'next/link';
import { BarList } from '../components/bar-list.tsx';
import { LineChart } from '../components/line-chart.tsx';
import { api, loadShown, optional, type Range, rangeFrom, settleAll } from '../lib/api.ts';
import { addDays, dayLabel, domainRows, gapPts, int, pct, pctOf100, reasonLabel } from '../lib/format.ts';

export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The earlier of two YYYY-MM-DD days. */
const earlier = (a: string, b: string): string => (Date.parse(a) <= Date.parse(b) ? a : b);

const presetsFor = (window: Range) => {
  const week2 = addDays(window.from, 7);
  return [
    { label: 'Whole scenario', range: window },
    { label: 'Week 1', range: { from: window.from, to: earlier(week2, window.to) } },
    { label: 'Week 2', range: { from: week2, to: window.to } },
  ].filter((p) => p.range.from < p.range.to);
};

export default async function Dashboard({ searchParams }: Props) {
  let meta: Awaited<ReturnType<typeof api.meta>>;
  try {
    meta = await api.meta();
  } catch (e) {
    return (
      <main className="shell">
        <div className="error">
          The query API is not reachable ({(e as Error).message}). Start the stack with <code>make up</code>.
        </div>
      </main>
    );
  }
  const asked = rangeFrom(await searchParams, meta.defaultRange);
  const { range, notice, data } = await loadShown(asked, meta.defaultRange, (r) =>
    settleAll([
      api.summary(r),
      api.daily(r),
      api.chargers(r),
      api.failures(r, true),
      optional(api.attribution(r)),
    ]),
  );
  const [summary, daily, chargers, failures, who] = data;
  const gap = gapPts(summary.uptimePct, summary.ftcsr);
  const firstAttempts = summary.counts.firstSucceeded + summary.counts.firstFailed;
  const ranked = [...chargers].sort(
    (a, b) => (gapPts(b.uptimePct, b.ftcsr) ?? -1) - (gapPts(a.uptimePct, a.ftcsr) ?? -1),
  );

  return (
    <main className="shell">
      <header className="top">
        <h1>Charge success</h1>
        <span className="sub">
          {dayLabel(range.from)} – {dayLabel(addDays(range.to, -1))} · {chargers.length} simulated chargers
        </span>
      </header>

      <nav className="filters" aria-label="Date range">
        {presetsFor(meta.defaultRange).map((p) => (
          <Link
            key={p.label}
            href={`/?from=${p.range.from}&to=${p.range.to}`}
            aria-current={p.range.from === range.from && p.range.to === range.to}
          >
            {p.label}
          </Link>
        ))}
        <form method="get" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <label htmlFor="from">From</label>
          <input id="from" name="from" type="date" defaultValue={range.from} />
          <label htmlFor="to">to (exclusive)</label>
          <input id="to" name="to" type="date" defaultValue={range.to} />
          <button type="submit">Apply</button>
        </form>
      </nav>
      {notice && (
        <p className="error" role="status" style={{ margin: '0 0 16px' }}>
          Showing the whole scenario instead: {notice}.
        </p>
      )}

      <section className="kpis" aria-label="Headline metrics">
        <div className="card tile hero">
          <div className="label">First-time charge success (FTCSR)</div>
          <div className="value">{pct(summary.ftcsr)}</div>
          <div className="compare">
            of {int(firstAttempts)} first attempts succeeded, while chargers reported{' '}
            <strong>{pctOf100(summary.uptimePct)}</strong> uptime
            {gap !== null && <> — a {gap.toFixed(1)}-point gap</>}.
          </div>
        </div>
        <div className="card tile">
          <div className="label">Reported uptime</div>
          <div className="value">{pctOf100(summary.uptimePct)}</div>
          <div className="note">NEVI formula, per port</div>
        </div>
        <div className="card tile">
          <div className="label">Attempt success</div>
          <div className="value">{pct(summary.attemptSuccessRate)}</div>
          <div className="note">All attempts, retries included</div>
        </div>
        <div className="card tile">
          <div className="label">Driver attempts</div>
          <div className="value">
            {int(summary.counts.succeeded + summary.counts.failed + summary.counts.open)}
          </div>
          <div className="note">{int(summary.counts.failed)} failed</div>
        </div>
      </section>

      <section className="grid2">
        <div className="card">
          <h2>Uptime looks fine. Drivers disagree.</h2>
          <p className="desc">
            Daily reported uptime and first-time charge success, on one percentage scale.
          </p>
          <LineChart
            caption="Daily reported uptime and first-time charge success"
            labels={daily.map((d) => dayLabel(d.day))}
            series={[
              { name: 'Reported uptime', color: 'series-1', values: daily.map((d) => d.uptimePct) },
              {
                name: 'FTCSR',
                color: 'series-2',
                values: daily.map((d) => (d.ftcsr === null ? null : d.ftcsr * 100)),
              },
            ]}
          />
        </div>
        <div className="card">
          <h2>Why first attempts failed</h2>
          <p className="desc">
            Failed first attempts by reason. Each one links back to the frames that decided it.
          </p>
          <BarList
            caption="Failed first attempts by reason"
            unit="failed first attempts"
            rows={failures.map((f) => ({ label: reasonLabel(f.reason), value: f.count }))}
          />
        </div>
      </section>

      {who.ok ? (
        <section className="grid2">
          <div className="card">
            <h2>Who failed</h2>
            <p className="desc">
              Every failed attempt, retries included, attributed to the car, the charger, the power or the
              service, or Unknown with a reason. {int(who.value.failures)} failed attempts,{' '}
              {pct(who.value.unknownShare)} Unknown.
            </p>
            <BarList
              caption="Failed attempts by who failed"
              unit="failed attempts"
              labelHeading="Who failed"
              rows={domainRows(who.value)}
            />
          </div>
          <div className="card">
            <h2>Which rule answered</h2>
            <p className="desc">
              Each answer names the rule that gave it. The eight most used, as shares of every failed attempt.
              Open a charger to see each failure's code, next action and evidence.
            </p>
            <BarList
              caption="Failed attempts by the rule that answered"
              unit="failed attempts"
              labelHeading="Rule"
              rows={who.value.byRule.slice(0, 8).map((r) => ({ label: r.rule, value: r.count }))}
              total={who.value.failures}
            />
          </div>
        </section>
      ) : (
        <section className="card" style={{ marginBottom: 12 }}>
          <h2>Who failed</h2>
          <p className="error" role="status">
            Who failed is unavailable ({who.reason}). The figures above don't depend on it.
          </p>
        </section>
      )}

      <section className="card">
        <h2>Chargers where uptime and success disagree most</h2>
        <p className="desc">
          Sorted by the gap between reported uptime and FTCSR. Open a charger to see its attempts and
          evidence.
        </p>
        <table>
          <thead>
            <tr>
              <th>Charger</th>
              <th className="num">Reported uptime</th>
              <th className="num">FTCSR</th>
              <th className="num">Gap (pts)</th>
              <th className="num">First attempts</th>
              <th className="num">Attempt success</th>
            </tr>
          </thead>
          <tbody>
            {ranked.map((c) => {
              const g = gapPts(c.uptimePct, c.ftcsr);
              return (
                <tr key={c.chargerId}>
                  <td>
                    <Link
                      href={`/chargers/${encodeURIComponent(c.chargerId)}?from=${range.from}&to=${range.to}`}
                    >
                      {c.chargerId}
                    </Link>
                  </td>
                  <td className="num">{pctOf100(c.uptimePct)}</td>
                  <td className="num">{pct(c.ftcsr)}</td>
                  <td className="num">{g === null ? '—' : g.toFixed(1)}</td>
                  <td className="num">{int(c.counts.firstSucceeded + c.counts.firstFailed)}</td>
                  <td className="num">{pct(c.attemptSuccessRate)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <p className="muted" style={{ fontSize: 12, marginTop: 16 }}>
        Policies: success {meta.policies['success']}, first attempt {meta.policies['firstAttempt']},
        attribution {meta.policies['attribution'] ?? '—'}. Definitions: docs/specs/metric-ftcsr.md,
        docs/specs/nevi-uptime.md and docs/specs/fault-attribution.md.
      </p>
    </main>
  );
}
