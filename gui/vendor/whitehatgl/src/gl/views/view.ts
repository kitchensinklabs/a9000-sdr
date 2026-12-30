/**
 * Base class and shared helpers for views.
 *
 * A view turns the TapFrames of one channel into pixels inside one grid cell:
 * GL drawing into the cell's plot rectangle, plus a 2D overlay (title, grid,
 * labels) that is only redrawn when something it shows changes.
 *
 * Data flow, which keeps the hot path free of allocation and of GL calls:
 *   receive(frame)  — from a message event, any time, any rate, even while
 *                     rendering is paused. Keeps a REFERENCE to frame.data
 *                     (TapFrame data is an owned copy, never mutated after
 *                     publication) and marks the view dirty.
 *   render(dev, …)  — from the workspace's render pass. Uploads whatever
 *                     arrived since the last render, then draws.
 *
 * GL objects are created lazily on first render and tagged with the device's
 * `generation`; after a context loss/restore the generation differs and the
 * view simply creates new ones (the old handles are dead and are not deleted).
 */

import type { Params, ParamSpecs } from '../../core/schema';
import { cloneType, floatsPerItem, sameType } from '../../core/types';
import type { Axis, StreamType, TapFrame } from '../../core/types';
import { ContextLostError } from '../device';
import type { Device } from '../device';
import { THEME, beginOverlay, drawMessage, drawTitle, strokeFrame } from '../overlay';
import type { Marker, OverlayFrame, Rect, MarkerHit } from '../overlay';

export interface ViewTypeSpec {
  type: string;
  doc: string;
  /** What frames this view can show, for agents and humans. */
  accepts: string;
  params: ParamSpecs;
  /** Cross-parameter validation run after merging; return an error message or null. Not serialized. */
  check?: (params: Params) => string | null;
}

export interface ViewClass {
  readonly spec: ViewTypeSpec;
  new (id: string, channel: string, params: Params): View;
}

export abstract class View {
  readonly id: string;
  channel: string;
  /** Complete, validated params. Treated as immutable: replaced, never mutated. */
  params: Params;
  /** Frames received since creation or the last reset (channel change). */
  frames = 0;
  /** `seq` of the last frame received, -1 if none. */
  lastSeq = -1;
  /** Type of the last frame received, accepted or not. */
  frameType: StreamType | null = null;
  /** Something visible changed since the last render. */
  dirty = true;
  /** The overlay must be redrawn. */
  overlayDirty = true;
  /** Things to point out on a frequency axis (set by the workspace); views with such an axis draw them. */
  markers: readonly Marker[] = [];
  /** Where the markers were drawn at the last overlay render, for telling which one a click is on. */
  readonly markerHits: MarkerHit[] = [];

  /** Why the current frame type cannot be shown ('' if it can). Evaluated once per type change. */
  private typeError = '';
  /** Why the last frame could not be shown ('' if it could). */
  private frameError = '';
  /** GPU-side failure (e.g. a shader that does not compile). Sticky for one context generation. */
  private glError = '';
  private glErrorGeneration = -1;

  constructor(id: string, channel: string, params: Params) {
    this.id = id;
    this.channel = channel;
    this.params = params;
  }

  /** Current error ('' if none), as shown in the overlay and in Workspace.status(). */
  get error(): string {
    return this.glError || this.frameError;
  }

  /** Feeds one frame of this view's channel. Never throws. */
  receive(frame: TapFrame): void {
    this.frames++;
    this.lastSeq = frame.seq;
    let err: string;
    try {
      if (!sameType(frame.type, this.frameType)) {
        const t = cloneType(frame.type);
        this.frameType = t;
        this.typeError = this.checkType(t) ?? '';
        this.overlayDirty = true;
        if (!this.typeError) this.onTypeChange(t);
      }
      err = this.typeError;
      if (!err) {
        const d = frame.data;
        const need = floatsPerItem(frame.type);
        if (!(d instanceof Float32Array)) err = 'frame.data is not a Float32Array';
        else if (d.length < need) err = `frame.data holds ${d.length} floats but its type needs ${need}`;
        else this.ingest(frame);
      }
    } catch (e) {
      err = `could not use frame: ${errorMessage(e)}`;
    }
    if (err) this.clearData();
    if (err !== this.frameError) {
      this.frameError = err;
      this.overlayDirty = true;
    }
    if (this.frames === 1) this.overlayDirty = true; // 'waiting' gives way to axes
    this.dirty = true;
  }

  /** Replaces the params (already validated against the spec). */
  setParams(params: Params): void {
    this.params = params;
    this.onParams();
    this.overlayDirty = true;
    this.dirty = true;
  }

  /** Forgets all data and counters, e.g. after a channel change. */
  reset(): void {
    this.frames = 0;
    this.lastSeq = -1;
    this.frameType = null;
    this.typeError = '';
    this.frameError = '';
    this.clearData();
    this.overlayDirty = true;
    this.dirty = true;
  }

  /**
   * The part of the plot rectangle this view draws data into (cell-local
   * device px, y down). The workspace sets the GL viewport and scissor to it.
   * Default: the whole plot.
   */
  contentRect(plot: Rect, out: Rect): void {
    out.x = plot.x;
    out.y = plot.y;
    out.w = plot.w;
    out.h = plot.h;
  }

  /**
   * Draws into the current viewport/scissor (`vp`, GL window coordinates:
   * origin at the bottom-left of the canvas). Never throws; failures become
   * the view's error.
   */
  render(dev: Device, vp: Rect, dpr: number): void {
    if (this.glError) {
      if (this.glErrorGeneration === dev.generation) return;
      // A new context: worth another try.
      this.glError = '';
      this.overlayDirty = true;
    }
    if (this.frameError || this.frames === 0) return;
    try {
      this.draw(dev, vp, dpr);
    } catch (e) {
      if (e instanceof ContextLostError || dev.isLost()) return;
      this.glError = `GPU error: ${errorMessage(e)}`;
      this.glErrorGeneration = dev.generation;
      this.overlayDirty = true;
      console.error(`whitehatgl: view '${this.id}' failed to draw`, e);
    }
  }

  /** Redraws the overlay. `globalError` (e.g. context lost) overrides everything. */
  renderOverlay(o: OverlayFrame, title: string, globalError: string): void {
    this.overlayDirty = false;
    beginOverlay(o);
    const err = globalError || this.error;
    if (err || this.frames === 0) {
      drawTitle(o, title);
      strokeFrame(o, o.content);
      drawMessage(o, err || `waiting for '${this.channel}'`, err ? THEME.error : THEME.dim);
      return;
    }
    this.drawOverlay(o, title);
  }

  /** Returns why frames of this type cannot be shown, or null if they can. Called once per type change. */
  protected abstract checkType(t: StreamType): string | null;
  /** Called when an acceptable frame type differs from the previous one (before its first ingest). */
  protected onTypeChange(_t: StreamType): void {}
  /** Takes one acceptable frame whose data length has been checked. Must not allocate. */
  protected abstract ingest(frame: TapFrame): void;
  /** Drops CPU-side data (the frame was unusable, or the view was reset). */
  protected abstract clearData(): void;
  /** Re-reads `this.params` into typed fields. */
  protected abstract onParams(): void;
  /** GL drawing; only called when there is acceptable data. */
  protected abstract draw(dev: Device, vp: Rect, dpr: number): void;
  /** Overlay contents (title, axes) when there is data and no error. The canvas is already cleared. */
  protected abstract drawOverlay(o: OverlayFrame, title: string): void;
  /** Deletes GL objects (if they belong to the device's current generation). */
  abstract dispose(dev: Device | null): void;
}

// ------------------------------------------------------------------ helpers

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True if a GL object set tagged with `generation` is still valid on `dev` and may be deleted. */
export function deletable(dev: Device | null, generation: number): dev is Device {
  return dev !== null && dev.generation === generation && !dev.isLost();
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Validates '#rrggbb' params (the string ParamSpec has no per-value check). */
export function checkColors(params: Params, names: readonly string[]): string | null {
  for (const name of names) {
    const v = params[name];
    if (typeof v !== 'string' || !COLOR_RE.test(v)) {
      return `param '${name}': expected a color as '#rrggbb' (e.g. '#4cc9f0'), got ${JSON.stringify(v) ?? String(v)}`;
    }
  }
  return null;
}

/** Writes '#rrggbb' as 0..1 floats into out[0..2] and `alpha` into out[3]. */
export function parseColor(hex: string, out: Float32Array, alpha = 1): void {
  const n = COLOR_RE.test(hex) ? parseInt(hex.slice(1), 16) : 0xffffff;
  out[0] = ((n >> 16) & 255) / 255;
  out[1] = ((n >> 8) & 255) / 255;
  out[2] = (n & 255) / 255;
  out[3] = alpha;
}

/** Axis used for frames that do not carry one: element index. */
export const INDEX_AXIS: Axis = { kind: 'index', start: 0, step: 1, unit: '' };

/** Visible horizontal window in normalized element coordinates: element i sits at i / (vlen - 1). */
export interface XWindow {
  x0: number;
  x1: number;
}

/** Shared x-window params of `line` and `waterfall`. */
export const X_WINDOW_PARAMS: ParamSpecs = {
  xAuto: { type: 'boolean', default: true, doc: 'Show the whole frame. When false, show xMin..xMax.' },
  xMin: {
    type: 'number',
    default: 0,
    unit: 'axis unit',
    doc: "Left edge of the visible range in the frame's axis units (Hz for a spectrum, s for a time block, element index if the frame has no axis). Used when xAuto is false.",
  },
  xMax: {
    type: 'number',
    default: 0,
    unit: 'axis unit',
    doc: 'Right edge of the visible range in axis units; must be greater than xMin. Used when xAuto is false.',
  },
};

export function checkXWindow(p: Params): string | null {
  if (p.xAuto === false && !((p.xMin as number) < (p.xMax as number))) {
    return `with xAuto false, xMin (${String(p.xMin)}) must be less than xMax (${String(p.xMax)}); give both in the frame's axis units (e.g. Hz for a spectrum), or set xAuto true`;
  }
  return null;
}

/**
 * Converts the x params to a normalized window. With xAuto the window is the
 * whole frame [0, 1]; otherwise xMin/xMax (axis units) are mapped through the
 * frame's axis: element i has axis value start + i * step.
 */
export function computeXWindow(auto: boolean, xMin: number, xMax: number, t: StreamType, out: XWindow): void {
  const axis = t.axis ?? INDEX_AXIS;
  const full = axis.step * (t.vlen - 1);
  if (auto || !(full !== 0) || !Number.isFinite(full)) {
    out.x0 = 0;
    out.x1 = 1;
    return;
  }
  out.x0 = (xMin - axis.start) / full;
  out.x1 = (xMax - axis.start) / full;
}

/** Axis values at the left and right edges of a window, for labelling. */
export function windowAxisRange(t: StreamType, win: XWindow): { min: number; max: number; unit: string } {
  const axis = t.axis ?? INDEX_AXIS;
  const full = axis.step * (t.vlen - 1);
  return { min: axis.start + win.x0 * full, max: axis.start + win.x1 * full, unit: axis.unit };
}

/** True for value units that are logarithmic (dB, dBFS, dBm, ...). */
export function isDbUnit(t: StreamType): boolean {
  return (t.unit ?? '').startsWith('dB');
}

/** Short number for labels: 3 significant digits, no trailing zeros. */
export function shortNumber(v: number): string {
  return Number(v.toPrecision(3)).toString();
}
