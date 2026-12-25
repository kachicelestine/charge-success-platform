import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  actionLabel,
  answerLabel,
  countedRows,
  domainRows,
  matchedLabel,
  minutesLabel,
  money,
  moneyList,
  paymentKindLabel,
  paymentKindRows,
  portLabel,
  reasonLabel,
  recommendationLabel,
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

describe('money', () => {
  it("divides minor units by the currency's own decimals", () => {
    expect(money(77_300, 'GBP')).toBe('£773.00');
    expect(money(741_708, 'GBP')).toBe('£7,417.08');
    expect(money(500, 'JPY')).toBe('JP¥500');
    expect(money(0, 'EUR')).toBe('€0.00');
  });

  it('joins currencies, and shows a dash for none', () => {
    expect(moneyList([])).toBe('—');
    expect(
      moneyList([
        { currency: 'GBP', minor: 1200 },
        { currency: 'EUR', minor: 450 },
      ]),
    ).toBe('£12.00 + €4.50');
  });
});

describe('who pays labels', () => {
  it('says what an open finding asks for, and nothing when the money is back', () => {
    expect(recommendationLabel({ refundMinor: 1000, releaseMinor: 0 }, 'GBP')).toBe('Refund £10.00');
    expect(recommendationLabel({ refundMinor: 200, releaseMinor: 4800 }, 'GBP')).toBe(
      'Refund £2.00, Release £48.00',
    );
    expect(recommendationLabel({ refundMinor: 0, releaseMinor: 0 }, 'GBP')).toBe('Nothing to move');
  });

  it('names every rule and match method, and passes unknown codes through', () => {
    for (const k of ['DoubleHold', 'ChargedForFailedAttempt', 'CaptureExceedsHold', 'StaleHold'])
      expect(paymentKindLabel(k)).not.toBe(k);
    expect(paymentKindLabel('SomethingNew')).toBe('SomethingNew');
    expect(matchedLabel('evse-time')).toBe('by port and time');
    expect(matchedLabel('none')).toBe('no attempt found');
  });

  it('ranks open findings by rule, leaves out rules with none open, and is empty when nothing is open', () => {
    const byKind = [
      { kind: 'DoubleHold', open: 2, resolved: 0 },
      { kind: 'ChargedForFailedAttempt', open: 0, resolved: 3 },
      { kind: 'CaptureExceedsHold', open: 1, resolved: 0 },
      { kind: 'StaleHold', open: 5, resolved: 1 },
    ];
    expect(paymentKindRows({ open: 8, byKind })).toEqual([
      { label: 'Hold not settled', value: 5 },
      { label: 'Card held twice', value: 2 },
      { label: 'Captured more than the hold', value: 1 },
    ]);
    expect(paymentKindRows({ open: 0, byKind: byKind.map((k) => ({ ...k, open: 0 })) })).toEqual([]);
  });
});
