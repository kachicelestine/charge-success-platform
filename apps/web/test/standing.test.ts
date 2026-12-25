import { describe, expect, it } from 'vitest';
import { mergeStanding, type PaymentFinding } from '../src/lib/api.ts';

const finding = (findingId: string, placedAt: string, status: PaymentFinding['status']) =>
  ({ findingId, placedAt, status }) as PaymentFinding;

describe('mergeStanding', () => {
  it('lists open and resolved findings as one, newest hold first, ties by finding id as the API does', () => {
    const open = [finding('f-3', '2026-03-02T10:00:00.000Z', 'Open')];
    const resolved = [
      finding('f-1', '2026-03-03T09:00:00.000Z', 'Resolved'),
      finding('f-4', '2026-03-02T10:00:00.000Z', 'Resolved'),
      finding('f-2', '2026-03-01T08:00:00.000Z', 'Resolved'),
    ];
    const { findings, truncated } = mergeStanding(open, resolved, 200);
    expect(findings.map((f) => f.findingId)).toEqual(['f-1', 'f-4', 'f-3', 'f-2']);
    expect(truncated).toBe(false);
  });

  it('says the list is cut when either status came back full, so an empty page never claims no finding', () => {
    const full = [
      finding('f-1', '2026-03-01T08:00:00.000Z', 'Resolved'),
      finding('f-2', '2026-03-01T07:00:00.000Z', 'Resolved'),
    ];
    expect(mergeStanding([], full, 2).truncated).toBe(true);
    expect(
      mergeStanding(
        full.map((f) => ({ ...f, status: 'Open' as const })),
        [],
        2,
      ).truncated,
    ).toBe(true);
    expect(mergeStanding([], full.slice(0, 1), 2).truncated).toBe(false);
  });
});
