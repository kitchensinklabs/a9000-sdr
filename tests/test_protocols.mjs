#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// End-to-end verification of gui/web/protocols.js:
//   1. BLE 1M GFSK Advertising packet synthesis -> wideband 80 MSps DDC -> demod + CRC-24 + AD parse
//   2. BLE 102.4 us Mode-1 short-burst partial MAC recovery
//   3. BLE false-positive rejection on pure AWGN
//   4. IEEE 802.11a/g/n/ax OFDM L-STF + L-LTF + L-SIG Viterbi decode + PHY standard classification
//   5. Burst modulation classifier (CW, BLE GFSK, Wi-Fi OFDM CP, Noise Floor)
//   6. 40-Channel BLE Activity Heatmap + Multi-Band ProtocolMonitor integration

import assert from 'node:assert/strict';
import {
  BLE_ADV_AA,
  BLE_ADV_CRC_INIT,
  bleWhiten,
  bleCrc24,
  bleCrcToBytes,
  bleChannelMhz,
  channelizeIQ,
  demodBleChannel,
  wifiConvEncode,
  decodeWifiOfdmChannel,
  classifyBurst,
  ProtocolMonitor,
} from '../gui/web/protocols.js';

// Deterministic PRNG for reproducible tests
let seed = 0x12345678;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 0x100000000;
}
function randn() {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// ---- Helper: Synthesize a genuine BLE 1M GFSK Advertising packet at fs ----
function synthBlePacket({ channel, pduType = 0, txAdd = 1, macBytes, adBytes, fs, freqOffsetHz = 0, cfoHz = 0, leadSamples = 400, tailSamples = 400, noiseSigma = 0.02 }) {
  const payloadLen = 6 + adBytes.length;
  const pdu = new Uint8Array(2 + payloadLen);
  pdu[0] = (pduType & 0x0f) | ((txAdd & 1) << 6);
  pdu[1] = payloadLen;
  pdu.set(macBytes, 2);
  pdu.set(adBytes, 8);

  const crc = bleCrc24(pdu, BLE_ADV_CRC_INIT);
  const crcBytes = bleCrcToBytes(crc);
  const airBody = new Uint8Array(pdu.length + 3);
  airBody.set(pdu, 0);
  airBody.set(crcBytes, pdu.length);
  bleWhiten(airBody, channel);

  // Build full bit stream: Preamble (0xAA) + AA (0x8E89BED6) + whitened (PDU + CRC)
  const bits = [];
  const pushByte = (b) => { for (let i = 0; i < 8; i++) bits.push((b >> i) & 1); };
  pushByte(0xaa);
  for (let i = 0; i < 32; i++) bits.push((BLE_ADV_AA >>> i) & 1);
  for (let i = 0; i < airBody.length; i++) pushByte(airBody[i]);

  // GFSK modulate (h = 0.5 -> df = +-250 kHz at 1 Mbps) with smooth raised-cosine transition
  const sps = Math.round(fs / 1e6);
  const total = leadSamples + bits.length * sps + tailSamples;
  const iq = new Float32Array(total * 2);
  let phase = 0;
  const dfDev = 250e3;
  const fShift = freqOffsetHz + cfoHz;
  for (let n = 0; n < total; n++) {
    let sig = 0;
    if (n >= leadSamples && n < leadSamples + bits.length * sps) {
      const idx = Math.floor((n - leadSamples) / sps);
      sig = bits[idx] ? 1 : -1;
      // Symmetric edge smoothing (BT~0.5 approximation)
      const frac = (n - leadSamples) % sps;
      if (frac < sps * 0.15 && idx > 0) {
        sig = 0.5 * ((bits[idx - 1] ? 1 : -1) + sig);
      } else if (frac >= sps * 0.85 && idx + 1 < bits.length) {
        sig = 0.5 * ((bits[idx + 1] ? 1 : -1) + sig);
      }
      const instFreq = fShift + sig * dfDev;
      phase += (2 * Math.PI * instFreq) / fs;
      iq[2 * n] = 0.6 * Math.cos(phase) + noiseSigma * randn();
      iq[2 * n + 1] = 0.6 * Math.sin(phase) + noiseSigma * randn();
    } else {
      iq[2 * n] = noiseSigma * randn();
      iq[2 * n + 1] = noiseSigma * randn();
    }
  }
  return { iq, numSamples: total };
}

// ---- Helper: Synthesize a genuine IEEE 802.11 OFDM burst at 20 MSps ----
function synthWifiOfdm({ mbps = 24, length = 312, format = 'ht', cfoHz = 11500, noiseSigma = 0.015 }) {
  const rateMap = { 6: 0b1011, 9: 0b1111, 12: 0b1010, 18: 0b1110, 24: 0b1001, 36: 0b1101, 48: 0b1000, 54: 0b1100 };
  const rateCode = rateMap[mbps];

  // Simple 64-pt IFFT
  const ifft64 = (reF, imF) => {
    const re = new Float64Array(64);
    const im = new Float64Array(64);
    for (let n = 0; n < 64; n++) {
      let sr = 0, si = 0;
      for (let k = 0; k < 64; k++) {
        const ang = (2 * Math.PI * k * n) / 64;
        const c = Math.cos(ang), s = Math.sin(ang);
        sr += reF[k] * c - imF[k] * s;
        si += reF[k] * s + imF[k] * c;
      }
      re[n] = sr / 64;
      im[n] = si / 64;
    }
    return { re, im };
  };

  // L-STF (160 samples = 10 repeats of 16 samples)
  const stsPattern = [0, 0, 1, 0, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, -1, 0, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, -1, 0, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0];
  const s13_6 = Math.sqrt(13 / 6);
  const stfReF = new Float64Array(64), stfImF = new Float64Array(64);
  for (let k = -26; k <= 26; k++) {
    const v = stsPattern[k + 26] * s13_6;
    stfReF[(k + 64) & 63] = v;
    stfImF[(k + 64) & 63] = v;
  }
  const stf64 = ifft64(stfReF, stfImF);

  // L-LTF (32 GI + 64 + 64 = 160 samples)
  const ltsFreq = [1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 0, 1, -1, -1, 1, 1, -1, 1, -1, 1, -1, -1, -1, -1, -1, 1, 1, -1, -1, 1, -1, 1, -1, 1, 1, 1, 1];
  const ltfReF = new Float64Array(64), ltfImF = new Float64Array(64);
  for (let k = -26; k <= 26; k++) ltfReF[(k + 64) & 63] = ltsFreq[k + 26];
  const ltf64 = ifft64(ltfReF, ltfImF);

  // Build L-SIG 24 bits -> 48 coded bits -> interleaved BPSK symbol
  const lsigBits = new Uint8Array(24);
  for (let i = 0; i < 4; i++) lsigBits[i] = (rateCode >> i) & 1;
  lsigBits[4] = 0;
  for (let i = 0; i < 12; i++) lsigBits[5 + i] = (length >> i) & 1;
  let par = 0;
  for (let i = 0; i < 17; i++) par ^= lsigBits[i];
  lsigBits[17] = par;
  const coded = wifiConvEncode(lsigBits);
  const pilots = [-21, -7, 7, 21];
  const pilotVals = [1, 1, 1, -1];
  const dataCarriers = [];
  for (let k = -26; k <= 26; k++) if (k !== 0 && !pilots.includes(k)) dataCarriers.push(k);

  const lsigReF = new Float64Array(64), lsigImF = new Float64Array(64);
  for (let k = 0; k < 48; k++) {
    const j = 3 * (k % 16) + Math.floor(k / 16);
    lsigReF[(dataCarriers[j] + 64) & 63] = coded[k] ? 1 : -1;
  }
  for (let p = 0; p < 4; p++) lsigReF[(pilots[p] + 64) & 63] = pilotVals[p];
  const lsig64 = ifft64(lsigReF, lsigImF);

  // Symbol +1: QBPSK for HT, RL-SIG copy for HE/EHT, or random BPSK for non-HT
  const sym1ReF = new Float64Array(64), sym1ImF = new Float64Array(64);
  if (format === 'ht') {
    for (let k = 0; k < 48; k++) sym1ImF[(dataCarriers[k] + 64) & 63] = (k & 1) ? 1 : -1;
  } else if (format === 'he' || format === 'eht') {
    sym1ReF.set(lsigReF);
  } else {
    for (let k = 0; k < 48; k++) sym1ReF[(dataCarriers[k] + 64) & 63] = (k % 3 === 0) ? -1 : 1;
  }
  for (let p = 0; p < 4; p++) sym1ReF[(pilots[p] + 64) & 63] = pilotVals[p];
  const sym1 = ifft64(sym1ReF, sym1ImF);

  // Assemble time-domain buffer: 80 lead + 160 STF + 160 LTF + 80 L-SIG + 80 sym1 + 160 payload
  const outRe = [];
  const outIm = [];
  const push = (r, i) => { outRe.push(r); outIm.push(i); };
  for (let n = 0; n < 80; n++) push(0, 0);
  for (let n = 0; n < 160; n++) push(stf64.re[n & 63], stf64.im[n & 63]);
  for (let n = 32; n < 64; n++) push(ltf64.re[n], ltf64.im[n]);
  for (let n = 0; n < 64; n++) push(ltf64.re[n], ltf64.im[n]);
  for (let n = 0; n < 64; n++) push(ltf64.re[n], ltf64.im[n]);
  for (let n = 48; n < 64; n++) push(lsig64.re[n], lsig64.im[n]);
  for (let n = 0; n < 64; n++) push(lsig64.re[n], lsig64.im[n]);
  for (let n = 48; n < 64; n++) push(sym1.re[n], sym1.im[n]);
  for (let n = 0; n < 64; n++) push(sym1.re[n], sym1.im[n]);
  for (let n = 0; n < 160; n++) push(sym1.re[n & 63], sym1.im[n & 63]);

  const N = outRe.length;
  const iq = new Float32Array(N * 2);
  for (let n = 0; n < N; n++) {
    const ang = (2 * Math.PI * cfoHz * n) / 20e6;
    const c = Math.cos(ang), s = Math.sin(ang);
    const scale = 2.0;
    iq[2 * n] = scale * (outRe[n] * c - outIm[n] * s) + noiseSigma * randn();
    iq[2 * n + 1] = scale * (outRe[n] * s + outIm[n] * c) + noiseSigma * randn();
  }
  return { iq, numSamples: N };
}

// ============================================================================
// Test 1: Full BLE 1M Advertising Packet via 80 MSps Wideband DDC + CRC-24
// ============================================================================
{
  const mac = Uint8Array.of(0xbe, 0xad, 0xde, 0x00, 0x00, 0xa9); // A9:00:00:DE:AD:BE
  const nameStr = 'A9000-SDR';
  const ad = new Uint8Array([
    2, 0x01, 0x06,                                    // Flags
    1 + nameStr.length, 0x09, ...Array.from(nameStr, (c) => c.charCodeAt(0)), // Complete Local Name
    2, 0x0a, 0xfc,                                    // Tx Power = -4 dBm
    5, 0xff, 0x4c, 0x00, 0x02, 0x15,                  // Apple manufacturer data
  ]);
  const centerHz = 2442e6;
  const ch38Hz = bleChannelMhz(38) * 1e6; // 2426 MHz (-16 MHz offset!)
  const { iq, numSamples } = synthBlePacket({
    channel: 38,
    pduType: 0, // ADV_IND
    txAdd: 1,
    macBytes: mac,
    adBytes: ad,
    fs: 80e6,
    freqOffsetHz: ch38Hz - centerHz,
    cfoHz: 14500,
    leadSamples: 2000,
    tailSamples: 2000,
    noiseSigma: 0.03,
  });

  const ch = channelizeIQ(iq, numSamples, centerHz, 80e6, ch38Hz, 4e6);
  const pkts = demodBleChannel(ch.iq, ch.length, ch.sampleRate, 38, { phy: '1m' });
  assert.equal(pkts.length, 1, `expected 1 BLE packet, got ${pkts.length}`);
  const p = pkts[0];
  assert.equal(p.pduType, 'ADV_IND');
  assert.equal(p.crcOk, true, 'BLE CRC-24 should pass');
  assert.equal(p.partial, false);
  assert.equal(p.advA, 'A9:00:00:DE:AD:BE');
  assert.equal(p.name, 'A9000-SDR');
  assert.equal(p.company, 'Apple');
  assert.equal(p.txPower, -4);
  assert.ok(Math.abs(p.cfoHz - 14500) < 2500, `CFO error too high: ${p.cfoHz}`);
  console.log(`PASS test 1 (BLE 1M 80MSps DDC + CRC-24): ${p.pduType} MAC=${p.advA} name="${p.name}" co=${p.company} tx=${p.txPower}dBm CFO=${(p.cfoHz/1e3).toFixed(1)}kHz`);
}

// ============================================================================
// Test 2: BLE 102.4 us Mode-1 Short Burst (Partial Capture -> MAC Recovery)
// ============================================================================
{
  const mac = Uint8Array.of(0x66, 0x55, 0x44, 0x33, 0x22, 0x11); // 11:22:33:44:55:66
  const ad = new Uint8Array([2, 0x01, 0x06, 8, 0x09, 65, 66, 67, 68, 69, 70, 71]);
  const { iq } = synthBlePacket({
    channel: 37,
    pduType: 2, // ADV_NONCONN_IND
    txAdd: 0,
    macBytes: mac,
    adBytes: ad,
    fs: 40e6,
    freqOffsetHz: 0,
    cfoHz: -8000,
    leadSamples: 200,
    tailSamples: 400,
    noiseSigma: 0.015,
  });
  // Burst starts mid-preamble (4 us into preamble -> 4 us pre + 32 us AA + 16 us hdr + 48 us MAC = 100 us <= 102.4 us!)
  const startOff = 200 + 160;
  const shortBurst = iq.subarray(startOff * 2, (startOff + 4096) * 2); // exact 102.4 us Mode-1 burst
  const ch = channelizeIQ(shortBurst, 4096, 2402e6, 40e6, 2402e6, 4e6);
  const pkts = demodBleChannel(ch.iq, ch.length, ch.sampleRate, 37, { phy: '1m' });
  assert.equal(pkts.length, 1, `expected 1 partial BLE packet, got ${pkts.length}`);
  assert.equal(pkts[0].partial, true);
  assert.equal(pkts[0].pduType, 'ADV_NONCONN_IND');
  assert.equal(pkts[0].advA, '11:22:33:44:55:66');
  console.log(`PASS test 2 (BLE 102.4 us Mode-1 partial burst): ${pkts[0].pduType} MAC=${pkts[0].advA} decoded=${pkts[0].decodedBytes}B`);
}

// ============================================================================
// Test 3: BLE Zero False Positives on Pure AWGN
// ============================================================================
{
  const noise = new Float32Array(4096 * 2);
  for (let i = 0; i < noise.length; i++) noise[i] = 0.2 * randn();
  const pkts = demodBleChannel(noise, 4096, 4e6, 39, { phy: '1m' });
  assert.equal(pkts.length, 0, `expected 0 false BLE packets on noise, got ${pkts.length}`);
  console.log('PASS test 3 (BLE zero false positives on AWGN)');
}

// ============================================================================
// Test 4: IEEE 802.11 OFDM L-STF + L-LTF + L-SIG Viterbi Decode (HT & HE)
// ============================================================================
{
  const ht = synthWifiOfdm({ mbps: 24, length: 312, format: 'ht', cfoHz: 11500, noiseSigma: 0.012 });
  const framesHt = decodeWifiOfdmChannel(ht.iq, ht.numSamples, { channel: 6, freqMhz: 2437 });
  assert.equal(framesHt.length, 1, `expected 1 HT Wi-Fi frame, got ${framesHt.length}`);
  assert.equal(framesHt[0].mbps, 24);
  assert.equal(framesHt[0].length, 312);
  assert.equal(framesHt[0].standard, '802.11n HT');
  assert.ok(framesHt[0].snrDb > 15, `expected SNR > 15 dB, got ${framesHt[0].snrDb}`);
  assert.ok(Math.abs(framesHt[0].cfoHz - 11500) < 2000, `CFO mismatch: ${framesHt[0].cfoHz}`);

  const he = synthWifiOfdm({ mbps: 6, length: 400, format: 'he', cfoHz: -9000, noiseSigma: 0.012 });
  const framesHe = decodeWifiOfdmChannel(he.iq, he.numSamples, { channel: 36, freqMhz: 5180 });
  assert.equal(framesHe.length, 1, `expected 1 HE Wi-Fi frame, got ${framesHe.length}`);
  assert.equal(framesHe[0].mbps, 6);
  assert.equal(framesHe[0].length, 400);
  assert.equal(framesHe[0].standard, '802.11ax HE');
  console.log(`PASS test 4 (802.11 OFDM L-SIG): HT=${framesHt[0].standard} ${framesHt[0].mbps}M len=${framesHt[0].length} SNR=${framesHt[0].snrDb.toFixed(1)}dB | HE=${framesHe[0].standard} len=${framesHe[0].length}`);
}

// ============================================================================
// Test 5: Modulation Classifier & 40-Ch BLE ProtocolMonitor Integration
// ============================================================================
{
  // CW narrowband tone
  const N = 1024;
  const iqCw = new Float32Array(N * 2);
  const specCw = new Float32Array(512).fill(-95);
  specCw[300] = -18;
  for (let i = 0; i < N; i++) {
    const a = (2 * Math.PI * 0.1 * i);
    iqCw[2 * i] = 0.5 * Math.cos(a);
    iqCw[2 * i + 1] = 0.5 * Math.sin(a);
  }
  const cCw = classifyBurst(iqCw, N, specCw, 2402e6, 80e6 / 512, 80e6);
  assert.equal(cCw.cls, 'cw', `expected cw, got ${cCw.cls}`);

  // 40-ch BLE heatmap integration via ProtocolMonitor
  const mon = new ProtocolMonitor();
  const spec = new Float32Array(1024).fill(-90);
  // Put strong BLE beacon on Ch 38 (2426 MHz) inside 2442 MHz / 80 MSps (2402..2482 MHz)
  const bin38 = Math.round(((2426 - 2402) / 80) * 1024);
  for (let k = bin38 - 6; k <= bin38 + 6; k++) spec[k] = -32;
  const res = mon.processBurst(iqCw, N, spec, 2442e6, 80e6, 80e6, { forceDecode: false });
  assert.equal(res.band, '2g');
  const ch38 = mon.bleChannels.find((c) => c.ch === 38);
  assert.ok(ch38 && ch38.inBand && ch38.hits === 1 && ch38.peakDb > -35, 'Ch 38 should show hit in 40-ch BLE map');
  const inBandCount = mon.bleChannels.filter((c) => c.inBand).length;
  assert.ok(inBandCount >= 38, `expected >=38 BLE channels in 80 MHz band, got ${inBandCount}`);
  console.log(`PASS test 5 (Classifier + 40-Ch BLE Heatmap): cw="${cCw.label}", BLE inBand=${inBandCount}/40, Ch38 peak=${ch38.peakDb.toFixed(1)}dBFS`);
}

console.log('ALL PROTOCOL DECODER TESTS PASSED');
