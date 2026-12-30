/**
 * Workspace: a grid of views drawn by ONE WebGL2 context on ONE canvas.
 *
 * The container gets a CSS grid of cells. The GL canvas sits absolutely
 * behind the grid and fills it; each view draws into its cell's plot
 * rectangle with gl.viewport + gl.scissor. Each cell also holds a transparent
 * 2D canvas for title, grid and labels, redrawn only when they change.
 *
 * Rendering is on demand: frames (from message events, at any rate) only
 * mark views dirty; a requestAnimationFrame callback is scheduled only when
 * something is dirty, and every rendered frame redraws ALL views, because
 * with preserveDrawingBuffer:false the drawing buffer is undefined after the
 * browser composites it.
 *
 * The layout is changed with atomic command lists (see VIEW_COMMAND_DOC), in
 * the same style as the pipeline's graph commands: everything is validated
 * against a copy first and a bad list changes nothing.
 *
 * Coordinate conventions: cell boxes, plot rects and overlays use device
 * pixels with y DOWN (CSS); GL viewports use device pixels with y UP from the
 * bottom of the canvas. The one conversion is in drawGL().
 */

import { defaultParams, publicParamSpecs, validateParams } from '../core/schema';
import type { Params } from '../core/schema';
import { cloneType } from '../core/types';
import type { StreamType, TapFrame } from '../core/types';
import { Device } from './device';
import type { GLStats } from './device';
import { MARGIN, THEME, markerAt } from './overlay';
import type { Marker, OverlayFrame, Rect } from './overlay';
import { acquireStyle, releaseStyle } from './style';
import { VIEW_TYPES } from './views/registry';
import { errorMessage } from './views/view';
import type { View } from './views/view';

// ------------------------------------------------------------------ public types

export interface TapSource {
  /** Subscribes to frames from every tap. Returns an unsubscribe function. */
  onAnyTap(cb: (frame: TapFrame) => void): () => void;
}

export interface ViewSpec {
  id: string;
  type: string;
  /** Tap channel whose frames the view shows. */
  channel: string;
  title: string;
  /** Always complete: defaults are filled in. */
  params: Params;
  colSpan: number;
  rowSpan: number;
}

export type ViewCommand =
  | {
      op: 'addView';
      id: string;
      type: string;
      channel: string;
      title?: string;
      params?: Params;
      colSpan?: number;
      rowSpan?: number;
    }
  | { op: 'removeView'; id: string }
  | {
      op: 'updateView';
      id: string;
      channel?: string;
      title?: string;
      /** Merged over the current params. */
      params?: Params;
      colSpan?: number;
      rowSpan?: number;
    }
  | { op: 'setLayout'; columns: number };

export interface ViewApplyResult {
  ok: boolean;
  /** index is the failing command's position, or -1 if the argument was not an array. */
  error?: { index: number; message: string };
  /** The views after the call (unchanged if ok is false). */
  views: ViewSpec[];
  columns: number;
}

export interface ViewStatus {
  id: string;
  type: string;
  channel: string;
  /** Frames received since the view was created or its channel changed. */
  frames: number;
  /** seq of the last frame, -1 if none. */
  lastSeq: number;
  /** Type of the last frame received (whether or not the view could show it). */
  frameType: StreamType | null;
  /** '' when fine; otherwise why the view shows nothing. */
  error: string;
}

export interface WorkspaceStatus {
  views: ViewStatus[];
  /** drawCalls / bufferBytes / textureBytes are for the last rendered frame; frames is cumulative. */
  gl: GLStats;
  /** GL canvas backing-store size (device px) and the device-pixel ratio in use (capped at 2). */
  canvas: { width: number; height: number; dpr: number };
  /** True while the context is lost, or if WebGL2 is unavailable. */
  contextLost: boolean;
  /** True between start() and stop(). */
  running: boolean;
}

export interface ViewTypeDescription {
  type: string;
  doc: string;
  accepts: string;
  params: Record<string, Record<string, unknown>>;
}

export interface WorkspaceDescription {
  viewTypes: ViewTypeDescription[];
  commands: Record<string, string>;
}

export const MAX_COLUMNS = 12;
export const MAX_SPAN = 12;

export const VIEW_COMMAND_DOC: Record<string, string> = {
  addView:
    "{op:'addView', id, type, channel, title?, params?, colSpan?, rowSpan?} — add a view of the frames on tap channel `channel`. Unspecified params take their defaults; title defaults to the id; spans default to 1 (colSpan is clamped to the column count when laid out). Views fill the grid in the order they were added.",
  removeView: "{op:'removeView', id} — remove a view.",
  updateView:
    "{op:'updateView', id, channel?, title?, params?, colSpan?, rowSpan?} — change a view; params are merged over the current ones. A new channel clears the view's data. The type cannot change: removeView, then addView.",
  setLayout: `{op:'setLayout', columns} — number of grid columns (1..${MAX_COLUMNS}).`,
};

// ---------------------------------------------------------------- internals

const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_TEXT = 200;
const DEFAULT_COLUMNS = 2;

const COMMAND_FIELDS: Record<ViewCommand['op'], readonly string[]> = {
  addView: ['op', 'id', 'type', 'channel', 'title', 'params', 'colSpan', 'rowSpan'],
  removeView: ['op', 'id'],
  updateView: ['op', 'id', 'channel', 'title', 'params', 'colSpan', 'rowSpan'],
  setLayout: ['op', 'columns'],
};

interface Slot {
  spec: ViewSpec;
  view: View;
  cell: HTMLDivElement;
  canvas: HTMLCanvasElement;
  /** null if the browser refused a 2D context. */
  overlay: OverlayFrame | null;
  /** Cell box relative to the GL canvas, device px, y down. */
  box: Rect;
  /** Plot rect (cell minus margins), cell-local device px, y down. */
  plot: Rect;
  /** View content rect (contentRect of plot), cell-local device px, y down. */
  content: Rect;
  /** GL viewport of `content`: canvas device px, y UP from the bottom. */
  vp: Rect;
  /** Overlay must be redrawn for layout/title reasons (view-driven reasons live on the view). */
  overlayDirty: boolean;
}

interface DraftView {
  spec: ViewSpec;
  /** Added by this command list (replaces any live view of the same id instead of updating it). */
  fresh: boolean;
}

interface Draft {
  views: DraftView[];
  columns: number;
}

function rect(): Rect {
  return { x: 0, y: 0, w: 0, h: 0 };
}

function currentDpr(): number {
  const d = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(2, d);
}

function copySpec(s: ViewSpec): ViewSpec {
  return { ...s, params: structuredClone(s.params) };
}

// ---------------------------------------------------------------- Workspace

export class Workspace {
  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly grid: HTMLDivElement;
  /** The GL device; null if WebGL2 is unavailable. Exposed for diagnostics and context-loss testing. */
  readonly device: Device | null;
  /** Message explaining why there is no device ('' if there is one). */
  private readonly glUnavailable: string;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly unsubscribe: () => void;

  private slots: Slot[] = [];
  private markers: readonly Marker[] = [];
  /**
   * Called when a marker is clicked on any view that draws them (its label, or the bar over its extent),
   * with the marker and the id of the view. Set it to make markers something to pick; the pointer then
   * shows a hand over them.
   */
  onMarkerClick: ((marker: Marker, view: string) => void) | null = null;
  private readonly byChannel = new Map<string, Slot[]>();
  private columns = DEFAULT_COLUMNS;

  private running = false;
  private rafId = 0;
  private disposed = false;
  /** Cell geometry must be re-measured before the next render. */
  private layoutDirty = true;
  /** Render at the next opportunity even if no view is dirty. */
  private forceNext = true;
  private dpr = 1;
  private cssWidth = 0;
  private cssHeight = 0;
  private dprQuery: MediaQueryList | null = null;

  constructor(container: HTMLElement, source: TapSource) {
    const doc = container.ownerDocument;
    acquireStyle(doc);
    this.root = doc.createElement('div');
    this.root.className = 'whgl-workspace';
    this.canvas = doc.createElement('canvas');
    this.canvas.className = 'whgl-canvas';
    this.grid = doc.createElement('div');
    this.grid.className = 'whgl-grid';
    this.root.append(this.canvas, this.grid);
    this.root.addEventListener('click', this.onClick);
    this.root.addEventListener('pointermove', this.onPointerMove);
    container.appendChild(this.root);
    this.applyColumns();

    let device: Device | null = null;
    let reason = '';
    try {
      device = new Device(this.canvas, { onLost: this.onContextLost, onRestored: this.onContextRestored });
    } catch (e) {
      reason = errorMessage(e);
    }
    this.device = device;
    this.glUnavailable = reason ? `WebGL2 unavailable: ${reason}` : '';

    this.resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(this.onResize) : null;
    this.resizeObserver?.observe(this.root);
    this.watchDpr();
    this.unsubscribe = source.onAnyTap(this.onFrame);
  }

  // ------------------------------------------------------------ description

  describe(): WorkspaceDescription {
    const viewTypes: ViewTypeDescription[] = [];
    for (const cls of VIEW_TYPES.values()) {
      const s = cls.spec;
      viewTypes.push({ type: s.type, doc: s.doc, accepts: s.accepts, params: publicParamSpecs(s.params) });
    }
    return { viewTypes, commands: { ...VIEW_COMMAND_DOC } };
  }

  /**
   * Points things out on every view that has a frequency axis: each marker is
   * a stretch of that axis (in Hz) with a short label. Replaces the previous
   * set. Labels are drawn where there is room, in the order given.
   */
  setMarkers(markers: readonly Marker[]): void {
    this.markers = markers.map((m) => ({ ...m }));
    for (const s of this.slots) {
      s.view.markers = this.markers;
      s.view.overlayDirty = true;
    }
  }

  views(): { views: ViewSpec[]; columns: number } {
    return { views: this.slots.map((s) => copySpec(s.spec)), columns: this.columns };
  }

  /**
   * Applies a list of commands atomically: each is validated against a copy
   * of the current layout; if any fails nothing changes and the result names
   * the failing command and how to fix it.
   */
  apply(commands: ViewCommand[]): ViewApplyResult {
    if (this.disposed) return { ok: false, error: { index: -1, message: 'the workspace has been disposed' }, ...this.views() };
    if (!Array.isArray(commands)) {
      return {
        ok: false,
        error: { index: -1, message: "apply() takes an array of commands, e.g. [{op:'setLayout', columns:2}]" },
        ...this.views(),
      };
    }
    const draft: Draft = {
      // Shallow spec copies suffice: validateParams always returns new params objects.
      views: this.slots.map((s) => ({ spec: { ...s.spec }, fresh: false })),
      columns: this.columns,
    };
    for (let i = 0; i < commands.length; i++) {
      const message = applyCommand(draft, commands[i] as unknown);
      if (message) return { ok: false, error: { index: i, message }, ...this.views() };
    }
    if (commands.length > 0) this.commit(draft);
    return { ok: true, ...this.views() };
  }

  status(): WorkspaceStatus {
    const dev = this.device;
    const views: ViewStatus[] = this.slots.map((s) => ({
      id: s.spec.id,
      type: s.spec.type,
      channel: s.spec.channel,
      frames: s.view.frames,
      lastSeq: s.view.lastSeq,
      frameType: s.view.frameType ? cloneType(s.view.frameType) : null,
      error: this.glUnavailable || s.view.error,
    }));
    return {
      views,
      gl: dev ? { ...dev.stats } : { frames: 0, drawCalls: 0, bufferBytes: 0, textureBytes: 0 },
      canvas: { width: this.canvas.width, height: this.canvas.height, dpr: this.dpr },
      contextLost: dev ? dev.isLost() : true,
      running: this.running,
    };
  }

  // ------------------------------------------------------------- rendering

  /** Starts the requestAnimationFrame loop. Frames are rendered only when something changed. */
  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.forceNext = true;
    this.layoutDirty = true;
    this.requestRender();
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** Re-measures and renders everything synchronously. Works without rAF (hidden tab, stopped loop). */
  renderOnce(): void {
    this.render(true);
  }

  /**
   * Renders, then composites the GL canvas and every overlay into a PNG data
   * URL, scaled down to at most `maxWidth` px wide if given. A hidden (0-size)
   * workspace yields a 1x1 image.
   */
  capture(maxWidth?: number): string {
    this.renderOnce();
    const doc = this.root.ownerDocument;
    const out = doc.createElement('canvas');
    const W = this.canvas.width;
    const H = this.canvas.height;
    const visible = this.cssWidth > 0 && this.cssHeight > 0 && W > 0 && H > 0;
    const scale = maxWidth !== undefined && Number.isFinite(maxWidth) && maxWidth > 0 && W > maxWidth ? maxWidth / W : 1;
    out.width = visible ? Math.max(1, Math.round(W * scale)) : 1;
    out.height = visible ? Math.max(1, Math.round(H * scale)) : 1;
    const ctx = out.getContext('2d');
    if (!ctx) return out.toDataURL('image/png');
    ctx.fillStyle = THEME.background;
    ctx.fillRect(0, 0, out.width, out.height);
    if (visible) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      // The GL drawing buffer is still intact: we are in the same task as the render above.
      if (this.device && !this.device.isLost()) ctx.drawImage(this.canvas, 0, 0, out.width, out.height);
      for (const s of this.slots) {
        if (s.box.w < 1 || s.box.h < 1 || s.canvas.width < 1 || s.canvas.height < 1) continue;
        ctx.drawImage(s.canvas, s.box.x * scale, s.box.y * scale, s.box.w * scale, s.box.h * scale);
      }
    }
    return out.toDataURL('image/png');
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    try {
      this.unsubscribe();
    } catch {
      // The source is going away too; nothing to do.
    }
    this.resizeObserver?.disconnect();
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.dprQuery = null;
    for (const s of this.slots) this.destroySlot(s);
    this.slots = [];
    this.byChannel.clear();
    this.device?.dispose();
    this.root.remove();
    releaseStyle(this.root.ownerDocument);
  }

  // --------------------------------------------------------------- events

  /** The marker under a pointer event, and the view it is on. */
  private markerUnder(event: MouseEvent): { marker: Marker; view: string } | null {
    for (const s of this.slots) {
      if (s.view.markerHits.length === 0) continue;
      const box = s.canvas.getBoundingClientRect();
      if (!(box.width > 0) || event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) continue;
      const scale = s.canvas.width / box.width;
      const marker = markerAt(s.view.markerHits, (event.clientX - box.left) * scale, (event.clientY - box.top) * scale);
      if (marker) return { marker, view: s.spec.id };
    }
    return null;
  }

  private readonly onClick = (event: MouseEvent): void => {
    if (!this.onMarkerClick || this.disposed) return;
    const hit = this.markerUnder(event);
    if (hit) this.onMarkerClick(hit.marker, hit.view);
  };

  private readonly onPointerMove = (event: MouseEvent): void => {
    if (this.disposed) return;
    this.root.style.cursor = this.onMarkerClick && this.markerUnder(event) ? 'pointer' : '';
  };

  private readonly onFrame = (frame: TapFrame): void => {
    if (this.disposed) return;
    const list = this.byChannel.get(frame.channel);
    if (!list) return;
    for (let i = 0; i < list.length; i++) list[i].view.receive(frame);
    this.requestRender();
  };

  private readonly onResize = (): void => {
    if (this.disposed) return;
    this.layoutDirty = true;
    // ResizeObserver callbacks run after layout and before paint: rendering
    // here means a resized canvas is never shown stretched or blank. Neither
    // canvas's backing-store size affects layout, so this cannot loop.
    if (this.running) this.render(false);
  };

  private readonly onDprChange = (): void => {
    if (this.disposed) return;
    this.watchDpr();
    this.layoutDirty = true;
    this.requestRender();
  };

  private readonly onContextLost = (): void => {
    this.markAllOverlays();
    this.forceNext = true;
    this.requestRender();
  };

  private readonly onContextRestored = (): void => {
    // Views notice the new device generation and recreate their GL objects on their next render.
    this.markAllOverlays();
    this.forceNext = true;
    this.requestRender();
  };

  /** Re-arms a media query that fires when the device-pixel ratio changes (e.g. moving to another monitor). */
  private watchDpr(): void {
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.dprQuery = null;
    if (typeof matchMedia !== 'function' || typeof devicePixelRatio !== 'number') return;
    const q = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    q.addEventListener('change', this.onDprChange);
    this.dprQuery = q;
  }

  private requestRender(): void {
    if (!this.running || this.disposed || this.rafId !== 0) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private readonly tick = (): void => {
    this.rafId = 0;
    if (!this.running || this.disposed) return;
    if (currentDpr() !== this.dpr) this.layoutDirty = true;
    if (this.needsRender()) this.render(false);
  };

  private needsRender(): boolean {
    if (this.forceNext || this.layoutDirty) return true;
    const slots = this.slots;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s.view.dirty || s.view.overlayDirty || s.overlayDirty) return true;
    }
    return false;
  }

  private markAllOverlays(): void {
    for (const s of this.slots) s.overlayDirty = true;
  }

  /** Message every overlay shows instead of its own content ('' if none). */
  private globalError(): string {
    if (this.glUnavailable) return this.glUnavailable;
    if (this.device?.lost) return 'WebGL context lost; waiting for the browser to restore it';
    return '';
  }

  // ---------------------------------------------------------- render pass

  private render(force: boolean): void {
    if (this.disposed) return;
    if (force || this.layoutDirty) this.measure();
    this.forceNext = false;
    // Hidden or zero-size: nothing to draw into. The ResizeObserver brings us back.
    if (!(this.cssWidth > 0 && this.cssHeight > 0)) return;
    const slots = this.slots;
    const dev = this.device;
    if (dev && !dev.isLost()) this.drawGL(dev);
    else for (let i = 0; i < slots.length; i++) slots[i].view.dirty = false;

    // Overlays are plain 2D canvases: independent of GL, so they also carry the context-lost message.
    const globalError = this.globalError();
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s.overlay || !(s.overlayDirty || s.view.overlayDirty)) continue;
      if (s.box.w < 1 || s.box.h < 1) continue;
      s.view.contentRect(s.plot, s.content);
      s.overlayDirty = false;
      s.view.renderOverlay(s.overlay, s.spec.title, globalError);
    }
  }

  private drawGL(dev: Device): void {
    const gl = dev.gl;
    const H = this.canvas.height;
    dev.beginFrame();
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this.canvas.width, H);
    const bg = THEME.backgroundRGB;
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    const slots = this.slots;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const v = s.view;
      v.dirty = false;
      if (s.box.w < 1 || s.box.h < 1) continue;
      v.contentRect(s.plot, s.content);
      const c = s.content;
      if (c.w < 1 || c.h < 1) continue;
      // The one y flip: box/content are y-down from the canvas top; GL window
      // coordinates are y-up from the canvas bottom.
      const vp = s.vp;
      vp.x = s.box.x + c.x;
      vp.y = H - (s.box.y + c.y + c.h);
      vp.w = c.w;
      vp.h = c.h;
      gl.viewport(vp.x, vp.y, vp.w, vp.h);
      gl.scissor(vp.x, vp.y, vp.w, vp.h);
      v.render(dev, vp, this.dpr);
    }
    gl.disable(gl.SCISSOR_TEST);
  }

  /** Sizes the GL canvas and every overlay to the current layout and device-pixel ratio. */
  private measure(): void {
    this.layoutDirty = false;
    const dpr = currentDpr();
    if (dpr !== this.dpr) {
      this.dpr = dpr;
      this.markAllOverlays();
    }
    const cr = this.canvas.getBoundingClientRect();
    this.cssWidth = cr.width;
    this.cssHeight = cr.height;
    if (!(cr.width > 0 && cr.height > 0)) return; // keep the old backing store while hidden
    const W = Math.max(1, Math.round(cr.width * dpr));
    const H = Math.max(1, Math.round(cr.height * dpr));
    if (this.canvas.width !== W) this.canvas.width = W; // assigning, even the same value, clears the canvas
    if (this.canvas.height !== H) this.canvas.height = H;
    const ml = Math.round(MARGIN.left * dpr);
    const mr = Math.round(MARGIN.right * dpr);
    const mt = Math.round(MARGIN.top * dpr);
    const mb = Math.round(MARGIN.bottom * dpr);
    for (const s of this.slots) {
      const r = s.canvas.getBoundingClientRect();
      // Snap EDGES (not sizes) to device pixels so neighbouring cells tile without gaps or overlap.
      const x0 = Math.round((r.left - cr.left) * dpr);
      const y0 = Math.round((r.top - cr.top) * dpr);
      const w = Math.max(0, Math.round((r.right - cr.left) * dpr) - x0);
      const h = Math.max(0, Math.round((r.bottom - cr.top) * dpr) - y0);
      s.box.x = x0;
      s.box.y = y0;
      s.box.w = w;
      s.box.h = h;
      if (s.canvas.width !== w || s.canvas.height !== h) {
        s.canvas.width = w;
        s.canvas.height = h;
        s.overlayDirty = true;
      }
      const pw = Math.max(0, w - ml - mr);
      const ph = Math.max(0, h - mt - mb);
      const p = s.plot;
      if (p.x !== ml || p.y !== mt || p.w !== pw || p.h !== ph) {
        p.x = ml;
        p.y = mt;
        p.w = pw;
        p.h = ph;
        s.overlayDirty = true;
      }
      if (s.overlay) {
        s.overlay.dpr = dpr;
        s.overlay.width = w;
        s.overlay.height = h;
      }
    }
  }

  // ---------------------------------------------------------- layout state

  private commit(d: Draft): void {
    const old = new Map<string, Slot>();
    for (const s of this.slots) old.set(s.spec.id, s);
    const next: Slot[] = [];
    for (const dv of d.views) {
      const prev = old.get(dv.spec.id);
      if (prev && !dv.fresh && prev.spec.type === dv.spec.type) {
        old.delete(dv.spec.id);
        this.updateSlot(prev, dv.spec);
        next.push(prev);
      } else {
        next.push(this.createSlot(dv.spec));
      }
    }
    for (const s of old.values()) this.destroySlot(s);
    this.slots = next;
    this.columns = d.columns;
    this.applyColumns();
    // appendChild moves existing nodes, so this also puts the cells in spec order.
    for (const s of next) {
      this.styleCell(s);
      this.grid.appendChild(s.cell);
    }
    this.byChannel.clear();
    for (const s of next) {
      const list = this.byChannel.get(s.spec.channel);
      if (list) list.push(s);
      else this.byChannel.set(s.spec.channel, [s]);
    }
    this.layoutDirty = true;
    this.forceNext = true;
    this.requestRender();
  }

  private createSlot(spec: ViewSpec): Slot {
    const cls = VIEW_TYPES.get(spec.type);
    if (!cls) throw new Error(`internal: unvalidated view type '${spec.type}'`);
    const view = new cls(spec.id, spec.channel, spec.params);
    const doc = this.root.ownerDocument;
    const cell = doc.createElement('div');
    cell.className = 'whgl-cell';
    cell.dataset.view = spec.id;
    const canvas = doc.createElement('canvas');
    canvas.className = 'whgl-overlay';
    canvas.width = 0;
    canvas.height = 0;
    cell.appendChild(canvas);
    const plot = rect();
    const content = rect();
    const ctx = canvas.getContext('2d');
    view.markers = this.markers;
    return {
      spec,
      view,
      cell,
      canvas,
      overlay: ctx ? { ctx, dpr: this.dpr, width: 0, height: 0, plot, content } : null,
      box: rect(),
      plot,
      content,
      vp: rect(),
      overlayDirty: true,
    };
  }

  private updateSlot(slot: Slot, next: ViewSpec): void {
    const prev = slot.spec;
    const view = slot.view;
    if (next.channel !== prev.channel) {
      view.channel = next.channel;
      view.reset();
    }
    if (!sameParams(prev.params, next.params)) view.setParams(next.params);
    if (next.title !== prev.title) slot.overlayDirty = true;
    slot.spec = next;
  }

  private destroySlot(slot: Slot): void {
    slot.view.dispose(this.device);
    slot.cell.remove();
    // Release the overlay's backing store now rather than at GC.
    slot.canvas.width = 0;
    slot.canvas.height = 0;
  }

  private applyColumns(): void {
    this.grid.style.gridTemplateColumns = `repeat(${this.columns}, minmax(0, 1fr))`;
  }

  private styleCell(s: Slot): void {
    s.cell.style.gridColumn = `span ${Math.min(s.spec.colSpan, this.columns)}`;
    s.cell.style.gridRow = `span ${s.spec.rowSpan}`;
  }
}

// ------------------------------------------------------------ validation

function sameParams(a: Params, b: Params): boolean {
  if (a === b) return true;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!Object.is(a[k], b[k])) return false;
  return true;
}

function describeValue(v: unknown): string {
  if (v === undefined) return 'nothing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'string') return `'${v.length > 40 ? `${v.slice(0, 40)}…` : v}'`;
  if (typeof v === 'object') return 'an object';
  return String(v);
}

function idList(d: Draft): string {
  return d.views.length ? d.views.map((v) => `'${v.spec.id}'`).join(', ') : 'none';
}

function findView(d: Draft, id: unknown): DraftView | undefined {
  return typeof id === 'string' ? d.views.find((v) => v.spec.id === id) : undefined;
}

function checkSpan(where: string, name: string, v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_SPAN) {
    return `${where}: ${name} must be an integer from 1 to ${MAX_SPAN}, got ${describeValue(v)}`;
  }
  return null;
}

function checkChannel(where: string, v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_TEXT) {
    return `${where}: channel must be the name of a tap channel (a non-empty string), got ${describeValue(v)}`;
  }
  return null;
}

function checkTitle(where: string, v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== 'string' || v.length > MAX_TEXT) return `${where}: title must be a string of at most ${MAX_TEXT} characters, got ${describeValue(v)}`;
  return null;
}

/** Validates params for a view type and merges them over `base`. Returns the merged params or an error. */
function mergeParams(where: string, type: string, input: unknown, base: Params): Params | string {
  const cls = VIEW_TYPES.get(type);
  if (!cls) return `${where}: unknown view type '${type}'`;
  const res = validateParams(cls.spec.params, input, base);
  if (!res.ok) return `${where}: ${res.errors.join('; ')}`;
  const err = cls.spec.check?.(res.params);
  return err ? `${where}: ${err}` : res.params;
}

/** Applies one command to the draft. Returns an error message, or null on success. Pure apart from `d`. */
function applyCommand(d: Draft, raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return `each command must be an object like {op:'addView', ...}, got ${describeValue(raw)}`;
  }
  const cmd = raw as Record<string, unknown>;
  const op = cmd.op;
  if (typeof op !== 'string' || !Object.hasOwn(COMMAND_FIELDS, op)) {
    return `unknown op ${describeValue(op)} (valid ops: ${Object.keys(COMMAND_FIELDS).join(', ')})`;
  }
  const allowed = COMMAND_FIELDS[op as ViewCommand['op']];
  for (const key of Object.keys(cmd)) {
    if (allowed.includes(key)) continue;
    if (op === 'updateView' && key === 'type') {
      return `updateView cannot change a view's type; use removeView and then addView with the new type`;
    }
    return `${op}: unknown field '${key}' (valid fields: ${allowed.join(', ')})`;
  }

  switch (op as ViewCommand['op']) {
    case 'addView': {
      const id = cmd.id;
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
        return `addView: id must be 1-64 letters, digits, '_' or '-', starting with a letter or '_'; got ${describeValue(id)}`;
      }
      if (findView(d, id)) {
        return `addView: a view with id '${id}' already exists (existing ids: ${idList(d)}); use updateView to change it, or choose another id`;
      }
      const type = cmd.type;
      if (typeof type !== 'string' || !VIEW_TYPES.has(type)) {
        return `addView '${id}': unknown view type ${describeValue(type)} (valid types: ${[...VIEW_TYPES.keys()].join(', ')})`;
      }
      const where = `addView '${id}' (${type})`;
      const err = checkChannel(where, cmd.channel) ?? checkTitle(where, cmd.title) ?? checkSpan(where, 'colSpan', cmd.colSpan) ?? checkSpan(where, 'rowSpan', cmd.rowSpan);
      if (err) return err;
      const cls = VIEW_TYPES.get(type)!;
      const params = mergeParams(where, type, cmd.params, defaultParams(cls.spec.params));
      if (typeof params === 'string') return params;
      d.views.push({
        spec: {
          id,
          type,
          channel: cmd.channel as string,
          title: (cmd.title as string | undefined) ?? id,
          params,
          colSpan: (cmd.colSpan as number | undefined) ?? 1,
          rowSpan: (cmd.rowSpan as number | undefined) ?? 1,
        },
        fresh: true,
      });
      return null;
    }

    case 'removeView': {
      const i = typeof cmd.id === 'string' ? d.views.findIndex((v) => v.spec.id === cmd.id) : -1;
      if (i < 0) return `removeView: no view with id ${describeValue(cmd.id)} (existing ids: ${idList(d)})`;
      d.views.splice(i, 1);
      return null;
    }

    case 'updateView': {
      const v = findView(d, cmd.id);
      if (!v) return `updateView: no view with id ${describeValue(cmd.id)} (existing ids: ${idList(d)}); use addView to create one`;
      const s = v.spec;
      const where = `updateView '${s.id}' (${s.type})`;
      const err =
        (cmd.channel !== undefined ? checkChannel(where, cmd.channel) : null) ??
        checkTitle(where, cmd.title) ??
        checkSpan(where, 'colSpan', cmd.colSpan) ??
        checkSpan(where, 'rowSpan', cmd.rowSpan);
      if (err) return err;
      let params = s.params;
      if (cmd.params !== undefined) {
        const merged = mergeParams(where, s.type, cmd.params, s.params);
        if (typeof merged === 'string') return merged;
        params = merged;
      }
      v.spec = {
        ...s,
        channel: (cmd.channel as string | undefined) ?? s.channel,
        title: (cmd.title as string | undefined) ?? s.title,
        params,
        colSpan: (cmd.colSpan as number | undefined) ?? s.colSpan,
        rowSpan: (cmd.rowSpan as number | undefined) ?? s.rowSpan,
      };
      return null;
    }

    case 'setLayout': {
      const c = cmd.columns;
      if (typeof c !== 'number' || !Number.isInteger(c) || c < 1 || c > MAX_COLUMNS) {
        return `setLayout: columns must be an integer from 1 to ${MAX_COLUMNS}, got ${describeValue(c)}`;
      }
      d.columns = c;
      return null;
    }
  }
}
