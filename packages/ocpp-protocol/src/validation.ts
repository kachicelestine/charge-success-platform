import { err, ok, type Result } from '@csp/shared-kernel';
import { Ajv, type ValidateFunction } from 'ajv';
import type { Schema } from './schemas/builders.ts';
import { V16_SCHEMAS } from './schemas/v16.ts';
import { V201_SCHEMAS } from './schemas/v201.ts';
import type { OcppVersion } from './versions.ts';

export type PayloadKind = 'request' | 'response';
export type SchemaViolation = {
  readonly kind: 'SchemaViolation';
  readonly action: string;
  readonly payloadKind: PayloadKind;
  readonly errors: readonly string[];
};
/** `validated`: a schema exists and passed. `unvalidated`: no schema for this action (passed through). */
export type ValidationOutcome = 'validated' | 'unvalidated';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const registry = (version: OcppVersion): Record<string, { request: Schema; response: Schema }> =>
  // 2.1 is a superset of 2.0.1 for every message this platform reads.
  version === '1.6' ? V16_SCHEMAS : V201_SCHEMAS;

/**
 * Validates payloads at the edge: every external input is checked against its schema.
 * Validators are compiled lazily and cached.
 */
export const createPayloadValidator = () => {
  const ajv = new Ajv({ allErrors: false, strict: true, coerceTypes: false });
  ajv.addFormat('date-time', RFC3339);
  const cache = new Map<string, ValidateFunction>();

  const compiled = (version: OcppVersion, action: string, kind: PayloadKind): ValidateFunction | null => {
    const key = `${version}/${action}/${kind}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const schemas = registry(version)[action];
    if (!schemas) return null;
    const fn = ajv.compile(schemas[kind]);
    cache.set(key, fn);
    return fn;
  };

  return {
    validate(
      version: OcppVersion,
      action: string,
      kind: PayloadKind,
      payload: unknown,
    ): Result<ValidationOutcome, SchemaViolation> {
      const fn = compiled(version, action, kind);
      if (!fn) return ok('unvalidated');
      if (fn(payload)) return ok('validated');
      return err({
        kind: 'SchemaViolation',
        action,
        payloadKind: kind,
        errors: (fn.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`),
      });
    },
    knownActions: (version: OcppVersion): readonly string[] => Object.keys(registry(version)),
  };
};
export type PayloadValidator = ReturnType<typeof createPayloadValidator>;
