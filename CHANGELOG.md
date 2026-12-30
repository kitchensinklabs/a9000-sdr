# Changelog

All notable changes to **a9000-sdr** are documented in this file.

## [0.3.0] — 2026-12-29

### Added
- **Real-Time 2×2 MIMO Phased-Array Beamformer & Cross-Spectrum Phase (`a9000_dsp.c` / `a9000_web`):**
  - Added WASM-SIMD128 `mimo_beamform_c32` and `mimo_xspec_accum` kernels (7.5 KiB compiled WASM) plus `computeBeamform()` and `computeCrossSpectrum()` in `gui/web/dsp.js`.
  - Added interactive **Beamform** view in `a9000_web` with `Δθ` (`-180°..+180°`) and `|w|` (`0.0..2.0`) steering sliders, one-click **`Auto-Peak`** (`+3.0 dB` coherent combining), **`Auto-Null`** (`>45 dB` jammer/interferer cancellation), **`Cal 0°`** boresight phase calibration, live green steering vector on the SVG compass, Steered-vs-WF0 spectrum & waterfall, and per-bin **Cross-Spectrum Phase `∠S₀₁(f)` + Coherence `γ²(f)`** display.
- **Native SigMF 1.2 Recording (`a9000_rx -m` & `a9000_web` `Rec`):**
  - Added `-m` SigMF 1.2 output mode to `a9000_rx` writing paired `.sigmf-data` and `.sigmf-meta` JSON files (`core:version 1.2.0`, `core:datatype`, `core:sample_rate`, `core:num_channels`, `core:frequency`, `core:datetime`, and `a9000:*` hardware metadata; automatically sample-interleaves `WF0`/`WF1` in `-M` 2×2 MIMO mode).
  - Added one-click **`Rec`** button in `a9000_web` to record up to 64 MiB of live SISO or 2-channel interleaved MIMO IQ directly in the browser and download paired `.sigmf-data` + `.sigmf-meta` files.
- **Lab-Grade Spectrum Analyzer UX & Single-Hop 2.4 GHz Panoramic Scan:**
  - Added WASM-SIMD128 `remove_dc_c32` (`>40 dB` DC spike notch) toggled via the **`DC`** toolbar button.
  - Added interactive hover & click **delta-marker cursor HUD** (`f`, `dBFS`, `Peak`, `M1 Δf / ΔP`, and integrated band power) plus a live **channel occupancy strip** across Wi-Fi/BLE/UNII channels.
  - Upgraded `kHops2G` in `a9000_scan` and `a9000_web` from two 40 MHz hops to a single native **80 MHz Full-ISM hop** (`2442 MHz`, `2402–2482 MHz`, ~2× faster 2.4 GHz sweeps).
- **Hybrid Hardware LO + Phase-Coherent Digital NCO Tuning (1 Hz Continuous Resolution):**
  - Added `a9000_nco_mix()`, `a9000_get_hw_frequency()`, and `a9000_get_nco_offset()` to `liba9000sdr`, unlocking continuous 1 Hz tuning across **`2380–2516 MHz`** (including BLE Advertising Ch 37/38/39 and sub-MHz channels) and **`5120–7175 MHz`** while preserving 2×2 MIMO phase coherence (`0.000°` relative phase error).
  - Updated `a9000_web` (`step="0.5"`, `LO ± NCO` status readout) and documented A-die fractional-N synthesizer (`RF[0x0941]`) recon findings in `docs/architecture.md`.
- **SoapySDR 0.8 Polish & GNU Radio / Python Examples (`examples/`):**
  - Added band-aware `listBandwidths()`/`getBandwidthRange()`, software DC offset removal (`hasDCOffsetMode`/`setDCOffsetMode`), monotonic burst timestamps (`hasHardwareTime`/`getHardwareTime` + `SOAPY_SDR_HAS_TIME`), and updated continuous frequency ranges in `SoapyA9000SDR.cpp`.
  - Added ready-to-run [`examples/soapy_mimo_beamform.py`](examples/soapy_mimo_beamform.py), [`examples/gnuradio_a9000_siso.grc`](examples/gnuradio_a9000_siso.grc), and [`examples/gnuradio_a9000_mimo_null.grc`](examples/gnuradio_a9000_mimo_null.grc).

### Fixed
- Fixed Firefox dark-mode stale grey rendering on `WF1` manual gain inputs (`color-scheme: dark`, `.is-agc` opacity styling, always-clickable gain controls) and added RF dirty-tracking in `a9000_web.c` to skip full PLL retunes when only gain or AGC changes.

## [0.2.1] — 2026-12-29

### Added
- **Native 80 MHz 2.4 GHz Full-ISM Mode (`bw_code=1`):** Unlocked native 80 MHz RF bandwidth across all 2.4 GHz channels `Ch 1..14` (`2412–2484 MHz` center, `2372–2524 MHz` passband edges; center `Ch 7 = 2442 MHz` captures `2402–2482 MHz` — Wi-Fi Channels 1–13 and all 40 BLE channels simultaneously with zero `±40 MHz` `sinc` notch or spectral mirroring in both SISO and 2×2 MIMO, `+41 dB` verified per-chain gain isolation).
- **Web GUI Band-Aware Bandwidth Controls & `2.4G-80` Preset:** Updated the 2.4 GHz preset chip to `2.4G-80` (`2442 MHz`, `BW 80 MHz`, `80 MSps`), disabled the `160 MHz` option (`160 MHz (5/6G)`) when tuned to 2.4 GHz to reflect the verified analog LPF passband limit, changed the frequency spinner to `step="5"` with `Enter`-to-snap, and aligned `-D` demo mode snapping with `a9000_freq_to_chan()`.
- **Expanded Offline Test Coverage & CI Integration (`ctest` 4/4 + SoapySDR check):**
  - Added full HTTP + RFC 6455 WebSocket integration test suite (`tests/test_web_server.mjs`) covering static serving, MIME types, executable-relative `web_root` discovery, path traversal rejection, SISO/MIMO binary frames fed into WASM coherence, asymmetric gain isolation, panoramic scan frames, and clean `SIGTERM` shutdown.
  - Added Python tool functional test suite (`tests/test_python_tools.py`) for `a9000_spectrum.py` and `a9000_plot_scan.py`.
  - Expanded `tests/test_decode.c` (2.4 GHz 80 MHz `Ch 1..14`, 160→80 clamp, `2400`/`5925 MHz` edge regressions, ICAP timing helpers, NULL/bounds API guards) and `tests/test_wasm_dsp.mjs` (`unpackIQ`, 2048-pt FFT, EMA/peak-hold, shifted-lag MIMO).
  - Wired all 4 test suites and `SoapySDRUtil --check=a9000` into `CMakeLists.txt` and `.github/workflows/ci.yml`.

### Fixed
- Fixed `uint32_t` channel-calculation underflow at `2400–2404 MHz` and `5925–5947 MHz` in `a9000_freq_to_chan()`.
- Resolved `a9000_web` static assets relative to `/proc/self/exe` so invoking `a9000_web` from any working directory finds `gui/web` automatically.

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
