'use client';
import { useState } from 'react';

/**
 * Ranked horizontal bars, one hue (the parts are compared, not identified). Bars are 16px thick
 * with a 4px rounded data end, square at the baseline, value at the tip. Each row is a button:
 * hover, focus or a tap (touch screens have no hover) shows the share. The table view carries
 * every value. Shares are of `total` when given (rows that are only the top of a longer list),
 * otherwise of the rows' sum.
 */
export function BarList({
  rows,
  unit,
  caption,
  labelHeading = 'Reason',
  total: whole,
  empty = 'No failures in this range.',
}: {
  rows: { label: string; value: number }[];
  unit: string;
  caption: string;
  /** The table view's first column heading. */
  labelHeading?: string;
  /** What shares are of, when the rows leave some out. */
  total?: number;
  /** What to say when there is nothing to show. */
  empty?: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.value));
  const total = whole ?? rows.reduce((s, r) => s + r.value, 0);
  if (rows.length === 0 || total === 0) return <p className="muted">{empty}</p>;
  return (
    <div>
      <ul aria-label={caption} style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {rows.map((r, i) => (
          <li key={r.label} style={{ position: 'relative' }}>
            <button
              type="button"
              onPointerEnter={() => setActive(i)}
              onPointerLeave={() => setActive(null)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
              onClick={() => setActive((a) => (a === i ? null : i))}
              aria-label={`${r.label}: ${r.value} ${unit}, ${((r.value / total) * 100).toFixed(0)}%`}
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(120px, 42%) 1fr',
                alignItems: 'center',
                gap: 10,
                padding: '5px 0',
                width: '100%',
                border: 0,
                background: 'none',
                color: 'inherit',
                font: 'inherit',
                textAlign: 'left',
                cursor: 'default',
              }}
            >
              <span style={{ fontSize: 13 }}>{r.label}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  style={{
                    width: `${(r.value / max) * 82}%`,
                    minWidth: 2,
                    height: 16,
                    background: 'var(--bar)',
                    borderRadius: '0 4px 4px 0',
                    opacity: active === null || active === i ? 1 : 0.55,
                  }}
                />
                <span style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                  {r.value}
                </span>
              </span>
            </button>
            {active === i && (
              <span className="tooltip" style={{ right: 0, top: -30 }} role="status">
                <span className="v">{((r.value / total) * 100).toFixed(1)}%</span>{' '}
                <span className="n">of {unit}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
      <details className="tableview">
        <summary>Table view</summary>
        <table>
          <thead>
            <tr>
              <th>{labelHeading}</th>
              <th className="num">Count</th>
              <th className="num">Share</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                <td className="num">{r.value}</td>
                <td className="num">{((r.value / total) * 100).toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
