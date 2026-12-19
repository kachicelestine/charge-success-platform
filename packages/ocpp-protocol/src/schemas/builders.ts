/** Tiny JSON Schema builders so the message schemas below stay readable. Draft-07, as Ajv defaults to. */
export type Schema = Readonly<Record<string, unknown>>;

export const str = (maxLength?: number): Schema =>
  maxLength ? { type: 'string', maxLength } : { type: 'string' };
export const dateTime: Schema = { type: 'string', format: 'date-time' };
export const int = (minimum?: number): Schema =>
  minimum === undefined ? { type: 'integer' } : { type: 'integer', minimum };
export const num: Schema = { type: 'number' };
export const bool: Schema = { type: 'boolean' };
export const enumOf = (...values: readonly string[]): Schema => ({ type: 'string', enum: values });
export const arr = (items: Schema, minItems = 0): Schema => ({ type: 'array', items, minItems });
/** OCPP allows vendor extensions (`customData`), and a passive mirror must not reject them. */
export const obj = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema => ({
  type: 'object',
  properties: { ...required, ...optional },
  required: Object.keys(required),
  additionalProperties: true,
});
export const EMPTY: Schema = obj({});
