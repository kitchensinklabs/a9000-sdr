#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// Offline SigMF 1.2 Protocol Analyzer for a9000-sdr captures (.sigmf-meta / .sigmf-data).
// Runs the exact same BLE 1M GFSK + IEEE 802.11 OFDM L-SIG + 40-channel activity engine
// used by a9000_web's live Protocol Monitor.
//
// Usage:
//   node examples/a9000_protocol_decode.mjs <capture_prefix_or_sigmf_meta>

import fs from 'node:fs';
import { ProtocolMonitor } from '../gui/web/protocols.js';

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: node examples/a9000_protocol_decode.mjs <capture.sigmf-meta | prefix>');
  process.exit(1);
}

const metaPath = arg.endsWith('.sigmf-meta') ? arg : `${arg}.sigmf-meta`;
const dataPath = metaPath.replace(/\.sigmf-meta$/, '.sigmf-data');
const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
const raw = fs.readFileSync(dataPath);

const g = meta.global || {};
const cap = (meta.captures && meta.captures[0]) || {};
const dtype = g['core:datatype'] || 'ci16_le';
const rateHz = Number(g['core:sample_rate'] || 80e6);
const numCh = Number(g['core:num_channels'] || 1);
const freqHz = Number(cap['core:frequency'] || 2442e6);
const bwHz = Number(g['a9000:rf_bandwidth_hz'] || rateHz);
const isCs8 = dtype === 'ci8';
const bps = isCs8 ? 2 : 4;
const spb = numCh === 2 ? 2048 : 4096;
const burstBytes = spb * bps * numCh;
const numBursts = Math.floor(raw.byteLength / burstBytes);

console.log(`Analyzing ${dataPath}`);
console.log(`  Center: ${(freqHz / 1e6).toFixed(3)} MHz | Rate: ${(rateHz / 1e6).toFixed(1)} MSps | BW: ${(bwHz / 1e6).toFixed(0)} MHz | ${dtype} | ${numCh}ch | ${numBursts} bursts`);

// Minimal radix-2 1024-pt FFT for instant burst spectrum
const NFFT = 1024;
const hann = new Float32Array(NFFT);
for (let i = 0; i < NFFT; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (NFFT - 1));
function burstSpectrum(iq) {
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
  for (let i = 0; i < NFFT; i++) {
    re[i] = iq[2 * i] * hann[i];
    im[i] = iq[2 * i + 1] * hann[i];
  }
  for (let i = 0, j = 0; i < NFFT; i++) {
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
    let m = NFFT >> 1;
    while (m >= 1 && j >= m) { j -= m; m >>= 1; }
    j += m;
  }
  for (let len = 2; len <= NFFT; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wlr = Math.cos(ang), wli = Math.sin(ang);
    for (let i = 0; i < NFFT; i += len) {
      let wr = 1, wi = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = a + half;
        const tr = wr * re[b] - wi * im[b];
        const ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nwr = wr * wlr - wi * wli;
        wi = wr * wli + wi * wlr;
        wr = nwr;
      }
    }
  }
  const db = new Float32Array(NFFT);
  const scale = 1.0 / (NFFT * 0.5);
  for (let k = 0; k < NFFT; k++) {
    const s = (k + (NFFT >> 1)) & (NFFT - 1);
    const p = (re[s] * re[s] + im[s] * im[s]) * scale * scale;
    db[k] = 10 * Math.log10(p + 1e-15);
  }
  return db;
}

const mon = new ProtocolMonitor();
const classCounts = new Map();
const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
const iq = new Float32Array(spb * 2);

for (let b = 0; b < numBursts; b++) {
  const base = b * burstBytes;
  for (let i = 0; i < spb; i++) {
    const off = base + i * bps * numCh;
    if (isCs8) {
      iq[2 * i] = dv.getInt8(off) / 128.0;
      iq[2 * i + 1] = dv.getInt8(off + 1) / 128.0;
    } else {
      iq[2 * i] = dv.getInt16(off, true) / 32768.0;
      iq[2 * i + 1] = dv.getInt16(off + 2, true) / 32768.0;
    }
  }
  const db = burstSpectrum(iq);
  const res = mon.processBurst(iq, spb, db, freqHz, rateHz, bwHz, { forceDecode: true });
  const lbl = res.classification.label;
  classCounts.set(lbl, (classCounts.get(lbl) || 0) + 1);
  for (const ev of res.newEvents) {
    if (ev.proto === 'Wi-Fi') {
      console.log(`  [burst ${b}] Wi-Fi ${ev.standard.padEnd(11)} Ch ${String(ev.channel).padStart(3)} (${ev.freqMhz} MHz) | ${String(ev.mbps).padStart(2)} Mbps | len=${String(ev.length).padStart(4)}B | SNR=${ev.snrDb.toFixed(1)} dB | CFO=${(ev.cfoHz / 1e3).toFixed(1)} kHz`);
    } else if (ev.proto === 'BLE') {
      const mac = ev.advA || '(hdr-only)';
      const tag = ev.crcOk === true ? 'CRC-OK' : (ev.partial ? `partial ${ev.decodedBytes}B` : 'CRC-ERR');
      console.log(`  [burst ${b}] BLE   ${ev.pduType.padEnd(15)} Ch ${ev.channel} (${ev.freqMhz} MHz) | MAC=${mac} | ${ev.name || ev.company || ''} [${tag}]`);
    }
  }
}

console.log('\nBurst Classification Summary:');
for (const [k, v] of [...classCounts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(24)} ${v} (${((v / Math.max(1, numBursts)) * 100).toFixed(1)}%)`);
}
console.log(`\nDecoded Totals: Wi-Fi OFDM frames = ${mon.wifiCount}, BLE Adv packets = ${mon.bleCount}`);

if (freqHz < 3000e6) {
  const activeBle = mon.bleChannels.filter((c) => c.inBand && c.hits > 0).sort((a, b) => b.hits - a.hits).slice(0, 10);
  if (activeBle.length > 0) {
    console.log('\nTop Active BLE Channels (2.4 GHz):');
    for (const c of activeBle) {
      console.log(`  BLE Ch ${String(c.ch).padStart(2)} (${c.freqMhz} MHz${c.isAdv ? ' ADV' : '    '}): hits=${c.hits}/${c.frames} (${(c.duty * 100).toFixed(0)}%) peak=${c.peakDb.toFixed(1)} dBFS`);
    }
  }
}
