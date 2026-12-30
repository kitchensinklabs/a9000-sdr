/**
 * `scatter`: constellation / IQ plot.
 *
 * The interleaved (re, im) frame is uploaded as-is and read as one vec2
 * attribute per point; gl.POINTS sprites are shaped into soft discs with
 * gl_PointCoord. Blending is additive (SRC_ALPHA, ONE), so where points pile
 * up the plot gets brighter and density reads directly as intensity.
 *
 * The data area is a centered SQUARE inside the plot rect spanning
 * [-scale, scale] on both axes, so circles stay circles whatever the cell
 * aspect. The workspace sets viewport and scissor to that square (via
 * contentRect); the scissor also clips sprites, which unlike triangles may
 * extend past the viewport.
 */

import type { Params } from '../../core/schema';
import type { StreamType, TapFrame } from '../../core/types';
import type { Device, Program } from '../device';
import { THEME, dp, drawRightText, drawTitle, strokeFrame } from '../overlay';
import type { OverlayFrame, Rect } from '../overlay';
import { View, checkColors, deletable, parseColor, shortNumber } from './view';
import type { ViewTypeSpec } from './view';

const VS = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_iq;  // (I, Q) of one point

uniform float u_scale;  // the viewport spans [-u_scale, u_scale] on both axes
uniform float u_size;   // sprite diameter in device px: nominal size + 1 px feather

void main() {
  gl_Position = vec4(a_iq / u_scale, 0.0, 1.0);
  gl_PointSize = u_size;
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;

uniform float u_size;
uniform vec4 u_color;   // rgb, alpha = per-point opacity

out vec4 o_color;

void main() {
  // gl_PointCoord spans the sprite 0..1 (y down, irrelevant for a disc).
  float r = length(gl_PointCoord * 2.0 - 1.0);       // 0 at the centre, 1 at the sprite edge
  float edge = clamp((1.0 - r) * 0.5 * u_size, 0.0, 1.0); // distance to the sprite edge in px: 1-px AA ramp
  float soft = 1.0 - 0.5 * r * r;                     // brighter core, so overlaps build up smoothly
  o_color = vec4(u_color.rgb, u_color.a * edge * soft); // straight alpha for blendFunc(SRC_ALPHA, ONE)
}
`;

interface Resources {
  generation: number;
  program: Program;
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  /** Bytes allocated in `buffer` (0 = none yet). */
  bytes: number;
  uScale: WebGLUniformLocation | null;
  uSize: WebGLUniformLocation | null;
  uColor: WebGLUniformLocation | null;
}

export class ScatterView extends View {
  static readonly spec: ViewTypeSpec = {
    type: 'scatter',
    doc: 'Constellation / IQ scatter of the newest frame: one point per complex element, I across, Q up, in a square spanning ±scale. Overlapping points add up, so density shows as brightness.',
    accepts: 'c32 frames; each complex element is one point',
    params: {
      scale: { type: 'number', default: 1.5, min: 1e-9, max: 1e9, doc: 'Half-width of the square plot: it spans -scale..scale on both axes. With autoScale, where it starts.' },
      autoScale: { type: 'boolean', default: false, doc: 'Follow the data: the plot is sized to hold nearly all the points, in steps of 1, 2, 5 so that the labels stay round, and changes only when the signal level really has.' },
      pointSize: { type: 'number', default: 3, min: 1, max: 32, unit: 'px', doc: 'Point diameter in CSS pixels.' },
      color: { type: 'string', maxLength: 16, default: '#80ed99', doc: "Point color as '#rrggbb'." },
      alpha: { type: 'number', default: 0.6, min: 0, max: 1, doc: 'Opacity of a single point; overlapping points add up.' },
    },
    check: (p: Params) => checkColors(p, ['color']),
  };

  private latest: Float32Array | null = null;
  private pending = false;
  private res: Resources | null = null;
  private readonly color = new Float32Array(4);
  private scale = 1.5;
  private setScale = 1.5;
  private auto = false;
  private extent = 0;
  private sample = new Float32Array(0);
  private pointSize = 3;

  constructor(id: string, channel: string, params: Params) {
    super(id, channel, params);
    this.onParams();
  }

  protected onParams(): void {
    const p = this.params;
    this.auto = p.autoScale === true;
    if (!this.auto || p.scale !== this.setScale) this.scale = p.scale as number;
    this.setScale = p.scale as number;
    this.pointSize = p.pointSize as number;
    parseColor(p.color as string, this.color, p.alpha as number);
  }

  protected checkType(t: StreamType): string | null {
    if (t.dtype !== 'c32') return `scatter needs complex (c32) frames, got '${String(t.dtype)}'; tap a complex IQ stream`;
    if (!(t.vlen >= 1)) return `scatter needs frames of at least 1 point, got vlen ${t.vlen}`;
    return null;
  }

  protected ingest(frame: TapFrame): void {
    this.latest = frame.data;
    this.pending = true;
    if (this.auto) this.follow(frame.data);
  }

  /** Sizes the plot to the points: just outside nearly all of them, on a round value. */
  private follow(data: Float32Array): void {
    // The size nearly all points fit in: the 97th percentile of the larger coordinate, from a sample of them.
    const n = data.length >> 1;
    if (n < 8) return;
    const take = Math.min(n, 256);
    const sample = this.sample.length === take ? this.sample : (this.sample = new Float32Array(take));
    const stride = Math.max(1, Math.floor(n / take));
    for (let i = 0; i < take; i++) {
      const re = Math.abs(data[2 * i * stride]);
      const im = Math.abs(data[2 * i * stride + 1]);
      sample[i] = re > im ? re : im;
    }
    sample.sort();
    const extent = sample[Math.floor(0.97 * (take - 1))];
    if (!(extent > 0)) return;
    // Averaged over frames, then rounded up to 1, 2 or 5 times a power of ten. The plot is resized only
    // when the points would spill out of it or would fill less than half of it.
    this.extent = this.extent > 0 ? this.extent + 0.2 * (extent - this.extent) : extent;
    const want = 1.3 * this.extent;
    if (want <= this.scale && want >= 0.45 * this.scale) return;
    const decade = 10 ** Math.floor(Math.log10(want));
    const mantissa = want / decade;
    this.scale = (mantissa <= 1 ? 1 : mantissa <= 2 ? 2 : mantissa <= 5 ? 5 : 10) * decade;
  }

  protected clearData(): void {
    this.latest = null;
    this.pending = false;
  }

  /** The largest centered square inside the plot. */
  override contentRect(plot: Rect, out: Rect): void {
    const side = Math.max(0, Math.min(plot.w, plot.h));
    out.x = plot.x + Math.floor((plot.w - side) / 2);
    out.y = plot.y + Math.floor((plot.h - side) / 2);
    out.w = side;
    out.h = side;
  }

  private ensure(dev: Device): Resources {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null; // handles from an earlier context are dead: drop, don't delete
    const gl = dev.gl;
    const program = dev.program('scatter', VS, FS);
    const buffer = dev.createBuffer();
    const vao = dev.createVertexArray();
    // The layout never changes (interleaved re,im: stride 8), so the VAO is set up once;
    // reallocating the buffer's storage later does not disturb it.
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
    gl.bindVertexArray(null);
    const res: Resources = {
      generation: dev.generation,
      program,
      buffer,
      vao,
      bytes: 0,
      uScale: program.uniform('u_scale'),
      uSize: program.uniform('u_size'),
      uColor: program.uniform('u_color'),
    };
    this.res = res;
    this.pending = this.latest !== null;
    return res;
  }

  protected draw(dev: Device, _vp: Rect, dpr: number): void {
    const t = this.frameType;
    const data = this.latest;
    if (!t || !data) return;
    const gl = dev.gl;
    const r = this.ensure(dev);
    const floats = t.vlen * 2;
    const bytes = floats * 4;
    if (r.bytes !== bytes) {
      gl.bindBuffer(gl.ARRAY_BUFFER, r.buffer);
      dev.allocBuffer(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
      r.bytes = bytes;
      this.pending = true;
    }
    if (this.pending) {
      gl.bindBuffer(gl.ARRAY_BUFFER, r.buffer);
      dev.uploadBuffer(gl.ARRAY_BUFFER, 0, data, 0, floats);
      this.pending = false;
    }
    gl.useProgram(r.program.handle);
    gl.uniform1f(r.uScale, this.scale);
    gl.uniform1f(r.uSize, Math.min(dev.maxPointSize, this.pointSize * dpr + 1));
    gl.uniform4fv(r.uColor, this.color);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.bindVertexArray(r.vao);
    dev.drawArrays(gl.POINTS, 0, t.vlen);
    gl.bindVertexArray(null);
  }

  protected drawOverlay(o: OverlayFrame, title: string): void {
    const t = this.frameType;
    if (!t) return;
    const used = drawRightText(o, `${t.vlen} pts`);
    drawTitle(o, title, used);
    const c = o.content;
    if (c.w < 4) return;
    const ctx = o.ctx;
    const cx = c.x + Math.floor(c.w / 2) + 0.5;
    const cy = c.y + Math.floor(c.h / 2) + 0.5;

    ctx.save();
    ctx.beginPath();
    ctx.rect(c.x, c.y, c.w, c.h);
    ctx.clip();
    // Crosshair through the origin.
    ctx.strokeStyle = THEME.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(c.x, cy);
    ctx.lineTo(c.x + c.w, cy);
    ctx.moveTo(cx, c.y);
    ctx.lineTo(cx, c.y + c.h);
    ctx.stroke();
    // Unit circle (|z| = 1), clipped to the square when scale < 1.
    const radius = c.w / 2 / this.scale;
    if (radius > 2 && radius < 1e5) {
      ctx.strokeStyle = THEME.grid;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
    strokeFrame(o, c);

    // ±scale labels: I under the square, Q left of it; axis names in the corners.
    const s = shortNumber(this.scale);
    const gap = dp(o, 6);
    const below = c.y + c.h + dp(o, 4);
    ctx.fillStyle = THEME.text;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText(`-${s}`, c.x, below);
    ctx.textAlign = 'center';
    ctx.fillText('0', cx, below);
    ctx.textAlign = 'right';
    ctx.fillText(s, c.x + c.w, below);
    const left = c.x - gap;
    ctx.textBaseline = 'top';
    ctx.fillText(s, left, c.y);
    ctx.textBaseline = 'middle';
    ctx.fillText('0', left, cy);
    ctx.textBaseline = 'bottom';
    ctx.fillText(`-${s}`, left, c.y + c.h);
    ctx.fillStyle = THEME.dim;
    ctx.textBaseline = 'top';
    ctx.fillText('I', left, below);
    // Under the top label rather than in the title row, where a centered square could put it inside the title.
    if (c.h > dp(o, 80)) ctx.fillText('Q', left, c.y + dp(o, 16));
  }

  dispose(dev: Device | null): void {
    const r = this.res;
    this.res = null;
    this.clearData();
    if (!r || !deletable(dev, r.generation)) return;
    dev.gl.deleteBuffer(r.buffer);
    dev.gl.deleteVertexArray(r.vao);
  }
}
