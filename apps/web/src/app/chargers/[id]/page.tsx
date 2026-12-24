import Link from 'next/link';
import { api, type Failure, loadShown, optional, rangeFrom, settleAll } from '../../../lib/api.ts';
import {
  actionLabel,
  addDays,
  answerLabel,
  dayLabel,
  int,
  portLabel,
  reasonLabel,
} from '../../../lib/format.ts';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const time = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });

/** Diagnostics' answer for one failed attempt, or why there is none (yet). */
function WhoFailed({ failure, available }: { failure: Failure | undefined; available: boolean }) {
  if (!available) return <span className="muted">unavailable</span>;
  if (!failure) return <span className="muted">waiting for diagnosis</span>;
  // A disclosure, not a title tooltip: keyboard and touch users can open it too.
  return (
    <details className="answer">
      <summary>
        {answerLabel(failure)}
        <br />
        <span className="muted" style={{ fontSize: 12 }}>
          {actionLabel(failure.nextAction)}
        </span>
      </summary>
      <p className="muted">
        rule <code>{failure.rule}</code>
        <br />
        {failure.policyVersion}, revision {failure.revision}
        <br />
        evidence <code>{failure.evidence.join(', ')}</code>
      </p>
    </details>
  );
}

export default async function ChargerPage({ params, searchParams }: Props) {
  const { id: raw } = await params;
  const id = decodeURIComponent(raw);
  const meta = await api.meta();
  const asked = rangeFrom(await searchParams, meta.defaultRange);
  const [shown, ports] = await Promise.all([
    loadShown(asked, meta.defaultRange, (r) =>
      settleAll([api.attempts(id, r), optional(api.failureCases(r, { chargerId: id }))]),
    ),
    api.ports(id),
  ]);
  const {
    range,
    notice,
    data: [attempts, failures],
  } = shown;
  const answers = new Map((failures.ok ? failures.value : []).map((f) => [f.attemptId, f]));
  const failed = attempts.filter((a) => a.status === 'Failed').length;

  return (
    <main className="shell">
      <p>
        <Link href={`/?from=${range.from}&to=${range.to}`}>← Fleet</Link>
      </p>
      <header className="top">
        <h1>{id}</h1>
        <span className="sub">
          {dayLabel(range.from)} – {dayLabel(addDays(range.to, -1))} · {int(attempts.length)} attempts,{' '}
          {int(failed)} failed · times in UTC
        </span>
      </header>
      {notice && (
        <p className="error" role="status" style={{ margin: '12px 0 0' }}>
          Showing the whole scenario instead: {notice}.
        </p>
      )}

      <section className="card" style={{ margin: '16px 0 12px' }}>
        <h2>Ports</h2>
        <p className="desc">What each port last reported. Reported state is what uptime is computed from.</p>
        <table>
          <thead>
            <tr>
              <th>Port (EVSE)</th>
              <th>Uptime state</th>
              <th>Reported status</th>
              <th>Since</th>
            </tr>
          </thead>
          <tbody>
            {ports.map((p) => (
              <tr key={p.evseId}>
                <td>{p.evseId}</td>
                <td>{p.state}</td>
                <td>{p.reported ?? '—'}</td>
                <td>{time(p.since)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>Attempts</h2>
        {!failures.ok && (
          <p className="error" role="status">
            Who failed is unavailable ({failures.reason}). The attempts below don't depend on it.
          </p>
        )}
        <p className="desc">
          Newest first. Evidence lists the charger-event sequence numbers that decided each outcome; the raw
          frames are kept in the ingestion evidence store. Who failed is diagnostics' answer for each failed
          attempt, with the next action; open it for the rule, revision and the evidence behind it.
        </p>
        <table>
          <thead>
            <tr>
              <th>Started</th>
              <th>Port</th>
              <th>Trigger</th>
              <th>Outcome</th>
              <th>Reason</th>
              <th>Who failed</th>
              <th className="num">Energy (kWh)</th>
              <th className="num">Charging (min)</th>
              <th>Evidence</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((a) => (
              <tr key={a.attemptId}>
                <td>{time(a.startedAt)}</td>
                <td>{portLabel(a.evseId)}</td>
                <td>
                  {a.trigger}
                  {a.first ? '' : ' (retry)'}
                </td>
                <td>
                  <span
                    className={`status ${a.status === 'Succeeded' ? 'ok' : a.status === 'Failed' ? 'bad' : 'open'}`}
                  >
                    {a.status}
                  </span>
                </td>
                <td>{reasonLabel(a.failureReason)}</td>
                <td>
                  {a.status === 'Failed' ? (
                    <WhoFailed failure={answers.get(a.attemptId)} available={failures.ok} />
                  ) : (
                    '—'
                  )}
                </td>
                <td className="num">{(a.energyWh / 1000).toFixed(1)}</td>
                <td className="num">{(a.chargingDurationMs / 60_000).toFixed(0)}</td>
                <td>
                  <code>
                    {a.evidence.slice(0, 6).join(', ')}
                    {a.evidence.length > 6 ? ', …' : ''}
                  </code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
