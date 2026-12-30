/**
 * 2D overlay drawing: titles, grid lines, tick labels and axis captions.
 *
 * Every cell has a transparent 2D canvas above the shared GL canvas. It is
 * redrawn only when something it shows changes (resize, params, frame type,
 * error state), never per data frame.
 *
 * Coordinates here are DEVICE pixels of the cell's overlay canvas with the
 * origin at the top-left and y pointing DOWN (CSS/canvas convention). The
 * workspace converts the same rectangles to GL viewports, whose y origin is
 * the bottom of the GL canvas.
 */

import { engExponent, engPrefix, formatTick, niceTicks } from '../core/format';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Space reserved around the plot rectangle for labels, in CSS pixels. */
export const MARGIN = { left: 46, right: 8, top: 18, bottom: 20 } as const;

export const THEME = {
  background: '#0b0f14',
  /** The background as GL clear color components. */
  backgroundRGB: [11 / 255, 15 / 255, 20 / 255] as const,
  text: '#9fb0c0',
  dim: 'rgba(159, 176, 192, 0.6)',
  grid: 'rgba(159, 176, 192, 0.09)',
  axis: 'rgba(159, 176, 192, 0.22)',
  frame: 'rgba(159, 176, 192, 0.26)',
  error: '#ff8a7a',
  marker: '#e9c46a',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  /** CSS px. */
  fontSize: 11,
} as const;

/** What a view draws its overlay with. Rects are cell-local device px, y down. */
export interface OverlayFrame {
  ctx: CanvasRenderingContext2D;
  /** Device pixels per CSS pixel. */
  dpr: number;
  /** Overlay canvas size in device px. */
  width: number;
  height: number;
  /** The plot rectangle (cell minus margins). */
  plot: Rect;
  /** The part of the plot the view draws data into (e.g. a centered square for scatter). */
  content: Rect;
}

/** CSS px to device px. */
export function dp(o: OverlayFrame, css: number): number {
  return Math.round(css * o.dpr);
}

export function setFont(o: OverlayFrame): void {
  o.ctx.font = `${Math.round(THEME.fontSize * o.dpr)}px ${THEME.fontFamily}`;
}

/** Clears the canvas and resets the drawing state to device-pixel space. */
export function beginOverlay(o: OverlayFrame): void {
  const ctx = o.ctx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, o.width, o.height);
  ctx.lineWidth = 1;
  setFont(o);
}

/** A 1-device-px rectangle outline drawn on pixel centers so it stays crisp. */
export function strokeFrame(o: OverlayFrame, r: Rect, color: string = THEME.frame): void {
  if (r.w < 2 || r.h < 2) return;
  const ctx = o.ctx;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
}

/** Truncates `text` with an ellipsis so it fits in `maxWidth` device px. */
export function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '';
}

/** Vertical center of the top margin (the title row). */
function titleRowY(o: OverlayFrame): number {
  return Math.round(o.plot.y / 2);
}

/**
 * Title in the top margin, left-aligned with the plot, truncated so it stays
 * clear of `reserveRight` device px at the right end of the row.
 */
export function drawTitle(o: OverlayFrame, title: string, reserveRight = 0): void {
  const ctx = o.ctx;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = THEME.text;
  const room = o.plot.w - (reserveRight > 0 ? reserveRight + dp(o, 10) : 0);
  ctx.fillText(fitText(ctx, title, room), o.plot.x, titleRowY(o));
}

/** Text right-aligned with the plot in the title row. Returns the width used (device px). */
export function drawRightText(o: OverlayFrame, text: string, color: string = THEME.dim): number {
  if (!text) return 0;
  const ctx = o.ctx;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = color;
  const fitted = fitText(ctx, text, o.plot.w / 2);
  ctx.fillText(fitted, o.plot.x + o.plot.w, titleRowY(o));
  return ctx.measureText(fitted).width;
}

/** Colored labels (e.g. "I  Q") right-aligned in the title row. Returns the width used (device px). */
export function drawLegend(o: OverlayFrame, items: readonly (readonly [label: string, color: string])[]): number {
  const ctx = o.ctx;
  const y = titleRowY(o);
  const right = o.plot.x + o.plot.w;
  const gap = dp(o, 8);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  let x = right;
  for (let i = items.length - 1; i >= 0; i--) {
    const [label, color] = items[i];
    ctx.fillStyle = color;
    ctx.fillText(label, x, y);
    x -= ctx.measureText(label).width + gap;
  }
  return Math.max(0, right - x - gap);
}

/** Word-wrapped message centered in the plot rectangle. */
export function drawMessage(o: OverlayFrame, text: string, color: string): void {
  const ctx = o.ctx;
  const r = o.plot;
  if (r.w < 8 || r.h < 8) return;
  const maxWidth = r.w - dp(o, 16);
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    lines.push(line);
  }
  const lineHeight = dp(o, THEME.fontSize + 4);
  const maxLines = Math.max(1, Math.floor((r.h - dp(o, 8)) / lineHeight));
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = fitText(ctx, lines[maxLines - 1] + '…', maxWidth);
  }
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const cx = r.x + r.w / 2;
  const top = r.y + r.h / 2 - ((lines.length - 1) * lineHeight) / 2;
  for (let i = 0; i < lines.length; i++) ctx.fillText(fitText(ctx, lines[i], maxWidth), cx, Math.round(top + i * lineHeight));
}

/**
 * Power-of-1000 exponent for labelling an axis in `unit`. Units without a
 * meaningful SI prefix (none, or any dB flavour) stay unscaled.
 */
export function axisExponent(unit: string, min: number, max: number): number {
  if (!unit || unit.startsWith('dB')) return 0;
  return engExponent(Math.max(Math.abs(min), Math.abs(max)));
}

export interface AxisOptions {
  /** Full-length grid lines across the plot (otherwise short tick marks at the edge). */
  grid: boolean;
}

/**
 * Horizontal axis for `r` spanning [min, max] (left to right) in `unit`.
 * Labels sit under `r`; the unit caption (with SI prefix, e.g. "MHz") goes in
 * the bottom-left corner, left of the first label.
 */
export function drawXAxis(o: OverlayFrame, r: Rect, min: number, max: number, unit: string, opts: AxisOptions): void {
  if (!(r.w > 1) || !(r.h > 1) || !Number.isFinite(min) || !Number.isFinite(max) || min === max) return;
  const ctx = o.ctx;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const target = Math.max(2, Math.round(r.w / dp(o, 80)));
  const { values, step } = niceTicks(lo, hi, target);
  const exp = axisExponent(unit, lo, hi);
  const labelY = r.y + r.h + dp(o, 4);
  const tickLen = dp(o, 4);
  const gap = dp(o, 6);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  let lastRight = -Infinity;
  let firstLeft = Infinity;
  for (let i = 0; i < values.length && i < 200; i++) {
    const v = values[i];
    const x = Math.round(r.x + ((v - min) / (max - min)) * r.w);
    if (x < r.x || x > r.x + r.w) continue;
    const xs = Math.min(x, r.x + r.w - 1) + 0.5;
    ctx.strokeStyle = opts.grid ? THEME.grid : THEME.axis;
    ctx.beginPath();
    if (opts.grid) {
      ctx.moveTo(xs, r.y);
      ctx.lineTo(xs, r.y + r.h);
    } else {
      ctx.moveTo(xs, r.y + r.h - tickLen);
      ctx.lineTo(xs, r.y + r.h);
    }
    ctx.stroke();
    const label = formatTick(v, step, exp);
    const w = ctx.measureText(label).width;
    // Keep labels inside the canvas and skip any that would overlap the previous one.
    const cx = Math.max(w / 2 + 1, Math.min(o.width - w / 2 - 1, x));
    if (cx - w / 2 < lastRight + gap) continue;
    ctx.fillStyle = THEME.text;
    ctx.fillText(label, cx, labelY);
    lastRight = cx + w / 2;
    if (firstLeft === Infinity) firstLeft = cx - w / 2;
  }
  const caption = `${engPrefix(exp)}${unit}`;
  if (caption) {
    // Right-align the caption against the margin, or against the first label if that reaches into the margin.
    const right = Math.min(r.x - gap, firstLeft - gap);
    ctx.textAlign = 'right';
    ctx.fillStyle = THEME.dim;
    ctx.fillText(fitText(ctx, caption, right - 2), right, labelY);
  }
}

/**
 * Vertical axis for `r` spanning [min, max] (bottom to top) in `unit`.
 * Labels sit left of `r`; the unit caption goes in the top-left corner.
 */
/** Something to point out on a frequency axis: a stretch of it, with a short label. */
export interface Marker {
  /** Extent, in the axis's own units (Hz). */
  lo: number;
  hi: number;
  label?: string;
  /** CSS colour. Default: the theme's marker colour. */
  color?: string;
  /** The caller's own name for what is marked: handed back when the marker is clicked. */
  id?: string;
}

/** Where a marker was drawn (its bar, and its label if it had room for one), in the overlay's device px. */
export interface MarkerHit {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  marker: Marker;
}

/**
 * Draws markers along the top edge of a plot whose x axis runs from `min` to
 * `max`: a bar over each marker's extent and, where there is room, its label.
 * Labels are placed in the order given, so put the ones that matter most first.
 */
export function drawMarkers(o: OverlayFrame, r: Rect, min: number, max: number, markers: readonly Marker[], hits?: MarkerHit[]): void {
  if (markers.length === 0 || !(r.w > 1) || !(max > min)) return;
  const ctx = o.ctx;
  const px = (v: number): number => r.x + ((v - min) / (max - min)) * r.w;
  const barY = r.y + dp(o, 2);
  const textY = r.y + dp(o, 5);
  const gap = dp(o, 3);
  const used: [number, number][] = [];
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  ctx.lineWidth = Math.max(1, dp(o, 2));
  for (const m of markers) {
    if (m.hi < min || m.lo > max) continue;
    const x0 = Math.max(r.x, px(m.lo));
    const x1 = Math.min(r.x + r.w, Math.max(px(m.hi), x0 + dp(o, 2)));
    ctx.strokeStyle = m.color ?? THEME.marker;
    ctx.beginPath();
    ctx.moveTo(x0, barY);
    ctx.lineTo(x1, barY);
    ctx.stroke();
    // The bar can be pointed at too (given a few pixels either side: it may be two wide).
    hits?.push({ x0: x0 - gap, x1: x1 + gap, y0: r.y, y1: textY, marker: m });
    if (!m.label) continue;
    const w = ctx.measureText(m.label).width;
    const cx = Math.max(r.x + w / 2 + 1, Math.min(r.x + r.w - w / 2 - 1, (x0 + x1) / 2));
    const left = cx - w / 2 - gap;
    const right = cx + w / 2 + gap;
    if (used.some(([a, b]) => left < b && right > a)) continue;
    used.push([left, right]);
    ctx.fillStyle = m.color ?? THEME.marker;
    ctx.fillText(m.label, cx, textY);
    hits?.push({ x0: left, x1: right, y0: r.y, y1: textY + dp(o, 13), marker: m });
  }
  ctx.restore();
}

/** The marker drawn at a point (overlay device px), a label before a bar; undefined if none is there. */
export function markerAt(hits: readonly MarkerHit[], x: number, y: number): Marker | undefined {
  let found: MarkerHit | undefined;
  for (const h of hits) {
    if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue;
    // Labels are taller than bars: where both are under the point, the label is what was aimed at.
    if (!found || h.y1 - h.y0 > found.y1 - found.y0) found = h;
  }
  return found?.marker;
}

export function drawYAxis(o: OverlayFrame, r: Rect, min: number, max: number, unit: string, opts: AxisOptions): void {
  if (!(r.w > 1) || !(r.h > 1) || !Number.isFinite(min) || !Number.isFinite(max) || min === max) return;
  const ctx = o.ctx;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const target = Math.max(2, Math.round(r.h / dp(o, 36)));
  const { values, step } = niceTicks(lo, hi, target);
  const exp = axisExponent(unit, lo, hi);
  const gap = dp(o, 6);
  const tickLen = dp(o, 4);
  const half = dp(o, THEME.fontSize / 2);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  let lastTop = Infinity;
  for (let i = 0; i < values.length && i < 200; i++) {
    const v = values[i];
    // Canvas y grows downward, so the maximum is at the top.
    const y = Math.round(r.y + r.h - ((v - min) / (max - min)) * r.h);
    if (y < r.y || y > r.y + r.h) continue;
    const ys = Math.min(y, r.y + r.h - 1) + 0.5;
    ctx.strokeStyle = opts.grid ? THEME.grid : THEME.axis;
    ctx.beginPath();
    if (opts.grid) {
      ctx.moveTo(r.x, ys);
      ctx.lineTo(r.x + r.w, ys);
    } else {
      ctx.moveTo(r.x, ys);
      ctx.lineTo(r.x + tickLen, ys);
    }
    ctx.stroke();
    const cy = Math.max(half + 1, Math.min(o.height - half - 1, y));
    if (cy + half > lastTop - dp(o, 2)) continue;
    ctx.fillStyle = THEME.text;
    ctx.fillText(fitText(ctx, formatTick(v, step, exp), r.x - gap - 1), r.x - gap, cy);
    lastTop = cy - half;
  }
  const caption = `${engPrefix(exp)}${unit}`;
  if (caption) {
    ctx.textAlign = 'right';
    ctx.fillStyle = THEME.dim;
    ctx.fillText(fitText(ctx, caption, r.x - dp(o, 8)), r.x - gap, Math.round(o.plot.y / 2));
  }
}
