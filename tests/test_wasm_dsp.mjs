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

console.log('All a9000-sdr WASM-SIMD128 DSP unit tests passed.');
