#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// Offline unit tests for the a9000-sdr WebAssembly SIMD128 DSP kernel.

import assert from 'node:assert/strict';
import { A9000Dsp } from '../gui/web/dsp.js';

const dsp = new A9000Dsp();

// 1. CS16 complex tone at normalized bin +128 (out of 1024 -> shifted index 512 + 128 = 640)
{
  const N = 4096;
  const fftN = 1024;
  dsp.setFftSize(fftN);
  const cs16 = new Int16Array(N * 2);
  const kBin = 128;
  const amp = 16384; // -6.02 dBFS
  for (let i = 0; i < N; i++) {
    const phi = (2 * Math.PI * kBin * i) / fftN;
    cs16[2 * i] = Math.round(amp * Math.cos(phi));
    cs16[2 * i + 1] = Math.round(amp * Math.sin(phi));
  }
  const raw = new Uint8Array(cs16.buffer);
  const res = dsp.computeSpectrum(raw, N, false, 0, 1.0);
  let bestK = 0;
  let bestV = -999;
  for (let k = 0; k < fftN; k++) {
    if (res.instantDb[k] > bestV) {
      bestV = res.instantDb[k];
      bestK = k;
    }
  }
  assert.equal(bestK, fftN / 2 + kBin, `Expected peak at bin ${fftN / 2 + kBin}, got ${bestK}`);
  assert.ok(Math.abs(bestV - (-6.02)) < 0.15, `Expected -6.02 dBFS, got ${bestV.toFixed(2)}`);
}

// 2. CS8 complex tone at negative bin -64 (out of 512 -> shifted index 256 - 64 = 192)
{
  const N = 2048;
  const fftN = 512;
  dsp.setFftSize(fftN);
  const cs8 = new Int8Array(N * 2);
  const kBin = -64;
  const amp = 64; // -6.02 dBFS
  for (let i = 0; i < N; i++) {
    const phi = (2 * Math.PI * kBin * i) / fftN;
    cs8[2 * i] = Math.round(amp * Math.cos(phi));
    cs8[2 * i + 1] = Math.round(amp * Math.sin(phi));
  }
  const raw = new Uint8Array(cs8.buffer);
  const res = dsp.computeSpectrum(raw, N, true, 0, 1.0);
  let bestK = 0;
  let bestV = -999;
  for (let k = 0; k < fftN; k++) {
    if (res.instantDb[k] > bestV) {
      bestV = res.instantDb[k];
      bestK = k;
    }
  }
  assert.equal(bestK, fftN / 2 + kBin, `Expected peak at bin ${fftN / 2 + kBin}, got ${bestK}`);
  assert.ok(Math.abs(bestV - (-6.02)) < 0.25, `Expected -6.02 dBFS, got ${bestV.toFixed(2)}`);
}

// 3. 2x2 MIMO zero-lag phase coherence (-70.0 deg) & exact amplitude ratio (+12.0 dB)
{
  const N = 2048;
  const ch0 = new Int16Array(N * 2);
  const ch1 = new Int16Array(N * 2);
  const phaseRad = (-70.0 * Math.PI) / 180.0; // z0 = z1 * e^{j * phaseRad} -> angle(z0 * conj(z1)) = -70 deg
  for (let i = 0; i < N; i++) {
    const a = (2 * Math.PI * 37 * i) / N + 0.3 * Math.sin(0.05 * i);
    // ch1 amplitude = 4x ch0 (+12.04 dB)
    const r0 = 3000;
    const r1 = 12000;
    ch0[2 * i]     = Math.round(r0 * Math.cos(a + phaseRad));
    ch0[2 * i + 1] = Math.round(r0 * Math.sin(a + phaseRad));
    ch1[2 * i]     = Math.round(r1 * Math.cos(a));
    ch1[2 * i + 1] = Math.round(r1 * Math.sin(a));
  }
  const m = dsp.computeMimo(new Uint8Array(ch0.buffer), new Uint8Array(ch1.buffer), N, false, 6);
  assert.ok(m.rho0 > 0.999, `Expected |rho(0)| > 0.999, got ${m.rho0}`);
  assert.ok(Math.abs(m.phaseDeg - (-70.0)) < 0.2, `Expected -70.0 deg, got ${m.phaseDeg.toFixed(2)}`);
  assert.ok(Math.abs(m.isoDb - 12.04) < 0.1, `Expected +12.04 dB ratio, got ${m.isoDb.toFixed(2)}`);
  // Verify peak lag is indeed lag=0 (index 6)
  assert.ok(m.lagMag[6] > m.lagMag[5] && m.lagMag[6] > m.lagMag[7], 'Zero-lag peak expected');
}

// 4. Shifted-lag MIMO detection (ch0 delayed by +2 samples relative to ch1 -> peak at lag=+2)
{
  const N = 2048;
  const ch0 = new Int16Array(N * 2);
  const ch1 = new Int16Array(N * 2);
  // Wideband pseudo-random baseband so correlation is sharply peaked at exact lag
  let seed = 0x13579bdf;
  const seqI = new Float32Array(N + 8);
  const seqQ = new Float32Array(N + 8);
  for (let i = 0; i < N + 8; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    seqI[i] = ((seed >>> 16) / 32768.0) - 1.0;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    seqQ[i] = ((seed >>> 16) / 32768.0) - 1.0;
  }
  const shift = 2;
  for (let i = 0; i < N; i++) {
    ch1[2 * i]     = Math.round(seqI[i] * 12000);
    ch1[2 * i + 1] = Math.round(seqQ[i] * 12000);
    ch0[2 * i]     = Math.round(seqI[i + shift] * 12000);
    ch0[2 * i + 1] = Math.round(seqQ[i + shift] * 12000);
  }
  // ch0[k] == ch1[k + 2] => z0[k] * conj(z1[k - (-2)]) peaks at lag = -2 (index 6 - 2 = 4)
  const m = dsp.computeMimo(new Uint8Array(ch0.buffer), new Uint8Array(ch1.buffer), N, false, 6);
  let bestIdx = 0;
  for (let i = 1; i < m.lagMag.length; i++) {
    if (m.lagMag[i] > m.lagMag[bestIdx]) bestIdx = i;
  }
  assert.equal(bestIdx - 6, -2, `Expected peak at lag -2, got ${bestIdx - 6}`);
  assert.ok(m.lagMag[bestIdx] > 0.95);
}

// 5. unpackIQ (CS16 & CS8), 2048-pt FFT, and EMA + Peak-Hold + resetHold()
{
  const cs16 = new Int16Array([16384, -8192, 0, 32767, -32768, 4096, 8192, -16384]);
  const iq16 = dsp.unpackIQ(new Uint8Array(cs16.buffer), 4, false, 4);
  assert.ok(Math.abs(iq16[0] - 0.5) < 1e-5);
  assert.ok(Math.abs(iq16[1] - (-0.25)) < 1e-5);
  assert.ok(Math.abs(iq16[4] - (-1.0)) < 1e-5);

  const cs8 = new Int8Array([64, -32, 0, -128, 32, 16, -64, 64]);
  const iq8 = dsp.unpackIQ(new Uint8Array(cs8.buffer), 4, true, 4);
  assert.ok(Math.abs(iq8[0] - 0.5) < 1e-5);
  assert.ok(Math.abs(iq8[1] - (-0.25)) < 1e-5);
  assert.ok(Math.abs(iq8[3] - (-1.0)) < 1e-5);

  // 2048-pt FFT + Peak Hold tracks louder frame even after quieter frame, then clears on resetHold()
  dsp.setFftSize(2048);
  const loud = new Int16Array(4096 * 2);
  const quiet = new Int16Array(4096 * 2);
  for (let i = 0; i < 4096; i++) {
    const phi = (2 * Math.PI * 200 * i) / 2048;
    loud[2 * i] = Math.round(16384 * Math.cos(phi));
    loud[2 * i + 1] = Math.round(16384 * Math.sin(phi));
    quiet[2 * i] = Math.round(1024 * Math.cos(phi));
    quiet[2 * i + 1] = Math.round(1024 * Math.sin(phi));
  }
  const r1 = dsp.computeSpectrum(new Uint8Array(loud.buffer), 4096, false, 0, 0.5);
  const r2 = dsp.computeSpectrum(new Uint8Array(quiet.buffer), 4096, false, 0, 0.5);
  const k = 1024 + 200;
  assert.ok(r2.peakDb[k] > r2.instantDb[k] + 15.0, 'Peak hold must retain earlier loud burst');
  assert.ok(r2.avgDb[k] > r2.instantDb[k] && r2.avgDb[k] < r1.instantDb[k], 'EMA should sit between loud and quiet');
  dsp.resetHold();
  const r3 = dsp.computeSpectrum(new Uint8Array(quiet.buffer), 4096, false, 0, 0.5);
  assert.ok(Math.abs(r3.peakDb[k] - r3.instantDb[k]) < 0.01, 'resetHold() should clear previous peak');
}

// 6. DC-Notch suppresses center DC offset by >40 dB while preserving AC tone
{
  dsp.setFftSize(1024);
  dsp.resetHold();
  const buf = new Int16Array(2048 * 2);
  for (let i = 0; i < 2048; i++) {
    const phi = (2 * Math.PI * 100 * i) / 1024;
    buf[2 * i]     = Math.round(4000 + 8000 * Math.cos(phi));
    buf[2 * i + 1] = Math.round(-3000 + 8000 * Math.sin(phi));
  }
  const raw = new Uint8Array(buf.buffer);
  const noNotch = dsp.computeSpectrum(raw, 2048, false, 0, 1.0, false);
  dsp.resetHold();
  const notched = dsp.computeSpectrum(raw, 2048, false, 0, 1.0, true);
  assert.ok(noNotch.instantDb[512] - notched.instantDb[512] > 40.0,
    `Expected >40 dB DC notch, got ${noNotch.instantDb[512]} -> ${notched.instantDb[512]}`);
  assert.ok(Math.abs(noNotch.instantDb[512 + 100] - notched.instantDb[512 + 100]) < 0.2,
    'DC notch must not attenuate AC tone');
}

// 7. 2x2 MIMO SIMD128 Beamformer: constructive Auto-Peak (+3 dB) & destructive Auto-Null (>45 dB cancel)
{
  dsp.setFftSize(1024);
  dsp.resetHold();
  const N = 2048;
  const phaseRad = (53.0 * Math.PI) / 180.0; // ch0 leads ch1 by +53 deg
  const c0 = new Int16Array(N * 2);
  const c1 = new Int16Array(N * 2);
  for (let i = 0; i < N; i++) {
    const phi = (2 * Math.PI * 180 * i) / 1024;
    c0[2 * i]     = Math.round(12000 * Math.cos(phi + phaseRad));
    c0[2 * i + 1] = Math.round(12000 * Math.sin(phi + phaseRad));
    c1[2 * i]     = Math.round(12000 * Math.cos(phi));
    c1[2 * i + 1] = Math.round(12000 * Math.sin(phi));
  }
  const b0 = new Uint8Array(c0.buffer);
  const b1 = new Uint8Array(c1.buffer);
  const ref = dsp.computeSpectrum(b0, N, false, 0, 1.0);
  const peak = dsp.computeBeamform(b0, b1, N, false, 53.0, 1.0, 1.0);
  const nul  = dsp.computeBeamform(b0, b1, N, false, 53.0 - 180.0, 1.0, 1.0);
  const bin = 512 + 180;
  const gainDb = peak.instantDb[bin] - ref.instantDb[bin];
  const nullDb = ref.instantDb[bin] - nul.instantDb[bin];
  assert.ok(gainDb > 2.8 && gainDb < 3.2, `Expected +3 dB beamform gain, got ${gainDb.toFixed(2)} dB`);
  assert.ok(nullDb > 45.0, `Expected >45 dB spatial null depth, got ${nullDb.toFixed(1)} dB`);
}

// 8. Per-Bin Cross-Spectrum Phase & Coherence separates two simultaneous spatially distinct emitters
{
  dsp.setFftSize(1024);
  dsp.resetHold();
  const N = 2048;
  const phA = (40.0 * Math.PI) / 180.0;
  const phB = (-110.0 * Math.PI) / 180.0;
  const c0 = new Int16Array(N * 2);
  const c1 = new Int16Array(N * 2);
  for (let i = 0; i < N; i++) {
    const fA = (2 * Math.PI * 150 * i) / 1024;
    const fB = (2 * Math.PI * -200 * i) / 1024;
    c0[2 * i]     = Math.round(7000 * Math.cos(fA + phA) + 7000 * Math.cos(fB + phB));
    c0[2 * i + 1] = Math.round(7000 * Math.sin(fA + phA) + 7000 * Math.sin(fB + phB));
    c1[2 * i]     = Math.round(7000 * Math.cos(fA)       + 7000 * Math.cos(fB));
    c1[2 * i + 1] = Math.round(7000 * Math.sin(fA)       + 7000 * Math.sin(fB));
  }
  const b0 = new Uint8Array(c0.buffer);
  const b1 = new Uint8Array(c1.buffer);
  const xs = dsp.computeCrossSpectrum(b0, b1, N, false, 0.0, 0.5);
  const kA = 512 + 150;
  const kB = 512 - 200;
  assert.ok(xs.coherence[kA] > 0.98, `Expected gamma^2(A) > 0.98, got ${xs.coherence[kA]}`);
  assert.ok(xs.coherence[kB] > 0.98, `Expected gamma^2(B) > 0.98, got ${xs.coherence[kB]}`);
  assert.ok(Math.abs(xs.phaseDeg[kA] - 40.0) < 1.0, `Expected +40 deg at A, got ${xs.phaseDeg[kA]}`);
  assert.ok(Math.abs(xs.phaseDeg[kB] - (-110.0)) < 1.0, `Expected -110 deg at B, got ${xs.phaseDeg[kB]}`);

  // Boresight calibration offset (+40 deg -> A reads 0 deg, B reads -150 deg)
  const xsCal = dsp.computeCrossSpectrum(b0, b1, N, false, 40.0, 0.5);
  assert.ok(Math.abs(xsCal.phaseDeg[kA]) < 1.0, `Expected 0 deg after cal, got ${xsCal.phaseDeg[kA]}`);
  assert.ok(Math.abs(xsCal.phaseDeg[kB] - (-150.0)) < 1.0, `Expected -150 deg after cal, got ${xsCal.phaseDeg[kB]}`);
}

// 9. MVDR Polar DoA Sweep, Coherent Emitter Clustering & Selective Click-to-Null
{
  dsp.setFftSize(1024);
  dsp.resetHold();
  const N = 2048;
  // Emitter A at bin +160 arriving at +30 deg bearing -> phi = 2*pi*0.5*sin(30 deg) = +90 deg
  // Emitter B at bin -180 arriving at -45 deg bearing -> phi = 2*pi*0.5*sin(-45 deg) = -127.3 deg
  const phA = (90.0 * Math.PI) / 180.0;
  const phB = (-127.28 * Math.PI) / 180.0;
  const c0 = new Int16Array(N * 2);
  const c1 = new Int16Array(N * 2);
  for (let i = 0; i < N; i++) {
    const fA = (2 * Math.PI * 160 * i) / 1024;
    const fB = (2 * Math.PI * -180 * i) / 1024;
    // Asymmetric amplitude on A (ch0 = 1.2 * ch1) to test optimal |w| amplitude nulling
    c0[2 * i]     = Math.round(9000 * Math.cos(fA + phA) + 6000 * Math.cos(fB + phB));
    c0[2 * i + 1] = Math.round(9000 * Math.sin(fA + phA) + 6000 * Math.sin(fB + phB));
    c1[2 * i]     = Math.round(7500 * Math.cos(fA)       + 6000 * Math.cos(fB));
    c1[2 * i + 1] = Math.round(7500 * Math.sin(fA)       + 6000 * Math.sin(fB));
  }
  const b0 = new Uint8Array(c0.buffer);
  const b1 = new Uint8Array(c1.buffer);
  const sp0 = dsp.computeSpectrum(b0, N, false, 0, 1.0);
  dsp.computeCrossSpectrum(b0, b1, N, false, 0.0, 1.0);

  const ems = dsp.detectEmitters(sp0.avgDb, 2402e6, 80e6 / 1024, 0.0, 0.5, 6, 2);
  assert.equal(ems.length, 2, `Expected 2 clustered emitters, got ${ems.length}`);
  const emA = ems[0]; // stronger emitter at +160
  assert.ok(Math.abs(emA.peakBin - (512 + 160)) <= 1, `Expected emitter A near bin 672, got ${emA.peakBin}`);
  assert.ok(Math.abs(emA.doaDeg - 30.0) < 2.0, `Expected DoA +30 deg for A, got ${emA.doaDeg.toFixed(1)}`);

  // MVDR sweep restricted to emitter A's subband must peak near +30 deg
  const swA = dsp.computeSpatialSweep(emA.binLo, emA.binHi, 0.5, 0.0, 73);
  assert.ok(Math.abs(swA.peakAngleDeg - 30.0) < 3.0, `Expected MVDR peak ~+30 deg, got ${swA.peakAngleDeg}`);

  // Selective Click-to-Null on emitter A must crush A by >40 dB while preserving B!
  const wA = dsp.computeSubbandWeights(emA.peakBin, 4, 0.0);
  const nulA = dsp.computeBeamform(b0, b1, N, false, wA.thetaNullDeg, wA.ampNull, 1.0);
  const cancelA = sp0.instantDb[512 + 160] - nulA.instantDb[512 + 160];
  const deltaB  = Math.abs(sp0.instantDb[512 - 180] - nulA.instantDb[512 - 180]);
  assert.ok(cancelA > 40.0, `Expected >40 dB selective null on A, got ${cancelA.toFixed(1)} dB`);
  assert.ok(deltaB < 4.0, `Expected emitter B preserved (<4 dB change), got ${deltaB.toFixed(1)} dB`);
}

console.log('All a9000-sdr WASM-SIMD128 DSP unit tests passed.');
