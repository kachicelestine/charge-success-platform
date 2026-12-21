'use client';
import { type KeyboardEvent, type PointerEvent, useState } from 'react';
import { useWidth } from './use-width.ts';

export type Series = { name: string; color: 'series-1' | 'series-2'; values: (number | null)[] };

const H = 240;
const M = { top: 14, right: 150, bottom: 28, left: 40 };
const TICKS = [0, 25, 50, 75, 100];

/**
 * Daily percentages on one 0–100 axis (never two scales). 2px lines, end dots with a surface ring,
 * direct labels at the line ends plus a legend, a crosshair tooltip listing every series, and a
 * table view, so no value is reachable only by hovering. Keyboard and screen-reader users get the
 * crosshair as a slider over the days (arrows, Home, End) whose value text reads every series.
 */
export function LineChart({
  labels,
  series,
  caption,
}: {
  labels: string[];
  series: Series[];
  caption: string;
}) {
  const [ref, width] = useWidth<HTMLElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(100, width - M.left - M.right);
  const x = (i: number) => M.left + (labels.length <= 1 ? plotW / 2 : (i / (labels.length - 1)) * plotW);
  const y = (v: number) => M.top + (1 - v / 100) * H;

  const path = (values: (number | null)[]) =>
    values
      .map((v, i) =>
        v === null
          ? null
          : `${i === 0 || values[i - 1] === null ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`,
      )
      .filter(Boolean)
      .join(' ');

  const ends = series.map((s) => {
    let i = s.values.length - 1;
    while (i >= 0 && s.values[i] === null) i--;
    return { s, i, v: i >= 0 ? (s.values[i] ?? null) : null };
  });
  // Keep end labels apart without detaching them from their lines.
  const labelY = ends.map((e) => (e.v === null ? 0 : y(e.v)));
  if (labelY.length === 2 && Math.abs((labelY[0] ?? 0) - (labelY[1] ?? 0)) < 30) {
    const [a = 0, b = 0] = labelY;
    const mid = (a + b) / 2;
    labelY[0] = a <= b ? mid - 15 : mid + 15;
    labelY[1] = a <= b ? mid + 15 : mid - 15;
  }

  const pick = (clientX: number, rect: DOMRect) => {
    const px = clientX - rect.left - M.left;
    const i = Math.round((px / plotW) * (labels.length - 1));
    setHover(Math.min(labels.length - 1, Math.max(0, i)));
  };
  const last = labels.length - 1;
  const onKey = (e: KeyboardEvent<SVGRectElement>) => {
    const next: Record<string, (h: number | null) => number> = {
      ArrowRight: (h) => Math.min(last, (h ?? -1) + 1),
      ArrowUp: (h) => Math.min(last, (h ?? -1) + 1),
      ArrowLeft: (h) => Math.max(0, (h ?? labels.length) - 1),
      ArrowDown: (h) => Math.max(0, (h ?? labels.length) - 1),
      Home: () => 0,
      End: () => last,
    };
    const move = next[e.key];
    if (!move) return;
    e.preventDefault();
    setHover(move);
  };
  const fmt = (v: number | null) => (v === null ? '—' : `${v.toFixed(1)}%`);
  const valueText = (i: number) =>
    `${labels[i]}: ${series.map((s) => `${s.name} ${fmt(s.values[i] ?? null)}`).join(', ')}`;
  const step = Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor(plotW / 70))));

  return (
    <figure ref={ref} aria-label={caption} style={{ position: 'relative', margin: 0 }}>
      <div className="legend" aria-hidden="true">
        {series.map((s) => (
          <span key={s.name}>
            <span className="key" style={{ background: `var(--${s.color})` }} />
            {s.name}
          </span>
        ))}
      </div>
      <svg width={width} height={H + M.top + M.bottom}>
        <title>{caption}</title>
        {TICKS.map((t) => (
          <g key={t}>
            <line
              x1={M.left}
              x2={M.left + plotW}
              y1={y(t)}
              y2={y(t)}
              stroke={t === 0 ? 'var(--axis)' : 'var(--grid)'}
              strokeWidth={1}
            />
            <text
              x={M.left - 8}
              y={y(t) + 4}
              textAnchor="end"
              fontSize={11}
              fill="var(--text-2)"
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {t}%
            </text>
          </g>
        ))}
        {labels.map((l, i) =>
          i % step === 0 || i === labels.length - 1 ? (
            <text key={l} x={x(i)} y={H + M.top + 18} textAnchor="middle" fontSize={11} fill="var(--text-2)">
              {l}
            </text>
          ) : null,
        )}
        {hover !== null && (
          <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + H} stroke="var(--axis)" strokeWidth={1} />
        )}
        {series.map((s) => (
          <path
            key={s.name}
            d={path(s.values)}
            fill="none"
            stroke={`var(--${s.color})`}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {ends.map((e, k) =>
          e.v === null ? null : (
            <g key={e.s.name}>
              <circle
                cx={x(e.i)}
                cy={y(e.v)}
                r={4}
                fill={`var(--${e.s.color})`}
                stroke="var(--surface)"
                strokeWidth={2}
              />
              <text x={x(e.i) + 10} y={(labelY[k] ?? 0) + 4} fontSize={12} fill="var(--text)">
                <tspan fontWeight={600}>{fmt(e.v)}</tspan>
                <tspan fill="var(--text-2)"> {e.s.name}</tspan>
              </text>
            </g>
          ),
        )}
        {hover !== null &&
          series.map((s) => {
            const v = s.values[hover];
            return v === null || v === undefined ? null : (
              <circle
                key={s.name}
                cx={x(hover)}
                cy={y(v)}
                r={4}
                fill={`var(--${s.color})`}
                stroke="var(--surface)"
                strokeWidth={2}
              />
            );
          })}
        <rect
          x={M.left}
          y={M.top}
          width={plotW}
          height={H}
          fill="transparent"
          tabIndex={0}
          role="slider"
          aria-label="Day"
          aria-valuemin={0}
          aria-valuemax={last}
          aria-valuenow={hover ?? last}
          aria-valuetext={valueText(hover ?? last)}
          onPointerMove={(e: PointerEvent<SVGRectElement>) =>
            pick(e.clientX, e.currentTarget.getBoundingClientRect())
          }
          onPointerLeave={() => setHover(null)}
          onFocus={() => setHover((h) => h ?? last)}
          onBlur={() => setHover(null)}
          onKeyDown={onKey}
        />
      </svg>
      {hover !== null && (
        <div
          className="tooltip"
          style={{ left: Math.min(x(hover) + 12, width - 190), top: M.top + 24 }}
          role="status"
        >
          <div className="n" style={{ marginBottom: 4 }}>
            {labels[hover]}
          </div>
          {series.map((s) => (
            <div className="row" key={s.name}>
              <span
                className="key"
                style={{ display: 'inline-block', width: 12, height: 2, background: `var(--${s.color})` }}
              />
              <span className="v">{fmt(s.values[hover] ?? null)}</span>
              <span className="n">{s.name}</span>
            </div>
          ))}
        </div>
      )}
      <details className="tableview">
        <summary>Table view</summary>
        <table>
          <thead>
            <tr>
              <th>Day</th>
              {series.map((s) => (
                <th key={s.name} className="num">
                  {s.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {labels.map((l, i) => (
              <tr key={l}>
                <td>{l}</td>
                {series.map((s) => (
                  <td key={s.name} className="num">
                    {fmt(s.values[i] ?? null)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
