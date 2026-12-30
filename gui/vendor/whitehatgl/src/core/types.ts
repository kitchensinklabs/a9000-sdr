/**
 * Core stream data model.
 *
 * Everything that flows through a pipeline is a stream of fixed-size items held
 * in flat Float32Arrays. There are no per-sample JavaScript objects anywhere on
 * the data path.
 */

/**
 * Sample formats.
 *   f32   real float32 samples
 *   c32   complex float32, interleaved (re, im); full scale is 1.0
 *   ci16  complex int16, interleaved; full scale is 32768 (HackRF-class and wideband front ends)
 *   ci8   complex int8, interleaved; full scale is 128 (RTL-SDR and HackRF native)
 *
 * The integer formats exist so that a wideband stream can reach the first
 * decimating stage in the form the radio delivers it. Converting 320 MS/s to
 * float32 first would quadruple the memory traffic for nothing.
 */
export type DType = 'f32' | 'c32' | 'ci16' | 'ci8';

/** The typed array that holds samples of some DType. */
export type SampleArray = Float32Array | Int16Array | Int8Array;

export function isComplex(dtype: DType): boolean {
  return dtype !== 'f32';
}

export function isInteger(dtype: DType): boolean {
  return dtype === 'ci16' || dtype === 'ci8';
}

/** The value that represents full scale (1.0) in a format. */
export function fullScale(dtype: DType): number {
  return dtype === 'ci16' ? 32768 : dtype === 'ci8' ? 128 : 1;
}

/** Allocates the right typed array for `elements` values of a format. */
export function allocSamples(dtype: DType, elements: number): SampleArray {
  return dtype === 'ci16' ? new Int16Array(elements) : dtype === 'ci8' ? new Int8Array(elements) : new Float32Array(elements);
}

/**
 * Like allocSamples, but backed by shared memory when the environment allows
 * it, so several workers can read the same samples without copying. Falls back
 * to ordinary memory (in a browser, SharedArrayBuffer needs a cross-origin
 * isolated page).
 */
export function allocSharedSamples(dtype: DType, elements: number): SampleArray {
  if (typeof SharedArrayBuffer === 'undefined') return allocSamples(dtype, elements);
  const bytes = elements * (dtype === 'ci16' ? 2 : dtype === 'ci8' ? 1 : 4);
  const buffer = new SharedArrayBuffer(bytes);
  return dtype === 'ci16' ? new Int16Array(buffer) : dtype === 'ci8' ? new Int8Array(buffer) : new Float32Array(buffer);
}

/** True if the samples live in memory other workers can map. */
export function isShared(data: SampleArray): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer;
}

/** True if `data` is the typed array a format requires. */
export function matchesDType(dtype: DType, data: unknown): data is SampleArray {
  return dtype === 'ci16' ? data instanceof Int16Array : dtype === 'ci8' ? data instanceof Int8Array : data instanceof Float32Array;
}

/** Describes what the elements inside one item mean when vlen > 1. */
export interface Axis {
  kind: 'frequency' | 'time' | 'index';
  /** Axis value of element 0. */
  start: number;
  /** Axis increment per element. */
  step: number;
  /** e.g. 'Hz', 's'. */
  unit: string;
}

export interface StreamType {
  dtype: DType;
  /** Elements per item. 1 = plain sample stream; >1 = frames (e.g. a spectrum). */
  vlen: number;
  /** Items per second. */
  rate: number;
  /** Absolute frequency that 0 Hz of a complex baseband stream represents. */
  centerFreq?: number;
  /** Unit of the values, e.g. 'dBFS'. */
  unit?: string;
  axis?: Axis;
}

/**
 * A run of consecutive items. Blocks are BORROWED: `data` is only valid for the
 * duration of the `process()` call that receives it. Copy what you keep.
 */
export interface Block {
  /** At least count * floatsPerItem(type) values, in the typed array `type.dtype` calls for. */
  data: SampleArray;
  /** Number of items. */
  count: number;
  type: StreamType;
  /** Index of the first item since the stream started. */
  index: number;
}

/**
 * One snapshot published by a `tap` node for consumers outside the pipeline
 * (views, recorders, an agent). Unlike a Block, the data is an owned copy.
 *
 * For a sample stream the tap groups `type.vlen` consecutive samples into one
 * frame and `type.axis` is a time axis; for a frame stream (e.g. a spectrum)
 * the frame is passed through with its own axis.
 */
/**
 * Something a node has to say that is not a stream of samples: a decoded
 * station name, a packet, a lock indication. Plain JSON, sent to the
 * application as it happens.
 */
export interface Report {
  /** What kind of thing it is, e.g. 'rds', 'meshtastic.packet'. */
  topic: string;
  /** Id of the node that produced it. */
  node: string;
  /** JSON-serializable content. */
  data: unknown;
}

export interface TapFrame {
  /** Name views subscribe to. */
  channel: string;
  /** Id of the tap node that produced it. */
  node: string;
  /** Type of this frame: exactly one item of `type`. */
  type: StreamType;
  /** Counts published frames on this tap, starting at 0. */
  seq: number;
  /** Index, in the tapped stream, of the first item in this frame. */
  index: number;
  /** floatsPerItem(type) floats. */
  data: Float32Array;
}

/** Number of array elements that make up one item of a stream (two per complex sample). */
export function floatsPerItem(t: StreamType): number {
  return t.vlen * (isComplex(t.dtype) ? 2 : 1);
}

/** Structural equality of two stream types. */
export function sameType(a: StreamType | null | undefined, b: StreamType | null | undefined): boolean {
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

/** Structural equality of two lists of stream types. */
export function sameTypes(a: readonly StreamType[], b: readonly StreamType[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameType(a[i], b[i])) return false;
  return true;
}

/** Plain-JSON copy of a stream type, safe to post across threads. */
export function cloneType(t: StreamType): StreamType {
  const out: StreamType = { dtype: t.dtype, vlen: t.vlen, rate: t.rate };
  if (t.centerFreq !== undefined) out.centerFreq = t.centerFreq;
  if (t.unit !== undefined) out.unit = t.unit;
  if (t.axis) out.axis = { kind: t.axis.kind, start: t.axis.start, step: t.axis.step, unit: t.axis.unit };
  return out;
}

/** Returns `buf` if it can hold `n` floats, otherwise a new, larger array (contents not preserved). */
export function ensureCapacity(buf: Float32Array, n: number): Float32Array {
  if (buf.length >= n) return buf;
  let cap = Math.max(buf.length, 1024);
  while (cap < n) cap *= 2;
  return new Float32Array(cap);
}
