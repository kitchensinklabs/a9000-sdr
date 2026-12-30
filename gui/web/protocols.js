// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// Protocol-aware 2.4 / 5 / 6 GHz RF activity monitors & burst-mode decoders
// for a9000-sdr (MediaTek MT7925U Connac 3):
//   1. 40-Channel BLE Activity Heatmap (2402..2480 MHz, Ch 0..39 with Adv 37/38/39)
//      + 5 GHz / 6 GHz Wi-Fi 20 MHz channel grid
//   2. Bluetooth LE 1M/2M GFSK Advertising Packet Decoder (DDC + integrate-and-dump
//      quadrature discriminator + AA 0x8E89BED6 sync + LS CFO fit + LFSR de-whitening
//      + PDU/AD parser + CRC-24 verification, with burst-length partial MAC support)
//   3. IEEE 802.11a/g/n/ac/ax/be OFDM Preamble + L-SIG Decoder (20 MHz channelizer,
//      L-STF Schmidl-Cox, L-LTF fine sync & H[k]/SNR, 64-pt FFT, soft K=7 Viterbi
//      L-SIG decode + HT/VHT/HE/EHT format classifier) + Mid-Frame / Non-Wi-Fi
//      Modulation Classifier (OFDM CP, BLE GFSK, 802.15.4 Zigbee, CW, Wideband/FHSS).
//
// Zero external dependencies; runs identically in Browser ES modules and Node.js.

// ============================================================================
// 1. Bluetooth LE Link-Layer Primitives (Core Spec v5.4 Vol 6 Part B)
// ============================================================================

export const BLE_ADV_AA = 0x8e89bed6;
export const BLE_ADV_CRC_INIT = 0x555555;
const BLE_CRC_POLY = 0x00065b;

const REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let r = 0;
  for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b);
  REV8[i] = r;
}

export function bleChannelMhz(ch) {
  if (ch === 37) return 2402;
  if (ch === 38) return 2426;
  if (ch === 39) return 2480;
  if (ch >= 0 && ch <= 10) return 2404 + 2 * ch;
  if (ch >= 11 && ch <= 36) return 2406 + 2 * ch;
  return -1;
}

export function bleChannelOfMhz(mhz) {
  const m = Math.round(mhz);
  if (m === 2402) return 37;
  if (m === 2426) return 38;
  if (m === 2480) return 39;
  if (m < 2404 || m > 2478 || (m & 1) !== 0) return -1;
  return m <= 2424 ? (m - 2404) / 2 : (m - 2406) / 2;
}

/** Whitens or de-whitens `data` in place for BLE link-layer channel 0..39. */
export function bleWhiten(data, channel, start = 0, end = data.length) {
  let lfsr = (channel & 0x3f) | 0x40;
  for (let i = start; i < end; i++) {
    let byte = data[i];
    let out = 0;
    for (let b = 0; b < 8; b++) {
      const w = lfsr & 1;
      out |= ((byte & 1) ^ w) << b;
      byte >>= 1;
      lfsr >>= 1;
      if (w) lfsr ^= 0x44;
    }
    data[i] = out;
  }
}

/** 24-bit BLE CRC over de-whitened PDU bytes (header + payload). */
export function bleCrc24(pdu, init = BLE_ADV_CRC_INIT, length = pdu.length) {
  let r = init & 0xffffff;
  for (let i = 0; i < length; i++) {
    let byte = pdu[i];
    for (let b = 0; b < 8; b++) {
      const fb = (byte & 1) ^ ((r >>> 23) & 1);
      byte >>= 1;
      r = (r << 1) & 0xffffff;
      if (fb) r ^= BLE_CRC_POLY;
    }
  }
  return r;
}

export function bleCrcToBytes(crc) {
  return Uint8Array.of(REV8[(crc >>> 16) & 0xff], REV8[(crc >>> 8) & 0xff], REV8[crc & 0xff]);
}

export function bleCrcFromBytes(bytes, offset = 0) {
  return (REV8[bytes[offset]] << 16) | (REV8[bytes[offset + 1]] << 8) | REV8[bytes[offset + 2]];
}

const BLE_PDU_NAMES = [
  'ADV_IND',
  'ADV_DIRECT_IND',
  'ADV_NONCONN_IND',
  'SCAN_REQ',
  'SCAN_RSP',
  'CONNECT_IND',
  'ADV_SCAN_IND',
  'ADV_EXT_IND',
  'AUX_CONNECT_RSP',
];

const BLE_COMPANIES = {
  0x004c: 'Apple',
  0x0006: 'Microsoft',
  0x00e0: 'Google',
  0x0075: 'Samsung',
  0x0059: 'Nordic',
  0x000f: 'Broadcom',
  0x000d: 'TI',
  0x0087: 'Garmin',
  0x0157: 'Huawei',
  0x038f: 'Xiaomi',
  0x00d2: 'Dialog',
  0x02e5: 'Espressif',
  0x060f: 'Tile',
};

function formatMac(bytes, offset) {
  const hex = [];
  for (let i = 5; i >= 0; i--) {
    hex.push(bytes[offset + i].toString(16).padStart(2, '0').toUpperCase());
  }
  return hex.join(':');
}

function sanitizeAscii(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    out += (c >= 0x20 && c <= 0x7e) ? String.fromCharCode(c) : '';
  }
  return out.trim();
}

/** Parse BLE Advertising Data (AD structures) from payload bytes after AdvA. */
export function parseBleAdData(buf) {
  const out = { name: '', company: '', companyId: null, txPower: null, services: [] };
  let i = 0;
  while (i < buf.length) {
    const len = buf[i];
    if (len === 0 || i + 1 + len > buf.length) break;
    const type = buf[i + 1];
    const data = buf.subarray(i + 2, i + 1 + len);
    if ((type === 0x08 || type === 0x09) && data.length > 0) {
      const s = sanitizeAscii(data);
      if (s && (type === 0x09 || !out.name)) out.name = s;
    } else if (type === 0x0a && data.length >= 1) {
      out.txPower = data[0] > 127 ? data[0] - 256 : data[0];
    } else if ((type === 0x02 || type === 0x03) && data.length >= 2) {
      for (let j = 0; j + 1 < data.length; j += 2) {
        const u = data[j] | (data[j + 1] << 8);
        out.services.push(`0x${u.toString(16).padStart(4, '0').toUpperCase()}`);
      }
    } else if (type === 0xff && data.length >= 2) {
      const cid = data[0] | (data[1] << 8);
      out.companyId = cid;
      out.company = BLE_COMPANIES[cid] ?? `0x${cid.toString(16).padStart(4, '0').toUpperCase()}`;
    }
    i += 1 + len;
  }
  return out;
}

function popcount32(x) {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Downconvert and decimate complex interleaved Float32 IQ from `rateHz` centered
 * at `centerHz` to `targetHz` centered at `chanHz` using fused NCO + boxcar decimation.
 * Works cleanly for integer decimation (e.g. 40/80/160 MSps -> 4 MSps or 20 MSps).
 */
export function channelizeIQ(iq, numSamples, centerHz, rateHz, chanHz, targetHz) {
  const decim = Math.max(1, Math.round(rateHz / targetHz));
  const outLen = Math.floor(numSamples / decim);
  const out = new Float32Array(outLen * 2);
  const df = chanHz - centerHz;
  const wStep = -2 * Math.PI * df / rateHz;
  const invD = 1.0 / decim;

  // Fast recursive oscillator (re-normalized per output sample to avoid drift)
  const cosStep = Math.cos(wStep);
  const sinStep = Math.sin(wStep);
  let cr = 1.0;
  let ci = 0.0;

  if (Math.abs(df) < 1.0) {
    // Zero-shift fast path
    for (let o = 0; o < outLen; o++) {
      let sr = 0;
      let si = 0;
      const base = o * decim * 2;
      for (let k = 0; k < decim; k++) {
        sr += iq[base + 2 * k];
        si += iq[base + 2 * k + 1];
      }
      out[2 * o] = sr * invD;
      out[2 * o + 1] = si * invD;
    }
    return { iq: out, length: outLen, sampleRate: rateHz / decim };
  }

  for (let o = 0; o < outLen; o++) {
    let sr = 0;
    let si = 0;
    const base = o * decim * 2;
    for (let k = 0; k < decim; k++) {
      const xr = iq[base + 2 * k];
      const xi = iq[base + 2 * k + 1];
      sr += xr * cr - xi * ci;
      si += xr * ci + xi * cr;
      const nr = cr * cosStep - ci * sinStep;
      ci = cr * sinStep + ci * cosStep;
      cr = nr;
    }
    // Re-normalize oscillator once per output sample
    const mag = Math.hypot(cr, ci);
    if (mag > 0) {
      cr /= mag;
      ci /= mag;
    }
    out[2 * o] = sr * invD;
    out[2 * o + 1] = si * invD;
  }
  return { iq: out, length: outLen, sampleRate: rateHz / decim };
}

/**
 * Demodulate BLE 1M (or 2M) Advertising packets from channelized baseband IQ
 * at `sampleRate` (typically 4 MSps -> S=4 samples/symbol for LE 1M, S=2 for LE 2M).
 * Supports BOTH full packets (CRC-24 verified) and short Mode-1 burst captures
 * (exact 0-error 32-bit AA + valid de-whitened header + AdvA MAC when available).
 */
export function demodBleChannel(iq, numSamples, sampleRate, channel, opts = {}) {
  const phy = opts.phy === '2m' ? '2m' : '1m';
  const symRate = phy === '2m' ? 2e6 : 1e6;
  const S = Math.round(sampleRate / symRate);
  if (S < 2 || numSamples < S * 48) return [];

  // Pre-discriminator boxcar filter (length S-1, odd) to reject out-of-band noise
  const flen = S >= 4 ? 3 : 1;
  let filt = iq;
  if (flen === 3) {
    filt = new Float32Array(numSamples * 2);
    for (let n = 1; n < numSamples - 1; n++) {
      filt[2 * n] = (iq[2 * n - 2] + iq[2 * n] + iq[2 * n + 2]) * (1 / 3);
      filt[2 * n + 1] = (iq[2 * n - 1] + iq[2 * n + 1] + iq[2 * n + 3]) * (1 / 3);
    }
  }

  // Integrate-and-dump quadrature discriminator: phase delta over S samples (1 symbol)
  const d = new Float32Array(numSamples);
  for (let n = S; n < numSamples; n++) {
    const r0 = filt[2 * n];
    const i0 = filt[2 * n + 1];
    const r1 = filt[2 * (n - S)];
    const i1 = filt[2 * (n - S) + 1];
    d[n] = Math.atan2(i0 * r1 - r0 * i1, r0 * r1 + i0 * i1);
  }

  // Known 32-bit AA (+1/-1) and 8-bit preamble 0xAA (LSB first: 0,1,0,1,0,1,0,1 for AA bit0=0)
  const aaBits = new Int8Array(32);
  for (let k = 0; k < 32; k++) aaBits[k] = ((BLE_ADV_AA >>> k) & 1) ? 1 : -1;
  const preByte = (BLE_ADV_AA & 1) ? 0x55 : 0xaa;
  const preBits = new Int8Array(8);
  for (let k = 0; k < 8; k++) preBits[k] = ((preByte >>> k) & 1) ? 1 : -1;

  // Slide per-phase 32-bit AA register + 8-bit preamble register using 32-sym running mean
  const packets = [];
  const aaReg = new Uint32Array(S);
  const preReg = new Uint8Array(S);
  const meanSum = new Float64Array(S);
  const meanRing = Array.from({ length: S }, () => new Float32Array(32));
  const meanIdx = new Int32Array(S);
  const symCnt = new Int32Array(S);
  let skipUntil = 0;

  for (let n = S; n < numSamples - 16 * S; n++) {
    const ph = n % S;
    const val = d[n];
    const idx = meanIdx[ph];
    meanSum[ph] += val - meanRing[ph][idx];
    meanRing[ph][idx] = val;
    meanIdx[ph] = (idx + 1) & 31;
    symCnt[ph]++;

    const avg = meanSum[ph] / Math.min(32, symCnt[ph]);
    const bit = val > avg ? 1 : 0;
    const outBit = aaReg[ph] & 1;
    aaReg[ph] = ((aaReg[ph] >>> 1) | (bit << 31)) >>> 0;
    preReg[ph] = ((preReg[ph] >>> 1) | (outBit << 7)) & 0xff;

    if (n < skipUntil || symCnt[ph] < 32) continue;

    const aaErr = popcount32((aaReg[ph] ^ BLE_ADV_AA) >>> 0);
    const hasFullPre = symCnt[ph] >= 40;
    const preErr = hasFullPre ? popcount32((preReg[ph] ^ preByte) & 0xff) : 8;
    // Allow 1 AA error when full 8-bit preamble matches (<=1 err); require 0 AA errors on burst-start matches
    if (hasFullPre) {
      if (aaErr > 1 || preErr > 1) continue;
    } else {
      if (aaErr > 0) continue;
    }

    // Refine sub-sample timing & least-squares fit amplitude + CFO over known bits
    const aaFirst = n - 31 * S;
    const usePre = aaFirst >= 8 * S + S;
    const syncFirst = usePre ? aaFirst - 8 * S : aaFirst;
    const syncLen = usePre ? 40 : 32;
    let bestOff = 0;
    let bestScore = -1e18;
    for (let off = -(S >> 1); off <= (S >> 1); off++) {
      if (syncFirst + off < S || n + off >= numSamples - 1) continue;
      let sc = 0;
      for (let k = 0; k < syncLen; k++) {
        const expected = usePre ? (k < 8 ? preBits[k] : aaBits[k - 8]) : aaBits[k];
        sc += expected * d[syncFirst + k * S + off];
      }
      if (sc > bestScore) {
        bestScore = sc;
        bestOff = off;
      }
    }

    // Least-squares fit: d[k] ~= amp * known[k] + offset (skip preamble bit 0 ramp-up edge)
    const fitStart = usePre ? 1 : 0;
    const fitN = syncLen - fitStart;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = fitStart; k < syncLen; k++) {
      const x = usePre ? (k < 8 ? preBits[k] : aaBits[k - 8]) : aaBits[k];
      const y = d[syncFirst + k * S + bestOff];
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const det = fitN * sxx - sx * sx;
    if (Math.abs(det) < 1e-9) continue;
    let amp = (fitN * sxy - sx * sy) / det;
    let offset = (sy - amp * sx) / fitN;
    // Unbiased CFO estimate using matched-polarity symbol pairs (cancels GFSK ISI bias)
    let pSum = 0, pCnt = 0, nSum = 0, nCnt = 0;
    for (let k = fitStart + 1; k < syncLen; k++) {
      const cur = usePre ? (k < 8 ? preBits[k] : aaBits[k - 8]) : aaBits[k];
      const prv = usePre ? (k - 1 < 8 ? preBits[k - 1] : aaBits[k - 9]) : aaBits[k - 1];
      const y = d[syncFirst + k * S + bestOff];
      if (cur === 1 && prv === 1) { pSum += y; pCnt++; }
      else if (cur === -1 && prv === -1) { nSum += y; nCnt++; }
    }
    const initOffset = (pCnt > 0 && nCnt > 0) ? 0.5 * (pSum / pCnt + nSum / nCnt) : offset;

    // For GFSK h=0.5, ideal phase delta over 1 symbol is pi/2 ~= 1.57 rad; reject noise
    if (amp < 0.35 || amp > 2.8) continue;

    // Check normalized fit residual (rejects random noise with lucky sign bits!)
    let errSq = 0;
    for (let k = fitStart; k < syncLen; k++) {
      const x = usePre ? (k < 8 ? preBits[k] : aaBits[k - 8]) : aaBits[k];
      const e = d[syncFirst + k * S + bestOff] - (amp * x + offset);
      errSq += e * e;
    }
    const rmsErr = Math.sqrt(errSq / fitN);
    if (rmsErr > amp * 0.72) continue;

    // Slice header + payload with decision-directed CFO & early-late timing tracking
    let t = n + bestOff;
    let tau = 0;
    const step = S * 0.25;
    const at = (x) => {
      const i = Math.floor(x);
      if (i < 0 || i + 1 >= numSamples) return 0;
      const f = x - i;
      return d[i] + (d[i + 1] - d[i]) * f;
    };

    const bits = [];
    const sliceBits = (count) => {
      for (let i = 0; i < count; i++) {
        const tn = t + S + tau;
        if (Math.floor(tn + step) + 2 >= numSamples) return false;
        const v = at(tn) - offset;
        const b = v > 0 ? 1 : 0;
        bits.push(b);
        const e = v - (b ? amp : -amp);
        offset += 0.02 * e;
        amp += 0.01 * (Math.abs(v) - amp);
        const early = Math.abs(at(tn - step) - offset);
        const late = Math.abs(at(tn + step) - offset);
        tau += 0.02 * S * Math.max(-1, Math.min(1, (late - early) / (amp + 1e-9)));
        tau = Math.max(-S * 0.5, Math.min(S * 0.5, tau));
        t += S;
      }
      return true;
    };

    if (!sliceBits(16)) continue;
    const hdr = new Uint8Array(2);
    for (let i = 0; i < 16; i++) hdr[i >> 3] |= bits[i] << (i & 7);
    bleWhiten(hdr, channel);

    const typeCode = hdr[0] & 0x0f;
    const rfu1 = (hdr[0] >> 4) & 1;
    const chSel = Boolean((hdr[0] >> 5) & 1);
    const txAdd = Boolean((hdr[0] >> 6) & 1);
    const rxAdd = Boolean((hdr[0] >> 7) & 1);
    const pduLen = hdr[1];

    // Strict BLE Advertising header sanity check
    if (rfu1 !== 0 || typeCode > 8) continue;
    if (typeCode <= 6 && (pduLen < 6 || pduLen > 37)) continue;
    if (typeCode === 7 && pduLen > 255) continue;

    // Slice remaining payload + 24-bit CRC (or as many whole bytes as fit in this burst)
    const needRemBits = 8 * pduLen + 24;
    const complete = sliceBits(needRemBits);
    const availBytes = Math.floor(bits.length / 8);
    if (availBytes < 2) continue;

    const bytes = new Uint8Array(availBytes);
    for (let i = 0; i < availBytes * 8; i++) bytes[i >> 3] |= bits[i] << (i & 7);
    bleWhiten(bytes, channel);

    let crcOk = null;
    if (complete && availBytes >= 2 + pduLen + 3) {
      const pdu = bytes.subarray(0, 2 + pduLen);
      const rxCrc = bleCrcFromBytes(bytes, 2 + pduLen);
      crcOk = bleCrc24(pdu, BLE_ADV_CRC_INIT) === rxCrc;
      if (!crcOk && opts.requireCrc) continue;
    } else {
      // Partial burst capture: require tighter fit & zero AA errors to prevent false alarms
      if (aaErr > 0 || rmsErr > amp * 0.45 || amp < 0.65) continue;
    }

    // Extract Advertiser MAC (AdvA) for legacy advertising PDUs when >= 8 bytes decoded
    let advA = '';
    let ad = null;
    if (typeCode <= 6 && availBytes >= 8) {
      advA = formatMac(bytes, 2);
      if ((typeCode === 0 || typeCode === 2 || typeCode === 4 || typeCode === 6) && availBytes > 8) {
        const adEnd = Math.min(availBytes, 2 + pduLen);
        ad = parseBleAdData(bytes.subarray(8, adEnd));
      }
    }

    // Measure average signal level over the decoded burst span
    const sA = Math.max(0, syncFirst);
    const sB = Math.min(numSamples, Math.round(t));
    let pwr = 0;
    for (let k = sA; k < sB; k++) {
      pwr += iq[2 * k] * iq[2 * k] + iq[2 * k + 1] * iq[2 * k + 1];
    }
    pwr /= Math.max(1, sB - sA);

    packets.push({
      proto: 'BLE',
      phy: phy === '2m' ? 'LE 2M' : 'LE 1M',
      channel,
      freqMhz: bleChannelMhz(channel),
      pduType: BLE_PDU_NAMES[typeCode] ?? `TYPE_${typeCode}`,
      txAdd: txAdd ? 'Rand' : 'Pub',
      rxAdd: rxAdd ? 'Rand' : 'Pub',
      chSel,
      length: pduLen,
      advA,
      name: ad?.name || '',
      company: ad?.company || '',
      services: ad?.services || [],
      txPower: ad?.txPower ?? null,
      crcOk,
      partial: !complete,
      decodedBytes: availBytes,
      cfoHz: (initOffset / (2 * Math.PI)) * symRate,
      levelDb: 10 * Math.log10(pwr + 1e-15),
    });

    skipUntil = Math.min(numSamples - 1, Math.round(t) + S * 4);
  }

  return packets;
}

// ============================================================================
// 2. IEEE 802.11a/g/n/ac/ax/be OFDM Preamble & L-SIG Decoder (20 MHz)
// ============================================================================

const LTS_FREQ = [
  1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1, 1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1,
  0,
  1, -1, -1, 1, 1, -1, 1, -1, 1, -1, -1, -1, -1, -1, 1, 1, -1, -1, 1, -1, 1, -1, 1, 1, 1, 1,
];
const PILOT_CARRIERS = [-21, -7, 7, 21];
const PILOT_VALUES = [1, 1, 1, -1];
const DATA_CARRIERS = [];
for (let k = -26; k <= 26; k++) {
  if (k !== 0 && !PILOT_CARRIERS.includes(k)) DATA_CARRIERS.push(k);
}
const OFDM_RATES = {
  0b1011: 6,
  0b1111: 9,
  0b1010: 12,
  0b1110: 18,
  0b1001: 24,
  0b1101: 36,
  0b1000: 48,
  0b1100: 54,
};

// Standard 48-bit BPSK interleaver permutation (IEEE 802.11-2020 17.3.5.7)
const PERM48 = new Int32Array(48);
for (let k = 0; k < 48; k++) {
  PERM48[k] = 3 * (k % 16) + Math.floor(k / 16);
}

// Radix-2 64-point FFT/IFFT (for 802.11 20 MHz OFDM symbols)
const FFT64_COS = new Float64Array(32);
const FFT64_SIN = new Float64Array(32);
for (let i = 0; i < 32; i++) {
  FFT64_COS[i] = Math.cos((-2 * Math.PI * i) / 64);
  FFT64_SIN[i] = Math.sin((-2 * Math.PI * i) / 64);
}
const BITREV64 = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  let r = 0;
  for (let b = 0; b < 6; b++) if (i & (1 << b)) r |= 1 << (5 - b);
  BITREV64[i] = r;
}

function fft64(re, im, inverse = false) {
  for (let i = 0; i < 64; i++) {
    const j = BITREV64[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  const sgn = inverse ? -1 : 1;
  for (let len = 2; len <= 64; len <<= 1) {
    const half = len >> 1;
    const step = 64 / len;
    for (let i = 0; i < 64; i += len) {
      for (let j = 0; j < half; j++) {
        const wr = FFT64_COS[j * step];
        const wi = sgn * FFT64_SIN[j * step];
        const a = i + j;
        const b = a + half;
        const tr = wr * re[b] - wi * im[b];
        const ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < 64; i++) {
      re[i] *= 1 / 64;
      im[i] *= 1 / 64;
    }
  }
}

// Precompute 64-sample time-domain LTS reference
const LTS_TIME_RE = new Float64Array(64);
const LTS_TIME_IM = new Float64Array(64);
{
  for (let k = -26; k <= 26; k++) LTS_TIME_RE[(k + 64) & 63] = LTS_FREQ[k + 26];
  fft64(LTS_TIME_RE, LTS_TIME_IM, true);
}

// 802.11 K=7 rate-1/2 convolutional code (octal 133, 171) + soft Viterbi
function parity7(x) {
  x ^= x >> 4; x ^= x >> 2; x ^= x >> 1;
  return x & 1;
}
const CONV_A = new Uint8Array(128);
const CONV_B = new Uint8Array(128);
for (let s = 0; s < 64; s++) {
  for (let b = 0; b < 2; b++) {
    const reg = (b << 6) | s;
    CONV_A[(s << 1) | b] = parity7(reg & 0o133);
    CONV_B[(s << 1) | b] = parity7(reg & 0o171);
  }
}
const V_BR0 = new Uint8Array(64);
const V_BR1 = new Uint8Array(64);
for (let ns = 0; ns < 64; ns++) {
  const b = ns >> 5;
  const s0 = (ns << 1) & 63;
  const s1 = s0 | 1;
  V_BR0[ns] = (CONV_A[(s0 << 1) | b] << 1) | CONV_B[(s0 << 1) | b];
  V_BR1[ns] = (CONV_A[(s1 << 1) | b] << 1) | CONV_B[(s1 << 1) | b];
}

export function wifiConvEncode(bits) {
  const out = new Uint8Array(bits.length * 2);
  let s = 0;
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i] & 1;
    const idx = (s << 1) | b;
    out[2 * i] = CONV_A[idx];
    out[2 * i + 1] = CONV_B[idx];
    s = ((s >> 1) | (b << 5)) & 63;
  }
  return out;
}

export function wifiViterbiDecode(soft, nBits, terminated = true) {
  const surv = new Uint8Array(nBits * 64);
  let pm = new Float64Array(64).fill(-1e18);
  let next = new Float64Array(64);
  pm[0] = 0;
  const bm = new Float64Array(4);
  for (let t = 0; t < nBits; t++) {
    const sa = soft[2 * t];
    const sb = soft[2 * t + 1];
    bm[0] = -sa - sb;
    bm[1] = -sa + sb;
    bm[2] = sa - sb;
    bm[3] = sa + sb;
    const base = t * 64;
    for (let ns = 0; ns < 64; ns++) {
      const s0 = (ns << 1) & 63;
      const m0 = pm[s0] + bm[V_BR0[ns]];
      const m1 = pm[s0 | 1] + bm[V_BR1[ns]];
      if (m1 > m0) {
        next[ns] = m1;
        surv[base + ns] = 1;
      } else {
        next[ns] = m0;
        surv[base + ns] = 0;
      }
    }
    const tmp = pm; pm = next; next = tmp;
  }
  let st = 0;
  if (!terminated) {
    let best = -Infinity;
    for (let s = 0; s < 64; s++) {
      if (pm[s] > best) { best = pm[s]; st = s; }
    }
  }
  const out = new Uint8Array(nBits);
  for (let t = nBits - 1; t >= 0; t--) {
    out[t] = (st >> 5) & 1;
    st = ((st << 1) & 63) | surv[t * 64 + st];
  }
  return out;
}

/**
 * Detect & decode 802.11a/g/n/ac/ax/be OFDM preambles + L-SIG on a 20 MSps
 * channelized complex IQ buffer. Requires only ~20-28 us (400-560 samples) so
 * it works cleanly inside a9000-sdr Mode-1 51.2 us / 102.4 us bursts!
 */
export function decodeWifiOfdmChannel(iq, numSamples, chanInfo) {
  if (numSamples < 360) return [];
  const frames = [];

  // 1. Schmidl-Cox L-STF lag-16 autocorrelation
  const corr = new Float32Array(numSamples);
  const cRe = new Float32Array(numSamples);
  const cIm = new Float32Array(numSamples);
  const pwrArr = new Float32Array(numSamples);

  let pr = 0, pi = 0, e0 = 0, e1 = 0;
  for (let n = 16; n < numSamples; n++) {
    const ar = iq[2 * n], ai = iq[2 * n + 1];
    const br = iq[2 * (n - 16)], bi = iq[2 * (n - 16) + 1];
    pr += ar * br + ai * bi;
    pi += ai * br - ar * bi;
    e0 += ar * ar + ai * ai;
    e1 += br * br + bi * bi;
    if (n >= 32) {
      const or = iq[2 * (n - 16)], oi = iq[2 * (n - 16) + 1];
      const obr = iq[2 * (n - 32)], obi = iq[2 * (n - 32) + 1];
      pr -= or * obr + oi * obi;
      pi -= oi * obr - or * obi;
      e0 -= or * or + oi * oi;
      e1 -= obr * obr + obi * obi;
    }
    const denom = Math.sqrt(Math.max(1e-24, e0 * e1));
    corr[n] = Math.hypot(pr, pi) / denom;
    cRe[n] = pr;
    cIm[n] = pi;
    pwrArr[n] = e0 / 16;
  }

  // Estimate noise floor from low percentile of block power
  let minPwr = 1e9;
  for (let n = 32; n < numSamples; n += 16) {
    if (pwrArr[n] > 0 && pwrArr[n] < minPwr) minPwr = pwrArr[n];
  }
  const pwrGate = Math.max(1e-9, minPwr * 3.0);

  let n = 32;
  while (n < numSamples - 280) {
    if (corr[n] < 0.72 || pwrArr[n] < pwrGate) { n++; continue; }
    // Verify sustained STF plateau (at least 24 samples > 0.68)
    let plat = 0;
    let peakM = 0;
    let peakIdx = n;
    for (let k = n; k < Math.min(numSamples - 240, n + 140); k++) {
      if (corr[k] > 0.68) {
        plat++;
        if (corr[k] > peakM) { peakM = corr[k]; peakIdx = k; }
      } else if (plat >= 24) {
        break;
      }
    }
    if (plat < 24) { n += 16; continue; }

    // Coarse CFO from STF lag-16 phase
    const coarseCfoRad = Math.atan2(cIm[peakIdx], cRe[peakIdx]) / 16.0;

    // 2. Search for L-LTF dual peaks (64 samples apart) via LTS_TIME cross-correlation
    const sStart = Math.max(0, peakIdx - 20);
    const sEnd = Math.min(numSamples - 208, peakIdx + 170);
    let bestLtf = -1;
    let bestLtfScore = 0;
    for (let pos = sStart; pos < sEnd; pos++) {
      let r1 = 0, i1 = 0, r2 = 0, i2 = 0, en = 0;
      let cr = 1, ci = 0;
      const cs = Math.cos(-coarseCfoRad), sn = Math.sin(-coarseCfoRad);
      for (let k = 0; k < 64; k++) {
        const xr1 = iq[2 * (pos + k)], xi1 = iq[2 * (pos + k) + 1];
        const xr2 = iq[2 * (pos + 64 + k)], xi2 = iq[2 * (pos + 64 + k) + 1];
        // Coarse CFO de-rotate
        const dr1 = xr1 * cr - xi1 * ci;
        const di1 = xr1 * ci + xi1 * cr;
        const dr2 = xr2 * cr - xi2 * ci;
        const di2 = xr2 * ci + xi2 * cr;
        const lr = LTS_TIME_RE[k], li = LTS_TIME_IM[k];
        r1 += dr1 * lr + di1 * li;
        i1 += di1 * lr - dr1 * li;
        r2 += dr2 * lr + di2 * li;
        i2 += di2 * lr - dr2 * li;
        en += xr1 * xr1 + xi1 * xi1 + xr2 * xr2 + xi2 * xi2;
        const nr = cr * cs - ci * sn;
        ci = cr * sn + ci * cs;
        cr = nr;
      }
      const sc = (Math.hypot(r1, i1) + Math.hypot(r2, i2)) / Math.sqrt(Math.max(1e-24, en));
      if (sc > bestLtfScore) {
        bestLtfScore = sc;
        bestLtf = pos;
      }
    }

    if (bestLtf < 0 || bestLtfScore < 0.36 || bestLtf + 208 > numSamples) {
      n = peakIdx + 64;
      continue;
    }

    // Fine CFO from LTF symbol 2 vs LTF symbol 1 (64 samples apart)
    let fineRe = 0, fineIm = 0;
    for (let k = 0; k < 64; k++) {
      const a1r = iq[2 * (bestLtf + k)], a1i = iq[2 * (bestLtf + k) + 1];
      const a2r = iq[2 * (bestLtf + 64 + k)], a2i = iq[2 * (bestLtf + 64 + k) + 1];
      // Apply coarse CFO first so fine angle stays unwrapped
      const ang = -coarseCfoRad * 64;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const b2r = a2r * ca - a2i * sa;
      const b2i = a2r * sa + a2i * ca;
      fineRe += b2r * a1r + b2i * a1i;
      fineIm += b2i * a1r - b2r * a1i;
    }
    const totalCfoRad = coarseCfoRad + Math.atan2(fineIm, fineRe) / 64.0;
    const cfoHz = (totalCfoRad / (2 * Math.PI)) * 20e6;

    // Helper: extract CFO-corrected 64-pt OFDM symbol starting at sample `symStart`
    const extractSym = (symStart) => {
      const re = new Float64Array(64);
      const im = new Float64Array(64);
      for (let k = 0; k < 64; k++) {
        const idx = symStart + k;
        const ang = -totalCfoRad * (idx - bestLtf);
        const c = Math.cos(ang), s = Math.sin(ang);
        const xr = iq[2 * idx], xi = iq[2 * idx + 1];
        re[k] = xr * c - xi * s;
        im[k] = xr * s + xi * c;
      }
      fft64(re, im, false);
      return { re, im };
    };

    // 3. Channel estimate H[k] & SNR from the two L-LTF symbols (matching -2 GI backoff)
    const backoff = bestLtf >= 2 ? 2 : 0;
    const l1 = extractSym(bestLtf - backoff);
    const l2 = extractSym(bestLtf + 64 - backoff);
    const hRe = new Float64Array(64);
    const hIm = new Float64Array(64);
    let sigPow = 0, noisePow = 0;
    for (let k = -26; k <= 26; k++) {
      if (k === 0) continue;
      const b = (k + 64) & 63;
      const ref = LTS_FREQ[k + 26];
      const avgR = 0.5 * (l1.re[b] + l2.re[b]);
      const avgI = 0.5 * (l1.im[b] + l2.im[b]);
      hRe[b] = avgR * ref;
      hIm[b] = avgI * ref;
      const dr = l1.re[b] - l2.re[b];
      const di = l1.im[b] - l2.im[b];
      sigPow += avgR * avgR + avgI * avgI;
      noisePow += 0.5 * (dr * dr + di * di);
    }
    const snrDb = 10 * Math.log10(sigPow / Math.max(1e-18, noisePow));

    // Equalize one OFDM symbol (with pilot common-phase-error correction)
    const equalizeSym = (symStart, symIdx) => {
      const y = extractSym(symStart);
      // Estimate common phase error from the 4 pilots
      let prSum = 0, piSum = 0;
      const pol = symIdx === 0 ? 1 : (symIdx === 1 ? 1 : 1); // p[0]=+1, p[1]=+1, p[2]=+1, p[3]=-1
      const pSign = symIdx === 3 ? -1 : pol;
      for (let p = 0; p < 4; p++) {
        const b = (PILOT_CARRIERS[p] + 64) & 63;
        const expP = PILOT_VALUES[p] * pSign;
        const h2 = hRe[b] * hRe[b] + hIm[b] * hIm[b] + 1e-18;
        const eqR = (y.re[b] * hRe[b] + y.im[b] * hIm[b]) / h2;
        const eqI = (y.im[b] * hRe[b] - y.re[b] * hIm[b]) / h2;
        prSum += eqR * expP;
        piSum += eqI * expP;
      }
      const cpe = Math.atan2(piSum, prSum);
      const cc = Math.cos(-cpe), cs = Math.sin(-cpe);
      const eqRe = new Float64Array(64);
      const eqIm = new Float64Array(64);
      const eqW = new Float64Array(64);
      for (let k = -26; k <= 26; k++) {
        if (k === 0) continue;
        const b = (k + 64) & 63;
        const h2 = hRe[b] * hRe[b] + hIm[b] * hIm[b] + 1e-18;
        const xr = (y.re[b] * hRe[b] + y.im[b] * hIm[b]) / h2;
        const xi = (y.im[b] * hRe[b] - y.re[b] * hIm[b]) / h2;
        eqRe[b] = xr * cc - xi * cs;
        eqIm[b] = xr * cs + xi * cc;
        eqW[b] = h2;
      }
      return { re: eqRe, im: eqIm, w: eqW };
    };

    // 4. Decode L-SIG (symbol starts at bestLtf + 128 + 16 GI with matching backoff)
    const lsigStart = bestLtf + 128 + 16 - backoff;
    const lsigEq = equalizeSym(lsigStart, 0);
    const soft = new Float32Array(48);
    for (let i = 0; i < 48; i++) {
      const b = (DATA_CARRIERS[PERM48[i]] + 64) & 63;
      soft[i] = lsigEq.re[b] * lsigEq.w[b];
    }
    const bitsFree = wifiViterbiDecode(soft, 24, false);
    const tailZero = bitsFree[18] === 0 && bitsFree[19] === 0 && bitsFree[20] === 0
      && bitsFree[21] === 0 && bitsFree[22] === 0 && bitsFree[23] === 0;
    const bits = tailZero ? bitsFree : wifiViterbiDecode(soft, 24, true);

    const rateCode = bits[0] | (bits[1] << 1) | (bits[2] << 2) | (bits[3] << 3);
    const reserved = bits[4];
    let length = 0;
    for (let i = 0; i < 12; i++) length |= bits[5 + i] << i;
    let par = 0;
    for (let i = 0; i < 18; i++) par ^= bits[i];
    const mbps = OFDM_RATES[rateCode];

    if (!mbps || reserved !== 0 || par !== 0 || !tailZero || length < 1) {
      n = bestLtf + 128;
      continue;
    }

    // 5. Identify Wi-Fi PHY standard from symbol +1 and symbol +2 (if within burst!)
    let standard = '802.11a/g';
    const sym1Start = lsigStart + 80;
    if (sym1Start + 64 <= numSamples) {
      const s1 = equalizeSym(sym1Start, 1);
      let iPow = 0, qPow = 0, rlsigDot = 0, rlsigNorm = 0;
      for (const k of DATA_CARRIERS) {
        const b = (k + 64) & 63;
        iPow += s1.re[b] * s1.re[b];
        qPow += s1.im[b] * s1.im[b];
        rlsigDot += s1.re[b] * lsigEq.re[b];
        rlsigNorm += lsigEq.re[b] * lsigEq.re[b];
      }
      const rlsigCorr = rlsigDot / Math.sqrt(Math.max(1e-18, iPow * rlsigNorm));
      if (qPow > iPow * 2.0) {
        standard = '802.11n HT';
      } else if (mbps === 6 && rlsigCorr > 0.65) {
        standard = (length % 3 === 0) ? '802.11be EHT' : '802.11ax HE';
      } else if (mbps === 6 && sym1Start + 144 <= numSamples) {
        const s2 = equalizeSym(sym1Start + 80, 2);
        let i2 = 0, q2 = 0;
        for (const k of DATA_CARRIERS) {
          const b = (k + 64) & 63;
          i2 += s2.re[b] * s2.re[b];
          q2 += s2.im[b] * s2.im[b];
        }
        if (q2 > i2 * 2.0) standard = '802.11ac VHT';
      }
    }

    // Measure level over L-LTF + L-SIG
    let lvl = 0;
    for (let k = bestLtf; k < bestLtf + 192; k++) {
      lvl += iq[2 * k] * iq[2 * k] + iq[2 * k + 1] * iq[2 * k + 1];
    }
    lvl /= 192;

    const airUs = 20 + Math.ceil((16 + 8 * length + 6) / (mbps * 4)) * 4;
    frames.push({
      proto: 'Wi-Fi',
      standard,
      channel: chanInfo.channel,
      freqMhz: chanInfo.freqMhz,
      mbps,
      length,
      airUs,
      snrDb,
      cfoHz,
      levelDb: 10 * Math.log10(lvl + 1e-15),
    });

    n = bestLtf + 220;
  }

  return frames;
}

// ============================================================================
// 3. Modulation Classifier (Mid-Frame OFDM CP, BLE GFSK, Zigbee, CW, Wideband)
// ============================================================================

/**
 * Fast per-burst modulation & activity classifier (< 150 us per burst).
 * Works on any band (2.4 / 5 / 6 GHz) even when an ICAP burst lands mid-frame.
 */
export function classifyBurst(iq, numSamples, spectrumDb, startHz, stepHz, rateHz) {
  const n = spectrumDb.length;
  if (n < 32 || numSamples < 256) {
    return { label: 'Quiet', cls: 'quiet', obwMhz: 0, paprDb: 0, ofdmCp: 0, peakDb: -120, peakMhz: 0 };
  }

  // Noise floor (20th percentile) & peak (ignoring DC +-2 bins)
  const sorted = Array.from(spectrumDb).sort((a, b) => a - b);
  const floorDb = sorted[Math.floor(n * 0.2)];
  const dc = n >> 1;
  let peakDb = -200;
  let peakK = 0;
  let activeBins = 0;
  for (let k = 4; k < n - 4; k++) {
    if (Math.abs(k - dc) <= 4) continue;
    if (spectrumDb[k] > peakDb) { peakDb = spectrumDb[k]; peakK = k; }
    if (spectrumDb[k] > floorDb + 9.0) activeBins++;
  }
  const snrPeak = peakDb - floorDb;
  const peakMhz = (startHz + peakK * stepHz) / 1e6;
  if (snrPeak < 8.5) {
    return { label: 'Noise Floor', cls: 'quiet', obwMhz: 0, paprDb: 0, ofdmCp: 0, peakDb, peakMhz };
  }

  // Occupied bandwidth around the dominant cluster (-12 dB from peak)
  const thrCluster = Math.max(floorDb + 6.0, peakDb - 14.0);
  let kLo = peakK;
  while (kLo > 1 && spectrumDb[kLo - 1] > thrCluster) kLo--;
  let kHi = peakK;
  while (kHi < n - 2 && spectrumDb[kHi + 1] > thrCluster) kHi++;
  const obwMhz = Math.max(stepHz / 1e6, ((kHi - kLo + 1) * stepHz) / 1e6);

  // Time-domain PAPR (Peak-to-Average Power Ratio)
  let sumP = 0, maxP = 0;
  const scanN = Math.min(numSamples, 1024);
  for (let i = 0; i < scanN; i++) {
    const p = iq[2 * i] * iq[2 * i] + iq[2 * i + 1] * iq[2 * i + 1];
    sumP += p;
    if (p > maxP) maxP = p;
  }
  const meanP = sumP / scanN;
  const paprDb = 10 * Math.log10((maxP + 1e-18) / (meanP + 1e-18));

  // OFDM cyclic-prefix autocorrelation at lag = 3.2 us (802.11a/g/n/ac symbol period)
  const lagOfdm = Math.round(3.2e-6 * rateHz);
  let ofdmCp = 0;
  if (lagOfdm >= 32 && lagOfdm + 64 < numSamples) {
    const win = Math.min(Math.round(0.8e-6 * rateHz), numSamples - lagOfdm);
    const lim = Math.min(numSamples - lagOfdm, 1024);
    let pr = 0, pi = 0, ea = 0, eb = 0;
    for (let i = 0; i < win; i++) {
      const ar = iq[2 * i], ai = iq[2 * i + 1];
      const br = iq[2 * (i + lagOfdm)], bi = iq[2 * (i + lagOfdm) + 1];
      pr += ar * br + ai * bi;
      pi += ai * br - ar * bi;
      ea += ar * ar + ai * ai;
      eb += br * br + bi * bi;
    }
    ofdmCp = Math.hypot(pr, pi) / Math.sqrt(Math.max(1e-24, ea * eb));
    for (let i = win; i < lim; i++) {
      const ar = iq[2 * i], ai = iq[2 * i + 1];
      const br = iq[2 * (i + lagOfdm)], bi = iq[2 * (i + lagOfdm) + 1];
      const or = iq[2 * (i - win)], oi = iq[2 * (i - win) + 1];
      const obr = iq[2 * (i - win + lagOfdm)], obi = iq[2 * (i - win + lagOfdm) + 1];
      pr += (ar * br + ai * bi) - (or * obr + oi * obi);
      pi += (ai * br - ar * bi) - (oi * obr - or * obi);
      ea += (ar * ar + ai * ai) - (or * or + oi * oi);
      eb += (br * br + bi * bi) - (obr * obr + obi * obi);
      const m = Math.hypot(pr, pi) / Math.sqrt(Math.max(1e-24, ea * eb));
      if (m > ofdmCp) ofdmCp = m;
    }
  }

  // Classify signal family
  const is2g = peakMhz >= 2395 && peakMhz <= 2495;
  let label = 'Wideband / FHSS';
  let cls = 'wide';
  if (obwMhz < 0.35 && snrPeak > 16) {
    label = 'CW / Narrowband Tone';
    cls = 'cw';
  } else if (ofdmCp > 0.42 || (obwMhz >= 14.0 && paprDb >= 6.2)) {
    label = 'Wi-Fi OFDM (802.11)';
    cls = 'wifi';
  } else if (is2g && obwMhz >= 0.4 && obwMhz <= 2.4 && paprDb < 7.5) {
    label = 'BLE / GFSK';
    cls = 'ble';
  } else if (is2g && obwMhz > 2.4 && obwMhz <= 4.2 && paprDb < 7.5) {
    label = '802.15.4 / Zigbee';
    cls = 'zigbee';
  } else if (obwMhz >= 14.0) {
    label = 'Wi-Fi / Wideband Burst';
    cls = 'wifi';
  }

  return { label, cls, obwMhz, paprDb, ofdmCp, peakDb, peakMhz, floorDb, activePct: (activeBins / n) * 100 };
}

// ============================================================================
// 4. Stateful Multi-Band Protocol & 40-Ch BLE Activity Engine
// ============================================================================

const WIFI_2G_CHANNELS = [
  { channel: 1, freqMhz: 2412 },
  { channel: 6, freqMhz: 2437 },
  { channel: 11, freqMhz: 2462 },
];

const WIFI_5G_CHANNELS = [
  36, 40, 44, 48, 52, 56, 60, 64,
  100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144,
  149, 153, 157, 161, 165,
].map((ch) => ({ channel: ch, freqMhz: 5000 + ch * 5 }));

const WIFI_6G_PSC = new Set([5, 21, 37, 53, 69, 85, 101, 117, 133, 149, 165, 181, 197, 213]);
const WIFI_6G_CHANNELS = [];
for (let ch = 1; ch <= 233; ch += 4) {
  WIFI_6G_CHANNELS.push({ channel: ch, freqMhz: 5950 + ch * 5, psc: WIFI_6G_PSC.has(ch) });
}

export class ProtocolMonitor {
  constructor() {
    // 40 BLE channels ordered by RF frequency (2402..2480 MHz, 2 MHz step)
    this.bleChannels = [];
    for (let f = 2402; f <= 2480; f += 2) {
      const ch = bleChannelOfMhz(f);
      this.bleChannels.push({
        ch,
        freqMhz: f,
        isAdv: ch >= 37,
        emaDb: -105,
        peakDb: -105,
        hits: 0,
        frames: 0,
        duty: 0,
        inBand: false,
      });
    }
    this.wifiGrid = new Map(); // freqMhz -> { channel, freqMhz, psc, emaDb, peakDb, hits, frames, duty, lastStd }
    this.events = [];          // recent decoded BLE & Wi-Fi frames (newest first, max 60)
    this.bleCount = 0;
    this.wifiCount = 0;
    this.frameCount = 0;
    this.lastClass = null;
  }

  reset() {
    for (const c of this.bleChannels) {
      c.emaDb = -105; c.peakDb = -105; c.hits = 0; c.frames = 0; c.duty = 0; c.inBand = false;
    }
    this.wifiGrid.clear();
    this.events = [];
    this.bleCount = 0;
    this.wifiCount = 0;
    this.frameCount = 0;
    this.lastClass = null;
  }

  /**
   * Process one unpacked IQ burst (`iq` = Float32Array interleaved I/Q normalized
   * to [-1, 1], length `numSamples * 2`) plus its instant FFT spectrum `instantDb`.
   */
  processBurst(iq, numSamples, instantDb, freqHz, rateHz, bwHz, opts = {}) {
    this.frameCount++;
    const n = instantDb.length;
    const startHz = freqHz - rateHz * 0.5;
    const endHz = freqHz + rateHz * 0.5;
    const stepHz = rateHz / n;
    const bandLo = freqHz - bwHz * 0.52;
    const bandHi = freqHz + bwHz * 0.52;

    // Noise floor estimate (20th percentile)
    const sorted = Array.from(instantDb).sort((a, b) => a - b);
    const floorDb = sorted[Math.floor(n * 0.2)];
    const hitThresh = floorDb + 8.0;

    // 1. Update band-appropriate channel activity grid
    const centerMhz = freqHz / 1e6;
    const band = centerMhz < 3000 ? '2g' : (centerMhz < 5925 ? '5g' : '6g');

    const activeBleAdv = [];
    if (band === '2g') {
      for (const c of this.bleChannels) {
        const chLo = (c.freqMhz - 0.9) * 1e6;
        const chHi = (c.freqMhz + 0.9) * 1e6;
        c.inBand = chLo >= Math.max(startHz, bandLo) && chHi <= Math.min(endHz, bandHi);
        if (!c.inBand) continue;
        const k0 = Math.max(0, Math.floor((chLo - startHz) / stepHz));
        const k1 = Math.min(n - 1, Math.ceil((chHi - startHz) / stepHz));
        let p = -120;
        for (let k = k0; k <= k1; k++) {
          if (instantDb[k] > p) p = instantDb[k];
        }
        c.frames++;
        c.emaDb = c.frames === 1 ? p : 0.25 * p + 0.75 * c.emaDb;
        if (p > c.peakDb) c.peakDb = p;
        const hit = p > hitThresh;
        if (hit) c.hits++;
        c.duty = 0.15 * (hit ? 1 : 0) + 0.85 * c.duty;
        if (c.isAdv && p > floorDb + 5.0) activeBleAdv.push(c);
      }
    }

    // Update visible 20 MHz Wi-Fi channels (2.4 / 5 / 6 GHz)
    const chList = band === '2g' ? WIFI_2G_CHANNELS : (band === '5g' ? WIFI_5G_CHANNELS : WIFI_6G_CHANNELS);
    const activeWifi = [];
    for (const ch of chList) {
      const chLo = (ch.freqMhz - 9.0) * 1e6;
      const chHi = (ch.freqMhz + 9.0) * 1e6;
      if (chLo < Math.max(startHz, bandLo) || chHi > Math.min(endHz, bandHi)) continue;
      const k0 = Math.max(0, Math.floor((chLo - startHz) / stepHz));
      const k1 = Math.min(n - 1, Math.ceil((chHi - startHz) / stepHz));
      let pPeak = -120;
      let activeBins = 0;
      for (let k = k0; k <= k1; k++) {
        if (instantDb[k] > pPeak) pPeak = instantDb[k];
        if (instantDb[k] > hitThresh) activeBins++;
      }
      let rec = this.wifiGrid.get(ch.freqMhz);
      if (!rec) {
        rec = { channel: ch.channel, freqMhz: ch.freqMhz, psc: !!ch.psc, emaDb: pPeak, peakDb: pPeak, hits: 0, frames: 0, duty: 0, lastStd: '' };
        this.wifiGrid.set(ch.freqMhz, rec);
      }
      rec.frames++;
      rec.emaDb = 0.25 * pPeak + 0.75 * rec.emaDb;
      if (pPeak > rec.peakDb) rec.peakDb = pPeak;
      const occ = activeBins / Math.max(1, k1 - k0 + 1);
      if (occ > 0.20) rec.hits++;
      rec.duty = 0.2 * occ + 0.8 * rec.duty;
      if (pPeak > floorDb + 6.0) activeWifi.push(ch);
    }

    // 2. Fast burst modulation classifier
    this.lastClass = classifyBurst(iq, numSamples, instantDb, startHz, stepHz, rateHz);

    // 3. Run active-channel BLE & Wi-Fi demodulators (rate-limited for smooth 60fps UI unless forced)
    const runDecoders = opts.forceDecode || (this.frameCount % 2 === 0);
    const newEvents = [];
    if (runDecoders && numSamples >= 512) {
      // BLE Advertising channels (37/38/39) when in 2.4 GHz band
      if (band === '2g' && rateHz >= 4e6) {
        // Also check if tuned directly to a BLE data channel or adv channel at 20-40 MHz
        for (const c of activeBleAdv) {
          const chIq = channelizeIQ(iq, numSamples, freqHz, rateHz, c.freqMhz * 1e6, 4e6);
          const pkts = demodBleChannel(chIq.iq, chIq.length, chIq.sampleRate, c.ch, { phy: '1m' });
          for (const pkt of pkts) {
            pkt.ts = new Date().toTimeString().slice(0, 8);
            this.bleCount++;
            newEvents.push(pkt);
          }
        }
      }

      // Wi-Fi 802.11a/g/n/ac/ax/be OFDM L-STF/L-LTF/L-SIG on up to 4 loudest 20 MHz channels
      if (rateHz >= 20e6 && activeWifi.length > 0) {
        const toTry = activeWifi.slice(0, 4);
        for (const ch of toTry) {
          const chIq = channelizeIQ(iq, numSamples, freqHz, rateHz, ch.freqMhz * 1e6, 20e6);
          const frames = decodeWifiOfdmChannel(chIq.iq, chIq.length, ch);
          for (const fr of frames) {
            fr.ts = new Date().toTimeString().slice(0, 8);
            this.wifiCount++;
            const rec = this.wifiGrid.get(ch.freqMhz);
            if (rec) rec.lastStd = fr.standard;
            newEvents.push(fr);
          }
        }
      }
    }

    if (newEvents.length > 0) {
      this.events.unshift(...newEvents);
      if (this.events.length > 60) this.events.length = 60;
    }

    return {
      band,
      floorDb,
      classification: this.lastClass,
      newEvents,
    };
  }
}
