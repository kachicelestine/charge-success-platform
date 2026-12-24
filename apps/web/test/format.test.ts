import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  actionLabel,
  answerLabel,
  countedRows,
  domainRows,
  minutesLabel,
  portLabel,
  reasonLabel,
} from '../src/lib/format.ts';

describe('reasonLabel', () => {
  it('names the missing transaction, not a plug-in or an absence of charging', () => {
    expect(reasonLabel('NoTransaction')).toBe('No transaction reported');
  });

  it('shows a dash for no reason and passes unknown codes through unchanged', () => {
    expect(reasonLabel(null)).toBe('—');
    expect(reasonLabel('SomethingNew')).toBe('SomethingNew');
  });
});

describe('portLabel', () => {
  it('shows a dash for port 0, the whole station, and the number otherwise', () => {
    expect(portLabel(0)).toBe('—');
    expect(portLabel(2)).toBe('2');
  });
});

describe('answerLabel', () => {
  const answer = (domain: string, unknownReason: string | null, mrecCode: string | null) => ({
    domain,
    unknownReason,
    mrecCode,
  });

  it('names the side, with its MREC code when one applies', () => {
    expect(answerLabel(answer('Power', null, 'CX006'))).toBe('Power · CX006');
    expect(answerLabel(answer('Vehicle', null, null))).toBe('Vehicle');
  });

  it('says why an answer is Unknown, and keeps the code of a fault that blames neither side', () => {
    expect(answerLabel(answer('Unknown', 'ConflictingEvidence', null))).toBe('Unknown: conflicting evidence');
    expect(answerLabel(answer('Unknown', 'FaultCodeEitherSide', 'CX002'))).toBe(
      'Unknown: a fault code that blames either side · CX002',
    );
    expect(answerLabel(answer('Unknown', 'SomethingNew', null))).toBe('Unknown: SomethingNew');
  });
});

describe('actionLabel', () => {
  it('reads every next action the policy names, and passes a new one through', () => {
    for (const a of [
      'CheckAuthorization',
      'CheckSiteSupply',
      'RemoteReset',
      'RemoteResetThenTechnician',
      'ReviewOperatorCommand',
      'NoChargerAction',
      'WatchForRepeats',
    ])
      expect(ACTIONS[a]).toBeDefined();
    expect(actionLabel('RemoteResetThenTechnician')).toBe('Remote reset, then a technician');
    expect(actionLabel('SomethingNew')).toBe('SomethingNew');
  });
});

describe('domainRows', () => {
  const none = { Vehicle: 0, Charger: 0, Power: 0, Service: 0, Unknown: 0 };

  it('gives no rows when nothing failed, so the chart shows its empty state instead of 0 of 0', () => {
    expect(domainRows({ failures: 0, byDomain: none })).toEqual([]);
  });

  it('gives every domain, largest first, zeros included, when something failed', () => {
    const rows = domainRows({ failures: 3, byDomain: { ...none, Power: 2, Vehicle: 1 } });
    expect(rows.map((r) => r.label)).toEqual(['Power', 'Vehicle', 'Charger', 'Service', 'Unknown']);
    expect(rows.map((r) => r.value)).toEqual([2, 1, 0, 0, 0]);
  });
});

describe('countedRows', () => {
  const none = {
    NoFailureCase: 0,
    NotPowerOrVehicle: 0,
    ConflictingAnswers: 0,
    StillOpen: 0,
    NotFollowedByUp: 0,
    AfterAnotherOutage: 0,
  };

  it('gives no rows when no outage stayed counted, so the chart shows its empty state', () => {
    expect(countedRows(none)).toEqual([]);
  });

  it('names every reason, largest first, and passes an unknown one through', () => {
    const rows = countedRows({ ...none, NotPowerOrVehicle: 5, NoFailureCase: 2, SomethingNew: 1 });
    expect(rows.slice(0, 3)).toEqual([
      { label: 'No direct power or vehicle answer', value: 5 },
      { label: 'No failed attempt under way', value: 2 },
      { label: 'SomethingNew', value: 1 },
    ]);
    expect(rows).toHaveLength(7);
  });
});

describe('minutesLabel', () => {
  it('shows minutes to one decimal place at most, with thousands separators', () => {
    expect(minutesLabel(889 * 60_000)).toBe('889 min');
    expect(minutesLabel(90_000)).toBe('1.5 min');
    expect(minutesLabel(10_849.5 * 60_000)).toBe('10,849.5 min');
  });
});
