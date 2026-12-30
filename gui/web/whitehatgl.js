/* whitehatgl — BSD-3-Clause License, Copyright (c) 2026 John Stockdale and Kitchen Sink Labs */

// a9000-sdr-oss/gui/vendor/whitehatgl/src/core/types.ts
function isComplex(dtype) {
  return dtype !== "f32";
}
function isInteger(dtype) {
  return dtype === "ci16" || dtype === "ci8";
}
function fullScale(dtype) {
  return dtype === "ci16" ? 32768 : dtype === "ci8" ? 128 : 1;
}
function allocSamples(dtype, elements) {
  return dtype === "ci16" ? new Int16Array(elements) : dtype === "ci8" ? new Int8Array(elements) : new Float32Array(elements);
}
function allocSharedSamples(dtype, elements) {
  if (typeof SharedArrayBuffer === "undefined") return allocSamples(dtype, elements);
  const bytes = elements * (dtype === "ci16" ? 2 : dtype === "ci8" ? 1 : 4);
  const buffer = new SharedArrayBuffer(bytes);
  return dtype === "ci16" ? new Int16Array(buffer) : dtype === "ci8" ? new Int8Array(buffer) : new Float32Array(buffer);
}
function isShared(data) {
  return typeof SharedArrayBuffer !== "undefined" && data.buffer instanceof SharedArrayBuffer;
}
function matchesDType(dtype, data) {
  return dtype === "ci16" ? data instanceof Int16Array : dtype === "ci8" ? data instanceof Int8Array : data instanceof Float32Array;
}
function floatsPerItem(t) {
  return t.vlen * (isComplex(t.dtype) ? 2 : 1);
}
function sameType(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.dtype !== b.dtype || a.vlen !== b.vlen || a.rate !== b.rate) return false;
  if (a.centerFreq !== b.centerFreq || a.unit !== b.unit) return false;
  const x = a.axis;
  const y = b.axis;
  if (x === y) return true;
  if (!x || !y) return false;
  return x.kind === y.kind && x.start === y.start && x.step === y.step && x.unit === y.unit;
}
function sameTypes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameType(a[i], b[i])) return false;
  return true;
}
function cloneType(t) {
  const out = { dtype: t.dtype, vlen: t.vlen, rate: t.rate };
  if (t.centerFreq !== void 0) out.centerFreq = t.centerFreq;
  if (t.unit !== void 0) out.unit = t.unit;
  if (t.axis) out.axis = { kind: t.axis.kind, start: t.axis.start, step: t.axis.step, unit: t.axis.unit };
  return out;
}
function ensureCapacity(buf, n) {
  if (buf.length >= n) return buf;
  let cap = Math.max(buf.length, 1024);
  while (cap < n) cap *= 2;
  return new Float32Array(cap);
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/core/format.ts
var PREFIXES = { [-9]: "n", [-6]: "\xB5", [-3]: "m", 0: "", 3: "k", 6: "M", 9: "G" };
function engExponent(maxAbs) {
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) return 0;
  const e = Math.floor(Math.log10(maxAbs) / 3) * 3;
  return Math.max(-9, Math.min(9, e));
}
function engPrefix(exp) {
  return PREFIXES[exp] ?? "";
}
function formatEng(value, unit = "", digits = 5) {
  if (!Number.isFinite(value)) return String(value);
  const exp = engExponent(Math.abs(value));
  const scaled = value / 10 ** exp;
  const text = Number(scaled.toPrecision(digits)).toString();
  const suffix = `${engPrefix(exp)}${unit}`;
  return suffix ? `${text} ${suffix}` : text;
}
function niceTicks(min, max, target) {
  const span = max - min;
  if (!(span > 0) || !Number.isFinite(span)) return { values: [min], step: 1 };
  const raw = span / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * mag;
  const values = [];
  const first = Math.ceil(min / step - 1e-9);
  const last = Math.floor(max / step + 1e-9);
  for (let i = first; i <= last; i++) values.push(i * step);
  return { values, step };
}
function formatTick(value, step, exp) {
  const scale = 10 ** exp;
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step / scale) - 1e-9)));
  const text = (value / scale).toFixed(decimals);
  return text === "-0" || /^-0\.0*$/.test(text) ? text.slice(1) : text;
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/core/schema.ts
function checkValue(spec, v) {
  switch (spec.type) {
    case "number": {
      if (typeof v !== "number" || !Number.isFinite(v)) return `expected a finite number, got ${describe(v)}`;
      if (spec.integer && !Number.isInteger(v)) return `expected an integer, got ${v}`;
      if (spec.min !== void 0 && v < spec.min) return `${v} is below the minimum ${spec.min}${unitSuffix(spec.unit)}`;
      if (spec.max !== void 0 && v > spec.max) return `${v} is above the maximum ${spec.max}${unitSuffix(spec.unit)}`;
      return spec.check ? spec.check(v) : null;
    }
    case "enum":
      if (typeof v !== "string" || !spec.values.includes(v)) {
        return `expected one of ${spec.values.map((s) => `'${s}'`).join(", ")}, got ${describe(v)}`;
      }
      return null;
    case "boolean":
      return typeof v === "boolean" ? null : `expected true or false, got ${describe(v)}`;
    case "string":
      if (typeof v !== "string") return `expected a string, got ${describe(v)}`;
      if (spec.maxLength !== void 0 && v.length > spec.maxLength) return `string is longer than ${spec.maxLength} characters`;
      return null;
    case "json":
      return spec.check ? spec.check(v) : null;
  }
}
function unitSuffix(unit) {
  return unit ? ` ${unit}` : "";
}
function describe(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "string") return `'${v}'`;
  if (typeof v === "object") return "an object";
  return String(v);
}
function defaultParams(specs) {
  const out = {};
  for (const [name, spec] of Object.entries(specs)) out[name] = structuredClone(spec.default);
  return out;
}
function validateParams(specs, input, base) {
  if (input === void 0 || input === null) return { ok: true, params: { ...base } };
  if (typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: [`params must be an object, got ${describe(input)}`] };
  }
  const out = { ...base };
  const errors = [];
  for (const [name, value] of Object.entries(input)) {
    const spec = Object.hasOwn(specs, name) ? specs[name] : void 0;
    if (!spec) {
      const valid = Object.keys(specs);
      errors.push(`unknown param '${name}' (valid params: ${valid.length ? valid.join(", ") : "none"})`);
      continue;
    }
    const err = checkValue(spec, value);
    if (err) errors.push(`param '${name}': ${err}`);
    else out[name] = structuredClone(value);
  }
  return errors.length ? { ok: false, errors } : { ok: true, params: out };
}
function publicParamSpecs(specs) {
  const out = {};
  for (const [name, spec] of Object.entries(specs)) {
    const copy = {};
    for (const [k, v] of Object.entries(spec)) if (typeof v !== "function") copy[k] = v;
    out[name] = copy;
  }
  return out;
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/device.ts
var Program = class {
  constructor(name, handle, gl) {
    this.name = name;
    this.handle = handle;
    const count = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(handle, i);
      if (!info) continue;
      const loc = gl.getUniformLocation(handle, info.name);
      if (!loc) continue;
      this.locations.set(info.name, loc);
      if (info.name.endsWith("[0]")) this.locations.set(info.name.slice(0, -3), loc);
    }
  }
  name;
  handle;
  locations = /* @__PURE__ */ new Map();
  /** Cached location; null if the uniform does not exist or was optimized out. */
  uniform(name) {
    return this.locations.get(name) ?? null;
  }
};
var ContextLostError = class extends Error {
  constructor(what) {
    super(`could not create a WebGL ${what}: the context is lost`);
    this.name = "ContextLostError";
  }
};
var Device = class {
  canvas;
  gl;
  stats = { frames: 0, drawCalls: 0, bufferBytes: 0, textureBytes: 0 };
  /**
   * Changes whenever previously created GL objects become invalid (on context
   * loss and again on restore). A view whose resources carry another
   * generation must drop them (without deleting) and create new ones.
   */
  generation = 0;
  /** True between the 'webglcontextlost' and 'webglcontextrestored' events. */
  lost = false;
  /** gl.MAX_TEXTURE_SIZE. */
  maxTextureSize = 2048;
  /** Upper end of gl.ALIASED_POINT_SIZE_RANGE. */
  maxPointSize = 1;
  options;
  programs = /* @__PURE__ */ new Map();
  loseExt;
  disposed = false;
  /** Throws if WebGL2 is unavailable. */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.options = options;
    const gl = canvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance"
    });
    if (!gl) throw new Error('WebGL2 is not available (canvas.getContext("webgl2") returned null)');
    this.gl = gl;
    this.loseExt = gl.getExtension("WEBGL_lose_context");
    canvas.addEventListener("webglcontextlost", this.handleLost, false);
    canvas.addEventListener("webglcontextrestored", this.handleRestored, false);
    this.initState();
  }
  /** Queries limits and sets the global state every view relies on. Runs again after a restore. */
  initState() {
    const gl = this.gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
    this.maxPointSize = range && range.length > 1 ? range[1] : 1;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DITHER);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }
  handleLost = (e) => {
    e.preventDefault();
    this.lost = true;
    this.generation++;
    this.programs.clear();
    this.options.onLost?.();
  };
  handleRestored = () => {
    this.lost = false;
    this.generation++;
    this.programs.clear();
    this.initState();
    this.options.onRestored?.();
  };
  /** True if GL calls currently do nothing (lost, or lost but the event has not been delivered yet). */
  isLost() {
    return this.lost || this.gl.isContextLost();
  }
  /** Starts a rendered frame: bumps `frames` and resets the per-frame counters. */
  beginFrame() {
    const s = this.stats;
    s.frames++;
    s.drawCalls = 0;
    s.bufferBytes = 0;
    s.textureBytes = 0;
  }
  // ---------------------------------------------------------------- programs
  /**
   * Compiles and links a program, or returns the cached one with this name.
   * Throws an Error whose message holds the info log and the numbered source.
   */
  program(name, vertexSource, fragmentSource) {
    const cached = this.programs.get(name);
    if (cached) return cached;
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, vertexSource, name);
    let fs;
    try {
      fs = this.compile(gl.FRAGMENT_SHADER, fragmentSource, name);
    } catch (e) {
      gl.deleteShader(vs);
      throw e;
    }
    const handle = gl.createProgram();
    if (!handle) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      throw new ContextLostError("program");
    }
    gl.attachShader(handle, vs);
    gl.attachShader(handle, fs);
    gl.linkProgram(handle);
    const linked = gl.getProgramParameter(handle, gl.LINK_STATUS);
    gl.detachShader(handle, vs);
    gl.detachShader(handle, fs);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!linked) {
      const log = (gl.getProgramInfoLog(handle) ?? "").trim();
      gl.deleteProgram(handle);
      if (gl.isContextLost()) throw new ContextLostError("program");
      throw new Error(
        `program '${name}' failed to link:
${log || "(empty info log)"}
--- vertex shader ---
${numberLines(vertexSource)}
--- fragment shader ---
${numberLines(fragmentSource)}`
      );
    }
    const program = new Program(name, handle, gl);
    this.programs.set(name, program);
    return program;
  }
  compile(type, source, programName) {
    const gl = this.gl;
    const src = source.trimStart();
    const shader = gl.createShader(type);
    if (!shader) throw new ContextLostError("shader");
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = (gl.getShaderInfoLog(shader) ?? "").trim();
      gl.deleteShader(shader);
      if (gl.isContextLost()) throw new ContextLostError("shader");
      const kind = type === gl.VERTEX_SHADER ? "vertex" : "fragment";
      throw new Error(`${kind} shader of program '${programName}' failed to compile:
${log || "(empty info log)"}
${numberLines(src)}`);
    }
    return shader;
  }
  // ----------------------------------------------------------------- objects
  createBuffer() {
    const b = this.gl.createBuffer();
    if (!b) throw new ContextLostError("buffer");
    return b;
  }
  createTexture() {
    const t = this.gl.createTexture();
    if (!t) throw new ContextLostError("texture");
    return t;
  }
  createVertexArray() {
    const v = this.gl.createVertexArray();
    if (!v) throw new ContextLostError("vertex array");
    return v;
  }
  // ----------------------------------------------------------------- uploads
  /** (Re)allocates storage for the buffer bound to `target`. Contents undefined; not counted as an upload. */
  allocBuffer(target, bytes, usage) {
    this.gl.bufferData(target, bytes, usage);
  }
  /** bufferSubData of `length` floats of `src` starting at element `srcOffset`, into the buffer bound to `target`. */
  uploadBuffer(target, dstByteOffset, src, srcOffset, length) {
    this.gl.bufferSubData(target, dstByteOffset, src, srcOffset, length);
    this.stats.bufferBytes += length * 4;
  }
  /**
   * texSubImage2D into level 0 of the texture bound to TEXTURE_2D. `srcOffset`
   * is in elements of `src`; `bytesPerTexel` is only used for the stats.
   */
  uploadTexture2D(x, y, width, height, format, type, src, srcOffset, bytesPerTexel) {
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, x, y, width, height, format, type, src, srcOffset);
    this.stats.textureBytes += width * height * bytesPerTexel;
  }
  // ------------------------------------------------------------------- draws
  drawArrays(mode, first, count) {
    this.gl.drawArrays(mode, first, count);
    this.stats.drawCalls++;
  }
  drawArraysInstanced(mode, first, count, instances) {
    this.gl.drawArraysInstanced(mode, first, count, instances);
    this.stats.drawCalls++;
  }
  // ---------------------------------------------------------------- testing
  /**
   * Testing aid: loses the context through WEBGL_lose_context. Returns false
   * if the extension is unavailable. The 'lost' handling runs asynchronously.
   */
  simulateContextLoss() {
    if (!this.loseExt || this.gl.isContextLost()) return false;
    this.loseExt.loseContext();
    return true;
  }
  /**
   * Testing aid: restores a context lost with simulateContextLoss(). Call it
   * after the loss has been delivered (e.g. from a timeout), not synchronously.
   */
  simulateContextRestore() {
    if (!this.loseExt || !this.gl.isContextLost()) return false;
    this.loseExt.restoreContext();
    return true;
  }
  /** Deletes cached programs, detaches listeners and releases the context. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleLost, false);
    this.canvas.removeEventListener("webglcontextrestored", this.handleRestored, false);
    if (!this.isLost()) for (const p of this.programs.values()) this.gl.deleteProgram(p.handle);
    this.programs.clear();
    if (!this.gl.isContextLost()) this.loseExt?.loseContext();
  }
};
function numberLines(source) {
  const lines = source.split("\n");
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width, " ")} | ${line}`).join("\n");
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/overlay.ts
var MARGIN = { left: 46, right: 8, top: 18, bottom: 20 };
var THEME = {
  background: "#0b0f14",
  /** The background as GL clear color components. */
  backgroundRGB: [11 / 255, 15 / 255, 20 / 255],
  text: "#9fb0c0",
  dim: "rgba(159, 176, 192, 0.6)",
  grid: "rgba(159, 176, 192, 0.09)",
  axis: "rgba(159, 176, 192, 0.22)",
  frame: "rgba(159, 176, 192, 0.26)",
  error: "#ff8a7a",
  marker: "#e9c46a",
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
  /** CSS px. */
  fontSize: 11
};
function dp(o, css) {
  return Math.round(css * o.dpr);
}
function setFont(o) {
  o.ctx.font = `${Math.round(THEME.fontSize * o.dpr)}px ${THEME.fontFamily}`;
}
function beginOverlay(o) {
  const ctx = o.ctx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, o.width, o.height);
  ctx.lineWidth = 1;
  setFont(o);
}
function strokeFrame(o, r, color = THEME.frame) {
  if (r.w < 2 || r.h < 2) return;
  const ctx = o.ctx;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
}
function fitText(ctx, text, maxWidth) {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = lo + hi + 1 >> 1;
    if (ctx.measureText(text.slice(0, mid) + "\u2026").width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + "\u2026" : "";
}
function titleRowY(o) {
  return Math.round(o.plot.y / 2);
}
function drawTitle(o, title, reserveRight = 0) {
  const ctx = o.ctx;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = THEME.text;
  const room = o.plot.w - (reserveRight > 0 ? reserveRight + dp(o, 10) : 0);
  ctx.fillText(fitText(ctx, title, room), o.plot.x, titleRowY(o));
}
function drawRightText(o, text, color = THEME.dim) {
  if (!text) return 0;
  const ctx = o.ctx;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = color;
  const fitted = fitText(ctx, text, o.plot.w / 2);
  ctx.fillText(fitted, o.plot.x + o.plot.w, titleRowY(o));
  return ctx.measureText(fitted).width;
}
function drawLegend(o, items) {
  const ctx = o.ctx;
  const y = titleRowY(o);
  const right = o.plot.x + o.plot.w;
  const gap = dp(o, 8);
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  let x = right;
  for (let i = items.length - 1; i >= 0; i--) {
    const [label, color] = items[i];
    ctx.fillStyle = color;
    ctx.fillText(label, x, y);
    x -= ctx.measureText(label).width + gap;
  }
  return Math.max(0, right - x - gap);
}
function drawMessage(o, text, color) {
  const ctx = o.ctx;
  const r = o.plot;
  if (r.w < 8 || r.h < 8) return;
  const maxWidth = r.w - dp(o, 16);
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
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
    lines[maxLines - 1] = fitText(ctx, lines[maxLines - 1] + "\u2026", maxWidth);
  }
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const cx = r.x + r.w / 2;
  const top = r.y + r.h / 2 - (lines.length - 1) * lineHeight / 2;
  for (let i = 0; i < lines.length; i++) ctx.fillText(fitText(ctx, lines[i], maxWidth), cx, Math.round(top + i * lineHeight));
}
function axisExponent(unit, min, max) {
  if (!unit || unit.startsWith("dB")) return 0;
  return engExponent(Math.max(Math.abs(min), Math.abs(max)));
}
function drawXAxis(o, r, min, max, unit, opts) {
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
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  let lastRight = -Infinity;
  let firstLeft = Infinity;
  for (let i = 0; i < values.length && i < 200; i++) {
    const v = values[i];
    const x = Math.round(r.x + (v - min) / (max - min) * r.w);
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
    const cx = Math.max(w / 2 + 1, Math.min(o.width - w / 2 - 1, x));
    if (cx - w / 2 < lastRight + gap) continue;
    ctx.fillStyle = THEME.text;
    ctx.fillText(label, cx, labelY);
    lastRight = cx + w / 2;
    if (firstLeft === Infinity) firstLeft = cx - w / 2;
  }
  const caption = `${engPrefix(exp)}${unit}`;
  if (caption) {
    const right = Math.min(r.x - gap, firstLeft - gap);
    ctx.textAlign = "right";
    ctx.fillStyle = THEME.dim;
    ctx.fillText(fitText(ctx, caption, right - 2), right, labelY);
  }
}
function drawMarkers(o, r, min, max, markers, hits) {
  if (markers.length === 0 || !(r.w > 1) || !(max > min)) return;
  const ctx = o.ctx;
  const px = (v) => r.x + (v - min) / (max - min) * r.w;
  const barY = r.y + dp(o, 2);
  const textY = r.y + dp(o, 5);
  const gap = dp(o, 3);
  const used = [];
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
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
function markerAt(hits, x, y) {
  let found;
  for (const h of hits) {
    if (x < h.x0 || x > h.x1 || y < h.y0 || y > h.y1) continue;
    if (!found || h.y1 - h.y0 > found.y1 - found.y0) found = h;
  }
  return found?.marker;
}
function drawYAxis(o, r, min, max, unit, opts) {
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
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  let lastTop = Infinity;
  for (let i = 0; i < values.length && i < 200; i++) {
    const v = values[i];
    const y = Math.round(r.y + r.h - (v - min) / (max - min) * r.h);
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
    ctx.textAlign = "right";
    ctx.fillStyle = THEME.dim;
    ctx.fillText(fitText(ctx, caption, r.x - dp(o, 8)), r.x - gap, Math.round(o.plot.y / 2));
  }
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/style.ts
var STYLE_ID = "whitehatgl-style";
var CSS = `
.whgl-workspace {
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  contain: layout paint;
  background: ${THEME.background};
  color: ${THEME.text};
  font: ${THEME.fontSize}px ${THEME.fontFamily};
}
.whgl-canvas {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: block;
}
.whgl-grid {
  position: absolute;
  inset: 0;
  display: grid;
  grid-auto-rows: minmax(0, 1fr);
  gap: 0;
}
.whgl-cell {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(159, 176, 192, 0.07);
}
.whgl-overlay {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
}
`;
var refs = /* @__PURE__ */ new WeakMap();
function acquireStyle(doc) {
  refs.set(doc, (refs.get(doc) ?? 0) + 1);
  if (doc.getElementById(STYLE_ID)) return;
  const el = doc.createElement("style");
  el.id = STYLE_ID;
  el.textContent = CSS;
  doc.head.appendChild(el);
}
function releaseStyle(doc) {
  const n = Math.max(0, (refs.get(doc) ?? 0) - 1);
  refs.set(doc, n);
  if (n === 0) doc.getElementById(STYLE_ID)?.remove();
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/views/view.ts
var View = class {
  id;
  channel;
  /** Complete, validated params. Treated as immutable: replaced, never mutated. */
  params;
  /** Frames received since creation or the last reset (channel change). */
  frames = 0;
  /** `seq` of the last frame received, -1 if none. */
  lastSeq = -1;
  /** Type of the last frame received, accepted or not. */
  frameType = null;
  /** Something visible changed since the last render. */
  dirty = true;
  /** The overlay must be redrawn. */
  overlayDirty = true;
  /** Things to point out on a frequency axis (set by the workspace); views with such an axis draw them. */
  markers = [];
  /** Where the markers were drawn at the last overlay render, for telling which one a click is on. */
  markerHits = [];
  /** Why the current frame type cannot be shown ('' if it can). Evaluated once per type change. */
  typeError = "";
  /** Why the last frame could not be shown ('' if it could). */
  frameError = "";
  /** GPU-side failure (e.g. a shader that does not compile). Sticky for one context generation. */
  glError = "";
  glErrorGeneration = -1;
  constructor(id, channel, params) {
    this.id = id;
    this.channel = channel;
    this.params = params;
  }
  /** Current error ('' if none), as shown in the overlay and in Workspace.status(). */
  get error() {
    return this.glError || this.frameError;
  }
  /** Feeds one frame of this view's channel. Never throws. */
  receive(frame) {
    this.frames++;
    this.lastSeq = frame.seq;
    let err;
    try {
      if (!sameType(frame.type, this.frameType)) {
        const t = cloneType(frame.type);
        this.frameType = t;
        this.typeError = this.checkType(t) ?? "";
        this.overlayDirty = true;
        if (!this.typeError) this.onTypeChange(t);
      }
      err = this.typeError;
      if (!err) {
        const d = frame.data;
        const need = floatsPerItem(frame.type);
        if (!(d instanceof Float32Array)) err = "frame.data is not a Float32Array";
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
    if (this.frames === 1) this.overlayDirty = true;
    this.dirty = true;
  }
  /** Replaces the params (already validated against the spec). */
  setParams(params) {
    this.params = params;
    this.onParams();
    this.overlayDirty = true;
    this.dirty = true;
  }
  /** Forgets all data and counters, e.g. after a channel change. */
  reset() {
    this.frames = 0;
    this.lastSeq = -1;
    this.frameType = null;
    this.typeError = "";
    this.frameError = "";
    this.clearData();
    this.overlayDirty = true;
    this.dirty = true;
  }
  /**
   * The part of the plot rectangle this view draws data into (cell-local
   * device px, y down). The workspace sets the GL viewport and scissor to it.
   * Default: the whole plot.
   */
  contentRect(plot, out) {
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
  render(dev, vp, dpr) {
    if (this.glError) {
      if (this.glErrorGeneration === dev.generation) return;
      this.glError = "";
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
  renderOverlay(o, title, globalError) {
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
  /** Called when an acceptable frame type differs from the previous one (before its first ingest). */
  onTypeChange(_t) {
  }
};
function errorMessage(e) {
  return e instanceof Error ? e.message : String(e);
}
function deletable(dev, generation) {
  return dev !== null && dev.generation === generation && !dev.isLost();
}
var COLOR_RE = /^#[0-9a-fA-F]{6}$/;
function checkColors(params, names) {
  for (const name of names) {
    const v = params[name];
    if (typeof v !== "string" || !COLOR_RE.test(v)) {
      return `param '${name}': expected a color as '#rrggbb' (e.g. '#4cc9f0'), got ${JSON.stringify(v) ?? String(v)}`;
    }
  }
  return null;
}
function parseColor(hex, out, alpha = 1) {
  const n = COLOR_RE.test(hex) ? parseInt(hex.slice(1), 16) : 16777215;
  out[0] = (n >> 16 & 255) / 255;
  out[1] = (n >> 8 & 255) / 255;
  out[2] = (n & 255) / 255;
  out[3] = alpha;
}
var INDEX_AXIS = { kind: "index", start: 0, step: 1, unit: "" };
var X_WINDOW_PARAMS = {
  xAuto: { type: "boolean", default: true, doc: "Show the whole frame. When false, show xMin..xMax." },
  xMin: {
    type: "number",
    default: 0,
    unit: "axis unit",
    doc: "Left edge of the visible range in the frame's axis units (Hz for a spectrum, s for a time block, element index if the frame has no axis). Used when xAuto is false."
  },
  xMax: {
    type: "number",
    default: 0,
    unit: "axis unit",
    doc: "Right edge of the visible range in axis units; must be greater than xMin. Used when xAuto is false."
  }
};
function checkXWindow(p) {
  if (p.xAuto === false && !(p.xMin < p.xMax)) {
    return `with xAuto false, xMin (${String(p.xMin)}) must be less than xMax (${String(p.xMax)}); give both in the frame's axis units (e.g. Hz for a spectrum), or set xAuto true`;
  }
  return null;
}
function computeXWindow(auto, xMin, xMax, t, out) {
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
function windowAxisRange(t, win) {
  const axis = t.axis ?? INDEX_AXIS;
  const full = axis.step * (t.vlen - 1);
  return { min: axis.start + win.x0 * full, max: axis.start + win.x1 * full, unit: axis.unit };
}
function isDbUnit(t) {
  return (t.unit ?? "").startsWith("dB");
}
function shortNumber(v) {
  return Number(v.toPrecision(3)).toString();
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/views/line.ts
var VS = (
  /* glsl */
  `#version 300 es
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
`
);
var FS = (
  /* glsl */
  `#version 300 es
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
`
);
var LineView = class extends View {
  static spec = {
    type: "line",
    doc: "Line plot of the newest frame: a spectrum (frequency axis) or a time-domain block (time axis). Complex frames draw I and Q as two traces.",
    accepts: "f32 or c32 frames with vlen >= 2, e.g. a dBFS spectrum with a frequency axis or a sample block with a time axis",
    params: {
      yAuto: {
        type: "boolean",
        default: true,
        doc: "Automatic y range: [-120, 0] when the frame unit starts with 'dB', otherwise [-1.1, 1.1]. When false, use yMin..yMax."
      },
      yMin: { type: "number", default: -120, unit: "frame unit", doc: "Value at the bottom of the plot when yAuto is false." },
      yMax: { type: "number", default: 0, unit: "frame unit", doc: "Value at the top of the plot when yAuto is false; must be greater than yMin." },
      ...X_WINDOW_PARAMS,
      color: { type: "string", maxLength: 16, default: "#4cc9f0", doc: "Trace color as '#rrggbb' (the I trace of complex frames)." },
      color2: { type: "string", maxLength: 16, default: "#f72585", doc: "Color of the Q trace of complex frames, '#rrggbb'." },
      lineWidth: { type: "number", default: 1.5, min: 0.5, max: 8, unit: "px", doc: "Trace width in CSS pixels." },
      label: { type: "string", maxLength: 12, default: "I", doc: "What the legend calls the first trace of a complex frame. 'I' suits samples; a frame that carries two curves in its two parts (say a maximum and a mean) can name them." },
      label2: { type: "string", maxLength: 12, default: "Q", doc: "What the legend calls the second trace of a complex frame." }
    },
    check: (p) => {
      if (p.yAuto === false && !(p.yMin < p.yMax)) {
        return `with yAuto false, yMin (${String(p.yMin)}) must be less than yMax (${String(p.yMax)}), in the frame's unit (e.g. dBFS)`;
      }
      return checkXWindow(p) ?? checkColors(p, ["color", "color2"]);
    }
  };
  latest = null;
  /** `latest` has not been uploaded yet. */
  pending = false;
  res = null;
  win = { x0: 0, x1: 1 };
  color = new Float32Array(4);
  color2 = new Float32Array(4);
  yAuto = true;
  yMin = -120;
  yMax = 0;
  xAuto = true;
  xMin = 0;
  xMax = 0;
  lineWidth = 1.5;
  constructor(id, channel, params) {
    super(id, channel, params);
    this.onParams();
  }
  onParams() {
    const p = this.params;
    this.yAuto = p.yAuto;
    this.yMin = p.yMin;
    this.yMax = p.yMax;
    this.xAuto = p.xAuto;
    this.xMin = p.xMin;
    this.xMax = p.xMax;
    this.lineWidth = p.lineWidth;
    parseColor(p.color, this.color);
    parseColor(p.color2, this.color2);
  }
  checkType(t) {
    if (t.dtype !== "f32" && t.dtype !== "c32") return `line needs f32 or c32 frames, got dtype '${String(t.dtype)}'`;
    if (!(t.vlen >= 2)) {
      return `line needs frames of at least 2 elements, got vlen ${t.vlen}; tap a block of samples (tap vlen > 1) or a spectrum`;
    }
    return null;
  }
  ingest(frame) {
    this.latest = frame.data;
    this.pending = true;
  }
  clearData() {
    this.latest = null;
    this.pending = false;
  }
  /** The y range in effect for frames of type `t` (overlay only; draw() inlines it to avoid allocating). */
  yRange(t) {
    if (!this.yAuto) return [this.yMin, this.yMax];
    return isDbUnit(t) ? [-120, 0] : [-1.1, 1.1];
  }
  ensure(dev) {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null;
    const program = dev.program("line", VS, FS);
    const res = {
      generation: dev.generation,
      program,
      buffer: dev.createBuffer(),
      vaoI: dev.createVertexArray(),
      vaoQ: dev.createVertexArray(),
      bytes: 0,
      complex: false,
      uLast: program.uniform("u_last"),
      uXwin: program.uniform("u_xwin"),
      uYrange: program.uniform("u_yrange"),
      uVp: program.uniform("u_vp"),
      uHw: program.uniform("u_hw"),
      uColor: program.uniform("u_color")
    };
    this.res = res;
    this.pending = this.latest !== null;
    return res;
  }
  draw(dev, vp, dpr) {
    const t = this.frameType;
    const data = this.latest;
    if (!t || !data) return;
    const gl = dev.gl;
    const r = this.ensure(dev);
    const complex = t.dtype === "c32";
    const floats = complex ? t.vlen * 2 : t.vlen;
    const bytes = floats * 4;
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
    gl.uniform1f(r.uHw, this.lineWidth * dpr / 2 + 0.5);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const segments = t.vlen - 1;
    if (complex) {
      gl.uniform4fv(r.uColor, this.color2);
      gl.bindVertexArray(r.vaoQ);
      dev.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments);
    }
    gl.uniform4fv(r.uColor, this.color);
    gl.bindVertexArray(r.vaoI);
    dev.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments);
    gl.bindVertexArray(null);
  }
  drawOverlay(o, title) {
    const t = this.frameType;
    if (!t) return;
    const reserve = t.dtype === "c32" ? drawLegend(o, [
      [String(this.params.label), this.params.color],
      [String(this.params.label2), this.params.color2]
    ]) : 0;
    drawTitle(o, title, reserve);
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const x = windowAxisRange(t, this.win);
    const [y0, y1] = this.yRange(t);
    drawXAxis(o, o.content, x.min, x.max, x.unit, { grid: true });
    drawYAxis(o, o.content, y0, y1, t.unit ?? "", { grid: true });
    this.markerHits.length = 0;
    if (t.axis?.kind === "frequency") drawMarkers(o, o.content, x.min, x.max, this.markers, this.markerHits);
    strokeFrame(o, o.content);
  }
  dispose(dev) {
    const r = this.res;
    this.res = null;
    this.clearData();
    if (!r || !deletable(dev, r.generation)) return;
    const gl = dev.gl;
    gl.deleteBuffer(r.buffer);
    gl.deleteVertexArray(r.vaoI);
    gl.deleteVertexArray(r.vaoQ);
  }
};
function bindSegmentAttributes(gl, vao, buffer, offset, stride) {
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

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/views/scatter.ts
var VS2 = (
  /* glsl */
  `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_iq;  // (I, Q) of one point

uniform float u_scale;  // the viewport spans [-u_scale, u_scale] on both axes
uniform float u_size;   // sprite diameter in device px: nominal size + 1 px feather

void main() {
  gl_Position = vec4(a_iq / u_scale, 0.0, 1.0);
  gl_PointSize = u_size;
}
`
);
var FS2 = (
  /* glsl */
  `#version 300 es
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
`
);
var ScatterView = class extends View {
  static spec = {
    type: "scatter",
    doc: "Constellation / IQ scatter of the newest frame: one point per complex element, I across, Q up, in a square spanning \xB1scale. Overlapping points add up, so density shows as brightness.",
    accepts: "c32 frames; each complex element is one point",
    params: {
      scale: { type: "number", default: 1.5, min: 1e-9, max: 1e9, doc: "Half-width of the square plot: it spans -scale..scale on both axes. With autoScale, where it starts." },
      autoScale: { type: "boolean", default: false, doc: "Follow the data: the plot is sized to hold nearly all the points, in steps of 1, 2, 5 so that the labels stay round, and changes only when the signal level really has." },
      pointSize: { type: "number", default: 3, min: 1, max: 32, unit: "px", doc: "Point diameter in CSS pixels." },
      color: { type: "string", maxLength: 16, default: "#80ed99", doc: "Point color as '#rrggbb'." },
      alpha: { type: "number", default: 0.6, min: 0, max: 1, doc: "Opacity of a single point; overlapping points add up." }
    },
    check: (p) => checkColors(p, ["color"])
  };
  latest = null;
  pending = false;
  res = null;
  color = new Float32Array(4);
  scale = 1.5;
  setScale = 1.5;
  auto = false;
  extent = 0;
  sample = new Float32Array(0);
  pointSize = 3;
  constructor(id, channel, params) {
    super(id, channel, params);
    this.onParams();
  }
  onParams() {
    const p = this.params;
    this.auto = p.autoScale === true;
    if (!this.auto || p.scale !== this.setScale) this.scale = p.scale;
    this.setScale = p.scale;
    this.pointSize = p.pointSize;
    parseColor(p.color, this.color, p.alpha);
  }
  checkType(t) {
    if (t.dtype !== "c32") return `scatter needs complex (c32) frames, got '${String(t.dtype)}'; tap a complex IQ stream`;
    if (!(t.vlen >= 1)) return `scatter needs frames of at least 1 point, got vlen ${t.vlen}`;
    return null;
  }
  ingest(frame) {
    this.latest = frame.data;
    this.pending = true;
    if (this.auto) this.follow(frame.data);
  }
  /** Sizes the plot to the points: just outside nearly all of them, on a round value. */
  follow(data) {
    const n = data.length >> 1;
    if (n < 8) return;
    const take = Math.min(n, 256);
    const sample = this.sample.length === take ? this.sample : this.sample = new Float32Array(take);
    const stride = Math.max(1, Math.floor(n / take));
    for (let i = 0; i < take; i++) {
      const re = Math.abs(data[2 * i * stride]);
      const im = Math.abs(data[2 * i * stride + 1]);
      sample[i] = re > im ? re : im;
    }
    sample.sort();
    const extent = sample[Math.floor(0.97 * (take - 1))];
    if (!(extent > 0)) return;
    this.extent = this.extent > 0 ? this.extent + 0.2 * (extent - this.extent) : extent;
    const want = 1.3 * this.extent;
    if (want <= this.scale && want >= 0.45 * this.scale) return;
    const decade = 10 ** Math.floor(Math.log10(want));
    const mantissa = want / decade;
    this.scale = (mantissa <= 1 ? 1 : mantissa <= 2 ? 2 : mantissa <= 5 ? 5 : 10) * decade;
  }
  clearData() {
    this.latest = null;
    this.pending = false;
  }
  /** The largest centered square inside the plot. */
  contentRect(plot, out) {
    const side = Math.max(0, Math.min(plot.w, plot.h));
    out.x = plot.x + Math.floor((plot.w - side) / 2);
    out.y = plot.y + Math.floor((plot.h - side) / 2);
    out.w = side;
    out.h = side;
  }
  ensure(dev) {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null;
    const gl = dev.gl;
    const program = dev.program("scatter", VS2, FS2);
    const buffer = dev.createBuffer();
    const vao = dev.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
    gl.bindVertexArray(null);
    const res = {
      generation: dev.generation,
      program,
      buffer,
      vao,
      bytes: 0,
      uScale: program.uniform("u_scale"),
      uSize: program.uniform("u_size"),
      uColor: program.uniform("u_color")
    };
    this.res = res;
    this.pending = this.latest !== null;
    return res;
  }
  draw(dev, _vp, dpr) {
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
  drawOverlay(o, title) {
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
    ctx.strokeStyle = THEME.axis;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(c.x, cy);
    ctx.lineTo(c.x + c.w, cy);
    ctx.moveTo(cx, c.y);
    ctx.lineTo(cx, c.y + c.h);
    ctx.stroke();
    const radius = c.w / 2 / this.scale;
    if (radius > 2 && radius < 1e5) {
      ctx.strokeStyle = THEME.grid;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
    strokeFrame(o, c);
    const s = shortNumber(this.scale);
    const gap = dp(o, 6);
    const below = c.y + c.h + dp(o, 4);
    ctx.fillStyle = THEME.text;
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillText(`-${s}`, c.x, below);
    ctx.textAlign = "center";
    ctx.fillText("0", cx, below);
    ctx.textAlign = "right";
    ctx.fillText(s, c.x + c.w, below);
    const left = c.x - gap;
    ctx.textBaseline = "top";
    ctx.fillText(s, left, c.y);
    ctx.textBaseline = "middle";
    ctx.fillText("0", left, cy);
    ctx.textBaseline = "bottom";
    ctx.fillText(`-${s}`, left, c.y + c.h);
    ctx.fillStyle = THEME.dim;
    ctx.textBaseline = "top";
    ctx.fillText("I", left, below);
    if (c.h > dp(o, 80)) ctx.fillText("Q", left, c.y + dp(o, 16));
  }
  dispose(dev) {
    const r = this.res;
    this.res = null;
    this.clearData();
    if (!r || !deletable(dev, r.generation)) return;
    dev.gl.deleteBuffer(r.buffer);
    dev.gl.deleteVertexArray(r.vao);
  }
};

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/colormap.ts
var COLORMAPS = ["signal", "inferno", "gray"];
var STOPS = {
  // Noise floor stays dark and cool; signals climb through the spectrum to white-hot.
  signal: [
    [0, 5, 7, 22],
    // near-black navy
    [0.14, 14, 26, 92],
    // deep navy-blue
    [0.3, 22, 84, 196],
    // blue
    [0.45, 12, 186, 224],
    // cyan
    [0.6, 52, 204, 96],
    // green
    [0.74, 236, 222, 44],
    // yellow
    [0.88, 232, 58, 34],
    // red
    [1, 255, 255, 255]
    // white
  ],
  // Perceptually ordered warm ramp: black, violet, magenta-red, orange, pale yellow.
  inferno: [
    [0, 0, 0, 5],
    [0.18, 38, 10, 82],
    // deep purple
    [0.38, 118, 26, 110],
    // purple-magenta
    [0.56, 192, 46, 80],
    // magenta-red
    [0.74, 238, 112, 30],
    // orange
    [0.88, 250, 186, 46],
    // amber
    [1, 252, 248, 172]
    // pale yellow
  ],
  gray: [
    [0, 0, 0, 0],
    [1, 255, 255, 255]
  ]
};
var cache = /* @__PURE__ */ new Map();
function colormapLUT(name, size = 256) {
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
function colormapCss(name, t) {
  const lut = colormapLUT(name);
  const i = Math.round(Math.min(1, Math.max(0, t)) * 255) * 4;
  return `rgb(${lut[i]}, ${lut[i + 1]}, ${lut[i + 2]})`;
}

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/views/waterfall.ts
var LOW = -1e30;
var FILL_FLOATS = 1 << 16;
var lowFill = new Float32Array(0);
function lowFillFor(width) {
  if (lowFill.length < Math.max(FILL_FLOATS, width)) lowFill = new Float32Array(Math.max(FILL_FLOATS, width)).fill(LOW);
  return lowFill;
}
var VS3 = (
  /* glsl */
  `#version 300 es
precision highp float;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`
);
var FS3 = (
  /* glsl */
  `#version 300 es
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
`
);
var WaterfallView = class extends View {
  static spec = {
    type: "waterfall",
    doc: "Scrolling spectrogram: every frame becomes one row, newest at the top, colored by value from min to max. Changing rows, or the frame type (e.g. on retune), clears the history.",
    accepts: "f32 frames with vlen >= 2, normally a dB spectrum with a frequency axis",
    params: {
      min: { type: "number", default: -110, unit: "frame unit", doc: "Value mapped to the bottom of the colormap (typically dBFS)." },
      max: { type: "number", default: -20, unit: "frame unit", doc: "Value mapped to the top of the colormap; must be greater than min." },
      rows: { type: "number", default: 256, min: 16, max: 2048, integer: true, doc: "Rows of history (one per frame)." },
      colormap: { type: "enum", default: "signal", values: COLORMAPS, doc: "Color scale." },
      ...X_WINDOW_PARAMS
    },
    check: (p) => {
      if (!(p.min < p.max)) {
        return `min (${String(p.min)}) must be less than max (${String(p.max)}); both are in the frame's unit, e.g. dBFS`;
      }
      return checkXWindow(p);
    }
  };
  /** Frames not yet written to the texture: a ring of references, capacity = rows. */
  queue = [];
  qStart = 0;
  qCount = 0;
  /** The texture must be reset to LOW (and the head to 0) before the next row is written. */
  needsClear = true;
  /** Scratch row for CPU max-reduction (only when vlen > MAX_TEXTURE_SIZE). */
  reduced = null;
  res = null;
  win = { x0: 0, x1: 1 };
  rows = 0;
  min = -110;
  max = -20;
  colormap = "signal";
  xAuto = true;
  xMin = 0;
  xMax = 0;
  constructor(id, channel, params) {
    super(id, channel, params);
    this.onParams();
  }
  onParams() {
    const p = this.params;
    this.min = p.min;
    this.max = p.max;
    this.colormap = p.colormap;
    this.xAuto = p.xAuto;
    this.xMin = p.xMin;
    this.xMax = p.xMax;
    const rows = p.rows;
    if (rows !== this.rows) this.resizeQueue(rows);
  }
  /** New queue capacity; keeps the newest frames that fit. The texture is reallocated at the next render. */
  resizeQueue(rows) {
    const next = new Array(rows).fill(null);
    const keep = Math.min(this.qCount, rows);
    const cap = this.queue.length;
    for (let i = 0; i < keep; i++) next[i] = this.queue[(this.qStart + this.qCount - keep + i) % cap];
    this.queue = next;
    this.qStart = 0;
    this.qCount = keep;
    this.rows = rows;
  }
  checkType(t) {
    if (t.dtype !== "f32") {
      return `waterfall needs real (f32) frames such as a dB magnitude spectrum, got '${String(t.dtype)}'; tap a spectrum instead`;
    }
    if (!(t.vlen >= 2)) return `waterfall needs frames of at least 2 bins, got vlen ${t.vlen}`;
    return null;
  }
  onTypeChange() {
    this.dropQueue();
    this.needsClear = true;
  }
  ingest(frame) {
    const cap = this.queue.length;
    if (this.qCount < cap) {
      this.queue[(this.qStart + this.qCount) % cap] = frame.data;
      this.qCount++;
    } else {
      this.queue[this.qStart] = frame.data;
      this.qStart = (this.qStart + 1) % cap;
    }
  }
  clearData() {
    this.dropQueue();
    this.needsClear = true;
  }
  dropQueue() {
    this.queue.fill(null);
    this.qStart = 0;
    this.qCount = 0;
  }
  ensure(dev) {
    const cur = this.res;
    if (cur && cur.generation === dev.generation) return cur;
    this.res = null;
    const gl = dev.gl;
    const program = dev.program("waterfall", VS3, FS3);
    const lut = dev.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, lut);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1);
    setSampling(gl, gl.LINEAR);
    const res = {
      generation: dev.generation,
      program,
      vao: dev.createVertexArray(),
      lut,
      lutName: "",
      tex: null,
      width: 0,
      height: 0,
      k: 1,
      vlen: 0,
      head: 0,
      uData: program.uniform("u_data"),
      uLut: program.uniform("u_lut"),
      uXmap: program.uniform("u_xmap"),
      uVp: program.uniform("u_vp"),
      uHead: program.uniform("u_head"),
      uRange: program.uniform("u_range")
    };
    this.res = res;
    this.needsClear = true;
    return res;
  }
  /** (Re)allocates the ring texture when its size changes and clears it when asked to. */
  ensureTexture(dev, r, t) {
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
  flush(dev, r) {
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
        const out = this.reduced;
        maxReduce(data, r.vlen, r.k, out);
        dev.uploadTexture2D(0, r.head, r.width, 1, gl.RED, gl.FLOAT, out, 0, 4);
      }
      r.head = (r.head + 1) % r.height;
    }
  }
  draw(dev, vp) {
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
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const last = t.vlen - 1;
    const k = r.k;
    const a = (this.win.x0 * last - (k - 1) / 2) / k;
    const perColumn = (this.win.x1 - this.win.x0) * last / k / vp.w;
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
  drawOverlay(o, title) {
    const t = this.frameType;
    if (!t) return;
    const unit = t.unit ?? "";
    const used = drawRightText(o, `${shortNumber(this.min)}\u2026${shortNumber(this.max)}${unit ? ` ${unit}` : ""}`);
    drawTitle(o, title, used);
    computeXWindow(this.xAuto, this.xMin, this.xMax, t, this.win);
    const x = windowAxisRange(t, this.win);
    drawXAxis(o, o.content, x.min, x.max, x.unit, { grid: false });
    this.markerHits.length = 0;
    if (t.axis?.kind === "frequency") drawMarkers(o, o.content, x.min, x.max, this.markers, this.markerHits);
    strokeFrame(o, o.content);
  }
  dispose(dev) {
    const r = this.res;
    this.res = null;
    this.dropQueue();
    if (!r || !deletable(dev, r.generation)) return;
    const gl = dev.gl;
    if (r.tex) gl.deleteTexture(r.tex);
    gl.deleteTexture(r.lut);
    gl.deleteVertexArray(r.vao);
  }
};
function setSampling(gl, filter) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}
function maxReduce(src, n, k, out) {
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

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/views/registry.ts
var VIEW_TYPES = /* @__PURE__ */ new Map([
  [LineView.spec.type, LineView],
  [WaterfallView.spec.type, WaterfallView],
  [ScatterView.spec.type, ScatterView]
]);

// a9000-sdr-oss/gui/vendor/whitehatgl/src/gl/workspace.ts
var MAX_COLUMNS = 12;
var MAX_SPAN = 12;
var VIEW_COMMAND_DOC = {
  addView: "{op:'addView', id, type, channel, title?, params?, colSpan?, rowSpan?} \u2014 add a view of the frames on tap channel `channel`. Unspecified params take their defaults; title defaults to the id; spans default to 1 (colSpan is clamped to the column count when laid out). Views fill the grid in the order they were added.",
  removeView: "{op:'removeView', id} \u2014 remove a view.",
  updateView: "{op:'updateView', id, channel?, title?, params?, colSpan?, rowSpan?} \u2014 change a view; params are merged over the current ones. A new channel clears the view's data. The type cannot change: removeView, then addView.",
  setLayout: `{op:'setLayout', columns} \u2014 number of grid columns (1..${MAX_COLUMNS}).`
};
var ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
var MAX_TEXT = 200;
var DEFAULT_COLUMNS = 2;
var COMMAND_FIELDS = {
  addView: ["op", "id", "type", "channel", "title", "params", "colSpan", "rowSpan"],
  removeView: ["op", "id"],
  updateView: ["op", "id", "channel", "title", "params", "colSpan", "rowSpan"],
  setLayout: ["op", "columns"]
};
function rect() {
  return { x: 0, y: 0, w: 0, h: 0 };
}
function currentDpr() {
  const d = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(2, d);
}
function copySpec(s) {
  return { ...s, params: structuredClone(s.params) };
}
var Workspace = class {
  root;
  canvas;
  grid;
  /** The GL device; null if WebGL2 is unavailable. Exposed for diagnostics and context-loss testing. */
  device;
  /** Message explaining why there is no device ('' if there is one). */
  glUnavailable;
  resizeObserver;
  unsubscribe;
  slots = [];
  markers = [];
  /**
   * Called when a marker is clicked on any view that draws them (its label, or the bar over its extent),
   * with the marker and the id of the view. Set it to make markers something to pick; the pointer then
   * shows a hand over them.
   */
  onMarkerClick = null;
  byChannel = /* @__PURE__ */ new Map();
  columns = DEFAULT_COLUMNS;
  running = false;
  rafId = 0;
  disposed = false;
  /** Cell geometry must be re-measured before the next render. */
  layoutDirty = true;
  /** Render at the next opportunity even if no view is dirty. */
  forceNext = true;
  dpr = 1;
  cssWidth = 0;
  cssHeight = 0;
  dprQuery = null;
  constructor(container, source) {
    const doc = container.ownerDocument;
    acquireStyle(doc);
    this.root = doc.createElement("div");
    this.root.className = "whgl-workspace";
    this.canvas = doc.createElement("canvas");
    this.canvas.className = "whgl-canvas";
    this.grid = doc.createElement("div");
    this.grid.className = "whgl-grid";
    this.root.append(this.canvas, this.grid);
    this.root.addEventListener("click", this.onClick);
    this.root.addEventListener("pointermove", this.onPointerMove);
    container.appendChild(this.root);
    this.applyColumns();
    let device = null;
    let reason = "";
    try {
      device = new Device(this.canvas, { onLost: this.onContextLost, onRestored: this.onContextRestored });
    } catch (e) {
      reason = errorMessage(e);
    }
    this.device = device;
    this.glUnavailable = reason ? `WebGL2 unavailable: ${reason}` : "";
    this.resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(this.onResize) : null;
    this.resizeObserver?.observe(this.root);
    this.watchDpr();
    this.unsubscribe = source.onAnyTap(this.onFrame);
  }
  // ------------------------------------------------------------ description
  describe() {
    const viewTypes = [];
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
  setMarkers(markers) {
    this.markers = markers.map((m) => ({ ...m }));
    for (const s of this.slots) {
      s.view.markers = this.markers;
      s.view.overlayDirty = true;
    }
  }
  views() {
    return { views: this.slots.map((s) => copySpec(s.spec)), columns: this.columns };
  }
  /**
   * Applies a list of commands atomically: each is validated against a copy
   * of the current layout; if any fails nothing changes and the result names
   * the failing command and how to fix it.
   */
  apply(commands) {
    if (this.disposed) return { ok: false, error: { index: -1, message: "the workspace has been disposed" }, ...this.views() };
    if (!Array.isArray(commands)) {
      return {
        ok: false,
        error: { index: -1, message: "apply() takes an array of commands, e.g. [{op:'setLayout', columns:2}]" },
        ...this.views()
      };
    }
    const draft = {
      // Shallow spec copies suffice: validateParams always returns new params objects.
      views: this.slots.map((s) => ({ spec: { ...s.spec }, fresh: false })),
      columns: this.columns
    };
    for (let i = 0; i < commands.length; i++) {
      const message = applyCommand(draft, commands[i]);
      if (message) return { ok: false, error: { index: i, message }, ...this.views() };
    }
    if (commands.length > 0) this.commit(draft);
    return { ok: true, ...this.views() };
  }
  status() {
    const dev = this.device;
    const views = this.slots.map((s) => ({
      id: s.spec.id,
      type: s.spec.type,
      channel: s.spec.channel,
      frames: s.view.frames,
      lastSeq: s.view.lastSeq,
      frameType: s.view.frameType ? cloneType(s.view.frameType) : null,
      error: this.glUnavailable || s.view.error
    }));
    return {
      views,
      gl: dev ? { ...dev.stats } : { frames: 0, drawCalls: 0, bufferBytes: 0, textureBytes: 0 },
      canvas: { width: this.canvas.width, height: this.canvas.height, dpr: this.dpr },
      contextLost: dev ? dev.isLost() : true,
      running: this.running
    };
  }
  // ------------------------------------------------------------- rendering
  /** Starts the requestAnimationFrame loop. Frames are rendered only when something changed. */
  start() {
    if (this.running || this.disposed) return;
    this.running = true;
    this.forceNext = true;
    this.layoutDirty = true;
    this.requestRender();
  }
  stop() {
    this.running = false;
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }
  /** Re-measures and renders everything synchronously. Works without rAF (hidden tab, stopped loop). */
  renderOnce() {
    this.render(true);
  }
  /**
   * Renders, then composites the GL canvas and every overlay into a PNG data
   * URL, scaled down to at most `maxWidth` px wide if given. A hidden (0-size)
   * workspace yields a 1x1 image.
   */
  capture(maxWidth) {
    this.renderOnce();
    const doc = this.root.ownerDocument;
    const out = doc.createElement("canvas");
    const W = this.canvas.width;
    const H = this.canvas.height;
    const visible = this.cssWidth > 0 && this.cssHeight > 0 && W > 0 && H > 0;
    const scale = maxWidth !== void 0 && Number.isFinite(maxWidth) && maxWidth > 0 && W > maxWidth ? maxWidth / W : 1;
    out.width = visible ? Math.max(1, Math.round(W * scale)) : 1;
    out.height = visible ? Math.max(1, Math.round(H * scale)) : 1;
    const ctx = out.getContext("2d");
    if (!ctx) return out.toDataURL("image/png");
    ctx.fillStyle = THEME.background;
    ctx.fillRect(0, 0, out.width, out.height);
    if (visible) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (this.device && !this.device.isLost()) ctx.drawImage(this.canvas, 0, 0, out.width, out.height);
      for (const s of this.slots) {
        if (s.box.w < 1 || s.box.h < 1 || s.canvas.width < 1 || s.canvas.height < 1) continue;
        ctx.drawImage(s.canvas, s.box.x * scale, s.box.y * scale, s.box.w * scale, s.box.h * scale);
      }
    }
    return out.toDataURL("image/png");
  }
  dispose() {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    try {
      this.unsubscribe();
    } catch {
    }
    this.resizeObserver?.disconnect();
    this.dprQuery?.removeEventListener("change", this.onDprChange);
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
  markerUnder(event) {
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
  onClick = (event) => {
    if (!this.onMarkerClick || this.disposed) return;
    const hit = this.markerUnder(event);
    if (hit) this.onMarkerClick(hit.marker, hit.view);
  };
  onPointerMove = (event) => {
    if (this.disposed) return;
    this.root.style.cursor = this.onMarkerClick && this.markerUnder(event) ? "pointer" : "";
  };
  onFrame = (frame) => {
    if (this.disposed) return;
    const list = this.byChannel.get(frame.channel);
    if (!list) return;
    for (let i = 0; i < list.length; i++) list[i].view.receive(frame);
    this.requestRender();
  };
  onResize = () => {
    if (this.disposed) return;
    this.layoutDirty = true;
    if (this.running) this.render(false);
  };
  onDprChange = () => {
    if (this.disposed) return;
    this.watchDpr();
    this.layoutDirty = true;
    this.requestRender();
  };
  onContextLost = () => {
    this.markAllOverlays();
    this.forceNext = true;
    this.requestRender();
  };
  onContextRestored = () => {
    this.markAllOverlays();
    this.forceNext = true;
    this.requestRender();
  };
  /** Re-arms a media query that fires when the device-pixel ratio changes (e.g. moving to another monitor). */
  watchDpr() {
    this.dprQuery?.removeEventListener("change", this.onDprChange);
    this.dprQuery = null;
    if (typeof matchMedia !== "function" || typeof devicePixelRatio !== "number") return;
    const q = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    q.addEventListener("change", this.onDprChange);
    this.dprQuery = q;
  }
  requestRender() {
    if (!this.running || this.disposed || this.rafId !== 0) return;
    this.rafId = requestAnimationFrame(this.tick);
  }
  tick = () => {
    this.rafId = 0;
    if (!this.running || this.disposed) return;
    if (currentDpr() !== this.dpr) this.layoutDirty = true;
    if (this.needsRender()) this.render(false);
  };
  needsRender() {
    if (this.forceNext || this.layoutDirty) return true;
    const slots = this.slots;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s.view.dirty || s.view.overlayDirty || s.overlayDirty) return true;
    }
    return false;
  }
  markAllOverlays() {
    for (const s of this.slots) s.overlayDirty = true;
  }
  /** Message every overlay shows instead of its own content ('' if none). */
  globalError() {
    if (this.glUnavailable) return this.glUnavailable;
    if (this.device?.lost) return "WebGL context lost; waiting for the browser to restore it";
    return "";
  }
  // ---------------------------------------------------------- render pass
  render(force) {
    if (this.disposed) return;
    if (force || this.layoutDirty) this.measure();
    this.forceNext = false;
    if (!(this.cssWidth > 0 && this.cssHeight > 0)) return;
    const slots = this.slots;
    const dev = this.device;
    if (dev && !dev.isLost()) this.drawGL(dev);
    else for (let i = 0; i < slots.length; i++) slots[i].view.dirty = false;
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
  drawGL(dev) {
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
  measure() {
    this.layoutDirty = false;
    const dpr = currentDpr();
    if (dpr !== this.dpr) {
      this.dpr = dpr;
      this.markAllOverlays();
    }
    const cr = this.canvas.getBoundingClientRect();
    this.cssWidth = cr.width;
    this.cssHeight = cr.height;
    if (!(cr.width > 0 && cr.height > 0)) return;
    const W = Math.max(1, Math.round(cr.width * dpr));
    const H = Math.max(1, Math.round(cr.height * dpr));
    if (this.canvas.width !== W) this.canvas.width = W;
    if (this.canvas.height !== H) this.canvas.height = H;
    const ml = Math.round(MARGIN.left * dpr);
    const mr = Math.round(MARGIN.right * dpr);
    const mt = Math.round(MARGIN.top * dpr);
    const mb = Math.round(MARGIN.bottom * dpr);
    for (const s of this.slots) {
      const r = s.canvas.getBoundingClientRect();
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
  commit(d) {
    const old = /* @__PURE__ */ new Map();
    for (const s of this.slots) old.set(s.spec.id, s);
    const next = [];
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
  createSlot(spec) {
    const cls = VIEW_TYPES.get(spec.type);
    if (!cls) throw new Error(`internal: unvalidated view type '${spec.type}'`);
    const view = new cls(spec.id, spec.channel, spec.params);
    const doc = this.root.ownerDocument;
    const cell = doc.createElement("div");
    cell.className = "whgl-cell";
    cell.dataset.view = spec.id;
    const canvas = doc.createElement("canvas");
    canvas.className = "whgl-overlay";
    canvas.width = 0;
    canvas.height = 0;
    cell.appendChild(canvas);
    const plot = rect();
    const content = rect();
    const ctx = canvas.getContext("2d");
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
      overlayDirty: true
    };
  }
  updateSlot(slot, next) {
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
  destroySlot(slot) {
    slot.view.dispose(this.device);
    slot.cell.remove();
    slot.canvas.width = 0;
    slot.canvas.height = 0;
  }
  applyColumns() {
    this.grid.style.gridTemplateColumns = `repeat(${this.columns}, minmax(0, 1fr))`;
  }
  styleCell(s) {
    s.cell.style.gridColumn = `span ${Math.min(s.spec.colSpan, this.columns)}`;
    s.cell.style.gridRow = `span ${s.spec.rowSpan}`;
  }
};
function sameParams(a, b) {
  if (a === b) return true;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!Object.is(a[k], b[k])) return false;
  return true;
}
function describeValue(v) {
  if (v === void 0) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "string") return `'${v.length > 40 ? `${v.slice(0, 40)}\u2026` : v}'`;
  if (typeof v === "object") return "an object";
  return String(v);
}
function idList(d) {
  return d.views.length ? d.views.map((v) => `'${v.spec.id}'`).join(", ") : "none";
}
function findView(d, id) {
  return typeof id === "string" ? d.views.find((v) => v.spec.id === id) : void 0;
}
function checkSpan(where, name, v) {
  if (v === void 0) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_SPAN) {
    return `${where}: ${name} must be an integer from 1 to ${MAX_SPAN}, got ${describeValue(v)}`;
  }
  return null;
}
function checkChannel(where, v) {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_TEXT) {
    return `${where}: channel must be the name of a tap channel (a non-empty string), got ${describeValue(v)}`;
  }
  return null;
}
function checkTitle(where, v) {
  if (v === void 0) return null;
  if (typeof v !== "string" || v.length > MAX_TEXT) return `${where}: title must be a string of at most ${MAX_TEXT} characters, got ${describeValue(v)}`;
  return null;
}
function mergeParams(where, type, input, base) {
  const cls = VIEW_TYPES.get(type);
  if (!cls) return `${where}: unknown view type '${type}'`;
  const res = validateParams(cls.spec.params, input, base);
  if (!res.ok) return `${where}: ${res.errors.join("; ")}`;
  const err = cls.spec.check?.(res.params);
  return err ? `${where}: ${err}` : res.params;
}
function applyCommand(d, raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return `each command must be an object like {op:'addView', ...}, got ${describeValue(raw)}`;
  }
  const cmd = raw;
  const op = cmd.op;
  if (typeof op !== "string" || !Object.hasOwn(COMMAND_FIELDS, op)) {
    return `unknown op ${describeValue(op)} (valid ops: ${Object.keys(COMMAND_FIELDS).join(", ")})`;
  }
  const allowed = COMMAND_FIELDS[op];
  for (const key of Object.keys(cmd)) {
    if (allowed.includes(key)) continue;
    if (op === "updateView" && key === "type") {
      return `updateView cannot change a view's type; use removeView and then addView with the new type`;
    }
    return `${op}: unknown field '${key}' (valid fields: ${allowed.join(", ")})`;
  }
  switch (op) {
    case "addView": {
      const id = cmd.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id)) {
        return `addView: id must be 1-64 letters, digits, '_' or '-', starting with a letter or '_'; got ${describeValue(id)}`;
      }
      if (findView(d, id)) {
        return `addView: a view with id '${id}' already exists (existing ids: ${idList(d)}); use updateView to change it, or choose another id`;
      }
      const type = cmd.type;
      if (typeof type !== "string" || !VIEW_TYPES.has(type)) {
        return `addView '${id}': unknown view type ${describeValue(type)} (valid types: ${[...VIEW_TYPES.keys()].join(", ")})`;
      }
      const where = `addView '${id}' (${type})`;
      const err = checkChannel(where, cmd.channel) ?? checkTitle(where, cmd.title) ?? checkSpan(where, "colSpan", cmd.colSpan) ?? checkSpan(where, "rowSpan", cmd.rowSpan);
      if (err) return err;
      const cls = VIEW_TYPES.get(type);
      const params = mergeParams(where, type, cmd.params, defaultParams(cls.spec.params));
      if (typeof params === "string") return params;
      d.views.push({
        spec: {
          id,
          type,
          channel: cmd.channel,
          title: cmd.title ?? id,
          params,
          colSpan: cmd.colSpan ?? 1,
          rowSpan: cmd.rowSpan ?? 1
        },
        fresh: true
      });
      return null;
    }
    case "removeView": {
      const i = typeof cmd.id === "string" ? d.views.findIndex((v) => v.spec.id === cmd.id) : -1;
      if (i < 0) return `removeView: no view with id ${describeValue(cmd.id)} (existing ids: ${idList(d)})`;
      d.views.splice(i, 1);
      return null;
    }
    case "updateView": {
      const v = findView(d, cmd.id);
      if (!v) return `updateView: no view with id ${describeValue(cmd.id)} (existing ids: ${idList(d)}); use addView to create one`;
      const s = v.spec;
      const where = `updateView '${s.id}' (${s.type})`;
      const err = (cmd.channel !== void 0 ? checkChannel(where, cmd.channel) : null) ?? checkTitle(where, cmd.title) ?? checkSpan(where, "colSpan", cmd.colSpan) ?? checkSpan(where, "rowSpan", cmd.rowSpan);
      if (err) return err;
      let params = s.params;
      if (cmd.params !== void 0) {
        const merged = mergeParams(where, s.type, cmd.params, s.params);
        if (typeof merged === "string") return merged;
        params = merged;
      }
      v.spec = {
        ...s,
        channel: cmd.channel ?? s.channel,
        title: cmd.title ?? s.title,
        params,
        colSpan: cmd.colSpan ?? s.colSpan,
        rowSpan: cmd.rowSpan ?? s.rowSpan
      };
      return null;
    }
    case "setLayout": {
      const c = cmd.columns;
      if (typeof c !== "number" || !Number.isInteger(c) || c < 1 || c > MAX_COLUMNS) {
        return `setLayout: columns must be an integer from 1 to ${MAX_COLUMNS}, got ${describeValue(c)}`;
      }
      d.columns = c;
      return null;
    }
  }
}
export {
  COLORMAPS,
  ContextLostError,
  Device,
  LineView,
  MARGIN,
  MAX_COLUMNS,
  MAX_SPAN,
  Program,
  ScatterView,
  THEME,
  VIEW_COMMAND_DOC,
  VIEW_TYPES,
  View,
  WaterfallView,
  Workspace,
  allocSamples,
  allocSharedSamples,
  cloneType,
  colormapCss,
  colormapLUT,
  ensureCapacity,
  floatsPerItem,
  formatEng,
  fullScale,
  isComplex,
  isInteger,
  isShared,
  matchesDType,
  sameType,
  sameTypes
};
