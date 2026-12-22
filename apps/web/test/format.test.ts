import { describe, expect, it } from 'vitest';
import { portLabel, reasonLabel } from '../src/lib/format.ts';

describe('reasonLabel', () => {
  it('names an attempt that never became a transaction without assuming it was a plug-in', () => {
    expect(reasonLabel('NoTransaction')).toBe('Never started charging');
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
