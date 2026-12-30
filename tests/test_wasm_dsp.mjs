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

console.log('All a9000-sdr WASM-SIMD128 DSP unit tests passed.');
