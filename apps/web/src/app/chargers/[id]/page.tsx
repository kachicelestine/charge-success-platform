import Link from 'next/link';
import {
  api,
  type Failure,
  loadShown,
  optional,
  type PaymentFinding,
  rangeFrom,
  STANDING_LIMIT,
  settleAll,
} from '../../../lib/api.ts';
import {
  actionLabel,
  addDays,
  answerLabel,
  dayLabel,
  int,
  matchedLabel,
  money,
  paymentKindLabel,
  portLabel,
  reasonLabel,
  recommendationLabel,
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

/** One payment finding's hold, match and evidence, behind a disclosure like who failed's. */
function PaymentDetail({ f }: { f: PaymentFinding }) {
  const m = (minor: number) => money(minor, f.currency);
  return (
    <details className="answer">
      <summary>
        <code>{f.paymentRef}</code>
      </summary>
      <p className="muted">
        held {m(f.hold.authorisedMinor)}, captured {m(f.hold.capturedMinor)}, released{' '}
        {m(f.hold.releasedMinor)}, refunded {m(f.hold.refundedMinor)}, still held {m(f.hold.openMinor)}
        <br />
        attempt {f.attempt.attemptId ? <code>{f.attempt.attemptId}</code> : 'none'}
        {f.attempt.status ? `, ${f.attempt.status}` : ''}
        {f.attempt.energyWh !== null ? `, ${(f.attempt.energyWh / 1000).toFixed(1)} kWh` : ''}
        <br />
        due by {time(f.deadline)} · {f.policyVersion}, revision {f.revision}
        <br />
        payment events <code>{f.evidence.paymentEventIds.length}</code>, charger events{' '}
        <code>{f.evidence.chargerEventSeqs.join(', ') || '—'}</code>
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
      settleAll([
        api.attempts(id, r),
        optional(api.failureCases(r, { chargerId: id })),
        optional(api.standingPaymentFindings(r, id)),
      ]),
    ),
    api.ports(id),
  ]);
  const {
    range,
    notice,
    data: [attempts, failures, payments],
  } = shown;
  const answers = new Map((failures.ok ? failures.value : []).map((f) => [f.attemptId, f]));
  // A withdrawn finding no longer applies (a later fact showed the hold was settled right), so the
  // page asks only for open and resolved ones.
  const standing = payments.ok ? payments.value.findings : [];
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

      <section className="card" style={{ marginBottom: 12 }}>
        <h2>Payments</h2>
        {payments.ok ? (
          <>
            <p className="desc">
              Card holds at this charger that broke a payment rule, newest first: what went wrong, the money
              to move, and the attempt the hold paid for. Open a reference for the hold's totals and evidence.
            </p>
            {payments.value.truncated && (
              <p className="muted" role="status">
                Showing the newest {int(STANDING_LIMIT)} open and the newest {int(STANDING_LIMIT)} resolved
                findings: older ones in this range are not listed. Ask for a shorter range to see them.
              </p>
            )}
            {standing.length === 0 ? (
              <p className="muted">No card hold at this charger broke a payment rule in this range.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Held</th>
                    <th>Port</th>
                    <th>Finding</th>
                    <th>Status</th>
                    <th>To do</th>
                    <th>Attempt matched</th>
                    <th>Payment reference</th>
                  </tr>
                </thead>
                <tbody>
                  {standing.map((f) => (
                    <tr key={f.findingId}>
                      <td>{time(f.placedAt)}</td>
                      <td>{f.attempt.evseId === null ? '—' : portLabel(f.attempt.evseId)}</td>
                      <td>{paymentKindLabel(f.kind)}</td>
                      <td>
                        <span className={`status ${f.status === 'Open' ? 'bad' : 'ok'}`}>{f.status}</span>
                      </td>
                      <td>{recommendationLabel(f.recommendation, f.currency)}</td>
                      <td>{matchedLabel(f.attempt.matchedBy)}</td>
                      <td>
                        <PaymentDetail f={f} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        ) : (
          <p className="error" role="status">
            Who pays is unavailable ({payments.reason}). The attempts below don't depend on it.
          </p>
        )}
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
