/**
 * Parameter schemas.
 *
 * Every node type and view type declares its parameters with these specs. The
 * same specs drive validation (so a bad command is rejected before it touches
 * the running pipeline) and self-description (so an agent can discover what it
 * is allowed to set, in what units and ranges, without reading the source).
 */

export type ParamSpec =
  | {
      type: 'number';
      default: number;
      min?: number;
      max?: number;
      integer?: boolean;
      unit?: string;
      doc: string;
      /** Extra constraint; return an error message or null. Not serialized. */
      check?: (v: number) => string | null;
    }
  | { type: 'enum'; default: string; values: readonly string[]; doc: string }
  | { type: 'boolean'; default: boolean; doc: string }
  | { type: 'string'; default: string; maxLength?: number; doc: string }
  | {
      type: 'json';
      default: unknown;
      doc: string;
      /** Structural validation; return an error message or null. Not serialized. */
      check?: (v: unknown) => string | null;
    };

export type ParamSpecs = Record<string, ParamSpec>;
export type Params = Record<string, unknown>;

/** Returns an error message for an invalid value, or null if it is acceptable. */
export function checkValue(spec: ParamSpec, v: unknown): string | null {
  switch (spec.type) {
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return `expected a finite number, got ${describe(v)}`;
      if (spec.integer && !Number.isInteger(v)) return `expected an integer, got ${v}`;
      if (spec.min !== undefined && v < spec.min) return `${v} is below the minimum ${spec.min}${unitSuffix(spec.unit)}`;
      if (spec.max !== undefined && v > spec.max) return `${v} is above the maximum ${spec.max}${unitSuffix(spec.unit)}`;
      return spec.check ? spec.check(v) : null;
    }
    case 'enum':
      if (typeof v !== 'string' || !spec.values.includes(v)) {
        return `expected one of ${spec.values.map((s) => `'${s}'`).join(', ')}, got ${describe(v)}`;
      }
      return null;
    case 'boolean':
      return typeof v === 'boolean' ? null : `expected true or false, got ${describe(v)}`;
    case 'string':
      if (typeof v !== 'string') return `expected a string, got ${describe(v)}`;
      if (spec.maxLength !== undefined && v.length > spec.maxLength) return `string is longer than ${spec.maxLength} characters`;
      return null;
    case 'json':
      return spec.check ? spec.check(v) : null;
  }
}

function unitSuffix(unit: string | undefined): string {
  return unit ? ` ${unit}` : '';
}

function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'object') return 'an object';
  return String(v);
}

/** A fresh object holding every parameter's default. */
export function defaultParams(specs: ParamSpecs): Params {
  const out: Params = {};
  for (const [name, spec] of Object.entries(specs)) out[name] = structuredClone(spec.default);
  return out;
}

export type ValidateResult = { ok: true; params: Params } | { ok: false; errors: string[] };

/**
 * Validates a partial parameter object against `specs` and merges it over
 * `base`. Unknown names and out-of-range values are errors; nothing is coerced.
 */
export function validateParams(specs: ParamSpecs, input: unknown, base: Params): ValidateResult {
  if (input === undefined || input === null) return { ok: true, params: { ...base } };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [`params must be an object, got ${describe(input)}`] };
  }
  const out: Params = { ...base };
  const errors: string[] = [];
  for (const [name, value] of Object.entries(input as Params)) {
    // Own properties only: names like 'constructor' or '__proto__' must not
    // resolve to something inherited from Object.prototype.
    const spec = Object.hasOwn(specs, name) ? specs[name] : undefined;
    if (!spec) {
      const valid = Object.keys(specs);
      errors.push(`unknown param '${name}' (valid params: ${valid.length ? valid.join(', ') : 'none'})`);
      continue;
    }
    const err = checkValue(spec, value);
    if (err) errors.push(`param '${name}': ${err}`);
    else out[name] = structuredClone(value);
  }
  return errors.length ? { ok: false, errors } : { ok: true, params: out };
}

/** JSON-safe description of a set of parameter specs (drops validator functions). */
export function publicParamSpecs(specs: ParamSpecs): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec)) if (typeof v !== 'function') copy[k] = v;
    out[name] = copy;
  }
  return out;
}
