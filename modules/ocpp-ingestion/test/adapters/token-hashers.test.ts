import { describe, expect, it } from 'vitest';
import { base32, hmacTokenHasher } from '../../src/adapters/outbound/hmac-token-hasher.ts';
import { simulatedPseudonym } from '../../src/adapters/outbound/simulated-token-hasher.ts';

const PEPPER = 'test-pepper-0123456789';

describe('base32', () => {
  it('matches the RFC 4648 test vectors, in lower case without padding', () => {
    const vectors = {
      '': '',
      f: 'my',
      fo: 'mzxq',
      foo: 'mzxw6',
      foob: 'mzxw6yq',
      fooba: 'mzxw6ytb',
      foobar: 'mzxw6ytboi',
    };
    for (const [input, out] of Object.entries(vectors))
      expect(base32(new TextEncoder().encode(input))).toBe(out);
  });
});

describe('hmacTokenHasher', () => {
  it('hashes a token as before: tk_ and 128 bits of HMAC-SHA256 in hex', () => {
    expect(hmacTokenHasher(PEPPER).hash('TAG-1')).toMatch(/^tk_[0-9a-f]{32}$/);
  });

  it('gives a pseudonym digest as lowercase base32 of the whole HMAC, keyed by the pepper', () => {
    const a = hmacTokenHasher(PEPPER);
    const digest = a.pseudonym('csp-vehicle-id/v1|mac:00005E005301');
    expect(digest).toMatch(/^[a-z2-7]{52}$/); // 256 bits, RFC 4648 alphabet, no padding
    expect(a.pseudonym('csp-vehicle-id/v1|mac:00005E005301')).toBe(digest);
    expect(a.pseudonym('csp-vehicle-id/v1|mac:00005E005302')).not.toBe(digest);
    expect(hmacTokenHasher(`${PEPPER}-other`).pseudonym('csp-vehicle-id/v1|mac:00005E005301')).not.toBe(
      digest,
    );
  });

  it('refuses a short pepper', () => {
    expect(() => hmacTokenHasher('short')).toThrow(/at least 16/);
  });
});

describe('simulatedPseudonym', () => {
  it('is deterministic lowercase base32, long enough for every pseudonym form', () => {
    expect(simulatedPseudonym('x')).toMatch(/^[a-z2-7]{13}$/);
    expect(simulatedPseudonym('x')).toBe(simulatedPseudonym('x'));
    expect(simulatedPseudonym('x')).not.toBe(simulatedPseudonym('y'));
  });
});
