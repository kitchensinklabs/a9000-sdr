// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// Interactive WebGL2 (whitehatgl) + WebAssembly SIMD128 frontend for a9000_web.

import { Workspace } from './whitehatgl.js';
import { Canvas2DWorkspace } from './fallback2d.js';
import { A9000Dsp } from './dsp.js';

const BIN_MAGIC      = 0x39414951;
const MSG_IQ_BURST   = 1;
const MSG_SCAN_FRAME = 2;

// Standard Wi-Fi / BLE / UNII clickable channel markers
const CHANNEL_MARKERS = [
  // 2.4 GHz
  { id: '2412', lo: 2402e6, hi: 2422e6, label: 'Ch 1', color: '#80ed99' },
  { id: '2437', lo: 2427e6, hi: 2447e6, label: 'Ch 6', color: '#80ed99' },
  { id: '2462', lo: 2452e6, hi: 2472e6, label: 'Ch 11', color: '#80ed99' },
  { id: '2480', lo: 2479e6, hi: 2481e6, label: 'BLE 39', color: '#f7b731' },
  // 5 GHz
  { id: '5210', lo: 5170e6, hi: 5250e6, label: 'UNII-1 80M', color: '#4cc9f0' },
  { id: '5290', lo: 5250e6, hi: 5330e6, label: 'UNII-2A', color: '#4cc9f0' },
  { id: '5570', lo: 5490e6, hi: 5650e6, label: 'UNII-2C 160M', color: '#4cc9f0' },
  { id: '5775', lo: 5735e6, hi: 5815e6, label: 'UNII-3 80M', color: '#4cc9f0' },
  // 6 GHz
  { id: '6025', lo: 5945e6, hi: 6105e6, label: '6G UNII-5a', color: '#d2a8ff' },
  { id: '6185', lo: 6105e6, hi: 6265e6, label: '6G UNII-5b', color: '#d2a8ff' },
  { id: '6345', lo: 6265e6, hi: 6425e6, label: '6G UNII-5c', color: '#d2a8ff' },
  { id: '6505', lo: 6425e6, hi: 6585e6, label: '6G UNII-6', color: '#d2a8ff' },
  { id: '6665', lo: 6585e6, hi: 6745e6, label: '6G UNII-7a', color: '#d2a8ff' },
  { id: '6825', lo: 6745e6, hi: 6905e6, label: '6G UNII-7b', color: '#d2a8ff' },
  { id: '6985', lo: 6905e6, hi: 7065e6, label: '6G UNII-8', color: '#d2a8ff' },
];

/** Minimal TapSource adapter bridging WASM DSP outputs into whitehatgl Workspace. */
class LiveTapSource {
  constructor() {
    this.listeners = new Set();
    this.seqs = new Map();
  }
  onAnyTap(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit(channel, type, data) {
    const seq = (this.seqs.get(channel) ?? 0);
    this.seqs.set(channel, seq + 1);
    const frame = { channel, node: 'a9000', type, seq, index: seq, data };
    for (const cb of this.listeners) cb(frame);
  }
}

const $ = (id) => document.getElementById(id);

const ui = {
  connDot: $('connDot'),
  hwBadge: $('hwBadge'),
  modeSel: $('modeSel'),
  freqInput: $('freqInput'),
  bwSel: $('bwSel'),
  rateSel: $('rateSel'),
  fmtSel: $('fmtSel'),
  fftSel: $('fftSel'),
  mimoBtn: $('mimoBtn'),
  holdBtn: $('holdBtn'),
  dcBtn: $('dcBtn'),
  resetHoldBtn: $('resetHoldBtn'),
  pauseBtn: $('pauseBtn'),
  recBtn: $('recBtn'),
  snapBtn: $('snapBtn'),
  plots: $('plots'),
  cursorHud: $('cursorHud'),
  occStrip: $('occStrip'),
  gainCh0: $('gainCh0'),
  gainCh1: $('gainCh1'),
  agc0: $('agc0'), lna0: $('lna0'), lpf0: $('lpf0'), dig0: $('dig0'),
  agc1: $('agc1'), lna1: $('lna1'), lpf1: $('lpf1'), dig1: $('dig1'),
  cmapSel: $('cmapSel'),
  dbMin: $('dbMin'), dbMinVal: $('dbMinVal'),
  dbMax: $('dbMax'), dbMaxVal: $('dbMaxVal'),
  mimoPanel: $('mimoPanel'),
  steerNeedle: $('steerNeedle'),
  phaseNeedle: $('phaseNeedle'),
  phaseDot: $('phaseDot'),
  mRho: $('mRho'),
  mPhase: $('mPhase'),
  mRms0: $('mRms0'),
  mRms1: $('mRms1'),
  mIso: $('mIso'),
  lagBars: $('lagBars'),
  beamToggleBtn: $('beamToggleBtn'),
  steerDeg: $('steerDeg'), steerDegVal: $('steerDegVal'),
  steerAmp: $('steerAmp'), steerAmpVal: $('steerAmpVal'),
  autoPeakBtn: $('autoPeakBtn'),
  autoNullBtn: $('autoNullBtn'),
  calPhaseBtn: $('calPhaseBtn'),
  resetCalBtn: $('resetCalBtn'),
  calNote: $('calNote'),
  isoCh1Loud: $('isoCh1Loud'),
  isoCh0Loud: $('isoCh0Loud'),
  isoBothAgc: $('isoBothAgc'),
  stRadio: $('stRadio'),
  stUsb: $('stUsb'),
  stDsp: $('stDsp'),
  stGl: $('stGl'),
};

const state = {
  layout: '',
  mimo: false,
  beamView: false,
  steerDeg: 0,
  steerAmp: 1.0,
  calPhaseDeg: 0,
  lastRawPhaseDeg: 0,
  lastRms0: 0,
  lastRms1: 0,
  scanBand: 'off',
  paused: false,
  showPeakHold: true,
  dcNotch: false,
  dbMin: -105,
  dbMax: -15,
  colormap: 'signal',
  fftSize: 1024,
  lastDspUs: 0,
  lagCols: [],
  lastStatus: null,
  lastSpec: null,    // { db: Float32Array, startHz, stepHz }
  cursorFrac: null,  // [0..1] X fraction while hovering spectrum
  marker1: null,     // { freqHz, db }
  occEma: new Map(), // channel marker id -> [0..1] occupancy EMA
  rec: null,         // active SigMF recording session
};

function wrap180(deg) {
  let d = deg;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

// Build 13 lag-bar columns (-6 .. +6)
for (let lag = -6; lag <= 6; lag++) {
  const col = document.createElement('div');
  col.className = lag === 0 ? 'lag-col zero' : 'lag-col';
  col.title = `lag = ${lag}`;
  const fill = document.createElement('div');
  fill.className = 'lag-fill';
  fill.style.height = '4%';
  col.appendChild(fill);
  ui.lagBars.appendChild(col);
  state.lagCols.push(fill);
}

const tapSource = new LiveTapSource();
const dsp = new A9000Dsp();
let workspace = new Workspace($('plots'), tapSource);
let using2DFallback = false;
if (!workspace.device) {
  workspace.dispose();
  workspace = new Canvas2DWorkspace($('plots'), tapSource);
  using2DFallback = true;
}
workspace.setMarkers(CHANNEL_MARKERS);
workspace.start();

let ws = null;
function sendCmd(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

// Clickable channel markers tune directly to that frequency!
workspace.onMarkerClick = (marker) => {
  const midMhz = Math.round(((marker.lo + marker.hi) * 0.5) / 1e6);
  const spanMhz = Math.round((marker.hi - marker.lo) / 1e6);
  const bw = spanMhz >= 120 ? 160 : spanMhz >= 60 ? 80 : spanMhz >= 30 ? 40 : 20;
  const rate = state.mimo ? Math.min(160, Math.max(40, bw)) : Math.max(40, bw);
  ui.modeSel.value = 'live';
  ui.freqInput.value = String(midMhz);
  ui.bwSel.value = String(bw);
  syncRateOptions(state.mimo, rate);
  dsp.resetHold();
  sendCmd({ cmd: 'tune', freq_mhz: midMhz, bw_mhz: bw, rate_msps: rate });
};

function syncBwOptions(freqMhz, preferBw) {
  const is2g = freqMhz >= 2400 && freqMhz <= 2500;
  for (const opt of ui.bwSel.options) {
    const v = Number(opt.value);
    if (v === 160) {
      opt.disabled = is2g;
      opt.textContent = is2g ? '160 MHz (5/6G)' : '160 MHz';
    }
  }
  const cur = preferBw ?? Number(ui.bwSel.value);
  ui.bwSel.value = String(is2g && cur > 80 ? 80 : cur);
}

function syncRateOptions(mimo, preferRate) {
  const allowed = mimo ? [20, 40, 80, 160] : [40, 80, 160, 320];
  const cur = preferRate ?? Number(ui.rateSel.value);
  ui.rateSel.innerHTML = '';
  for (const r of allowed) {
    const opt = document.createElement('option');
    opt.value = String(r);
    opt.textContent = mimo ? `${r} MSps/ch` : `${r} MSps`;
    ui.rateSel.appendChild(opt);
  }
  const best = allowed.includes(cur) ? cur : allowed.reduce((a, b) => (Math.abs(b - cur) < Math.abs(a - cur) ? b : a));
  ui.rateSel.value = String(best);
}

function applyLayout(kind) {
  if (state.layout === kind) return;
  state.layout = kind;
  const { views } = workspace.views();
  const cmds = views.map((v) => ({ op: 'removeView', id: v.id }));

  const yMin = state.dbMin;
  const yMax = state.dbMax;
  const cm = state.colormap;

  if (kind === 'siso') {
    cmds.push(
      { op: 'setLayout', columns: 2 },
      {
        op: 'addView', id: 'spec', type: 'line', channel: 'spec_main', colSpan: 2, rowSpan: 2,
        title: 'Wideband Spectrum (WF0)',
        params: {
          yAuto: false, yMin, yMax,
          color: '#4cc9f0', color2: '#f7b731', lineWidth: 1.5,
          label: 'Live', label2: 'Peak',
        },
      },
      {
        op: 'addView', id: 'fall', type: 'waterfall', channel: 'fall_ch0', colSpan: 2, rowSpan: 2,
        title: 'Waterfall (WF0)',
        params: { min: yMin, max: yMax, rows: 300, colormap: cm },
      },
      {
        op: 'addView', id: 'time', type: 'line', channel: 'iq_ch0', colSpan: 1, rowSpan: 1,
        title: 'Time-Domain I/Q',
        params: { yAuto: true, color: '#4cc9f0', color2: '#f72585', lineWidth: 1.3, label: 'I', label2: 'Q' },
      },
      {
        op: 'addView', id: 'const', type: 'scatter', channel: 'iq_ch0', colSpan: 1, rowSpan: 1,
        title: 'IQ Constellation',
        params: { autoScale: true, scale: 0.5, pointSize: 2.5, color: '#80ed99', alpha: 0.45 },
      },
    );
  } else if (kind === 'mimo') {
    cmds.push(
      { op: 'setLayout', columns: 2 },
      {
        op: 'addView', id: 'spec', type: 'line', channel: 'spec_mimo', colSpan: 2, rowSpan: 2,
        title: '2×2 MIMO Overlaid Spectrum (WF0 + WF1)',
        params: {
          yAuto: false, yMin, yMax,
          color: '#4cc9f0', color2: '#f72585', lineWidth: 1.6,
          label: 'WF0', label2: 'WF1',
        },
      },
      {
        op: 'addView', id: 'fall0', type: 'waterfall', channel: 'fall_ch0', colSpan: 1, rowSpan: 2,
        title: 'Waterfall WF0 (Ch0)',
        params: { min: yMin, max: yMax, rows: 256, colormap: cm },
      },
      {
        op: 'addView', id: 'fall1', type: 'waterfall', channel: 'fall_ch1', colSpan: 1, rowSpan: 2,
        title: 'Waterfall WF1 (Ch1)',
        params: { min: yMin, max: yMax, rows: 256, colormap: cm },
      },
      {
        op: 'addView', id: 'const0', type: 'scatter', channel: 'iq_ch0', colSpan: 1, rowSpan: 1,
        title: 'WF0 Constellation',
        params: { autoScale: true, scale: 0.5, pointSize: 2.5, color: '#4cc9f0', alpha: 0.45 },
      },
      {
        op: 'addView', id: 'const1', type: 'scatter', channel: 'iq_ch1', colSpan: 1, rowSpan: 1,
        title: 'WF1 Constellation',
        params: { autoScale: true, scale: 0.5, pointSize: 2.5, color: '#f72585', alpha: 0.45 },
      },
    );
  } else if (kind === 'mimo_beam') {
    cmds.push(
      { op: 'setLayout', columns: 2 },
      {
        op: 'addView', id: 'spec', type: 'line', channel: 'spec_beam', colSpan: 2, rowSpan: 2,
        title: '2×2 MIMO Steered Beam vs WF0 Ref',
        params: {
          yAuto: false, yMin, yMax,
          color: '#4cc9f0', color2: '#80ed99', lineWidth: 1.7,
          label: 'WF0 Ref', label2: 'Beam',
        },
      },
      {
        op: 'addView', id: 'fall0', type: 'waterfall', channel: 'fall_beam', colSpan: 1, rowSpan: 2,
        title: 'Steered Beam Waterfall',
        params: { min: yMin, max: yMax, rows: 256, colormap: cm },
      },
      {
        op: 'addView', id: 'xspec', type: 'line', channel: 'xspec_phase', colSpan: 1, rowSpan: 2,
        title: 'Cross-Spectrum Phase ∠S₀₁(f) [°] & Coherence γ²',
        params: {
          yAuto: false, yMin: -180, yMax: 180,
          color: '#f72585', color2: '#f7b731', lineWidth: 1.3,
          label: '∠S₀₁°', label2: 'γ²×180',
        },
      },
      {
        op: 'addView', id: 'const0', type: 'scatter', channel: 'iq_ch0', colSpan: 1, rowSpan: 1,
        title: 'WF0 Constellation',
        params: { autoScale: true, scale: 0.5, pointSize: 2.5, color: '#4cc9f0', alpha: 0.45 },
      },
      {
        op: 'addView', id: 'const1', type: 'scatter', channel: 'iq_beam', colSpan: 1, rowSpan: 1,
        title: 'Steered Beam Constellation',
        params: { autoScale: true, scale: 0.5, pointSize: 2.5, color: '#80ed99', alpha: 0.45 },
      },
    );
  } else {
    cmds.push(
      { op: 'setLayout', columns: 1 },
      {
        op: 'addView', id: 'spec', type: 'line', channel: 'scan_spec', colSpan: 1, rowSpan: 2,
        title: 'Panoramic Spectrum',
        params: {
          yAuto: false, yMin, yMax,
          color: '#4cc9f0', color2: '#f78166', lineWidth: 1.5,
          label: 'Avg', label2: 'Max Hold',
        },
      },
      {
        op: 'addView', id: 'fall', type: 'waterfall', channel: 'scan_fall', colSpan: 1, rowSpan: 3,
        title: 'Panoramic Waterfall (click any channel marker to tune live)',
        params: { min: yMin, max: yMax, rows: 200, colormap: cm },
      },
    );
  }
  workspace.apply(cmds);
}

function updateDisplayRange() {
  const { views } = workspace.views();
  const cmds = [];
  for (const v of views) {
    if (v.id === 'spec') {
      cmds.push({ op: 'updateView', id: v.id, params: { yAuto: false, yMin: state.dbMin, yMax: state.dbMax } });
    } else if (v.type === 'waterfall') {
      cmds.push({ op: 'updateView', id: v.id, params: { min: state.dbMin, max: state.dbMax, colormap: state.colormap } });
    }
  }
  if (cmds.length) workspace.apply(cmds);
}

function updateSteerVisuals() {
  ui.steerDeg.value = String(Math.round(state.steerDeg));
  ui.steerDegVal.textContent = `${state.steerDeg >= 0 ? '+' : ''}${Math.round(state.steerDeg)}°`;
  ui.steerAmp.value = state.steerAmp.toFixed(2);
  ui.steerAmpVal.textContent = state.steerAmp.toFixed(2);
  ui.calNote.textContent = `Boresight cal: ${state.calPhaseDeg >= 0 ? '+' : ''}${state.calPhaseDeg.toFixed(1)}°`;
  ui.beamToggleBtn.classList.toggle('active', state.beamView);
  ui.steerNeedle.classList.toggle('hidden', !state.beamView);
  if (state.beamView) {
    const rad = (wrap180(state.steerDeg - state.calPhaseDeg) * Math.PI) / 180;
    const x = 52 * Math.cos(rad);
    const y = -52 * Math.sin(rad);
    ui.steerNeedle.setAttribute('x2', x.toFixed(1));
    ui.steerNeedle.setAttribute('y2', y.toFixed(1));
  }
}

function updateMimoPanel(m) {
  state.lastRawPhaseDeg = m.phaseDeg;
  state.lastRms0 = m.rms0;
  state.lastRms1 = m.rms1;
  const calPhase = wrap180(m.phaseDeg - state.calPhaseDeg);

  ui.mRho.textContent = m.rho0.toFixed(4);
  ui.mPhase.textContent = `${calPhase >= 0 ? '+' : ''}${calPhase.toFixed(1)}°`;
  const r0db = m.rms0 > 1e-7 ? 20 * Math.log10(m.rms0) : -140;
  const r1db = m.rms1 > 1e-7 ? 20 * Math.log10(m.rms1) : -140;
  ui.mRms0.textContent = `${r0db.toFixed(1)} dBFS`;
  ui.mRms1.textContent = `${r1db.toFixed(1)} dBFS`;
  ui.mIso.textContent = `${m.isoDb >= 0 ? '+' : ''}${m.isoDb.toFixed(1)} dB`;

  // Update SVG phase compass (radius proportional to |rho|, angle = calibrated phaseDeg, +Y up -> SVG -Y)
  const rad = (calPhase * Math.PI) / 180;
  const len = Math.max(4, Math.min(52, m.rho0 * 52));
  const x = len * Math.cos(rad);
  const y = -len * Math.sin(rad);
  ui.phaseNeedle.setAttribute('x2', x.toFixed(1));
  ui.phaseNeedle.setAttribute('y2', y.toFixed(1));
  ui.phaseDot.setAttribute('cx', x.toFixed(1));
  ui.phaseDot.setAttribute('cy', y.toFixed(1));

  // Update lag bars (-6..+6)
  const offset = m.maxLag - 6;
  for (let i = 0; i < 13; i++) {
    const mag = m.lagMag[offset + i] ?? 0;
    state.lagCols[i].style.height = `${Math.max(3, Math.min(100, mag * 100)).toFixed(0)}%`;
  }
}

function updateCursorHud() {
  const sp = state.lastSpec;
  if (!sp || state.cursorFrac === null) {
    ui.cursorHud.classList.add('hidden');
    return;
  }
  const n = sp.db.length;
  const k = Math.max(0, Math.min(n - 1, Math.round(state.cursorFrac * (n - 1))));
  const fHz = sp.startHz + k * sp.stepHz;
  const pDb = sp.db[k];

  // Global peak in view
  let pkK = 0;
  let pkDb = -999;
  for (let i = 0; i < n; i++) {
    if (sp.db[i] > pkDb) { pkDb = sp.db[i]; pkK = i; }
  }
  const pkHz = sp.startHz + pkK * sp.stepHz;

  let text = `${(fHz / 1e6).toFixed(2)} MHz · ${pDb.toFixed(1)} dBFS  |  Peak ${(pkHz / 1e6).toFixed(2)} MHz (${pkDb.toFixed(1)} dBFS)`;
  if (state.marker1) {
    const dfMhz = (fHz - state.marker1.freqHz) / 1e6;
    const dpDb = pDb - state.marker1.db;
    const k1 = Math.max(0, Math.min(n - 1, Math.round((state.marker1.freqHz - sp.startHz) / sp.stepHz)));
    const a = Math.min(k, k1);
    const b = Math.max(k, k1);
    let pLin = 0;
    for (let i = a; i <= b; i++) pLin += Math.pow(10, sp.db[i] / 10);
    const bandDb = 10 * Math.log10(pLin + 1e-15);
    text += `  |  M1 Δf=${dfMhz >= 0 ? '+' : ''}${dfMhz.toFixed(2)} MHz ΔP=${dpDb >= 0 ? '+' : ''}${dpDb.toFixed(1)} dB Band=${bandDb.toFixed(1)} dBFS`;
  }
  ui.cursorHud.textContent = text;
  ui.cursorHud.classList.remove('hidden');
}

function updateOccupancyStrip(db, startHz, stepHz) {
  const endHz = startHz + db.length * stepHz;
  const visible = CHANNEL_MARKERS.filter((m) => m.hi > startHz && m.lo < endHz);
  if (visible.length === 0) {
    ui.occStrip.classList.add('hidden');
    return;
  }
  // Estimate noise floor from 20th percentile of spectrum
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floorDb = sorted[Math.floor(sorted.length * 0.2)];
  const threshDb = floorDb + 8.0;

  let html = '<span style="color:var(--text)">Ch Occ:</span>';
  for (const m of visible) {
    const k0 = Math.max(0, Math.floor((m.lo - startHz) / stepHz));
    const k1 = Math.min(db.length - 1, Math.ceil((m.hi - startHz) / stepHz));
    if (k1 <= k0) continue;
    let active = 0;
    for (let k = k0; k <= k1; k++) {
      if (db[k] > threshDb) active++;
    }
    const inst = active / (k1 - k0 + 1);
    const prev = state.occEma.get(m.id) ?? inst;
    const ema = 0.2 * inst + 0.8 * prev;
    state.occEma.set(m.id, ema);
    const pct = Math.round(ema * 100);
    html += `<span class="occ-item"><span>${m.label}</span><span class="occ-bar"><span class="occ-fill" style="width:${pct}%"></span></span><span>${pct}%</span></span>`;
  }
  ui.occStrip.innerHTML = html;
  ui.occStrip.classList.remove('hidden');
}

function recordBurstIfActive(raw0, raw1, numSamples, isCs8, freqHz, rateHz, bwHz) {
  const rec = state.rec;
  if (!rec) return;
  const numCh = raw1 ? 2 : 1;
  const bps = isCs8 ? 2 : 4;
  // Lock format on first captured burst
  if (rec.chunks.length === 0) {
    rec.numCh = numCh;
    rec.isCs8 = isCs8;
    rec.freqHz = freqHz;
    rec.rateHz = rateHz;
    rec.bwHz = bwHz;
    rec.startIso = new Date().toISOString();
  }
  if (rec.numCh !== numCh || rec.isCs8 !== isCs8) return;

  let chunk;
  if (numCh === 1) {
    chunk = new Uint8Array(raw0);
  } else {
    // Interleave Ch0 & Ch1 sample-by-sample per SigMF core:num_channels = 2 spec
    chunk = new Uint8Array(numSamples * bps * 2);
    for (let i = 0; i < numSamples; i++) {
      const sOff = i * bps;
      const dOff = i * bps * 2;
      for (let b = 0; b < bps; b++) {
        chunk[dOff + b] = raw0[sOff + b];
        chunk[dOff + bps + b] = raw1[sOff + b];
      }
    }
  }
  rec.chunks.push(chunk);
  rec.bytes += chunk.byteLength;
  rec.bursts++;
  rec.samples += numSamples;
  ui.recBtn.textContent = `■ ${(rec.bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (rec.bytes >= 64 * 1024 * 1024) stopRecordingAndDownload();
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function stopRecordingAndDownload() {
  const rec = state.rec;
  state.rec = null;
  ui.recBtn.classList.remove('rec-active');
  ui.recBtn.textContent = 'Rec';
  if (!rec || rec.chunks.length === 0) return;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fMhz = Math.round(rec.freqHz / 1e6);
  const base = `a9000_${fMhz}MHz_${rec.numCh === 2 ? 'mimo2x2' : 'siso'}_${stamp}`;
  const meta = {
    global: {
      'core:datatype': rec.isCs8 ? 'ci8' : 'ci16_le',
      'core:sample_rate': rec.rateHz,
      'core:num_channels': rec.numCh,
      'core:version': '1.2.0',
      'core:hw': 'Netgear Nighthawk A9000 (MediaTek MT7925U Connac 3)',
      'core:recorder': 'a9000_web',
      'core:description': `a9000-sdr ${rec.numCh === 2 ? '2x2 phase-coherent MIMO' : 'SISO'} Mode-1 ICAP burst capture (${rec.bursts} bursts, ${rec.samples} samples/ch)`,
      'a9000:rf_bandwidth_hz': rec.bwHz,
      'a9000:burst_count': rec.bursts,
      'a9000:agc': state.lastStatus?.agc ?? [true, true],
      'a9000:gain': state.lastStatus?.gain ?? [[3, 4, 6], [3, 4, 6]],
    },
    captures: [
      {
        'core:sample_start': 0,
        'core:frequency': rec.freqHz,
        'core:datetime': rec.startIso,
      },
    ],
    annotations: [],
  };

  triggerDownload(new Blob(rec.chunks, { type: 'application/octet-stream' }), `${base}.sigmf-data`);
  triggerDownload(new Blob([JSON.stringify(meta, null, 2) + '\n'], { type: 'application/json' }), `${base}.sigmf-meta`);
}

function handleBinaryFrame(buf) {
  if (buf.byteLength < 32) return;
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== BIN_MAGIC) return;
  const msgType = dv.getUint8(4);

  if (msgType === MSG_IQ_BURST) {
    const fmt = dv.getUint8(5);
    const numCh = dv.getUint8(6);
    const numSamples = dv.getUint32(8, true);
    const freqHz = Number(dv.getBigUint64(16, true));
    const rateHz = dv.getUint32(24, true);
    const isCs8 = fmt === 2;
    const bps = isCs8 ? 2 : 4;
    const chBytes = numSamples * bps;
    if (buf.byteLength < 32 + chBytes * numCh) return;

    const raw0 = new Uint8Array(buf, 32, chBytes);
    const wantFft = Math.min(state.fftSize, numSamples);
    if (dsp.fftSize !== wantFft) dsp.setFftSize(wantFft);

    const freqAxis = {
      kind: 'frequency',
      start: freqHz - rateHz * 0.5,
      step: rateHz / wantFft,
      unit: 'Hz',
    };
    const timeAxis = {
      kind: 'time',
      start: 0,
      step: 1.0 / rateHz,
      unit: 's',
    };

    const bwHz = dv.getUint32(28, true);
    if (numCh === 1) {
      applyLayout('siso');
      recordBurstIfActive(raw0, null, numSamples, isCs8, freqHz, rateHz, bwHz);
      const sp0 = dsp.computeSpectrum(raw0, numSamples, isCs8, 0, 0.35, state.dcNotch);
      const iq0 = dsp.unpackIQ(raw0, numSamples, isCs8, 512);
      state.lastDspUs = sp0.elapsedUs;
      state.lastSpec = { db: sp0.avgDb, startHz: freqAxis.start, stepHz: freqAxis.step };
      updateCursorHud();
      updateOccupancyStrip(sp0.instantDb, freqAxis.start, freqAxis.step);

      if (state.showPeakHold) {
        const dual = new Float32Array(wantFft * 2);
        for (let k = 0; k < wantFft; k++) {
          dual[2 * k] = sp0.avgDb[k];
          dual[2 * k + 1] = sp0.peakDb[k];
        }
        tapSource.emit('spec_main', { dtype: 'c32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, dual);
      } else {
        tapSource.emit('spec_main', { dtype: 'f32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, sp0.avgDb);
      }
      tapSource.emit('fall_ch0', { dtype: 'f32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, sp0.instantDb);
      tapSource.emit('iq_ch0', { dtype: 'c32', vlen: iq0.length >> 1, rate: rateHz, centerFreq: freqHz, unit: '', axis: timeAxis }, iq0);
    } else {
      const raw1 = new Uint8Array(buf, 32 + chBytes, chBytes);
      recordBurstIfActive(raw0, raw1, numSamples, isCs8, freqHz, rateHz, bwHz);
      const sp0 = dsp.computeSpectrum(raw0, numSamples, isCs8, 0, 0.35, state.dcNotch);
      const m = dsp.computeMimo(raw0, raw1, numSamples, isCs8, 6);

      if (state.beamView) {
        applyLayout('mimo_beam');
        const bf = dsp.computeBeamform(null, null, numSamples, isCs8, state.steerDeg, state.steerAmp, 0.35, state.dcNotch);
        const xs = dsp.computeCrossSpectrum(null, null, numSamples, isCs8, state.calPhaseDeg, 0.25);
        state.lastDspUs = sp0.elapsedUs + bf.elapsedUs + xs.elapsedUs;
        state.lastSpec = { db: bf.avgDb, startHz: freqAxis.start, stepHz: freqAxis.step };
        updateCursorHud();
        updateOccupancyStrip(bf.instantDb, freqAxis.start, freqAxis.step);

        const dual = new Float32Array(wantFft * 2);
        const xdual = new Float32Array(wantFft * 2);
        for (let k = 0; k < wantFft; k++) {
          dual[2 * k] = sp0.avgDb[k];
          dual[2 * k + 1] = bf.avgDb[k];
          xdual[2 * k] = xs.coherence[k] > 0.08 ? xs.phaseDeg[k] : 0.0;
          xdual[2 * k + 1] = xs.coherence[k] * 180.0;
        }
        tapSource.emit('spec_beam', { dtype: 'c32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, dual);
        tapSource.emit('fall_beam', { dtype: 'f32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, bf.instantDb);
        tapSource.emit('xspec_phase', { dtype: 'c32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: '°', axis: freqAxis }, xdual);
        tapSource.emit('iq_ch0', { dtype: 'c32', vlen: m.iq0.length >> 1, rate: rateHz, centerFreq: freqHz, unit: '', axis: timeAxis }, m.iq0);
        tapSource.emit('iq_beam', { dtype: 'c32', vlen: bf.iqBeam.length >> 1, rate: rateHz, centerFreq: freqHz, unit: '', axis: timeAxis }, bf.iqBeam);
      } else {
        applyLayout('mimo');
        const sp1 = dsp.computeSpectrum(raw1, numSamples, isCs8, 1, 0.35, state.dcNotch);
        state.lastDspUs = sp0.elapsedUs + sp1.elapsedUs;
        state.lastSpec = { db: sp0.avgDb, startHz: freqAxis.start, stepHz: freqAxis.step };
        updateCursorHud();
        updateOccupancyStrip(sp0.instantDb, freqAxis.start, freqAxis.step);

        const dual = new Float32Array(wantFft * 2);
        for (let k = 0; k < wantFft; k++) {
          dual[2 * k] = sp0.avgDb[k];
          dual[2 * k + 1] = sp1.avgDb[k];
        }
        tapSource.emit('spec_mimo', { dtype: 'c32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, dual);
        tapSource.emit('fall_ch0', { dtype: 'f32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, sp0.instantDb);
        tapSource.emit('fall_ch1', { dtype: 'f32', vlen: wantFft, rate: 40, centerFreq: freqHz, unit: 'dBFS', axis: freqAxis }, sp1.instantDb);
        tapSource.emit('iq_ch0', { dtype: 'c32', vlen: m.iq0.length >> 1, rate: rateHz, centerFreq: freqHz, unit: '', axis: timeAxis }, m.iq0);
        tapSource.emit('iq_ch1', { dtype: 'c32', vlen: m.iq1.length >> 1, rate: rateHz, centerFreq: freqHz, unit: '', axis: timeAxis }, m.iq1);
      }
      updateMimoPanel(m);
    }
  } else if (msgType === MSG_SCAN_FRAME) {
    applyLayout('scan');
    const nbins = dv.getUint32(8, true);
    const startHz = Number(dv.getBigUint64(16, true));
    const stepHz = Number(dv.getBigUint64(24, true));
    if (buf.byteLength < 32 + nbins * 8) return;

    const c32 = new Float32Array(buf.slice(32, 32 + nbins * 8));
    const avg = new Float32Array(nbins);
    for (let i = 0; i < nbins; i++) avg[i] = c32[2 * i];
    const axis = { kind: 'frequency', start: startHz, step: stepHz, unit: 'Hz' };
    state.lastSpec = { db: avg, startHz, stepHz };
    updateCursorHud();
    ui.occStrip.classList.add('hidden');
    tapSource.emit('scan_spec', { dtype: 'c32', vlen: nbins, rate: 2, unit: 'dBFS', axis }, c32);
    tapSource.emit('scan_fall', { dtype: 'f32', vlen: nbins, rate: 2, unit: 'dBFS', axis }, avg);
  }
}

function handleStatus(st) {
  state.lastStatus = st;
  state.mimo = !!st.mimo;
  state.scanBand = st.scan_band || 'off';
  state.paused = !!st.paused;

  ui.connDot.className = `brand-dot ${st.demo ? 'demo' : 'live'}`;
  ui.hwBadge.textContent = st.demo ? 'DEMO SIM' : 'LIVE MT7925U';
  ui.hwBadge.className = `badge ${st.demo ? 'demo' : 'live'}`;

  ui.modeSel.value = st.mode === 'scan' ? st.scan_band : 'live';
  if (document.activeElement !== ui.freqInput) {
    const rounded = Math.round(st.freq_mhz * 1000) / 1000;
    ui.freqInput.value = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/0+$/, '');
  }
  syncBwOptions(st.freq_mhz, Math.round(st.bw_mhz));
  syncRateOptions(state.mimo, Math.round(st.rate_msps));
  ui.fmtSel.value = st.fmt || 'cs16';

  ui.mimoBtn.classList.toggle('active', state.mimo);
  ui.gainCh1.classList.toggle('hidden', !state.mimo);
  ui.mimoPanel.classList.toggle('hidden', !state.mimo || st.mode === 'scan');
  ui.pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
  ui.pauseBtn.classList.toggle('active', state.paused);

  if (Array.isArray(st.agc)) {
    ui.agc0.checked = !!st.agc[0];
    ui.agc1.checked = !!st.agc[1];
    ui.gainCh0.classList.toggle('is-agc', !!st.agc[0]);
    ui.gainCh1.classList.toggle('is-agc', !!st.agc[1]);
  }
  if (Array.isArray(st.gain)) {
    if (document.activeElement !== ui.lna0) ui.lna0.value = String(st.gain[0][0]);
    if (document.activeElement !== ui.lpf0) ui.lpf0.value = String(st.gain[0][1]);
    if (document.activeElement !== ui.dig0) ui.dig0.value = String(st.gain[0][2]);
    if (document.activeElement !== ui.lna1) ui.lna1.value = String(st.gain[1][0]);
    if (document.activeElement !== ui.lpf1) ui.lpf1.value = String(st.gain[1][1]);
    if (document.activeElement !== ui.dig1) ui.dig1.value = String(st.gain[1][2]);
  }

  const ncoTag = (st.nco_khz && Math.abs(st.nco_khz) >= 0.5)
    ? ` (LO ${st.hw_freq_mhz.toFixed(0)} ${st.nco_khz >= 0 ? '+' : ''}${(st.nco_khz / 1000).toFixed(2)}M)`
    : '';
  const modeStr = st.mode === 'scan'
    ? `Panoramic ${st.scan_band.toUpperCase()}`
    : `${st.freq_mhz.toFixed(2)} MHz${ncoTag} · BW ${st.bw_mhz.toFixed(0)} MHz · ${st.rate_msps.toFixed(0)} MSps${state.mimo ? '/ch 2×2 MIMO' : ''} · ${st.fmt.toUpperCase()}`;
  ui.stRadio.textContent = modeStr;
  if (st.stats) {
    ui.stUsb.textContent = `${st.stats.bursts_s.toFixed(0)} bursts/s · ${st.stats.mb_s.toFixed(2)} MB/s · drop ${st.stats.drops}`;
  }
}

// Refresh DSP & WebGL2 telemetry at 2 Hz
setInterval(() => {
  ui.stDsp.textContent = `WASM-SIMD ${state.lastDspUs.toFixed(0)} µs`;
  const wsSt = workspace.status();
  const kb = ((wsSt.gl.bufferBytes + wsSt.gl.textureBytes) / 1024).toFixed(0);
  if (using2DFallback) {
    ui.stGl.textContent = `Canvas2D fallback · ${wsSt.views.length} views`;
  } else {
    ui.stGl.textContent = wsSt.contextLost
      ? 'WebGL2 unavailable'
      : `WebGL2 · ${wsSt.gl.drawCalls} draws · ${kb} KiB GPU`;
  }
}, 500);

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    ui.connDot.className = 'brand-dot live';
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'status') handleStatus(msg);
      } catch { /* ignore */ }
    } else if (ev.data instanceof ArrayBuffer) {
      handleBinaryFrame(ev.data);
    }
  };
  ws.onclose = () => {
    ui.connDot.className = 'brand-dot err';
    ui.hwBadge.textContent = 'RECONNECTING';
    ui.hwBadge.className = 'badge';
    setTimeout(connectWs, 1000);
  };
}

// ---- Wire Controls ----
ui.modeSel.addEventListener('change', () => {
  const v = ui.modeSel.value;
  dsp.resetHold();
  sendCmd({ cmd: 'scan', band: v === 'live' ? 'off' : v });
});

$('presets').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-f]');
  if (!btn) return;
  const f = Number(btn.dataset.f);
  const b = Number(btn.dataset.b);
  const s = state.mimo ? Math.min(160, Number(btn.dataset.s)) : Number(btn.dataset.s);
  ui.modeSel.value = 'live';
  ui.freqInput.value = String(f);
  ui.bwSel.value = String(b);
  syncRateOptions(state.mimo, s);
  dsp.resetHold();
  sendCmd({ cmd: 'tune', freq_mhz: f, bw_mhz: b, rate_msps: s });
});

function sendTune() {
  const f = Number(ui.freqInput.value);
  syncBwOptions(f);
  dsp.resetHold();
  sendCmd({
    cmd: 'tune',
    freq_mhz: f,
    bw_mhz: Number(ui.bwSel.value),
    rate_msps: Number(ui.rateSel.value),
  });
}
ui.freqInput.addEventListener('change', sendTune);
ui.freqInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    sendTune();
    ui.freqInput.blur();
  }
});
ui.bwSel.addEventListener('change', sendTune);
ui.rateSel.addEventListener('change', sendTune);

ui.fmtSel.addEventListener('change', () => {
  dsp.resetHold();
  sendCmd({ cmd: 'format', fmt: ui.fmtSel.value });
});

ui.fftSel.addEventListener('change', () => {
  state.fftSize = Number(ui.fftSel.value);
  dsp.setFftSize(state.fftSize);
});

ui.mimoBtn.addEventListener('click', () => {
  dsp.resetHold();
  sendCmd({ cmd: 'mode', mimo: !state.mimo });
});

ui.holdBtn.addEventListener('click', () => {
  state.showPeakHold = !state.showPeakHold;
  ui.holdBtn.classList.toggle('active', state.showPeakHold);
});
ui.dcBtn.addEventListener('click', () => {
  state.dcNotch = !state.dcNotch;
  ui.dcBtn.classList.toggle('active', state.dcNotch);
  dsp.resetHold();
});
ui.resetHoldBtn.addEventListener('click', () => {
  dsp.resetHold();
  state.marker1 = null;
  updateCursorHud();
});
ui.pauseBtn.addEventListener('click', () => sendCmd({ cmd: 'pause', paused: !state.paused }));

ui.recBtn.addEventListener('click', () => {
  if (state.rec) {
    stopRecordingAndDownload();
  } else {
    state.rec = { chunks: [], bytes: 0, bursts: 0, samples: 0, numCh: 1, isCs8: false, freqHz: 0, rateHz: 0, bwHz: 0, startIso: '' };
    ui.recBtn.classList.add('rec-active');
    ui.recBtn.textContent = '■ 0.0 MB';
  }
});

ui.beamToggleBtn.addEventListener('click', () => {
  state.beamView = !state.beamView;
  dsp.resetHold();
  updateSteerVisuals();
});
ui.steerDeg.addEventListener('input', () => {
  state.steerDeg = Number(ui.steerDeg.value);
  updateSteerVisuals();
});
ui.steerAmp.addEventListener('input', () => {
  state.steerAmp = Number(ui.steerAmp.value);
  updateSteerVisuals();
});
ui.autoPeakBtn.addEventListener('click', () => {
  state.beamView = true;
  state.steerDeg = wrap180(state.lastRawPhaseDeg);
  state.steerAmp = 1.0;
  dsp.resetHold();
  updateSteerVisuals();
});
ui.autoNullBtn.addEventListener('click', () => {
  state.beamView = true;
  state.steerDeg = wrap180(state.lastRawPhaseDeg + 180.0);
  const ratio = state.lastRms1 > 1e-6 ? state.lastRms0 / state.lastRms1 : 1.0;
  state.steerAmp = Math.max(0.1, Math.min(2.0, Math.round(ratio * 50) / 50));
  dsp.resetHold();
  updateSteerVisuals();
});
ui.calPhaseBtn.addEventListener('click', () => {
  state.calPhaseDeg = state.lastRawPhaseDeg;
  updateSteerVisuals();
});
ui.resetCalBtn.addEventListener('click', () => {
  state.calPhaseDeg = 0;
  updateSteerVisuals();
});

// Interactive spectrum cursor & click-to-measure M1 delta marker
ui.plots.addEventListener('mousemove', (e) => {
  const rect = ui.plots.getBoundingClientRect();
  const relY = (e.clientY - rect.top) / rect.height;
  if (relY > 0.45) {
    state.cursorFrac = null;
    ui.cursorHud.classList.add('hidden');
    return;
  }
  state.cursorFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  updateCursorHud();
});
ui.plots.addEventListener('mouseleave', () => {
  state.cursorFrac = null;
  ui.cursorHud.classList.add('hidden');
});
ui.plots.addEventListener('click', (e) => {
  const rect = ui.plots.getBoundingClientRect();
  const relY = (e.clientY - rect.top) / rect.height;
  if (relY > 0.45 || !state.lastSpec) return;
  if (state.marker1) {
    state.marker1 = null;
  } else {
    const sp = state.lastSpec;
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const k = Math.max(0, Math.min(sp.db.length - 1, Math.round(frac * (sp.db.length - 1))));
    state.marker1 = { freqHz: sp.startHz + k * sp.stepHz, db: sp.db[k] };
  }
  updateCursorHud();
});
updateSteerVisuals();

ui.snapBtn.addEventListener('click', () => {
  const url = workspace.capture();
  const a = document.createElement('a');
  a.href = url;
  a.download = `a9000_sdr_${Date.now()}.png`;
  a.click();
});

function bindGainChannel(ch, groupEl, agcEl, lnaEl, lpfEl, digEl) {
  agcEl.addEventListener('change', () => {
    const auto = agcEl.checked;
    groupEl.classList.toggle('is-agc', auto);
    sendCmd({ cmd: 'gain', ch, auto });
  });
  const sendManual = () => {
    agcEl.checked = false;
    groupEl.classList.remove('is-agc');
    sendCmd({
      cmd: 'gain',
      ch,
      auto: false,
      lna: Number(lnaEl.value),
      lpf: Number(lpfEl.value),
      dig: Number(digEl.value),
    });
  };
  for (const el of [lnaEl, lpfEl, digEl]) {
    el.addEventListener('change', sendManual);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        sendManual();
        el.blur();
      }
    });
  }
}
bindGainChannel(0, ui.gainCh0, ui.agc0, ui.lna0, ui.lpf0, ui.dig0);
bindGainChannel(1, ui.gainCh1, ui.agc1, ui.lna1, ui.lpf1, ui.dig1);

ui.isoCh1Loud.addEventListener('click', () => {
  sendCmd({ cmd: 'gain', ch: 0, auto: false, lna: 0, lpf: 0, dig: 0 });
  sendCmd({ cmd: 'gain', ch: 1, auto: false, lna: 5, lpf: 8, dig: 12 });
});
ui.isoCh0Loud.addEventListener('click', () => {
  sendCmd({ cmd: 'gain', ch: 0, auto: false, lna: 5, lpf: 8, dig: 12 });
  sendCmd({ cmd: 'gain', ch: 1, auto: false, lna: 0, lpf: 0, dig: 0 });
});
ui.isoBothAgc.addEventListener('click', () => {
  sendCmd({ cmd: 'gain', ch: 0, auto: true });
  sendCmd({ cmd: 'gain', ch: 1, auto: true });
});

ui.cmapSel.addEventListener('change', () => {
  state.colormap = ui.cmapSel.value;
  updateDisplayRange();
});
ui.dbMin.addEventListener('input', () => {
  const v = Number(ui.dbMin.value);
  if (v < state.dbMax - 10) {
    state.dbMin = v;
    ui.dbMinVal.textContent = String(v);
    updateDisplayRange();
  }
});
ui.dbMax.addEventListener('input', () => {
  const v = Number(ui.dbMax.value);
  if (v > state.dbMin + 10) {
    state.dbMax = v;
    ui.dbMaxVal.textContent = String(v);
    updateDisplayRange();
  }
});

applyLayout('siso');
connectWs();
