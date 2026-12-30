// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// High-performance WebAssembly SIMD128 DSP engine for a9000-sdr WebGL2 GUI.
// Computes Hann-windowed FFT spectra (live + EMA + peak hold), CS16/CS8 IQ
// unpacking, and 2x2 MIMO zero-lag / multi-lag phase coherence.

import { A9000_DSP_WASM_B64 } from './a9000_dsp_wasm.js';

const PAGE = 65536;
const MAX_BURST = 4096;
const MAX_LAG = 8;

let compiledModule = null;

function getModule() {
  if (compiledModule) return compiledModule;
  const bin = atob(A9000_DSP_WASM_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  compiledModule = new WebAssembly.Module(bytes);
  return compiledModule;
}

/** Build DIF twiddle table matching pass2 / pass4 in gui/wasm/a9000_dsp.c. */
function buildTwiddles(n) {
  const tw = new Float32Array(2 * n);
  let off = 0;
  let B = n;
  if ((Math.clz32(n) ^ 31) & 1) {
    const h = n >> 1;
    for (let j = 0; j < h; j++) {
      const a = (-Math.PI * j) / h;
      tw[off + j] = Math.cos(a);
      tw[off + h + j] = Math.sin(a);
    }
    off += n;
    B = h;
  }
  for (; B >= 16; B >>= 2) {
    const q = B >> 2;
    for (let j = 0; j < q; j++) {
      const a1 = (-Math.PI * j) / (2 * q);
      const a2 = (-Math.PI * j) / q;
      tw[off + j] = Math.cos(a1);
      tw[off + q + j] = Math.sin(a1);
      tw[off + 2 * q + j] = Math.cos(a2);
      tw[off + 3 * q + j] = Math.sin(a2);
    }
    off += B;
  }
  return tw;
}

/** Bit-reversal + FFT-shift permutation: shifted bin k -> bit-reversed index. */
function buildShiftedBitRev(n) {
  const bits = 31 - Math.clz32(n);
  const perm = new Uint32Array(n);
  const half = n >> 1;
  for (let k = 0; k < n; k++) {
    const bin = (k + half) & (n - 1); // bin 0 (DC) lands at k = n/2
    let r = 0;
    let x = bin;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    perm[k] = r;
  }
  return perm;
}

export class A9000Dsp {
  constructor() {
    const mod = getModule();
    // 512 KiB linear memory is plenty for 4096-sample buffers + FFT tables + MIMO scratch
    this.memory = new WebAssembly.Memory({ initial: 8 });
    this.instance = new WebAssembly.Instance(mod, { env: { memory: this.memory } });
    this.ex = this.instance.exports;
    let ptr = (Number(this.ex.__heap_base.value) + 15) & ~15;
    const alloc = (bytes) => {
      const p = ptr;
      ptr = (ptr + bytes + 15) & ~15;
      if (ptr > this.memory.buffer.byteLength) {
        this.memory.grow(Math.ceil((ptr - this.memory.buffer.byteLength) / PAGE));
      }
      return p;
    };

    // Scratch arenas in WASM memory (16-byte aligned for SIMD128)
    this.pIn0     = alloc(MAX_BURST * 4);       // up to 4096 CS16 samples = 16 KiB
    this.pIn1     = alloc(MAX_BURST * 4);       // Ch1 raw input
    this.pWin     = alloc(MAX_BURST * 4);       // window (max 2048 floats)
    this.pRe      = alloc(MAX_BURST * 4);       // FFT real scratch
    this.pIm      = alloc(MAX_BURST * 4);       // FFT imag scratch
    this.pTw      = alloc(MAX_BURST * 8);       // DIF twiddles (2 * n floats)
    this.pSum     = alloc(MAX_BURST * 4);       // accumulated power
    this.pPeak    = alloc(MAX_BURST * 4);       // peak power
    this.pIq0     = alloc(MAX_BURST * 8);       // unpacked c32 Ch0 (up to 4096 * 8 = 32 KiB)
    this.pIq1     = alloc(MAX_BURST * 8);       // unpacked c32 Ch1
    this.pIqBeam  = alloc(MAX_BURST * 8);       // beamformed c32 output
    this.pRe1     = alloc(MAX_BURST * 4);       // FFT real scratch Ch1 (for xspec)
    this.pIm1     = alloc(MAX_BURST * 4);       // FFT imag scratch Ch1 (for xspec)
    this.pXp0     = alloc(MAX_BURST * 4);       // xspec |X0|^2 accumulator
    this.pXp1     = alloc(MAX_BURST * 4);       // xspec |X1|^2 accumulator
    this.pXre     = alloc(MAX_BURST * 4);       // xspec Re(X0 * conj(X1))
    this.pXim     = alloc(MAX_BURST * 4);       // xspec Im(X0 * conj(X1))
    this.pLagRe   = alloc((2 * MAX_LAG + 1) * 4);
    this.pLagIm   = alloc((2 * MAX_LAG + 1) * 4);
    this.pMeta    = alloc(16);

    const buf = this.memory.buffer;
    this.u8In0   = new Uint8Array(buf, this.pIn0, MAX_BURST * 4);
    this.u8In1   = new Uint8Array(buf, this.pIn1, MAX_BURST * 4);
    this.f32Win  = new Float32Array(buf, this.pWin, MAX_BURST);
    this.f32Tw   = new Float32Array(buf, this.pTw, MAX_BURST * 2);
    this.f32Sum  = new Float32Array(buf, this.pSum, MAX_BURST);
    this.f32Peak = new Float32Array(buf, this.pPeak, MAX_BURST);
    this.f32Iq0  = new Float32Array(buf, this.pIq0, MAX_BURST * 2);
    this.f32Iq1  = new Float32Array(buf, this.pIq1, MAX_BURST * 2);
    this.f32IqBeam = new Float32Array(buf, this.pIqBeam, MAX_BURST * 2);
    this.f32Xp0  = new Float32Array(buf, this.pXp0, MAX_BURST);
    this.f32Xp1  = new Float32Array(buf, this.pXp1, MAX_BURST);
    this.f32Xre  = new Float32Array(buf, this.pXre, MAX_BURST);
    this.f32Xim  = new Float32Array(buf, this.pXim, MAX_BURST);
    this.f32LagRe = new Float32Array(buf, this.pLagRe, 2 * MAX_LAG + 1);
    this.f32LagIm = new Float32Array(buf, this.pLagIm, 2 * MAX_LAG + 1);
    this.f32Meta  = new Float32Array(buf, this.pMeta, 4);

    this.fftSize = 0;
    this.perm = null;
    this.winSumSq = 1.0;
    this.emaDb = [null, null, null];
    this.peakHoldDb = [null, null, null];
    this.xspecEma = null;

    this.setFftSize(1024);
  }

  setFftSize(n) {
    if (n === this.fftSize) return;
    this.fftSize = n;
    this.perm = buildShiftedBitRev(n);
    const tw = buildTwiddles(n);
    this.f32Tw.set(tw, 0);

    // Hann window normalized so a full-scale complex tone reads 0 dBFS
    let wsum = 0.0;
    for (let i = 0; i < n; i++) {
      const w = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / n));
      this.f32Win[i] = w;
      wsum += w;
    }
    this.coherentGain = wsum;
    this.resetHold();
  }

  resetHold() {
    this.emaDb = [null, null, null];
    this.peakHoldDb = [null, null, null];
    this.xspecEma = null;
  }

  _finalizePsd(n, segs, fullScale, chIdx, emaAlpha, t0) {
    const norm = 1.0 / (segs * (this.coherentGain * fullScale) ** 2);
    const invLn10 = 10.0 / Math.LN10;

    const instantDb = new Float32Array(n);
    const perm = this.perm;
    const sumArr = this.f32Sum;
    for (let k = 0; k < n; k++) {
      const p = sumArr[perm[k]] * norm;
      instantDb[k] = p > 1e-15 ? Math.log(p) * invLn10 : -150.0;
    }

    if (!this.emaDb[chIdx] || this.emaDb[chIdx].length !== n) {
      this.emaDb[chIdx] = new Float32Array(instantDb);
      this.peakHoldDb[chIdx] = new Float32Array(instantDb);
    } else {
      const ema = this.emaDb[chIdx];
      const pk = this.peakHoldDb[chIdx];
      const oneMinus = 1.0 - emaAlpha;
      for (let k = 0; k < n; k++) {
        const v = instantDb[k];
        ema[k] = emaAlpha * v + oneMinus * ema[k];
        if (v > pk[k]) pk[k] = v;
      }
    }

    return {
      instantDb,
      avgDb: new Float32Array(this.emaDb[chIdx]),
      peakDb: new Float32Array(this.peakHoldDb[chIdx]),
      elapsedUs: (performance.now() - t0) * 1000.0,
    };
  }

  /**
   * Compute shifted dBFS spectrum for a raw burst (CS16 or CS8) on channel `chIdx` (0 or 1).
   * Uses 50% overlapped FFT segments across the burst for lower variance.
   * When `dcNotch` is true, subtracts complex burst mean before FFT to suppress LO DC spike.
   */
  computeSpectrum(rawBytes, numSamples, isCs8, chIdx = 0, emaAlpha = 0.35, dcNotch = false) {
    const t0 = performance.now();
    const n = Math.min(this.fftSize, numSamples);
    if (n !== this.fftSize) this.setFftSize(n);

    const bytesPerSamp = isCs8 ? 2 : 4;
    const totalBytes = numSamples * bytesPerSamp;
    this.u8In0.set(rawBytes.subarray(0, totalBytes), 0);

    // Zero power accumulators
    this.f32Sum.fill(0, 0, n);
    this.f32Peak.fill(0, 0, n);

    const hop = n >> 1;
    let segs = 0;
    if (dcNotch) {
      if (isCs8) this.ex.unpack_i8_c32(this.pIn0, this.pIq0, numSamples);
      else this.ex.unpack_i16_c32(this.pIn0, this.pIq0, numSamples);
      this.ex.remove_dc_c32(this.pIq0, numSamples);
      for (let off = 0; off + n <= numSamples; off += hop) {
        this.ex.psd_f32(this.pIq0 + off * 8, this.pWin, this.pRe, this.pIm, this.pTw, n, this.pSum, this.pPeak);
        segs++;
      }
      return this._finalizePsd(n, segs || 1, 1.0, chIdx, emaAlpha, t0);
    }

    for (let off = 0; off + n <= numSamples; off += hop) {
      const inPtr = this.pIn0 + off * bytesPerSamp;
      if (isCs8) {
        this.ex.psd_i8(inPtr, this.pWin, this.pRe, this.pIm, this.pTw, n, this.pSum, this.pPeak);
      } else {
        this.ex.psd_i16(inPtr, this.pWin, this.pRe, this.pIm, this.pTw, n, this.pSum, this.pPeak);
      }
      segs++;
    }
    const fullScale = isCs8 ? 128.0 : 32768.0;
    return this._finalizePsd(n, segs || 1, fullScale, chIdx, emaAlpha, t0);
  }

  /** Unpack up to `maxSamples` complex samples from raw CS16/CS8 into a new normalized c32 Float32Array. */
  unpackIQ(rawBytes, numSamples, isCs8, maxSamples = 1024) {
    const count = Math.min(numSamples, maxSamples);
    const bytesPerSamp = isCs8 ? 2 : 4;
    this.u8In0.set(rawBytes.subarray(0, count * bytesPerSamp), 0);
    if (isCs8) {
      this.ex.unpack_i8_c32(this.pIn0, this.pIq0, count);
    } else {
      this.ex.unpack_i16_c32(this.pIn0, this.pIq0, count);
    }
    return new Float32Array(this.f32Iq0.subarray(0, count * 2));
  }

  /**
   * Unpack both MIMO channels and compute exact mean-removed RMS, isolation,
   * zero-lag coherence |rho(0)|, phase delta (deg), and lag profile [-maxLag..+maxLag].
   */
  computeMimo(rawCh0, rawCh1, numSamples, isCs8, maxLag = 8) {
    const L = Math.min(maxLag, MAX_LAG);
    const bytesPerSamp = isCs8 ? 2 : 4;
    const totalBytes = numSamples * bytesPerSamp;
    this.u8In0.set(rawCh0.subarray(0, totalBytes), 0);
    this.u8In1.set(rawCh1.subarray(0, totalBytes), 0);
    if (isCs8) {
      this.ex.unpack_i8_c32(this.pIn0, this.pIq0, numSamples);
      this.ex.unpack_i8_c32(this.pIn1, this.pIq1, numSamples);
    } else {
      this.ex.unpack_i16_c32(this.pIn0, this.pIq0, numSamples);
      this.ex.unpack_i16_c32(this.pIn1, this.pIq1, numSamples);
    }
    this.ex.mimo_xcorr_lags(this.pIq0, this.pIq1, numSamples, L, this.pLagRe, this.pLagIm, this.pMeta);

    const nLags = 2 * L + 1;
    const lagMag = new Float32Array(nLags);
    for (let i = 0; i < nLags; i++) {
      lagMag[i] = Math.hypot(this.f32LagRe[i], this.f32LagIm[i]);
    }
    const re0 = this.f32LagRe[L];
    const im0 = this.f32LagIm[L];
    const rho0 = Math.hypot(re0, im0);
    const phaseDeg = (Math.atan2(im0, re0) * 180.0) / Math.PI;
    const rms0 = this.f32Meta[0];
    const rms1 = this.f32Meta[1];
    const isoDb = 20.0 * Math.log10((rms1 + 1e-9) / (rms0 + 1e-9));

    const visN = Math.min(numSamples, 1024);
    return {
      iq0: new Float32Array(this.f32Iq0.subarray(0, visN * 2)),
      iq1: new Float32Array(this.f32Iq1.subarray(0, visN * 2)),
      rms0,
      rms1,
      isoDb,
      rho0,
      phaseDeg,
      lagMag,
      maxLag: L,
    };
  }

  /**
   * 2x2 MIMO SIMD128 beamformer / null steerer:
   *   y[n] = norm * (x0[n] + ampWeight * exp(j * thetaDeg) * x1[n])
   * Assumes computeMimo() has already unpacked Ch0/Ch1 into WASM arenas (or unpacks if passed raw).
   */
  computeBeamform(rawCh0, rawCh1, numSamples, isCs8, thetaDeg = 0, ampWeight = 1.0, emaAlpha = 0.35, dcNotch = false) {
    const t0 = performance.now();
    const n = Math.min(this.fftSize, numSamples);
    if (n !== this.fftSize) this.setFftSize(n);

    if (rawCh0 && rawCh1) {
      const bytesPerSamp = isCs8 ? 2 : 4;
      const totalBytes = numSamples * bytesPerSamp;
      this.u8In0.set(rawCh0.subarray(0, totalBytes), 0);
      this.u8In1.set(rawCh1.subarray(0, totalBytes), 0);
      if (isCs8) {
        this.ex.unpack_i8_c32(this.pIn0, this.pIq0, numSamples);
        this.ex.unpack_i8_c32(this.pIn1, this.pIq1, numSamples);
      } else {
        this.ex.unpack_i16_c32(this.pIn0, this.pIq0, numSamples);
        this.ex.unpack_i16_c32(this.pIn1, this.pIq1, numSamples);
      }
    }
    if (dcNotch) {
      this.ex.remove_dc_c32(this.pIq0, numSamples);
      this.ex.remove_dc_c32(this.pIq1, numSamples);
    }

    const rad = (thetaDeg * Math.PI) / 180.0;
    const wRe = ampWeight * Math.cos(rad);
    const wIm = ampWeight * Math.sin(rad);
    const norm = 1.0 / Math.hypot(1.0, ampWeight);
    this.ex.mimo_beamform_c32(this.pIq0, this.pIq1, this.pIqBeam, numSamples, wRe, wIm, norm);

    this.f32Sum.fill(0, 0, n);
    this.f32Peak.fill(0, 0, n);
    const hop = n >> 1;
    let segs = 0;
    for (let off = 0; off + n <= numSamples; off += hop) {
      this.ex.psd_f32(this.pIqBeam + off * 8, this.pWin, this.pRe, this.pIm, this.pTw, n, this.pSum, this.pPeak);
      segs++;
    }
    const spec = this._finalizePsd(n, segs || 1, 1.0, 2, emaAlpha, t0);
    const visN = Math.min(numSamples, 1024);
    return {
      ...spec,
      iqBeam: new Float32Array(this.f32IqBeam.subarray(0, visN * 2)),
    };
  }

  /**
   * Per-frequency-bin 2x2 MIMO cross-spectrum phase angle (deg) and magnitude-squared coherence gamma^2(f).
   * Uses 50%-overlapped Hann FFT segments + complex EMA across frames for reliable spatial coherence.
   */
  computeCrossSpectrum(rawCh0, rawCh1, numSamples, isCs8, calPhaseDeg = 0, emaAlpha = 0.25) {
    const t0 = performance.now();
    const n = Math.min(this.fftSize, numSamples);
    if (n !== this.fftSize) this.setFftSize(n);

    if (rawCh0 && rawCh1) {
      const bytesPerSamp = isCs8 ? 2 : 4;
      const totalBytes = numSamples * bytesPerSamp;
      this.u8In0.set(rawCh0.subarray(0, totalBytes), 0);
      this.u8In1.set(rawCh1.subarray(0, totalBytes), 0);
      if (isCs8) {
        this.ex.unpack_i8_c32(this.pIn0, this.pIq0, numSamples);
        this.ex.unpack_i8_c32(this.pIn1, this.pIq1, numSamples);
      } else {
        this.ex.unpack_i16_c32(this.pIn0, this.pIq0, numSamples);
        this.ex.unpack_i16_c32(this.pIn1, this.pIq1, numSamples);
      }
    }
    this.ex.remove_dc_c32(this.pIq0, numSamples);
    this.ex.remove_dc_c32(this.pIq1, numSamples);

    this.f32Xp0.fill(0, 0, n);
    this.f32Xp1.fill(0, 0, n);
    this.f32Xre.fill(0, 0, n);
    this.f32Xim.fill(0, 0, n);

    const hop = n >> 1;
    for (let off = 0; off + n <= numSamples; off += hop) {
      this.ex.mimo_xspec_accum(
        this.pIq0 + off * 8, this.pIq1 + off * 8, this.pWin,
        this.pRe, this.pIm, this.pRe1, this.pIm1,
        this.pTw, n, this.pXp0, this.pXp1, this.pXre, this.pXim,
      );
    }

    if (!this.xspecEma || this.xspecEma.n !== n) {
      this.xspecEma = {
        n,
        p0: new Float32Array(n),
        p1: new Float32Array(n),
        re: new Float32Array(n),
        im: new Float32Array(n),
        init: false,
      };
    }

    const perm = this.perm;
    const e = this.xspecEma;
    const oneMinus = 1.0 - emaAlpha;
    const phaseDeg = new Float32Array(n);
    const coherence = new Float32Array(n);

    for (let k = 0; k < n; k++) {
      const idx = perm[k];
      const v0 = this.f32Xp0[idx];
      const v1 = this.f32Xp1[idx];
      const vr = this.f32Xre[idx];
      const vi = this.f32Xim[idx];
      if (!e.init) {
        e.p0[k] = v0; e.p1[k] = v1; e.re[k] = vr; e.im[k] = vi;
      } else {
        e.p0[k] = emaAlpha * v0 + oneMinus * e.p0[k];
        e.p1[k] = emaAlpha * v1 + oneMinus * e.p1[k];
        e.re[k] = emaAlpha * vr + oneMinus * e.re[k];
        e.im[k] = emaAlpha * vi + oneMinus * e.im[k];
      }
      const denom = e.p0[k] * e.p1[k] + 1e-18;
      const g2 = Math.min(1.0, (e.re[k] * e.re[k] + e.im[k] * e.im[k]) / denom);
      coherence[k] = g2;
      let ph = (Math.atan2(e.im[k], e.re[k]) * 180.0) / Math.PI - calPhaseDeg;
      while (ph > 180.0) ph -= 360.0;
      while (ph < -180.0) ph += 360.0;
      phaseDeg[k] = ph;
    }
    e.init = true;

    return {
      phaseDeg,
      coherence,
      elapsedUs: (performance.now() - t0) * 1000.0,
    };
  }

  /**
   * Closed-form 2x2 subband spatial weights (Optimal Null + MRC Peak) from xspecEma
   * across [centerBin - halfWidth .. centerBin + halfWidth].
   */
  computeSubbandWeights(centerBin, halfWidth = 4, calPhaseDeg = 0) {
    const e = this.xspecEma;
    if (!e || !e.init) return null;
    const lo = Math.max(0, centerBin - halfWidth);
    const hi = Math.min(e.n - 1, centerBin + halfWidth);
    let r00 = 0, r11 = 0, rre = 0, rim = 0;
    for (let k = lo; k <= hi; k++) {
      r00 += e.p0[k];
      r11 += e.p1[k];
      rre += e.re[k];
      rim += e.im[k];
    }
    const r01Mag = Math.hypot(rre, rim);
    const rawPhaseDeg = (Math.atan2(rim, rre) * 180.0) / Math.PI;
    let calPh = rawPhaseDeg - calPhaseDeg;
    while (calPh > 180.0) calPh -= 360.0;
    while (calPh < -180.0) calPh += 360.0;

    let thetaNullDeg = rawPhaseDeg + 180.0;
    while (thetaNullDeg > 180.0) thetaNullDeg -= 360.0;
    while (thetaNullDeg < -180.0) thetaNullDeg += 360.0;

    const ampOpt = Math.max(0.05, Math.min(2.0, r01Mag / (r11 + 1e-18)));
    const gamma2 = Math.min(0.999999, (r01Mag * r01Mag) / (r00 * r11 + 1e-18));
    const nullDepthDb = -10.0 * Math.log10(Math.max(1e-6, 1.0 - gamma2));

    return {
      rawPhaseDeg,
      calPhaseDeg: calPh,
      thetaPeakDeg: rawPhaseDeg,
      ampPeak: ampOpt,
      thetaNullDeg,
      ampNull: ampOpt,
      coherence: gamma2,
      nullDepthDb,
      r00,
      r11,
      rre,
      rim,
    };
  }

  /**
   * 2x2 Polar Spatial Power Sweep P(theta) across [-90 .. +90 deg] (both MVDR/Capon
   * and conventional Bartlett delay-and-sum) using the accumulated spatial covariance.
   */
  computeSpatialSweep(binLo = 0, binHi = -1, dLambda = 0.5, calPhaseDeg = 0, numAngles = 73) {
    const e = this.xspecEma;
    if (!e || !e.init) return null;
    const lo = Math.max(0, binLo);
    const hi = binHi < 0 ? e.n - 1 : Math.min(e.n - 1, binHi);
    let r00 = 0, r11 = 0, rre = 0, rim = 0;
    for (let k = lo; k <= hi; k++) {
      r00 += e.p0[k];
      r11 += e.p1[k];
      rre += e.re[k];
      rim += e.im[k];
    }
    const tr = r00 + r11 + 1e-18;
    const load = 0.01 * tr;
    const d0 = r00 + load;
    const d1 = r11 + load;
    const det = Math.max(1e-24, d0 * d1 - (rre * rre + rim * rim));

    const anglesDeg = new Float32Array(numAngles);
    const mvdrDb = new Float32Array(numAngles);
    const bartlettDb = new Float32Array(numAngles);
    const calRad = (calPhaseDeg * Math.PI) / 180.0;
    let peakMvdr = -1e9;
    let peakAngleDeg = 0;
    let maxBart = 1e-18;
    let maxMvdr = 1e-18;
    const mvdrLin = new Float32Array(numAngles);
    const bartLin = new Float32Array(numAngles);

    for (let i = 0; i < numAngles; i++) {
      const aDeg = -90.0 + (180.0 * i) / (numAngles - 1);
      anglesDeg[i] = aDeg;
      const phi = 2.0 * Math.PI * dLambda * Math.sin((aDeg * Math.PI) / 180.0) + calRad;
      const c = Math.cos(phi);
      const s = Math.sin(phi);
      // Re(exp(-j*phi) * R01) = c * rre + s * rim
      const proj = c * rre + s * rim;
      const pBart = Math.max(1e-18, 0.5 * (r00 + r11 + 2.0 * proj));
      const invQuad = Math.max(1e-24, (d0 + d1 - 2.0 * proj) / det);
      const pMvdr = 1.0 / invQuad;
      bartLin[i] = pBart;
      mvdrLin[i] = pMvdr;
      if (pBart > maxBart) maxBart = pBart;
      if (pMvdr > maxMvdr) {
        maxMvdr = pMvdr;
        peakMvdr = pMvdr;
        peakAngleDeg = aDeg;
      }
    }
    for (let i = 0; i < numAngles; i++) {
      mvdrDb[i] = 10.0 * Math.log10(mvdrLin[i] / maxMvdr + 1e-12);
      bartlettDb[i] = 10.0 * Math.log10(bartLin[i] / maxBart + 1e-12);
    }
    return { anglesDeg, mvdrDb, bartlettDb, peakAngleDeg, peakMvdr };
  }

  /**
   * Cluster coherent spectral emitters from current PSD + xspecEma into sorted descriptors:
   *   { centerBin, binLo, binHi, freqHz, bwHz, peakDb, phaseDeg, doaDeg, coherence,
   *     thetaNullDeg, ampNull, thetaPeakDeg, ampPeak, nullDepthDb }
   */
  detectEmitters(db, startHz, stepHz, calPhaseDeg = 0, dLambda = 0.5, maxEmitters = 6, dcSkipBins = 2) {
    const e = this.xspecEma;
    if (!e || !e.init || !db || db.length !== e.n) return [];
    const n = db.length;
    const sorted = Array.from(db).sort((a, b) => a - b);
    const floorDb = sorted[Math.floor(n * 0.2)];
    const globalPeakDb = sorted[n - 1];
    const threshDb = Math.max(floorDb + 9.0, globalPeakDb - 38.0);
    const dcBin = n >> 1;

    // Find contiguous islands above threshold, bridging 1-2 bin notches
    const active = new Uint8Array(n);
    for (let k = 2; k < n - 2; k++) {
      if (dcSkipBins > 0 && Math.abs(k - dcBin) <= dcSkipBins) continue;
      if (db[k] > threshDb) active[k] = 1;
    }
    for (let k = 2; k < n - 3; k++) {
      if (!active[k] && active[k - 1] && (active[k + 1] || active[k + 2])) active[k] = 1;
    }

    const clusters = [];
    let k = 2;
    while (k < n - 2) {
      if (!active[k]) { k++; continue; }
      const lo = k;
      let pkK = k;
      let pkDb = db[k];
      while (k < n - 2 && active[k]) {
        if (db[k] > pkDb) { pkDb = db[k]; pkK = k; }
        k++;
      }
      const hi = k - 1;
      const mid = (lo + hi) >> 1;
      const hw = Math.max(2, Math.min(24, (hi - lo) >> 1));
      const w = this.computeSubbandWeights(pkK, hw, calPhaseDeg);
      if (!w) continue;
      const phaseRad = (w.calPhaseDeg * Math.PI) / 180.0;
      const sinArg = Math.max(-1.0, Math.min(1.0, phaseRad / (2.0 * Math.PI * dLambda)));
      const doaDeg = (Math.asin(sinArg) * 180.0) / Math.PI;
      clusters.push({
        centerBin: mid,
        peakBin: pkK,
        binLo: lo,
        binHi: hi,
        freqHz: startHz + mid * stepHz,
        peakFreqHz: startHz + pkK * stepHz,
        bwHz: (hi - lo + 1) * stepHz,
        peakDb: pkDb,
        phaseDeg: w.calPhaseDeg,
        rawPhaseDeg: w.rawPhaseDeg,
        doaDeg,
        coherence: w.coherence,
        thetaNullDeg: w.thetaNullDeg,
        ampNull: w.ampNull,
        thetaPeakDeg: w.thetaPeakDeg,
        ampPeak: w.ampPeak,
        nullDepthDb: w.nullDepthDb,
      });
    }
    clusters.sort((a, b) => b.peakDb - a.peakDb);
    return clusters.slice(0, maxEmitters);
  }
}
