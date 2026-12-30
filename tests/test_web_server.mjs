#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kitchen Sink Labs
//
// End-to-end offline integration tests for tools/a9000_web (-D demo mode):
//   - HTTP static asset serving, MIME types, 404, and path-traversal rejection (400)
//   - RFC 6455 WebSocket handshake & JSON status telemetry
//   - Binary MSG_IQ_BURST (0x01) framing for SISO + 2x2 MIMO fed through WASM-SIMD128 DSP
//   - Live JSON control commands: tune (including 2.4 GHz 80 MHz), MIMO toggle, per-chain gain,
//     and panoramic scan (MSG_SCAN_FRAME 0x02)
//   - Clean SIGTERM shutdown (exit code 0)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { A9000Dsp } from '../gui/web/dsp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const webBin = path.resolve(process.argv[2] || path.join(repoRoot, 'build', 'a9000_web'));

const BIN_MAGIC = 0x39414951;
const MSG_IQ_BURST = 1;
const MSG_SCAN_FRAME = 2;

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => {
      const buf = Buffer.concat(chunks);
      const idx = buf.indexOf('\r\n\r\n');
      const head = buf.subarray(0, idx).toString('utf8');
      const status = Number(head.split(' ')[1]);
      resolve({ status, head, body: buf.subarray(idx + 4) });
    });
    sock.on('error', reject);
  });
}

async function waitForListening(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await rawHttpGet(port, '/');
      if (res.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for a9000_web to listen');
}

// Launch from /tmp without -r to verify executable-relative web_root auto-discovery
const port = await pickFreePort();
const proc = spawn(webBin, ['-D', '-H', '127.0.0.1', '-p', String(port)], {
  cwd: '/tmp',
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForListening(port);

  // 1. HTTP static assets, MIME types, 404, and path-traversal rejection
  const rIndex = await rawHttpGet(port, '/');
  assert.equal(rIndex.status, 200);
  assert.match(rIndex.head, /Content-Type:\s*text\/html/i);
  assert.match(rIndex.body.toString('utf8'), /a9000-sdr/);

  const rJs = await rawHttpGet(port, '/whitehatgl.js');
  assert.equal(rJs.status, 200);
  assert.match(rJs.head, /Content-Type:\s*application\/javascript/i);
  assert.ok(rJs.body.length > 50000);

  const rTrav = await rawHttpGet(port, '/../CMakeLists.txt');
  assert.equal(rTrav.status, 400, `Path traversal must return 400, got ${rTrav.status}`);

  const r404 = await rawHttpGet(port, '/does-not-exist.xyz');
  assert.equal(r404.status, 404);

  // 2. WebSocket live binary + JSON control tests
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.binaryType = 'arraybuffer';

  const statusQueue = [];
  const binQueue = [];
  const waiters = [];
  const notify = () => { while (waiters.length) waiters.shift()(); };

  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      statusQueue.push(JSON.parse(ev.data));
    } else if (ev.data instanceof ArrayBuffer) {
      binQueue.push(ev.data);
    }
    notify();
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  async function nextMatch(queue, pred, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let i = 0; i < queue.length; i++) {
        if (pred(queue[i])) return queue.splice(i, 1)[0];
      }
      await new Promise((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
    throw new Error('Timed out waiting for WebSocket frame');
  }

  // Initial status & SISO IQ burst
  const st0 = await nextMatch(statusQueue, (m) => m.type === 'status' && m.demo === true);
  assert.equal(st0.mode, 'live');
  assert.equal(st0.mimo, false);

  const bSiso = await nextMatch(binQueue, (b) => {
    const dv = new DataView(b);
    return dv.getUint32(0, true) === BIN_MAGIC && dv.getUint8(4) === MSG_IQ_BURST && dv.getUint8(6) === 1;
  });
  const dvS = new DataView(bSiso);
  assert.equal(dvS.getUint32(8, true), 4096);
  const dsp = new A9000Dsp();
  const sp = dsp.computeSpectrum(new Uint8Array(bSiso, 32, 4096 * 4), 4096, false, 0, 1.0);
  assert.equal(sp.instantDb.length, 1024);

  // Tune 2.4 GHz 80 MHz Full-ISM and verify bw_mhz == 80 (not clamped to 40!)
  statusQueue.length = 0;
  ws.send(JSON.stringify({ cmd: 'tune', freq_mhz: 2442, bw_mhz: 80, rate_msps: 80 }));
  const st2g80 = await nextMatch(statusQueue, (m) => Math.round(m.freq_mhz) === 2442 && Math.round(m.bw_mhz) === 80);
  assert.equal(Math.round(st2g80.bw_mhz), 80);

  // Tune 2402.0 MHz (BLE Ch 37, below Wi-Fi Ch 1) @ 80 MHz and verify Hybrid LO (2412) + NCO (-10 MHz)
  statusQueue.length = 0;
  ws.send(JSON.stringify({ cmd: 'tune', freq_mhz: 2402, bw_mhz: 80, rate_msps: 80 }));
  const st2gLo = await nextMatch(statusQueue, (m) => Math.abs(m.freq_mhz - 2402) < 0.01 && Math.round(m.bw_mhz) === 80);
  assert.equal(Math.round(st2gLo.freq_mhz), 2402);
  assert.equal(Math.round(st2gLo.hw_freq_mhz), 2412);
  assert.ok(Math.abs(st2gLo.nco_khz - (-10000)) < 1.0, `Expected -10000 kHz NCO, got ${st2gLo.nco_khz}`);

  // Tune fractional sub-MHz 2437.5 MHz and verify exact NCO (+500 kHz on LO 2437 MHz)
  statusQueue.length = 0;
  ws.send(JSON.stringify({ cmd: 'tune', freq_mhz: 2437.5, bw_mhz: 80, rate_msps: 80 }));
  const stSub = await nextMatch(statusQueue, (m) => Math.abs(m.freq_mhz - 2437.5) < 0.01);
  assert.equal(Math.round(stSub.hw_freq_mhz), 2437);
  assert.ok(Math.abs(stSub.nco_khz - 500) < 1.0, `Expected +500 kHz NCO, got ${stSub.nco_khz}`);

  // Switch to 2x2 MIMO and test live coherence + per-chain gain isolation via WASM-SIMD128
  binQueue.length = 0;
  ws.send(JSON.stringify({ cmd: 'mode', mimo: true }));
  const bMimo = await nextMatch(binQueue, (b) => {
    const dv = new DataView(b);
    return dv.getUint32(0, true) === BIN_MAGIC && dv.getUint8(4) === MSG_IQ_BURST && dv.getUint8(6) === 2;
  });
  const dvM = new DataView(bMimo);
  assert.equal(dvM.getUint32(8, true), 2048);
  const mCoh = dsp.computeMimo(
    new Uint8Array(bMimo, 32, 2048 * 4),
    new Uint8Array(bMimo, 32 + 2048 * 4, 2048 * 4),
    2048, false, 6,
  );
  assert.ok(mCoh.rho0 > 0.7, `Expected coherent demo MIMO |rho| > 0.7, got ${mCoh.rho0}`);

  // Asymmetric gain isolation test over WS
  ws.send(JSON.stringify({ cmd: 'gain', ch: 0, auto: false, lna: 0, lpf: 0, dig: 0 }));
  ws.send(JSON.stringify({ cmd: 'gain', ch: 1, auto: false, lna: 5, lpf: 8, dig: 12 }));
  await nextMatch(statusQueue, (m) => m.agc[0] === false && m.agc[1] === false && m.gain[1][0] === 5);
  binQueue.length = 0;
  const bIso = await nextMatch(binQueue, (b) => {
    const dv = new DataView(b);
    if (dv.getUint32(0, true) !== BIN_MAGIC || dv.getUint8(4) !== MSG_IQ_BURST || dv.getUint8(6) !== 2) return false;
    const m = dsp.computeMimo(
      new Uint8Array(b, 32, 2048 * 4),
      new Uint8Array(b, 32 + 2048 * 4, 2048 * 4),
      2048, false, 6,
    );
    return m.isoDb > 15.0;
  });
  assert.ok(bIso.byteLength === 32 + 2048 * 4 * 2);

  // Switch to panoramic scan (2.4 GHz) and verify MSG_SCAN_FRAME (0x02)
  binQueue.length = 0;
  ws.send(JSON.stringify({ cmd: 'scan', band: '2g' }));
  const bScan = await nextMatch(binQueue, (b) => {
    const dv = new DataView(b);
    return dv.getUint32(0, true) === BIN_MAGIC && dv.getUint8(4) === MSG_SCAN_FRAME;
  });
  const dvSc = new DataView(bScan);
  assert.equal(dvSc.getUint32(8, true), 1024);
  assert.equal(Number(dvSc.getBigUint64(16, true)), 2402000000);

  ws.close();
} finally {
  proc.kill('SIGTERM');
}

const exitCode = await new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
assert.equal(exitCode, 0, `a9000_web should exit cleanly with 0 on SIGTERM, got ${exitCode}`);

console.log('All a9000_web HTTP + WebSocket integration tests passed.');
