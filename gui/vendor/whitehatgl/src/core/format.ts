/** Number formatting helpers for axes, status text and error messages. */

const PREFIXES: Record<number, string> = { [-9]: 'n', [-6]: 'µ', [-3]: 'm', 0: '', 3: 'k', 6: 'M', 9: 'G' };

/** Power-of-1000 exponent (clamped to n..G) that suits a value of this magnitude. */
export function engExponent(maxAbs: number): number {
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) return 0;
  const e = Math.floor(Math.log10(maxAbs) / 3) * 3;
  return Math.max(-9, Math.min(9, e));
}

export function engPrefix(exp: number): string {
  return PREFIXES[exp] ?? '';
}

/** Formats e.g. 100250000, 'Hz' as '100.25 MHz'. */
export function formatEng(value: number, unit = '', digits = 5): string {
  if (!Number.isFinite(value)) return String(value);
  const exp = engExponent(Math.abs(value));
  const scaled = value / 10 ** exp;
  const text = Number(scaled.toPrecision(digits)).toString();
  const suffix = `${engPrefix(exp)}${unit}`;
  return suffix ? `${text} ${suffix}` : text;
}

/**
 * "Nice" tick positions (multiples of 1, 2 or 5 times a power of ten) covering
 * [min, max] with roughly `target` ticks.
 */
export function niceTicks(min: number, max: number, target: number): { values: number[]; step: number } {
  const span = max - min;
  if (!(span > 0) || !Number.isFinite(span)) return { values: [min], step: 1 };
  const raw = span / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * mag;
  const values: number[] = [];
  const first = Math.ceil(min / step - 1e-9);
  const last = Math.floor(max / step + 1e-9);
  for (let i = first; i <= last; i++) values.push(i * step);
  return { values, step };
}

/** Formats a tick value scaled by 10^exp with just enough decimals to distinguish `step`. */
export function formatTick(value: number, step: number, exp: number): string {
  const scale = 10 ** exp;
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step / scale) - 1e-9)));
  const text = (value / scale).toFixed(decimals);
  return text === '-0' || /^-0\.0*$/.test(text) ? text.slice(1) : text;
}
