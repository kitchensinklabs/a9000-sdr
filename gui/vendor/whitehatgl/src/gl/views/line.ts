/**
 * `line`: spectrum and time-domain traces.
 *
 * Each trace is drawn as instanced segment quads (not GL lines, whose width
 * is capped at 1 px almost everywhere): one instance per segment, four
 * TRIANGLE_STRIP vertices per instance. The sample buffer is bound TWICE as
 * two per-instance attributes, a_y0 at byte offset o and a_y1 at offset
 * o + stride, so instance i sees y[i] and y[i + 1] without any index buffer
 * or CPU-side vertex generation. x is derived from gl_InstanceID.
 *
 * For c32 frames the same buffer feeds two traces: I (offset 0, stride 8)
 * and Q (offset 4, stride 8). For f32 there is one trace (offset 0, stride 4).
 */

import type { Params } from '../../core/schema';
import type { StreamType, TapFrame } from '../../core/types';
import type { Device, Program } from '../device';
import { drawLegend, drawMarkers, drawTitle, drawXAxis, drawYAxis, strokeFrame } from '../overlay';
import type { OverlayFrame, Rect } from '../overlay';
import {
  View,
  X_WINDOW_PARAMS,
  checkColors,
  checkXWindow,
  computeXWindow,
  deletable,
  isDbUnit,
  parseColor,
  windowAxisRange,
} from './view';
import type { ViewTypeSpec, XWindow } from './view';

// Coordinates: positions are computed in viewport PIXELS with the origin at
// the bottom-left of the viewport (GL convention, y up), so that widths and
// normals are isotropic, then converted to clip space at the end.
const VS = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in float a_y0; // y[i]     (per instance)
layout(location = 1) in float a_y1; // y[i + 1] (per instance: same buffer, one stride later)

uniform float u_last;    // vlen - 1: sample i sits at normalized x = i / u_last
uniform vec2 u_xwin;     // visible normalized x window [x0, x1]
uniform vec2 u_yrange;   // data values at the bottom and the top of the viewport
uniform vec2 u_vp;       // viewport size in device pixels
uniform float u_hw;      // half the quad width in px: lineWidth / 2 + 0.5 px antialiasing feather

out float v_d;           // signed distance from the centre line, px

vec2 toPixels(float nx, float y) {
  return vec2((nx - u_xwin.x) / (u_xwin.y - u_xwin.x),
              (y - u_yrange.x) / (u_yrange.y - u_yrange.x)) * u_vp;
}

void main() {
  // Keep values within a few plot heights of the visible range. This makes
  // -Inf (the dB of an exact zero) and wild outliers finite, so the segment
  // direction below stays meaningful and pixel coordinates stay small.
  float span = abs(u_yrange.y - u_yrange.x);
  float lo = min(u_yrange.x, u_yrange.y) - 4.0 * span;
  float hi = max(u_yrange.x, u_yrange.y) + 4.0 * span;

  float i = float(gl_InstanceID);
  vec2 p0 = toPixels(i / u_last, clamp(a_y0, lo, hi));
  vec2 p1 = toPixels((i + 1.0) / u_last, clamp(a_y1, lo, hi));

  vec2 d = p1 - p0;
  float len = length(d);
  vec2 t = len > 1e-5 ? d / len : vec2(1.0, 0.0); // unit tangent
  vec2 n = vec2(-t.y, t.x);                       // unit normal

  // Strip corner from gl_VertexID 0..3: bit 1 selects the end (p0 / p1),
  // bit 0 the side (-n / +n). Order 0,1,2,3 = (p0,-) (p0,+) (p1,-) (p1,+)
  // makes the two triangles (0,1,2) and (1,2,3) of the quad.
  float side = float(gl_VertexID & 1) * 2.0 - 1.0;
  bool atEnd = (gl_VertexID & 2) != 0;

  // Push each end out by half the width along the segment, so consecutive
  // segments overlap at the joint instead of leaving a wedge-shaped gap.
  vec2 p = atEnd ? p1 + t * u_hw : p0 - t * u_hw;
  p += n * (side * u_hw);
  v_d = side * u_hw;

  gl_Position = vec4(p / u_vp * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;

in float v_d;
uniform float u_hw;
uniform vec4 u_color; // straight (non-premultiplied) rgba

out vec4 o_color;

void main() {
  // Approximate 1-px box-filter coverage across the edge: 1 in the core,
  // falling linearly to 0 over the outermost pixel (u_hw = core/2 + 0.5, so
  // the ramp is centred on the nominal edge).
  float a = clamp(u_hw - abs(v_d), 0.0, 1.0) * u_color.a;
  o_color = vec4(u_color.rgb * a, a); // premultiplied, for blendFunc(ONE, ONE_MINUS_SRC_ALPHA)
}
`;

interface Resources {
  generation: number;
  program: Program;
  buffer: WebGLBuffer;
  /** Trace of real frames, or I of complex ones. */
  vaoI: WebGLVertexArrayObject;
  /** Q of complex frames. */
  vaoQ: WebGLVertexArrayObject;
  /** Bytes allocated in `buffer` (0 = none yet) and the layout the VAOs are set up for. */
  bytes: number;
  complex: boolean;
  uLast: WebGLUniformLocation | null;
  uXwin: WebGLUniformLocation | null;
  uYrange: WebGLUniformLocation | null;
  uVp: WebGLUniformLocation | null;
  uHw: WebGLUniformLocation | null;
  uColor: WebGLUniformLocation | null;
}

export class LineView extends View {
  static readonly spec: ViewTypeSpec = {
    type: 'line',
    doc: 'Line plot of the newest frame: a spectrum (frequency axis) or a time-domain block (time axis). Complex frames draw I and Q as two traces.',
    accepts: 'f32 or c32 frames with vlen >= 2, e.g. a dBFS spectrum with a frequency axis or a sample block with a time axis',
    params: {
      yAuto: {
        type: 'boolean',
        default: true,
        doc: "Automatic y range: [-120, 0] when the frame unit starts with 'dB', otherwise [-1.1, 1.1]. When false, use yMin..yMax.",
      },
      yMin: { type: 'number', default: -120, unit: 'frame unit', doc: 'Value at the bottom of the plot when yAuto is false.' },
      yMax: { type: 'number', default: 0, unit: 'frame unit', doc: 'Value at the top of the plot when yAuto is false; must be greater than yMin.' },
      ...X_WINDOW_PARAMS,
      color: { type: 'string', maxLength: 16, default: '#4cc9f0', doc: "Trace color as '#rrggbb' (the I trace of complex frames)." },
      color2: { type: 'string', maxLength: 16, default: '#f72585', doc: "Color of the Q trace of complex frames, '#rrggbb'." },
      lineWidth: { type: 'number', default: 1.5, min: 0.5, max: 8, unit: 'px', doc: 'Trace width in CSS pixels.' },
      label: { type: 'string', maxLength: 12, default: 'I', doc: "What the legend calls the first trace of a complex frame. 'I' suits samples; a frame that carries two curves in its two parts (say a maximum and a mean) can name them." },
      label2: { type: 'string', maxLength: 12, default: 'Q', doc: 'What the legend calls the second trace of a complex frame.' },
    },
    check: (p: Params) => {
      if (p.yAuto === false && !((p.yMin as number) < (p.yMax as number))) {
        return `with yAuto false, yMin (${String(p.yMin)}) must be less than yMax (${String(p.yMax)}), in the frame's unit (e.g. dBFS)`;
      }
      return checkXWindow(p) ?? checkColors(p, ['color', 'color2']);
    },
  };

  private latest: Float32Array | null = null;
  /** `latest` has not been uploaded yet. */
  private pending = false;
  private res: Resources | null = null;
  private readonly win: XWindow = { x0: 0, x1: 1 };
  private readonly color = new Float32Array(4);
  private readonly color2 = new Float32Array(4);
  private yAuto = true;
  private yMin = -120;
  private yMax = 0;
  private xAuto = true;
  private xMin = 0;
  private xMax = 0;
  private lineWidth = 1.5;

  constructor(id: string, channel: string, params: Params) {
    super(id, channel, params);
    this.onParams();
  }

  protected onParams(): void {
    const p = this.params;
    this.yAuto = p.yAuto as boolean;
    this.yMin = p.yMin as number;
    this.yMax = p.yMax as number;
    this.xAuto = p.xAuto as boolean;
    this.xMin = p.xMin as number;
    this.xMax = p.xMax as number;
    this.lineWidth = p.lineWidth as number;
    parseColor(p.color as string, this.color);
    parseColor(p.color2 as string, this.color2);
  }

  protected checkType(t: StreamType): string | null {
    if (t.dtype !== 'f32' && t.dtype !== 'c32') return `line needs f32 or c32 frames, got dtype '${String(t.dtype)}'`;
    if (!(t.vlen >= 2)) {
      return `line needs frames of at least 2 elements, got vlen ${t.vlen}; tap a block of samples (tap vlen > 1) or a spectrum`;
    }
    return null;
  }

  protected ingest(frame: TapFrame): void {
    this.latest = frame.data; // owned by us from here on; uploaded at the next render
    this.pending = true;
  }

  protected clearData(): void {
    this.latest = null;
    this.pending = false;
  }

  /** The y range in effect for frames of type `t` (overlay only; draw() inlines it to avoid allocating). */
  private yRange(t: StreamType): [number, number] {
    if (!this.yAuto) return [this.yMin, this.yMax];
    return isDbUnit(t) ? [-120, 0] : [-1.1, 1.1];
  }

  private ensure(dev: Device): Resources {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null; // handles from an earlier context are dead: drop, don't delete
    const program = dev.program('line', VS, FS);
    const res: Resources = {
      generation: dev.generation,
      program,
      buffer: dev.createBuffer(),
      vaoI: dev.createVertexArray(),
      vaoQ: dev.createVertexArray(),
      bytes: 0,
      complex: false,
      uLast: program.uniform('u_last'),
      uXwin: program.uniform('u_xwin'),
      uYrange: program.uniform('u_yrange'),
      uVp: program.uniform('u_vp'),
      uHw: program.uniform('u_hw'),
      uColor: program.uniform('u_color'),
    };
    this.res = res;
    this.pending = this.latest !== null;
    return res;
  }

  protected draw(dev: Device, vp: Rect, dpr: number): void {
    const t = this.frameType;
    const data = this.latest;
    if (!t || !data) return;
    const gl = dev.gl;
    const r = this.ensure(dev);
    const complex = t.dtype === 'c32';
    const floats = complex ? t.vlen * 2 : t.vlen;
    const bytes = floats * 4;

    // Storage is reallocated only when the frame size or layout changes.
    if (r.bytes !== bytes || r.complex !== complex) {
      gl.bindBuffer(gl.ARRAY_BUFFER, r.buffer);
      dev.allocBuffer(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
      const stride = complex ? 8 : 4;
      bindSegmentAttributes(gl, r.vaoI, r.buffer, 0, stride);
      if (complex) bindSegmentAttributes(gl, r.vaoQ, r.buffer, 4, stride);
      r.bytes = bytes;
      r.complex = complex;
      this.pending = true;
    }
    if (this.pending) {
      gl.bindBuffer(gl.ARRAY_BUFFER, r.buffer);
      dev.uploadBuffer(gl.ARRAY_BUFFER, 0, data, 0, floats);
      this.pending = false;
    }

    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    let y0 = this.yMin;
    let y1 = this.yMax;
    if (this.yAuto) {
      const db = isDbUnit(t);
      y0 = db ? -120 : -1.1;
      y1 = db ? 0 : 1.1;
    }

    gl.useProgram(r.program.handle);
    gl.uniform1f(r.uLast, t.vlen - 1);
    gl.uniform2f(r.uXwin, this.win.x0, this.win.x1);
    gl.uniform2f(r.uYrange, y0, y1);
    gl.uniform2f(r.uVp, vp.w, vp.h);
    gl.uniform1f(r.uHw, (this.lineWidth * dpr) / 2 + 0.5);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const segments = t.vlen - 1;
    if (complex) {
      // Q first so that I is drawn on top.
      gl.uniform4fv(r.uColor, this.color2);
      gl.bindVertexArray(r.vaoQ);
      dev.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments);
    }
    gl.uniform4fv(r.uColor, this.color);
    gl.bindVertexArray(r.vaoI);
    dev.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments);
    gl.bindVertexArray(null);
  }

  protected drawOverlay(o: OverlayFrame, title: string): void {
    const t = this.frameType;
    if (!t) return;
    const reserve =
      t.dtype === 'c32'
        ? drawLegend(o, [
            [String(this.params.label), this.params.color as string],
            [String(this.params.label2), this.params.color2 as string],
          ])
        : 0;
    drawTitle(o, title, reserve);
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const x = windowAxisRange(t, this.win);
    const [y0, y1] = this.yRange(t);
    drawXAxis(o, o.content, x.min, x.max, x.unit, { grid: true });
    drawYAxis(o, o.content, y0, y1, t.unit ?? '', { grid: true });
    this.markerHits.length = 0;
    if (t.axis?.kind === 'frequency') drawMarkers(o, o.content, x.min, x.max, this.markers, this.markerHits);
    strokeFrame(o, o.content);
  }

  dispose(dev: Device | null): void {
    const r = this.res;
    this.res = null;
    this.clearData();
    if (!r || !deletable(dev, r.generation)) return;
    const gl = dev.gl;
    gl.deleteBuffer(r.buffer);
    gl.deleteVertexArray(r.vaoI);
    gl.deleteVertexArray(r.vaoQ);
  }
}

/**
 * Points attributes 0 and 1 of `vao` at the same buffer, one stride apart,
 * both advancing once per instance: instance i reads y[i] and y[i + 1].
 */
function bindSegmentAttributes(
  gl: WebGL2RenderingContext,
  vao: WebGLVertexArrayObject,
  buffer: WebGLBuffer,
  offset: number,
  stride: number,
): void {
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 1, gl.FLOAT, false, stride, offset);
  gl.vertexAttribDivisor(0, 1);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 1, gl.FLOAT, false, stride, offset + stride);
  gl.vertexAttribDivisor(1, 1);
  gl.bindVertexArray(null);
}
