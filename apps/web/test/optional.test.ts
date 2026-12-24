import { describe, expect, it } from 'vitest';
import { optional, Refused } from '../src/lib/api.ts';

describe('optional', () => {
  it('passes a value through', async () => {
    expect(await optional(Promise.resolve(3))).toEqual({ ok: true, value: 3 });
  });

  it('still throws a refused range, so the page falls back to the scenario window', async () => {
    await expect(optional(Promise.reject(new Refused(400, 'range too long')))).rejects.toBeInstanceOf(
      Refused,
    );
  });

  it("with onRefused 'unavailable', a refusal of its own makes only its part unavailable", async () => {
    const capped = new Refused(
      400,
      'the range holds 1000000 or more failed attempts: ask for a shorter range',
    );
    expect(await optional(Promise.reject(capped), { onRefused: 'unavailable' })).toEqual({
      ok: false,
      reason: 'HTTP 400: the range holds 1000000 or more failed attempts: ask for a shorter range',
    });
  });

  it('makes only its part unavailable when the route is missing or the read fails', async () => {
    expect(await optional(Promise.reject(new Refused(404, 'Not Found')))).toEqual({
      ok: false,
      reason: 'HTTP 404: Not Found',
    });
    expect(await optional(Promise.reject(new Error('/v1/failures → HTTP 500')))).toEqual({
      ok: false,
      reason: '/v1/failures → HTTP 500',
    });
  });
});
