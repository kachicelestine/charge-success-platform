import { Ajv, type ValidateFunction } from 'ajv';
import { TOPICS, type Topic } from './schemas/index.ts';
import type { TopicPayloads } from './types.ts';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export type ContractViolation = {
  readonly kind: 'ContractViolation';
  readonly topic: Topic;
  readonly errors: readonly string[];
};

/** Validates messages crossing a context boundary, on both the producing and the consuming side. */
export const createContractValidator = () => {
  const ajv = new Ajv({ allErrors: false, strict: false });
  ajv.addFormat('date-time', RFC3339);
  ajv.addKeyword('x-extensible');
  const compiled = new Map<Topic, ValidateFunction>();
  const fn = (topic: Topic): ValidateFunction => {
    let v = compiled.get(topic);
    if (!v) {
      v = ajv.compile(TOPICS[topic]);
      compiled.set(topic, v);
    }
    return v;
  };
  return {
    /** Narrows an unknown message to the topic's payload type, or explains why it does not conform. */
    check<T extends Topic>(
      topic: T,
      value: unknown,
    ): { ok: true; value: TopicPayloads[T] } | { ok: false; error: ContractViolation } {
      const v = fn(topic);
      if (v(value)) return { ok: true, value: value as TopicPayloads[T] };
      return {
        ok: false,
        error: {
          kind: 'ContractViolation',
          topic,
          errors: (v.errors ?? [])
            .slice(0, 5)
            .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`),
        },
      };
    },
  };
};
export type ContractValidator = ReturnType<typeof createContractValidator>;
