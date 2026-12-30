/**
 * `waterfall`: scrolling spectrogram.
 *
 * History lives in an R32F texture used as a RING of rows: width = bins,
 * height = rows. Each frame is written into one row with texSubImage2D and
 * the write head advances; nothing is ever scrolled or copied. The fragment
 * shader turns screen position into (bin range, age) and looks the value up:
 *
 *   ring row of age a  =  (head - 1 - a) mod rows      (head = next row to write)
 *
 * Every frame becomes a row, including frames that arrive while rendering is
 * paused: they are queued (references only, capped at `rows`, oldest dropped)
 * and written at the next render.
 *
 * Horizontal mapping matches `line` exactly, so a spectrum stacked above a
 * waterfall lines up: element i sits at normalized x = i / (vlen - 1).
 * When several bins fall under one pixel the shader takes the MAX over them
 * (up to 16 taps) so that narrow signals are never lost between pixels.
 */

import type { Params } from '../../core/schema';
import type { StreamType, TapFrame } from '../../core/types';
import { COLORMAPS, colormapLUT } from '../colormap';
import type { ColormapName } from '../colormap';
import type { Device, Program } from '../device';
import { drawMarkers, drawRightText, drawTitle, drawXAxis, strokeFrame } from '../overlay';
import type { OverlayFrame, Rect } from '../overlay';
import { View, X_WINDOW_PARAMS, checkXWindow, computeXWindow, deletable, shortNumber, windowAxisRange } from './view';
import type { ViewTypeSpec, XWindow } from './view';

/** Value of rows that have never been written: far below any colormap minimum. */
const LOW = -1e30;

/** Size of the shared buffer used to initialise textures to LOW, in floats. */
const FILL_FLOATS = 1 << 16;
let lowFill = new Float32Array(0);

function lowFillFor(width: number): Float32Array {
  if (lowFill.length < Math.max(FILL_FLOATS, width)) lowFill = new Float32Array(Math.max(FILL_FLOATS, width)).fill(LOW);
  return lowFill;
}

// A single triangle covering the viewport, generated from gl_VertexID:
// ids 0,1,2 -> (-1,-1), (3,-1), (-1,3) in clip space; the clipper trims it
// to the viewport. The fragment shader works from gl_FragCoord, not a varying.
const VS = /* glsl */ `#version 300 es
precision highp float;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_data;  // R32F ring: x = bin (texel), y = ring row
uniform sampler2D u_lut;   // 256x1 RGBA8 colormap, LINEAR
uniform vec2 u_xmap;       // texel x coordinate of the LEFT edge of pixel column p: u_xmap.x + u_xmap.y * p
uniform vec4 u_vp;         // viewport origin (GL window px, y up) and size
uniform int u_head;        // ring row that will be written next; the newest row is u_head - 1
uniform vec2 u_range;      // values mapped to the two ends of the colormap

out vec4 o_color;

float edgeAt(float column) {
  return u_xmap.x + u_xmap.y * column;
}

void main() {
  ivec2 size = textureSize(u_data, 0);
  int width = size.x;
  int rows = size.y;

  // Integer pixel column/row inside the viewport; row 0 is the BOTTOM (GL convention).
  vec2 pix = floor(gl_FragCoord.xy - u_vp.xy);

  // Texel (bin) i covers [i - 0.5, i + 0.5) in texel coordinates. Take the
  // bins whose CENTRES fall in this pixel's [left, right) edge interval.
  // Edges come from the integer column, so the right edge of column p and
  // the left edge of column p + 1 are the same computation on the same
  // value: pixels tile the axis exactly, each bin centre belongs to exactly
  // one pixel, and with up to 16 bins per pixel every bin is looked at.
  // When zoomed in so far that no centre falls inside, use the nearest bin.
  float e0 = edgeAt(pix.x);
  float e1 = edgeAt(pix.x + 1.0);
  float lo = min(e0, e1); // the window can be mirrored (negative axis step)
  float hi = max(e0, e1);
  int i0 = int(ceil(lo));
  int i1 = int(ceil(hi)) - 1;
  if (i1 < i0) {
    i0 = int(floor(0.5 * (lo + hi) + 0.5));
    i1 = i0;
  }
  if (i1 < 0 || i0 >= width) discard; // outside the data: background shows
  i0 = max(i0, 0);
  i1 = min(i1, width - 1);
  int n = i1 - i0 + 1;

  // Age 0 (newest) in the top pixel row. Sampling at each pixel row's top
  // edge keeps the newest row visible even when there are more rows than pixels.
  float fromTop = u_vp.w - 1.0 - pix.y;
  int age = clamp(int(fromTop * float(rows) / u_vp.w), 0, rows - 1);
  // Adding 2 * rows keeps the left operand of % non-negative (GLSL leaves % undefined for negatives).
  int row = (u_head - 1 - age + 2 * rows) % rows;

  float m = -3.0e38;
  for (int t = 0; t < 16; t++) {
    if (t >= n) break;
    // <= 16 bins: one tap each. More: 16 taps spread evenly from i0 to i1 inclusive.
    int i = n <= 16 ? i0 + t : i0 + (t * (n - 1)) / 15;
    m = max(m, texelFetch(u_data, ivec2(i, row), 0).r);
  }

  float v = clamp((m - u_range.x) / (u_range.y - u_range.x), 0.0, 1.0);
  // LUT texel centres sit at (k + 0.5) / 256. Explicit LOD: we are in non-uniform control flow.
  o_color = vec4(textureLod(u_lut, vec2((v * 255.0 + 0.5) / 256.0, 0.5), 0.0).rgb, 1.0);
}
`;

interface Resources {
  generation: number;
  program: Program;
  /** Empty VAO for the attribute-less full-screen triangle. */
  vao: WebGLVertexArrayObject;
  lut: WebGLTexture;
  /** Colormap currently in `lut` ('' = none yet). */
  lutName: string;
  /** The ring texture; null until the first frame type is known. */
  tex: WebGLTexture | null;
  /** Texture size in texels. */
  width: number;
  height: number;
  /** CPU max-reduction factor: texel j holds the max of bins [j*k, (j+1)*k). 1 = none. */
  k: number;
  /** vlen of the frames the texture was set up for. */
  vlen: number;
  /** Ring row that will be written next. */
  head: number;
  uData: WebGLUniformLocation | null;
  uLut: WebGLUniformLocation | null;
  uXmap: WebGLUniformLocation | null;
  uVp: WebGLUniformLocation | null;
  uHead: WebGLUniformLocation | null;
  uRange: WebGLUniformLocation | null;
}

export class WaterfallView extends View {
  static readonly spec: ViewTypeSpec = {
    type: 'waterfall',
    doc: 'Scrolling spectrogram: every frame becomes one row, newest at the top, colored by value from min to max. Changing rows, or the frame type (e.g. on retune), clears the history.',
    accepts: 'f32 frames with vlen >= 2, normally a dB spectrum with a frequency axis',
    params: {
      min: { type: 'number', default: -110, unit: 'frame unit', doc: 'Value mapped to the bottom of the colormap (typically dBFS).' },
      max: { type: 'number', default: -20, unit: 'frame unit', doc: 'Value mapped to the top of the colormap; must be greater than min.' },
      rows: { type: 'number', default: 256, min: 16, max: 2048, integer: true, doc: 'Rows of history (one per frame).' },
      colormap: { type: 'enum', default: 'signal', values: COLORMAPS, doc: 'Color scale.' },
      ...X_WINDOW_PARAMS,
    },
    check: (p: Params) => {
      if (!((p.min as number) < (p.max as number))) {
        return `min (${String(p.min)}) must be less than max (${String(p.max)}); both are in the frame's unit, e.g. dBFS`;
      }
      return checkXWindow(p);
    },
  };

  /** Frames not yet written to the texture: a ring of references, capacity = rows. */
  private queue: (Float32Array | null)[] = [];
  private qStart = 0;
  private qCount = 0;
  /** The texture must be reset to LOW (and the head to 0) before the next row is written. */
  private needsClear = true;
  /** Scratch row for CPU max-reduction (only when vlen > MAX_TEXTURE_SIZE). */
  private reduced: Float32Array | null = null;
  private res: Resources | null = null;
  private readonly win: XWindow = { x0: 0, x1: 1 };
  private rows = 0;
  private min = -110;
  private max = -20;
  private colormap: ColormapName = 'signal';
  private xAuto = true;
  private xMin = 0;
  private xMax = 0;

  constructor(id: string, channel: string, params: Params) {
    super(id, channel, params);
    this.onParams();
  }

  protected onParams(): void {
    const p = this.params;
    this.min = p.min as number;
    this.max = p.max as number;
    this.colormap = p.colormap as ColormapName;
    this.xAuto = p.xAuto as boolean;
    this.xMin = p.xMin as number;
    this.xMax = p.xMax as number;
    const rows = p.rows as number;
    if (rows !== this.rows) this.resizeQueue(rows);
  }

  /** New queue capacity; keeps the newest frames that fit. The texture is reallocated at the next render. */
  private resizeQueue(rows: number): void {
    const next: (Float32Array | null)[] = new Array<Float32Array | null>(rows).fill(null);
    const keep = Math.min(this.qCount, rows);
    const cap = this.queue.length;
    for (let i = 0; i < keep; i++) next[i] = this.queue[(this.qStart + this.qCount - keep + i) % cap];
    this.queue = next;
    this.qStart = 0;
    this.qCount = keep;
    this.rows = rows;
  }

  protected checkType(t: StreamType): string | null {
    if (t.dtype !== 'f32') {
      return `waterfall needs real (f32) frames such as a dB magnitude spectrum, got '${String(t.dtype)}'; tap a spectrum instead`;
    }
    if (!(t.vlen >= 2)) return `waterfall needs frames of at least 2 bins, got vlen ${t.vlen}`;
    return null;
  }

  protected override onTypeChange(): void {
    // Rows of another size or axis would not line up: start the history afresh.
    this.dropQueue();
    this.needsClear = true;
  }

  protected ingest(frame: TapFrame): void {
    const cap = this.queue.length;
    if (this.qCount < cap) {
      this.queue[(this.qStart + this.qCount) % cap] = frame.data;
      this.qCount++;
    } else {
      // Full: the oldest slot becomes the newest.
      this.queue[this.qStart] = frame.data;
      this.qStart = (this.qStart + 1) % cap;
    }
  }

  protected clearData(): void {
    this.dropQueue();
    this.needsClear = true;
  }

  private dropQueue(): void {
    this.queue.fill(null);
    this.qStart = 0;
    this.qCount = 0;
  }

  private ensure(dev: Device): Resources {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null; // handles from an earlier context are dead: drop, don't delete
    const gl = dev.gl;
    const program = dev.program('waterfall', VS, FS);
    const lut = dev.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, lut);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1);
    setSampling(gl, gl.LINEAR);
    const res: Resources = {
      generation: dev.generation,
      program,
      vao: dev.createVertexArray(),
      lut,
      lutName: '',
      tex: null,
      width: 0,
      height: 0,
      k: 1,
      vlen: 0,
      head: 0,
      uData: program.uniform('u_data'),
      uLut: program.uniform('u_lut'),
      uXmap: program.uniform('u_xmap'),
      uVp: program.uniform('u_vp'),
      uHead: program.uniform('u_head'),
      uRange: program.uniform('u_range'),
    };
    this.res = res;
    this.needsClear = true; // a new context has an empty texture: history is gone
    return res;
  }

  /** (Re)allocates the ring texture when its size changes and clears it when asked to. */
  private ensureTexture(dev: Device, r: Resources, t: StreamType): void {
    const gl = dev.gl;
    const maxWidth = dev.maxTextureSize;
    const k = t.vlen <= maxWidth ? 1 : Math.ceil(t.vlen / maxWidth);
    const width = Math.ceil(t.vlen / k);
    const rows = this.rows;
    if (!r.tex || r.width !== width || r.height !== rows) {
      if (r.tex) gl.deleteTexture(r.tex);
      r.tex = null;
      const tex = dev.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      // Immutable storage; R32F is not filterable, and we only texelFetch it anyway.
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, width, rows);
      setSampling(gl, gl.NEAREST);
      r.tex = tex;
      r.width = width;
      r.height = rows;
      this.needsClear = true;
    }
    r.k = k;
    r.vlen = t.vlen;
    if (k > 1 && (!this.reduced || this.reduced.length !== width)) this.reduced = new Float32Array(width);
    if (this.needsClear) {
      gl.bindTexture(gl.TEXTURE_2D, r.tex);
      const fill = lowFillFor(width);
      const chunk = Math.max(1, Math.floor(fill.length / width));
      for (let y = 0; y < rows; y += chunk) {
        dev.uploadTexture2D(0, y, width, Math.min(chunk, rows - y), gl.RED, gl.FLOAT, fill, 0, 4);
      }
      r.head = 0;
      this.needsClear = false;
    }
  }

  /** Writes every queued frame into the ring, oldest first. */
  private flush(dev: Device, r: Resources): void {
    if (this.qCount === 0) return;
    const gl = dev.gl;
    gl.bindTexture(gl.TEXTURE_2D, r.tex);
    const cap = this.queue.length;
    while (this.qCount > 0) {
      const data = this.queue[this.qStart];
      this.queue[this.qStart] = null;
      this.qStart = (this.qStart + 1) % cap;
      this.qCount--;
      if (!data) continue;
      if (r.k === 1) {
        dev.uploadTexture2D(0, r.head, r.width, 1, gl.RED, gl.FLOAT, data, 0, 4);
      } else {
        const out = this.reduced!;
        maxReduce(data, r.vlen, r.k, out);
        dev.uploadTexture2D(0, r.head, r.width, 1, gl.RED, gl.FLOAT, out, 0, 4);
      }
      r.head = (r.head + 1) % r.height;
    }
  }

  protected draw(dev: Device, vp: Rect): void {
    const t = this.frameType;
    if (!t) return;
    const gl = dev.gl;
    const r = this.ensure(dev);
    this.ensureTexture(dev, r, t);
    this.flush(dev, r);
    if (r.lutName !== this.colormap) {
      gl.bindTexture(gl.TEXTURE_2D, r.lut);
      dev.uploadTexture2D(0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, colormapLUT(this.colormap, 256), 0, 4);
      r.lutName = this.colormap;
    }

    // Texel coordinate as a linear function of the pixel column. Element f
    // (fractional, 0..vlen-1) sits at u = (f / (vlen-1) - x0) / (x1 - x0)
    // across the viewport (u = 0 at its left EDGE, 1 at its right edge), so
    // f = (x0 + u * (x1 - x0)) * (vlen-1), with u = column / width at a
    // column's left edge. With CPU reduction, texel j holds elements
    // [j*k, (j+1)*k) and is centred on element j*k + (k-1)/2, i.e. texel
    // coordinate = (f - (k-1)/2) / k.
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const last = t.vlen - 1;
    const k = r.k;
    const a = (this.win.x0 * last - (k - 1) / 2) / k;
    const perColumn = ((this.win.x1 - this.win.x0) * last) / k / vp.w;

    gl.disable(gl.BLEND);
    gl.useProgram(r.program.handle);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, r.tex);
    gl.uniform1i(r.uData, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, r.lut);
    gl.uniform1i(r.uLut, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform2f(r.uXmap, a, perColumn);
    gl.uniform4f(r.uVp, vp.x, vp.y, vp.w, vp.h);
    gl.uniform1i(r.uHead, r.head);
    gl.uniform2f(r.uRange, this.min, this.max);
    gl.bindVertexArray(r.vao);
    dev.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  protected drawOverlay(o: OverlayFrame, title: string): void {
    const t = this.frameType;
    if (!t) return;
    const unit = t.unit ?? '';
    const used = drawRightText(o, `${shortNumber(this.min)}…${shortNumber(this.max)}${unit ? ` ${unit}` : ''}`);
    drawTitle(o, title, used);
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const x = windowAxisRange(t, this.win);
    drawXAxis(o, o.content, x.min, x.max, x.unit, { grid: false });
    this.markerHits.length = 0;
    if (t.axis?.kind === 'frequency') drawMarkers(o, o.content, x.min, x.max, this.markers, this.markerHits);
    strokeFrame(o, o.content);
  }

  dispose(dev: Device | null): void {
    const r = this.res;
    this.res = null;
    this.dropQueue();
    if (!r || !deletable(dev, r.generation)) return;
    const gl = dev.gl;
    if (r.tex) gl.deleteTexture(r.tex);
    gl.deleteTexture(r.lut);
    gl.deleteVertexArray(r.vao);
  }
}

function setSampling(gl: WebGL2RenderingContext, filter: number): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

/** out[j] = max(src[j*k .. min((j+1)*k, n) - 1]); NaN is ignored. */
function maxReduce(src: Float32Array, n: number, k: number, out: Float32Array): void {
  const w = out.length;
  for (let j = 0; j < w; j++) {
    const start = j * k;
    const end = Math.min(start + k, n);
    let m = -Infinity;
    for (let i = start; i < end; i++) {
      const v = src[i];
      if (v > m) m = v;
    }
    out[j] = m === -Infinity ? LOW : m;
  }
}
