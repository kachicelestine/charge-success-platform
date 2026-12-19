/** JSON Schema (draft-07) builders. The compatibility checker understands exactly this subset. */
export type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchema;
  readonly enum?: readonly (string | number)[];
  readonly const?: string | number;
  readonly oneOf?: readonly JsonSchema[];
  readonly minimum?: number;
  readonly format?: string;
  readonly description?: string;
  readonly title?: string;
  readonly $id?: string;
  readonly $schema?: string;
  /** Marks an enum or oneOf that may grow: consumers must ignore values they do not know (tolerant reader). */
  readonly 'x-extensible'?: boolean;
};

export const str: JsonSchema = { type: 'string' };
export const nstr: JsonSchema = { type: ['string', 'null'] };
export const time: JsonSchema = { type: 'string', format: 'date-time' };
export const ntime: JsonSchema = { type: ['string', 'null'], format: 'date-time' };
export const int: JsonSchema = { type: 'integer' };
export const nat: JsonSchema = { type: 'integer', minimum: 0 };
export const nint: JsonSchema = { type: ['integer', 'null'] };
export const num: JsonSchema = { type: 'number' };
export const nnum: JsonSchema = { type: ['number', 'null'] };
export const bool: JsonSchema = { type: 'boolean' };
export const lit = (value: string): JsonSchema => ({ const: value });
export const oneOfStr = (values: readonly string[], extensible = false): JsonSchema =>
  extensible ? { type: 'string', enum: values, 'x-extensible': true } : { type: 'string', enum: values };
export const arr = (items: JsonSchema): JsonSchema => ({ type: 'array', items });
/** Tolerant reader: every object allows unknown properties, so optional fields can be added safely. */
export const obj = (
  required: Record<string, JsonSchema>,
  optional: Record<string, JsonSchema> = {},
): JsonSchema => ({
  type: 'object',
  properties: { ...required, ...optional },
  required: Object.keys(required),
  additionalProperties: true,
});
export const union = (variants: readonly JsonSchema[]): JsonSchema => ({
  oneOf: variants,
  'x-extensible': true,
});
