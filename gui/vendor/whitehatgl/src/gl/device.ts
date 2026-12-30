/**
 * Device: the single WebGL2 context of a workspace.
 *
 * Deliberately thin. It is not an abstraction over GL; views call `gl`
 * directly. What it adds is the bookkeeping every view would otherwise repeat:
 *
 *  - context creation with the attributes this library needs,
 *  - program compilation with readable errors (info log + numbered source),
 *    cached by name and with every active uniform location looked up once,
 *  - upload and draw helpers that count draw calls and uploaded bytes into
 *    `stats` (reset per rendered frame by `beginFrame()`),
 *  - context loss / restore handling, exposed as a `generation` number that
 *    views compare against the generation their GL objects were created in.
 *
 * All raw GL lives under src/gl so that a WebGPU backend can later sit behind
 * the same view API.
 */

export interface GLStats {
  /** Frames rendered since the device was created (cumulative). */
  frames: number;
  /** Draw calls issued during the last rendered frame. */
  drawCalls: number;
  /** Bytes uploaded into buffers during the last rendered frame. */
  bufferBytes: number;
  /** Bytes uploaded into textures during the last rendered frame. */
  textureBytes: number;
}

export interface DeviceOptions {
  /** Called after the context was lost. All GL objects are now invalid. */
  onLost?: () => void;
  /** Called after the context was restored. `generation` has changed; recreate everything. */
  onRestored?: () => void;
}

/** A linked program with every active uniform's location looked up once at link time. */
export class Program {
  private readonly locations = new Map<string, WebGLUniformLocation>();

  constructor(
    readonly name: string,
    readonly handle: WebGLProgram,
    gl: WebGL2RenderingContext,
  ) {
    const count = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(handle, i);
      if (!info) continue;
      const loc = gl.getUniformLocation(handle, info.name);
      if (!loc) continue;
      // Arrays are reported as 'name[0]'; register them under the bare name too.
      this.locations.set(info.name, loc);
      if (info.name.endsWith('[0]')) this.locations.set(info.name.slice(0, -3), loc);
    }
  }

  /** Cached location; null if the uniform does not exist or was optimized out. */
  uniform(name: string): WebGLUniformLocation | null {
    return this.locations.get(name) ?? null;
  }
}

/** Thrown by the create helpers when GL returns null, which in practice means the context is lost. */
export class ContextLostError extends Error {
  constructor(what: string) {
    super(`could not create a WebGL ${what}: the context is lost`);
    this.name = 'ContextLostError';
  }
}

export class Device {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly stats: GLStats = { frames: 0, drawCalls: 0, bufferBytes: 0, textureBytes: 0 };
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

  private readonly options: DeviceOptions;
  private readonly programs = new Map<string, Program>();
  private readonly loseExt: WEBGL_lose_context | null;
  private disposed = false;

  /** Throws if WebGL2 is unavailable. */
  constructor(canvas: HTMLCanvasElement, options: DeviceOptions = {}) {
    this.canvas = canvas;
    this.options = options;
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available (canvas.getContext("webgl2") returned null)');
    this.gl = gl;
    // Must be fetched while the context is alive; it is also what dispose() uses to free the context promptly.
    this.loseExt = gl.getExtension('WEBGL_lose_context');
    canvas.addEventListener('webglcontextlost', this.handleLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleRestored, false);
    this.initState();
  }

  /** Queries limits and sets the global state every view relies on. Runs again after a restore. */
  private initState(): void {
    const gl = this.gl;
    this.maxTextureSize = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number | null) || 2048;
    const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array | null;
    this.maxPointSize = range && range.length > 1 ? range[1] : 1;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DITHER);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  private readonly handleLost = (e: Event): void => {
    // Without preventDefault the browser never fires 'webglcontextrestored'.
    e.preventDefault();
    this.lost = true;
    this.generation++;
    this.programs.clear();
    this.options.onLost?.();
  };

  private readonly handleRestored = (): void => {
    this.lost = false;
    this.generation++;
    this.programs.clear();
    this.initState();
    this.options.onRestored?.();
  };

  /** True if GL calls currently do nothing (lost, or lost but the event has not been delivered yet). */
  isLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  /** Starts a rendered frame: bumps `frames` and resets the per-frame counters. */
  beginFrame(): void {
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
  program(name: string, vertexSource: string, fragmentSource: string): Program {
    const cached = this.programs.get(name);
    if (cached) return cached;
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, vertexSource, name);
    let fs: WebGLShader;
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
      throw new ContextLostError('program');
    }
    gl.attachShader(handle, vs);
    gl.attachShader(handle, fs);
    gl.linkProgram(handle);
    const linked = gl.getProgramParameter(handle, gl.LINK_STATUS) as boolean;
    // The program keeps what it needs; the shader objects can go either way.
    gl.detachShader(handle, vs);
    gl.detachShader(handle, fs);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!linked) {
      const log = (gl.getProgramInfoLog(handle) ?? '').trim();
      gl.deleteProgram(handle);
      if (gl.isContextLost()) throw new ContextLostError('program');
      throw new Error(
        `program '${name}' failed to link:\n${log || '(empty info log)'}\n` +
          `--- vertex shader ---\n${numberLines(vertexSource)}\n--- fragment shader ---\n${numberLines(fragmentSource)}`,
      );
    }
    const program = new Program(name, handle, gl);
    this.programs.set(name, program);
    return program;
  }

  private compile(type: number, source: string, programName: string): WebGLShader {
    const gl = this.gl;
    // '#version 300 es' must be the very first characters of the source.
    const src = source.trimStart();
    const shader = gl.createShader(type);
    if (!shader) throw new ContextLostError('shader');
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = (gl.getShaderInfoLog(shader) ?? '').trim();
      gl.deleteShader(shader);
      if (gl.isContextLost()) throw new ContextLostError('shader');
      const kind = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
      throw new Error(`${kind} shader of program '${programName}' failed to compile:\n${log || '(empty info log)'}\n${numberLines(src)}`);
    }
    return shader;
  }

  // ----------------------------------------------------------------- objects

  createBuffer(): WebGLBuffer {
    const b = this.gl.createBuffer();
    if (!b) throw new ContextLostError('buffer');
    return b;
  }

  createTexture(): WebGLTexture {
    const t = this.gl.createTexture();
    if (!t) throw new ContextLostError('texture');
    return t;
  }

  createVertexArray(): WebGLVertexArrayObject {
    const v = this.gl.createVertexArray();
    if (!v) throw new ContextLostError('vertex array');
    return v;
  }

  // ----------------------------------------------------------------- uploads

  /** (Re)allocates storage for the buffer bound to `target`. Contents undefined; not counted as an upload. */
  allocBuffer(target: number, bytes: number, usage: number): void {
    this.gl.bufferData(target, bytes, usage);
  }

  /** bufferSubData of `length` floats of `src` starting at element `srcOffset`, into the buffer bound to `target`. */
  uploadBuffer(target: number, dstByteOffset: number, src: Float32Array, srcOffset: number, length: number): void {
    this.gl.bufferSubData(target, dstByteOffset, src, srcOffset, length);
    this.stats.bufferBytes += length * 4;
  }

  /**
   * texSubImage2D into level 0 of the texture bound to TEXTURE_2D. `srcOffset`
   * is in elements of `src`; `bytesPerTexel` is only used for the stats.
   */
  uploadTexture2D(
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    src: ArrayBufferView,
    srcOffset: number,
    bytesPerTexel: number,
  ): void {
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, x, y, width, height, format, type, src, srcOffset);
    this.stats.textureBytes += width * height * bytesPerTexel;
  }

  // ------------------------------------------------------------------- draws

  drawArrays(mode: number, first: number, count: number): void {
    this.gl.drawArrays(mode, first, count);
    this.stats.drawCalls++;
  }

  drawArraysInstanced(mode: number, first: number, count: number, instances: number): void {
    this.gl.drawArraysInstanced(mode, first, count, instances);
    this.stats.drawCalls++;
  }

  // ---------------------------------------------------------------- testing

  /**
   * Testing aid: loses the context through WEBGL_lose_context. Returns false
   * if the extension is unavailable. The 'lost' handling runs asynchronously.
   */
  simulateContextLoss(): boolean {
    if (!this.loseExt || this.gl.isContextLost()) return false;
    this.loseExt.loseContext();
    return true;
  }

  /**
   * Testing aid: restores a context lost with simulateContextLoss(). Call it
   * after the loss has been delivered (e.g. from a timeout), not synchronously.
   */
  simulateContextRestore(): boolean {
    if (!this.loseExt || !this.gl.isContextLost()) return false;
    this.loseExt.restoreContext();
    return true;
  }

  /** Deletes cached programs, detaches listeners and releases the context. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('webglcontextlost', this.handleLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleRestored, false);
    if (!this.isLost()) for (const p of this.programs.values()) this.gl.deleteProgram(p.handle);
    this.programs.clear();
    // Browsers cap the number of live contexts; give this one back now instead of at GC.
    if (!this.gl.isContextLost()) this.loseExt?.loseContext();
  }
}

/** Source with 1-based line numbers, matching the 0:LINE references in driver logs. */
function numberLines(source: string): string {
  const lines = source.split('\n');
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width, ' ')} | ${line}`).join('\n');
}
