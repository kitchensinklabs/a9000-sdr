# Changelog

All notable changes to **a9000-sdr** are documented in this file.

## [0.2.0] — 2026-12-29

### Added
- **Real-time WebGL2 / WebAssembly SIMD128 GUI (`a9000_web`):**
  - Zero-dependency POSIX C11 HTTP + RFC 6455 WebSocket server (`tools/a9000_web.c`) linked directly to `liba9000sdr`.
  - Vendored [`whitehatgl`](https://github.com/jstockdale/whitehatrf) WebGL2 multi-view workspace (`R32F` GPU ring waterfall with 16-tap max-reduction, instanced anti-aliased spectrum & time-domain traces, additive IQ constellations, clickable Wi-Fi/BLE/UNII markers, PNG snapshot export).
  - Automatic Canvas 2D fallback (`gui/web/fallback2d.js`) for headless or software-only browsers without WebGL2.
  - 5 KiB WebAssembly SIMD128 DSP kernel (`gui/wasm/a9000_dsp.c`) for radix-4/radix-2 Hann-windowed FFTs, `CS16`/`CS8` unpacking, and 2×2 MIMO multi-lag cross-correlation (`~100–200 µs/frame`).
  - Live 2×2 MIMO Coherence Inspector (polar phase compass `|ρ(0)|` & `Δφ`, `[-6..+6]` lag profile, independent WF0/WF1 gain controls, one-click isolation tests) and `-D` synthetic demo mode.
- Offline Node.js unit test suite for the WASM-SIMD128 DSP kernel (`tests/test_wasm_dsp.mjs`), integrated into `ctest` and GitHub Actions CI.
- Repository visual assets: hero banner (`docs/hero.png`), light/dark theme-aware SVG architecture & MIMO timing diagrams (`docs/architecture-*.svg`, `docs/mimo-timing-*.svg`), live SISO & 2×2 MIMO GUI screenshots, `CONTRIBUTING.md`, and `CHANGELOG.md`.

## [0.1.0] — 2026-12-29

### Added
- **Core C11 Library (`liba9000sdr`):** 100% volatile RAM/MMIO operation for Netgear Nighthawk A9000 (`0846:9072`), A8500 (`0846:9050`), and MediaTek MT7925U (`0e8d:7925`, `0e8d:6639`).
- **Tri-Band RF & Wideband Streaming:** 2.4 / 5 / 6 GHz tuning (`20 / 40 / 80 / 160 MHz` calibrated BW), `40 / 80 / 160 / 320 MSps` SISO capture via AndesCore N45 PMA-accelerated RV32IMC Stock-FW hook (`firmware/stream_hook.S`) over direct PSE → USB 3.0 UDMA (`EP 0x84`).
- **Phase-Coherent 2×2 MIMO (`WF0 + WF1`):** Simultaneous dual-chain Mode-1 capture (`20 / 40 / 80 / 160 MSps/ch`, zero sample skew `|ρ| = 0.9884 @ lag = 0`, `>54 dB` independent per-chain gain isolation).
- **Tools & Ecosystem:** `a9000_rx` CLI (SISO + `-M` MIMO), `a9000_scan` tri-band panoramic scanner & ANSI waterfall, `a9000_spectrum.py`, `a9000_plot_scan.py`, 2-channel SoapySDR 0.8 plugin (`driver=a9000`), `pkg-config` (`a9000sdr.pc`), udev rules, offline C unit tests (`test_decode`), and GitHub Actions CI.
