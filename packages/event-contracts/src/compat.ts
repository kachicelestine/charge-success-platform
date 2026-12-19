import type { JsonSchema } from './schemas/builders.ts';

/**
 * Compatibility rules for an evolving `.v1` topic. Topics are replayed from the start,
 * and producers and consumers deploy independently, so changes must be FULL_TRANSITIVE:
 * new consumers read old data, and old consumers read new data.
 *
 * Allowed: add an optional property; add a value to an enum or a variant to a union
 * marked `x-extensible` (consumers are tolerant readers); edit descriptions.
 * Breaking: remove a property, make a property required, change a type, remove or
 * (non-extensible) add an enum value, remove a union variant, close an open object.
 */
export type Break = { readonly path: string; readonly rule: string };

const types = (s: JsonSchema): string =>
  s.type === undefined ? '' : (Array.isArray(s.type) ? [...s.type] : [s.type as string]).sort().join('|');

const variantKey = (s: JsonSchema, i: number): string => {
  const props = s.properties ?? {};
  for (const tag of ['type', 'kind']) {
    const c = props[tag]?.const;
    if (c !== undefined) return `${tag}=${c}`;
  }
  return `#${i}`;
};

export const compareSchemas = (before: JsonSchema, after: JsonSchema, path = '$'): Break[] => {
  const breaks: Break[] = [];
  const add = (rule: string, at = path) => breaks.push({ path: at, rule });

  if (types(before) !== types(after))
    add(`type changed: ${types(before) || 'any'} → ${types(after) || 'any'}`);
  if (before.const !== after.const) add(`const changed: ${String(before.const)} → ${String(after.const)}`);
  if (before.format !== after.format)
    add(`format changed: ${String(before.format)} → ${String(after.format)}`);

  if (before.enum || after.enum) {
    const b = new Set(before.enum ?? []);
    const a = new Set(after.enum ?? []);
    for (const v of b) if (!a.has(v)) add(`enum value removed: ${String(v)}`);
    if (!before['x-extensible'])
      for (const v of a) if (!b.has(v)) add(`enum value added to a closed enum: ${String(v)}`);
  }

  if (before.additionalProperties !== false && after.additionalProperties === false)
    add('object closed to unknown properties');

  const bProps = before.properties ?? {};
  const aProps = after.properties ?? {};
  const bReq = new Set(before.required ?? []);
  const aReq = new Set(after.required ?? []);
  for (const name of Object.keys(bProps)) {
    const next = aProps[name];
    if (!next) {
      add(`property removed: ${name}`);
      continue;
    }
    breaks.push(...compareSchemas(bProps[name] as JsonSchema, next, `${path}.${name}`));
  }
  for (const name of aReq) if (!bReq.has(name)) add(`property became required: ${name}`);

  if (before.items && after.items) breaks.push(...compareSchemas(before.items, after.items, `${path}[]`));
  else if (before.items || after.items) add('array items changed');

  if (before.oneOf || after.oneOf) {
    const b = new Map((before.oneOf ?? []).map((s, i) => [variantKey(s, i), s] as const));
    const a = new Map((after.oneOf ?? []).map((s, i) => [variantKey(s, i), s] as const));
    for (const [key, s] of b) {
      const next = a.get(key);
      if (!next) add(`union variant removed: ${key}`);
      else breaks.push(...compareSchemas(s, next, `${path}<${key}>`));
    }
    if (!before['x-extensible'])
      for (const key of a.keys()) if (!b.has(key)) add(`variant added to a closed union: ${key}`);
  }
  return breaks;
};
