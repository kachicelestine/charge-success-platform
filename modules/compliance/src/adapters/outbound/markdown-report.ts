import type {
  AfirFigures,
  FeedReport,
  OpenDataReport,
  UkFigures,
} from '../../application/queries/open-data-report.ts';

const pct = (x: number | null): string => (x === null ? '—' : `${(x * 100).toFixed(2)}%`);
const num = (x: number | null, unit = ''): string => (x === null ? '—' : `${x}${unit}`);
const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  row(head),
  row(head.map(() => '---')),
  ...rows.map(row),
];

const isUk = (f: FeedReport): f is FeedReport & { figures: UkFigures } => f.region === 'UK';
const isEu = (f: FeedReport): f is FeedReport & { figures: AfirFigures } => f.region === 'EU';

/**
 * Renders the report as Markdown for `docs/`. It shows only what the report holds: labels, bands
 * and shares. `specs` is the relative path from the report's file to `docs/specs/`.
 */
export const renderOpenDataReportMarkdown = (r: OpenDataReport, options: { specs?: string } = {}): string => {
  const specs = options.specs ?? '../specs/';
  const uk = r.feeds.filter(isUk);
  const eu = r.feeds.filter(isEu);
  const p = r.policies;
  const lines: string[] = [
    '# Public charging open data: reliability and data quality',
    '',
    `Window: ${r.window.from} to ${r.window.to} (UTC, end excluded).`,
    `Policies: \`${p.statusTime}\` (a complete read observes a feed for ${p.carryMinutes} minutes), \`${p.unobservedCause}\`, \`${p.uk}\`, \`${p.afir}\`.`,
    '',
    'Real public open data, measured by this project. The report names no operator and ranks none:',
    'feeds appear under keyed labels in label order, sizes are bands and time is shown as shares.',
    `How each figure is computed: [UK regulation 7](${specs}uk-reliability.md), [EU AFIR data](${specs}eu-afir-data.md), [data quality and unobserved time](${specs}open-data-quality.md).`,
    '',
  ];
  if (r.sources.length > 0)
    lines.push(
      '## Sources',
      '',
      ...r.sources.map((s) => `- ${s.attribution}. Licence: ${s.licence}. Changes: ${s.changes}`),
      '',
    );
  if (uk.length > 0)
    lines.push(
      '## UK: regulation 7 reliability',
      '',
      'Rapid charge points (50 kW and above), inside their access hours. The law counts unknown and',
      "blocked time as reliable; the guidance's formula leaves it out. The target is 99% a year.",
      '',
      ...table(
        ['Feed', 'Rapid EVSEs', 'Law', 'Guidance', 'Reliable only as unknown or blocked', 'Coverage'],
        uk.map((f) => [
          f.label,
          f.figures.rapidEvses,
          pct(f.figures.law),
          pct(f.figures.guidance),
          pct(f.figures.reliableOnlyIfIneligible),
          pct(f.figures.coverage),
        ]),
      ),
      '',
    );
  if (eu.length > 0)
    lines.push(
      '## EU: AFIR Article 20 dynamic data',
      '',
      'Every EVSE published. Completeness is the share of observed time whose status says both',
      'whether the point works and whether it is free. The one-minute update duty is not measurable',
      'by polling.',
      '',
      ...table(
        ['Feed', 'EVSEs', 'Completeness', 'Coverage'],
        eu.map((f) => [f.label, f.evses ?? '—', pct(f.figures.completeness), pct(f.figures.coverage)]),
      ),
      '',
    );
  lines.push(
    '## Unobserved time: whose doing it was',
    '',
    "Shares of each feed's unobserved time. Ours: the collector was not polling (off or asleep) or",
    "could not reach the internet. The feed's: every poll that could have observed it was refused.",
    'Unclear: anything else, such as a timeout, or no poll while the collector was backing off after a',
    'refusal. A feed is never blamed without a refusal.',
    '',
    ...table(
      ['Feed', 'Region', 'Ours', 'not polled', 'not reached', "Feed's", 'Unclear', 'backing off'],
      r.feeds.map((f) => [
        f.label,
        f.region,
        pct(f.unobserved.ours),
        pct(f.unobserved.notPolled),
        pct(f.unobserved.notReached),
        pct(f.unobserved.feed),
        pct(f.unobserved.unclear),
        pct(f.unobserved.backingOff),
      ]),
    ),
    '',
    '## Data quality',
    '',
    ...table(
      [
        'Feed',
        'Polls',
        'Complete',
        'Partial',
        'Failed',
        'Median timestamp age',
        'No timestamp',
        'Timestamp over a day old',
        'EVSEs with issues',
        'Vanished',
      ],
      r.feeds.map((f) => [
        f.label,
        String(f.polls.attempted),
        String(f.polls.complete),
        String(f.polls.partial),
        String(f.polls.failed),
        num(f.freshness.medianAgeMinutes, ' min'),
        pct(f.freshness.withoutTimestamp),
        pct(f.freshness.olderThanADay),
        pct(f.issues.evsesWithIssues),
        pct(f.issues.vanished),
      ]),
    ),
    '',
    "Timestamps are the feed's own. In OCPI a timestamp marks an EVSE's last change, so an old one",
    'may only mean nothing changed: ages are context, not a fault. In DATEX II the timestamp is',
    'optional. Shares are of EVSEs listed, at complete polls.',
    '',
    'Issue onsets per EVSE listed (each issue counts once, when it first appears):',
    '',
    ...r.feeds.map((f) => {
      const kinds = Object.entries(f.issues.onsetsPerEvse).map(([k, v]) => `${k} ${pct(v)}`);
      return `- ${f.label}: ${kinds.length === 0 ? 'none' : kinds.join(', ')}`;
    }),
    '',
    'Failures by kind:',
    '',
    ...r.feeds.map((f) => {
      const kinds = Object.entries(f.polls.byKind).map(([k, n]) => `${k} ${n}`);
      return `- ${f.label}: ${kinds.length === 0 ? 'none' : kinds.join(', ')}`;
    }),
    '',
    '## Basis',
    '',
    ...table(
      ['Feed', 'Facts lost upstream', 'Share of the window with status time settled'],
      r.feeds.map((f) => [f.label, String(f.basis.gaps), pct(f.basis.settled)]),
    ),
  );
  if (r.withoutData > 0) lines.push('', `${r.withoutData} feed(s) in scope were not polled in the window.`);
  return `${lines.join('\n')}\n`;
};
