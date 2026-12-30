/**
 * Colormaps for intensity displays (the waterfall).
 *
 * Each map is a short list of hand-placed control points, linearly
 * interpolated in sRGB into a 256-entry RGBA8 lookup table that the shader
 * samples with LINEAR filtering. These are this library's own curves, chosen
 * by eye for a dark UI; they are not copies of any published table.
 */

export const COLORMAPS = ['signal', 'inferno', 'gray'] as const;
export type ColormapName = (typeof COLORMAPS)[number];

/** [position in 0..1, r, g, b] with channels in 0..255. Positions strictly increase from 0 to 1. */
type Stop = readonly [number, number, number, number];

const STOPS: Record<ColormapName, readonly Stop[]> = {
  // Noise floor stays dark and cool; signals climb through the spectrum to white-hot.
  signal: [
    [0.0, 5, 7, 22], // near-black navy
    [0.14, 14, 26, 92], // deep navy-blue
    [0.3, 22, 84, 196], // blue
    [0.45, 12, 186, 224], // cyan
    [0.6, 52, 204, 96], // green
    [0.74, 236, 222, 44], // yellow
    [0.88, 232, 58, 34], // red
    [1.0, 255, 255, 255], // white
  ],
  // Perceptually ordered warm ramp: black, violet, magenta-red, orange, pale yellow.
  inferno: [
    [0.0, 0, 0, 5],
    [0.18, 38, 10, 82], // deep purple
    [0.38, 118, 26, 110], // purple-magenta
    [0.56, 192, 46, 80], // magenta-red
    [0.74, 238, 112, 30], // orange
    [0.88, 250, 186, 46], // amber
    [1.0, 252, 248, 172], // pale yellow
  ],
  gray: [
    [0.0, 0, 0, 0],
    [1.0, 255, 255, 255],
  ],
};

const cache = new Map<string, Uint8Array>();

/** RGBA8 lookup table with `size` entries (alpha 255). Cached; do not mutate the result. */
export function colormapLUT(name: ColormapName, size = 256): Uint8Array {
  const key = `${name}:${size}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const stops = STOPS[name];
  const out = new Uint8Array(size * 4);
  let seg = 0;
  for (let i = 0; i < size; i++) {
    const t = size > 1 ? i / (size - 1) : 0;
    while (seg < stops.length - 2 && t > stops[seg + 1][0]) seg++;
    const a = stops[seg];
    const b = stops[Math.min(seg + 1, stops.length - 1)];
    const span = b[0] - a[0];
    const f = span > 0 ? Math.min(1, Math.max(0, (t - a[0]) / span)) : 0;
    out[i * 4] = Math.round(a[1] + (b[1] - a[1]) * f);
    out[i * 4 + 1] = Math.round(a[2] + (b[2] - a[2]) * f);
    out[i * 4 + 2] = Math.round(a[3] + (b[3] - a[3]) * f);
    out[i * 4 + 3] = 255;
  }
  cache.set(key, out);
  return out;
}

/** CSS color of the map at t in [0, 1] (for legends and overlays). */
export function colormapCss(name: ColormapName, t: number): string {
  const lut = colormapLUT(name);
  const i = Math.round(Math.min(1, Math.max(0, t)) * 255) * 4;
  return `rgb(${lut[i]}, ${lut[i + 1]}, ${lut[i + 2]})`;
}
