import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { FaultDomain } from '../../src/domain/attribution.ts';
import { isNoFault, MREC_CODES, meaningOf, OCPP_FAULT_CODES } from '../../src/domain/mrec.ts';

/** The mapping spec, found by walking up: the test also runs from a copy of this package (Stryker). */
const spec = (): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const file = join(dir, 'docs', 'specs', 'mrec-mapping.md');
    if (existsSync(file)) return readFileSync(file, 'utf8');
    const up = dirname(dir);
    if (up === dir) throw new Error('docs/specs/mrec-mapping.md not found above the test');
    dir = up;
  }
};

/** The rows of the first table after a heading, as cells. */
const table = (doc: string, heading: string): string[][] => {
  const from = doc.indexOf(heading);
  if (from < 0) throw new Error(`no heading ${heading}`);
  const lines = doc.slice(from).split('\n');
  const start = lines.findIndex((l) => l.startsWith('|'));
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    rows.push(
      line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim()),
    );
  }
  return rows;
};

/** The spec's words for a domain: either side and nobody both blame no single side. */
const domainOf = (cell: string): FaultDomain | null => {
  const word = /^(Vehicle|Charger|Power|Service)\b/.exec(cell)?.[1];
  if (word) return word as FaultDomain;
  if (/^(either side|nobody)/.test(cell)) return null;
  throw new Error(`unreadable domain: ${cell}`);
};

describe('the MREC tables match the mapping spec', () => {
  const doc = spec();

  it('every MREC code the spec recognises, with its name and domain, and no other', () => {
    const rows = table(doc, '## 2. MREC codes recognised by v1');
    const fromSpec = Object.fromEntries(
      rows.map(([code = '', name = '', domain = '']) => [code, { name, domain: domainOf(domain) }]),
    );
    expect(MREC_CODES).toEqual(fromSpec);
    expect(Object.keys(fromSpec)).toHaveLength(14);
  });

  it('every OCPP code the spec maps, with its MREC code and domain, and no other', () => {
    const rows = table(doc, '## 3. OCPP error codes');
    const fromSpec: Record<string, { mrec: string | null; domain: FaultDomain | null }> = {};
    for (const [codes = '', mrec = '', domain = ''] of rows)
      for (const [, code] of codes.matchAll(/`([A-Za-z]+)`/g))
        fromSpec[code as string] = { mrec: mrec === 'none' ? null : mrec, domain: domainOf(domain) };
    expect(OCPP_FAULT_CODES).toEqual(fromSpec);
    expect(Object.keys(fromSpec)).toHaveLength(13);
  });
});

describe('meaningOf: what a reported fault means', () => {
  it('an MREC code in the vendor or tech code wins; one the table lacks blames no single side', () => {
    expect(meaningOf('OtherError', 'CX003')).toEqual({ mrec: 'CX003', domain: 'Charger' });
    expect(meaningOf('UnderVoltage', 'CX004')).toEqual({ mrec: 'CX004', domain: null });
  });

  it('a vendor code only shaped like MREC is not one: the OCPP code decides', () => {
    for (const vendor of ['XCX003', 'CX0030', 'CX03', 'cx003'])
      expect(meaningOf('UnderVoltage', vendor)).toEqual({ mrec: 'CX006', domain: 'Power' });
  });

  it("a code the tables don't know, or none at all, means nothing known", () => {
    expect(meaningOf('OtherError', 'VX-17')).toBeNull();
    expect(meaningOf(null, null)).toBeNull();
    expect(meaningOf('toString', null)).toBeNull();
  });

  it('NoError and no code at all are no fault; any other code is one', () => {
    expect([isNoFault(null), isNoFault('NoError'), isNoFault('OtherError'), isNoFault('')]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
