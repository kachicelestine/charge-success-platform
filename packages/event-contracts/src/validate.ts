import { Ajv, type ValidateFunction } from 'ajv';
import type { JsonSchema } from './schemas/builders.ts';
import { TOPICS, type Topic } from './schemas/index.ts';
import type { TopicPayloads } from './types.ts';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export type ContractViolation = {
  readonly kind: 'ContractViolation';
  readonly topic: Topic;
  readonly errors: readonly string[];
};

/**
 * The schema a tolerant reader checks: an `x-extensible` enum accepts any string, because a producer
 * may add values to it without a new topic version (`compat.ts`). Everything else is as strict as
 * the producer's schema.
 */
const tolerant = (s: JsonSchema): JsonSchema => {
  const { enum: _values, ...open } = s;
  return {
    ...(s['x-extensible'] ? open : s),
    ...(s.properties && {
      properties: Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, tolerant(v)])),
    }),
    ...(s.items && { items: tolerant(s.items) }),
    ...(s.oneOf && { oneOf: s.oneOf.map(tolerant) }),
  };
};

type Checked<T extends Topic> =
  { ok: true; value: TopicPayloads[T] } | { ok: false; error: ContractViolation };

/** Validates messages crossing a context boundary, on both the producing and the consuming side. */
export const createContractValidator = () => {
  const ajv = new Ajv({ allErrors: false, strict: false });
  ajv.addFormat('date-time', RFC3339);
  ajv.addKeyword('x-extensible');
  const compiled = new Map<string, ValidateFunction>();
  const fn = (topic: Topic, open: boolean): ValidateFunction => {
    const key = `${open ? 'read' : 'check'}:${topic}`;
    let v = compiled.get(key);
    if (!v) {
      // The tolerant copy drops its $id: Ajv refuses two schemas under one id.
      const { $id: _id, ...copy } = tolerant(TOPICS[topic]);
      v = ajv.compile(open ? copy : TOPICS[topic]);
      compiled.set(key, v);
    }
    return v;
  };
  const run = <T extends Topic>(v: ValidateFunction, topic: T, value: unknown): Checked<T> => {
    if (v(value)) return { ok: true, value: value as TopicPayloads[T] };
    return {
      ok: false,
      error: {
        kind: 'ContractViolation',
        topic,
        errors: (v.errors ?? []).slice(0, 5).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`),
      },
    };
  };
  return {
    /** Narrows an unknown message to the topic's payload type, or explains why it does not conform. */
    check: <T extends Topic>(topic: T, value: unknown): Checked<T> => run(fn(topic, false), topic, value),
    /**
     * As `check`, for a tolerant reader: a value an `x-extensible` enum doesn't list yet passes, so
     * a field typed as that enum may hold a string outside its TypeScript union. Map it defensively.
     * Producers use `check`, so they only ever publish the values they know.
     */
    read: <T extends Topic>(topic: T, value: unknown): Checked<T> => run(fn(topic, true), topic, value),
  };
};
export type ContractValidator = ReturnType<typeof createContractValidator>;
