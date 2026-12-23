import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MIN_LABEL_KEY_LENGTH } from '@csp/compliance';
import { ConfigError, readConfig } from '@csp/platform';
import type { Instant } from '@csp/shared-kernel';
import { runReport } from './run.ts';

const committed = (name: string): string =>
  fileURLToPath(new URL(`../../open-data-collector/feeds/${name}`, import.meta.url));

/** An ISO 8601 instant with a zone, so a window means the same everywhere. */
const instant = (name: string, v: string | undefined): Instant => {
  const t = v !== undefined && /(Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : Number.NaN;
  if (Number.isNaN(t))
    throw new ConfigError(`--${name} must be an ISO 8601 instant with a zone, e.g. 2026-12-23T00:00:00Z`);
  return t as Instant;
};

try {
  const { values } = parseArgs({
    // `pnpm start -- --data …` forwards the separator too (pnpm 12): accept both forms.
    args: process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--')),
    options: {
      data: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      uk: { type: 'string', default: committed('uk.json') },
      eu: { type: 'string', default: committed('eu.json') },
    },
  });
  if (values.data === undefined || values.out === undefined)
    throw new ConfigError('Usage: --data <collector data dir> --from <instant> --to <instant> --out <dir>');
  // No default key: a report labelled with a known key would not be anonymous (ADR 0014, decision 5).
  const { labelKey } = readConfig((e) => ({ labelKey: e.secret('REPORT_LABEL_KEY', MIN_LABEL_KEY_LENGTH) }));
  const done = await runReport({
    dataDir: values.data,
    catalogues: { UK: values.uk, EU: values.eu },
    from: instant('from', values.from),
    to: instant('to', values.to),
    outDir: values.out,
    labelKey,
  });
  console.error(
    `Report written to ${values.out}: ${done.report.feeds.length} feeds, ${done.report.withoutData} without data, ` +
      `${done.facts} facts replayed, ${done.invalid} rejected.`,
  );
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exitCode = 1;
}
