// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// High-speed Canvas 2D fallback workspace used ONLY when WebGL2 is unavailable
// (e.g., headless VMs or software-only webviews). Mirrors whitehatgl's Workspace
// API, THEME palette, colormapLUT scales, clickable markers, and PNG capture.

import { MARGIN, THEME, colormapLUT, formatEng } from './whitehatgl.js';

export class Canvas2DWorkspace {
  constructor(container, source) {
    this.container = container;
    this.root = document.createElement('div');
    this.root.className = 'whgl-workspace';
    this.grid = document.createElement('div');
    this.grid.className = 'whgl-grid';
    this.root.appendChild(this.grid);
    container.appendChild(this.root);

    this.slots = [];
    this.byChannel = new Map();
    this.markers = [];
    this.onMarkerClick = null;
    this.columns = 2;
    this.running = false;
    this.rafId = 0;
    this.dirty = true;
    this.frames = 0;

    this.root.addEventListener('click', (ev) => {
      if (!this.onMarkerClick) return;
      const hit = this._markerAt(ev);
      if (hit) this.onMarkerClick(hit.marker, hit.viewId);
    });
    this.root.addEventListener('pointermove', (ev) => {
      this.root.style.cursor = this.onMarkerClick && this._markerAt(ev) ? 'pointer' : '';
    });

    this.ro = new ResizeObserver(() => {
      this.dirty = true;
      if (this.running) this._schedule();
    });
    this.ro.observe(this.root);

    this.unsub = source.onAnyTap((frame) => {
      const list = this.byChannel.get(frame.channel);
      if (!list) return;
      for (const s of list) this._ingest(s, frame);
      this.dirty = true;
      this._schedule();
    });
  }

  views() {
    return { views: this.slots.map((s) => ({ ...s.spec, params: { ...s.spec.params } })), columns: this.columns };
  }

  setMarkers(markers) {
    this.markers = markers.map((m) => ({ ...m }));
    this.dirty = true;
    this._schedule();
  }

  status() {
    return {
      views: this.slots.map((s) => ({ id: s.spec.id, type: s.spec.type, channel: s.spec.channel, frames: s.frames, lastSeq: s.lastSeq, frameType: s.type, error: '' })),
      gl: { frames: this.frames, drawCalls: this.slots.length, bufferBytes: 0, textureBytes: 0 },
      canvas: { width: this.root.clientWidth, height: this.root.clientHeight, dpr: Math.min(2, devicePixelRatio || 1) },
      contextLost: false,
      running: this.running,
      backend: 'canvas2d',
    };
  }

  apply(commands) {
    for (const cmd of commands) {
      if (cmd.op === 'setLayout') {
        this.columns = cmd.columns;
        this.grid.style.gridTemplateColumns = `repeat(${this.columns}, minmax(0, 1fr))`;
      } else if (cmd.op === 'removeView') {
        const idx = this.slots.findIndex((s) => s.spec.id === cmd.id);
        if (idx >= 0) {
          this.slots[idx].cell.remove();
          this.slots.splice(idx, 1);
        }
      } else if (cmd.op === 'addView') {
        const cell = document.createElement('div');
        cell.className = 'whgl-cell';
        cell.style.gridColumn = `span ${Math.min(cmd.colSpan || 1, this.columns)}`;
        cell.style.gridRow = `span ${cmd.rowSpan || 1}`;
        const canvas = document.createElement('canvas');
        canvas.className = 'whgl-overlay';
        cell.appendChild(canvas);
        this.grid.appendChild(cell);
        this.slots.push({
          spec: { id: cmd.id, type: cmd.type, channel: cmd.channel, title: cmd.title || cmd.id, params: { ...(cmd.params || {}) }, colSpan: cmd.colSpan || 1, rowSpan: cmd.rowSpan || 1 },
          cell, canvas, ctx: canvas.getContext('2d'),
          type: null, latest: null, frames: 0, lastSeq: -1,
          wfImg: null, wfRows: 0, wfHead: 0, wfLut: null, wfLutName: '',
          markerHits: [],
        });
      } else if (cmd.op === 'updateView') {
        const s = this.slots.find((x) => x.spec.id === cmd.id);
        if (s && cmd.params) Object.assign(s.spec.params, cmd.params);
      }
    }
    this.byChannel.clear();
    for (const s of this.slots) {
      const list = this.byChannel.get(s.spec.channel);
      if (list) list.push(s);
      else this.byChannel.set(s.spec.channel, [s]);
    }
    this.dirty = true;
    this._schedule();
    return { ok: true, ...this.views() };
  }

  start() {
    this.running = true;
    this.dirty = true;
    this._schedule();
  }

  stop() {
    this.running = false;
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
  }

  capture() {
    this._renderAll();
    const out = document.createElement('canvas');
    const cr = this.root.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    out.width = Math.max(1, Math.round(cr.width * dpr));
    out.height = Math.max(1, Math.round(cr.height * dpr));
    const ctx = out.getContext('2d');
    ctx.fillStyle = THEME.background;
    ctx.fillRect(0, 0, out.width, out.height);
    for (const s of this.slots) {
      const r = s.canvas.getBoundingClientRect();
      ctx.drawImage(s.canvas, Math.round((r.left - cr.left) * dpr), Math.round((r.top - cr.top) * dpr));
    }
    return out.toDataURL('image/png');
  }

  dispose() {
    this.stop();
    this.unsub?.();
    this.ro?.disconnect();
    this.root.remove();
  }

  _schedule() {
    if (!this.running || this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      if (this.dirty) {
        this.dirty = false;
        this._renderAll();
      }
    });
  }

  _ingest(s, frame) {
    const prevType = s.type;
    s.type = frame.type;
    s.latest = frame.data;
    s.frames++;
    s.lastSeq = frame.seq;

    if (s.spec.type === 'waterfall') {
      const rows = s.spec.params.rows || 256;
      const vlen = frame.type.vlen;
      const cmap = s.spec.params.colormap || 'signal';
      if (s.wfLutName !== cmap) {
        s.wfLut = colormapLUT(cmap, 256);
        s.wfLutName = cmap;
      }
      const axisChanged = !prevType || prevType.vlen !== vlen ||
        prevType.axis?.start !== frame.type.axis?.start ||
        prevType.axis?.step !== frame.type.axis?.step;
      if (!s.wfImg || s.wfImg.width !== vlen || s.wfImg.height !== rows || axisChanged) {
        const off = document.createElement('canvas');
        off.width = vlen;
        off.height = rows;
        s.wfOff = off;
        s.wfOffCtx = off.getContext('2d');
        s.wfImg = s.wfOffCtx.createImageData(vlen, rows);
        // Fill with background color
        const d = s.wfImg.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = 11; d[i + 1] = 14; d[i + 2] = 20; d[i + 3] = 255;
        }
        s.wfHead = 0;
      }
      // Write newest row into ring buffer at wfHead
      const min = s.spec.params.min ?? -110;
      const max = s.spec.params.max ?? -20;
      const inv = 255.0 / Math.max(1e-6, max - min);
      const rowOff = s.wfHead * vlen * 4;
      const dst = s.wfImg.data;
      const lut = s.wfLut;
      const src = frame.data;
      for (let x = 0; x < vlen; x++) {
        let idx = Math.round((src[x] - min) * inv);
        if (idx < 0) idx = 0;
        else if (idx > 255) idx = 255;
        const p = rowOff + x * 4;
        const l = idx * 4;
        dst[p]     = lut[l];
        dst[p + 1] = lut[l + 1];
        dst[p + 2] = lut[l + 2];
        dst[p + 3] = 255;
      }
      s.wfHead = (s.wfHead + 1) % rows;
    }
  }

  _markerAt(ev) {
    for (const s of this.slots) {
      if (!s.markerHits.length) continue;
      const r = s.canvas.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) continue;
      const sx = s.canvas.width / r.width;
      const mx = (ev.clientX - r.left) * sx;
      const my = (ev.clientY - r.top) * sx;
      for (const h of s.markerHits) {
        if (mx >= h.x && mx <= h.x + h.w && my >= h.y && my <= h.y + h.h) {
          return { marker: h.marker, viewId: s.spec.id };
        }
      }
    }
    return null;
  }

  _renderAll() {
    this.frames++;
    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const s of this.slots) {
      const r = s.cell.getBoundingClientRect();
      const w = Math.max(1, Math.round(r.width * dpr));
      const h = Math.max(1, Math.round(r.height * dpr));
      if (s.canvas.width !== w || s.canvas.height !== h) {
        s.canvas.width = w;
        s.canvas.height = h;
      }
      const ctx = s.ctx;
      ctx.fillStyle = THEME.background;
      ctx.fillRect(0, 0, w, h);

      const ml = Math.round(MARGIN.left * dpr);
      const mr = Math.round(MARGIN.right * dpr);
      const mt = Math.round(MARGIN.top * dpr);
      const mb = Math.round(MARGIN.bottom * dpr);
      const plot = { x: ml, y: mt, w: Math.max(1, w - ml - mr), h: Math.max(1, h - mt - mb) };

      // Title
      ctx.font = `${Math.round(11 * dpr)}px ${THEME.fontFamily}`;
      ctx.fillStyle = THEME.text;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(s.spec.title, plot.x, Math.round(6 * dpr));

      if (!s.type || !s.latest) continue;
      if (s.spec.type === 'line') this._drawLine(s, ctx, plot, dpr);
      else if (s.spec.type === 'waterfall') this._drawWaterfall(s, ctx, plot, dpr);
      else if (s.spec.type === 'scatter') this._drawScatter(s, ctx, plot, dpr);
    }
  }

  _drawXAxisAndMarkers(s, ctx, plot, dpr, drawGrid) {
    const t = s.type;
    if (!t.axis) return;
    const x0 = t.axis.start;
    const x1 = t.axis.start + t.axis.step * (t.vlen - 1);
    const span = x1 - x0;
    const ticks = 6;
    ctx.font = `${Math.round(10 * dpr)}px ${THEME.fontFamily}`;
    ctx.textBaseline = 'top';
    for (let i = 0; i <= ticks; i++) {
      const f = i / ticks;
      const px = plot.x + f * plot.w;
      if (drawGrid && i > 0 && i < ticks) {
        ctx.strokeStyle = THEME.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, plot.y);
        ctx.lineTo(Math.round(px) + 0.5, plot.y + plot.h);
        ctx.stroke();
      }
      const val = x0 + f * span;
      ctx.fillStyle = THEME.dim;
      ctx.textAlign = i === 0 ? 'left' : i === ticks ? 'right' : 'center';
      const lbl = t.axis.kind === 'frequency'
        ? `${(val / 1e6).toFixed(span > 200e6 ? 0 : 1)}`
        : formatEng(val, t.axis.unit);
      ctx.fillText(lbl, px, plot.y + plot.h + Math.round(4 * dpr));
    }
    if (t.axis.kind === 'frequency') {
      ctx.fillStyle = THEME.dim;
      ctx.textAlign = 'right';
      ctx.fillText('MHz', plot.x - Math.round(6 * dpr), plot.y + plot.h + Math.round(4 * dpr));

      s.markerHits = [];
      for (const m of this.markers) {
        if (m.hi < x0 || m.lo > x1) continue;
        const fx0 = Math.max(0, (m.lo - x0) / span);
        const fx1 = Math.min(1, (m.hi - x0) / span);
        const mx = plot.x + fx0 * plot.w;
        const mw = Math.max(4 * dpr, (fx1 - fx0) * plot.w);
        const my = plot.y + 1;
        ctx.fillStyle = m.color || '#80ed99';
        ctx.fillRect(mx, my, mw, Math.max(2, Math.round(2.5 * dpr)));
        ctx.font = `${Math.round(9.5 * dpr)}px ${THEME.fontFamily}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(m.label || '', mx + mw * 0.5, my + Math.round(4 * dpr));
        s.markerHits.push({ x: mx, y: my, w: mw, h: Math.round(18 * dpr), marker: m });
      }
    }
  }

  _drawLine(s, ctx, plot, dpr) {
    const t = s.type;
    const p = s.spec.params;
    const isDb = (t.unit || '').startsWith('dB');
    const yMin = p.yAuto === false ? (p.yMin ?? -120) : (isDb ? -120 : -1.1);
    const yMax = p.yAuto === false ? (p.yMax ?? 0) : (isDb ? 0 : 1.1);

    // Horizontal grid + Y ticks
    const yTicks = 5;
    ctx.font = `${Math.round(10 * dpr)}px ${THEME.fontFamily}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= yTicks; i++) {
      const f = i / yTicks;
      const py = plot.y + (1 - f) * plot.h;
      ctx.strokeStyle = THEME.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plot.x, Math.round(py) + 0.5);
      ctx.lineTo(plot.x + plot.w, Math.round(py) + 0.5);
      ctx.stroke();
      ctx.fillStyle = THEME.dim;
      const v = yMin + f * (yMax - yMin);
      ctx.fillText(isDb ? `${Math.round(v)}` : v.toFixed(1), plot.x - Math.round(6 * dpr), py);
    }

    this._drawXAxisAndMarkers(s, ctx, plot, dpr, true);

    // Clip to plot rect
    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.x, plot.y, plot.w, plot.h);
    ctx.clip();

    const data = s.latest;
    const n = t.vlen;
    const complex = t.dtype === 'c32';
    const invY = plot.h / Math.max(1e-6, yMax - yMin);
    const stepX = plot.w / Math.max(1, n - 1);

    const trace = (offset, stride, color, fillAlpha) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = (p.lineWidth || 1.5) * dpr;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = plot.x + i * stepX;
        const y = plot.y + plot.h - (data[i * stride + offset] - yMin) * invY;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (fillAlpha > 0) {
        ctx.lineTo(plot.x + plot.w, plot.y + plot.h);
        ctx.lineTo(plot.x, plot.y + plot.h);
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.globalAlpha = fillAlpha;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    };

    if (complex) {
      trace(1, 2, p.color2 || '#f72585', 0);
      trace(0, 2, p.color || '#4cc9f0', isDb ? 0.09 : 0);
    } else {
      trace(0, 1, p.color || '#4cc9f0', isDb ? 0.12 : 0);
    }
    ctx.restore();

    // Legend for c32
    if (complex) {
      ctx.font = `${Math.round(10 * dpr)}px ${THEME.fontFamily}`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'right';
      const yTop = Math.round(6 * dpr);
      ctx.fillStyle = p.color2 || '#f72585';
      ctx.fillText(`■ ${p.label2 || 'Q'}`, plot.x + plot.w, yTop);
      ctx.fillStyle = p.color || '#4cc9f0';
      ctx.fillText(`■ ${p.label || 'I'}`, plot.x + plot.w - Math.round(52 * dpr), yTop);
    }

    ctx.strokeStyle = THEME.axis;
    ctx.lineWidth = 1;
    ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);
  }

  _drawWaterfall(s, ctx, plot, dpr) {
    if (s.wfImg && s.wfOffCtx) {
      s.wfOffCtx.putImageData(s.wfImg, 0, 0);
      const rows = s.wfImg.height;
      const head = s.wfHead; // newest row is (head - 1 + rows) % rows; draw newest at top!
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      // Draw [0..head-1] flipped vertically at top, then [head..rows-1] below
      // Simpler & fast: draw slice [head..rows) at bottom and [0..head) at top with vertical flip
      ctx.translate(plot.x, plot.y);
      const scaleY = plot.h / rows;
      // Part 1 (newest = head-1 down to 0): top of plot, height = head * scaleY
      if (head > 0) {
        ctx.save();
        ctx.translate(0, head * scaleY);
        ctx.scale(1, -1);
        ctx.drawImage(s.wfOff, 0, 0, s.wfOff.width, head, 0, 0, plot.w, head * scaleY);
        ctx.restore();
      }
      // Part 2 (older = rows-1 down to head): bottom of plot
      const tail = rows - head;
      if (tail > 0) {
        ctx.save();
        ctx.translate(0, plot.h);
        ctx.scale(1, -1);
        ctx.drawImage(s.wfOff, 0, head, s.wfOff.width, tail, 0, 0, plot.w, tail * scaleY);
        ctx.restore();
      }
      ctx.restore();
    }

    this._drawXAxisAndMarkers(s, ctx, plot, dpr, false);
    const min = s.spec.params.min ?? -110;
    const max = s.spec.params.max ?? -20;
    ctx.font = `${Math.round(10 * dpr)}px ${THEME.fontFamily}`;
    ctx.fillStyle = THEME.dim;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(`${min}…${max} dBFS`, plot.x + plot.w, Math.round(6 * dpr));

    ctx.strokeStyle = THEME.axis;
    ctx.lineWidth = 1;
    ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);
  }

  _drawScatter(s, ctx, plot, dpr) {
    const side = Math.max(4, Math.min(plot.w, plot.h));
    const sx = plot.x + Math.floor((plot.w - side) / 2);
    const sy = plot.y + Math.floor((plot.h - side) / 2);
    const cx = sx + side * 0.5;
    const cy = sy + side * 0.5;

    const data = s.latest;
    const n = s.type.vlen;
    let maxAbs = 0.01;
    for (let i = 0; i < n * 2; i++) {
      const a = Math.abs(data[i]);
      if (a > maxAbs) maxAbs = a;
    }
    const scale = s.spec.params.autoScale ? Math.max(0.05, Math.min(1.2, maxAbs * 1.15)) : (s.spec.params.scale || 1.0);

    // Crosshairs + unit circle
    ctx.strokeStyle = THEME.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sx, cy); ctx.lineTo(sx + side, cy);
    ctx.moveTo(cx, sy); ctx.lineTo(cx, sy + side);
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(sx, sy, side, side);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = s.spec.params.color || '#80ed99';
    ctx.globalAlpha = s.spec.params.alpha || 0.45;
    const pt = Math.max(1.5, (s.spec.params.pointSize || 2.5) * dpr);
    const half = side * 0.5 / scale;
    for (let i = 0; i < n; i++) {
      const px = cx + data[2 * i] * half;
      const py = cy - data[2 * i + 1] * half;
      ctx.fillRect(px - pt * 0.5, py - pt * 0.5, pt, pt);
    }
    ctx.restore();

    ctx.strokeStyle = THEME.axis;
    ctx.strokeRect(sx + 0.5, sy + 0.5, side - 1, side - 1);
    ctx.font = `${Math.round(10 * dpr)}px ${THEME.fontFamily}`;
    ctx.fillStyle = THEME.dim;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(`±${scale.toFixed(2)} (${n} pts)`, plot.x + plot.w, Math.round(6 * dpr));
  }
}
