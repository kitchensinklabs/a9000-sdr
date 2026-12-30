<p align="center">
  <img src="docs/hero.png" alt="a9000-sdr — Tri-Band 2x2 MIMO USB 3.0 SDR" width="100%" />
</p>

<h1 align="center">a9000-sdr</h1>

<p align="center">
  <strong>Open-source wideband tri-band 2×2 MIMO SDR driver, real-time WebGL2 / WASM-SIMD128 GUI, panoramic spectrum scanner, CLI receiver, and SoapySDR plugin for the Netgear Nighthawk A9000 (MediaTek MT7925U Connac 3).</strong>
</p>

<p align="center">
  <a href="https://github.com/kitchensinklabs/a9000-sdr/actions/workflows/ci.yml"><img src="https://github.com/kitchensinklabs/a9000-sdr/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/kitchensinklabs/a9000-sdr/releases"><img src="https://img.shields.io/github/v/release/kitchensinklabs/a9000-sdr?color=4cc9f0" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-80ed99" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/bands-2.4%20%7C%205%20%7C%206%20GHz-f72585" alt="Tri-Band 2.4 / 5 / 6 GHz" />
  <img src="https://img.shields.io/badge/MIMO-2%C3%972%20Phase--Coherent-f7b731" alt="2x2 Phase-Coherent MIMO" />
</p>

> **100% Volatile Operation:** Every operation runs strictly in RAM and volatile MMIO registers. Nothing is ever written to flash or eFuse. Unplugging the adapter restores stock Netgear Wi-Fi operation immediately.

---

## Real-Time WebGL2 / WebAssembly SIMD128 GUI (`a9000_web`)

Powered by [`whitehatgl`](https://github.com/jstockdale/whitehatrf) (single-context WebGL2 with `R32F` GPU ring waterfalls, 16-tap max-reduction, instanced anti-aliased traces, and automatic Canvas 2D fallback) paired with a 7.5 KiB WebAssembly SIMD128 radix-4 FFT, DC-notch, 2×2 MIMO phased-array beamformer, and cross-spectrum phase/coherence kernel — served directly from a zero-dependency C11 HTTP/WebSocket server linked to `liba9000sdr`.

Highlights of the browser workbench:
- **Real-Time 2×2 MIMO Phased-Array Beamformer, Polar DoA & Click-to-Null:** Switch between dual-chain inspection and **Beamform** view with live `Δθ` (`-180°..+180°`) and `|w|` sliders, one-click **`Auto-Peak`**, **`Auto-Null`**, **`Cal 0°`**, per-bin **Cross-Spectrum Phase `∠S₀₁(f)` + Coherence `γ²(f)`**, **Polar DoA Radar `P(θ)` (MVDR/Capon + Bartlett)** with selectable `d/λ`, a **Live Coherent Emitter Table** with 1-click `Pk`/`Null` buttons, and **`Click-to-Null`** (`Shift+Click` any emitter on the spectrum to carve an optimal closed-form sub-band spatial null `w = -R₀₁ / R₁₁`).
- **Protocol-Aware 2.4 / 5 / 6 GHz Activity Monitor & Live Decoders (`Proto`):** Real-time **40-channel BLE Activity Heatmap** (`2402–2480 MHz`, Adv Ch 37/38/39 highlighted; clickable to tune) and 5/6 GHz UNII/PSC channel grids, live **IEEE 802.11a/g/n/ac/ax/be OFDM L-STF/L-LTF/L-SIG Viterbi decoder** (standard, rate, length, SNR, CFO across multiple 20 MHz channels simultaneously), **BLE 1M GFSK Advertising decoder** (DDC + quadrature discriminator + `0x8E89BED6` sync + LFSR de-whitening + PDU/AD/CRC-24 parser), and live burst modulation classifier (`Wi-Fi OFDM`, `BLE / GFSK`, `802.15.4 / Zigbee`, `CW`, `Wideband / FHSS`).
- **Spectral Mask-Triggered SigMF 1.2 Capture (`Trig`) & Lab Spectrum UX:** Arm a threshold (`dBFS`) and optional frequency mask (`MHz`) with pre/post-trigger burst ring buffers to auto-save annotated SigMF 1.2 clips (`core:label: "spectral-trigger"`), alongside SIMD128 **`DC`** notch, hover/click **delta-marker HUD**, live **channel occupancy strip**, and manual **`Rec`** SigMF capture.

### 2×2 MIMO Beamformer, Polar DoA Sweep `P(θ)` & Coherent Emitter Table
![a9000-sdr Live 2x2 MIMO Beamformer, Polar DoA, and Emitter Table](docs/gui_beamform_live.png)
*Live 80 MHz 2.4 GHz 2×2 MIMO beamformer (`2442 MHz`, 80 MSps/ch, `1,366 bursts/s`, `22.38 MB/s`, `drop 0`) showing Steered Beam vs WF0 reference, Cross-Spectrum Phase `∠S₀₁(f)` + Coherence `γ²(f)`, Polar DoA Radar (`MVDR` + `Bartlett`), and live Coherent Emitter Table with 1-click `Pk`/`Null` steering.*

### Protocol-Aware Activity Monitor (40-Channel BLE Heatmap + Live 802.11 OFDM / BLE Decoder)
![a9000-sdr Live Protocol Monitor with 40-Ch BLE Heatmap and Wi-Fi Decoder](docs/gui_protocol_live.png)
*Live 80 MHz 2.4 GHz full-ISM reception (`2442 MHz`, 80 MSps, `1,316 bursts/s`, `drop 0`) with the `Proto` drawer open: live `Wi-Fi OFDM (802.11)` classifier, all 40 BLE channels (`2402–2480 MHz`, Adv Ch 37/38/39 in amber), and real-time decoded 802.11a/g/n/ac/ax OFDM frames.*

<details>
<summary><strong>Additional Live GUI Views (Dual-Chain MIMO Inspector &amp; 5 GHz SISO)</strong></summary>

#### Phase-Coherent 2×2 MIMO Inspector (`WF0 + WF1`)
![a9000-sdr Live 2x2 MIMO WebGL2/WASM GUI](docs/gui_mimo_live.png)
*Dual-chain spectrum, dual scrolling waterfalls, dual IQ constellations, and live zero-lag phase coherence compass (`|ρ(0)|`, `Δφ`, `[-6..+6]` lag profile).*

#### Wideband 5 GHz SISO Live View (`5210 MHz`, 80 MHz UNII-1)
![a9000-sdr Live 5 GHz SISO WebGL2/WASM GUI](docs/gui_siso_live.png)
*Live 80 MHz 5 GHz UNII-1 capture with live cyan average + amber Peak Hold, scrolling waterfall, time-domain I/Q waveform, and additive IQ constellation.*

</details>

---

## Hardware Capabilities (Bench-Verified on Live Silicon)

| Parameter | Verified Capability |
|---|---|
| **Frequency Coverage** | **2.4 GHz** (`2380–2516 MHz` continuous, HW LO `2412–2484 MHz` + digital NCO — covers BLE Ch 37/38/39 & sub-MHz tuning) · **5 & 6 GHz** (`5120–7175 MHz` continuous, HW LO `5180–5885` / `5955–7115 MHz` + phase-coherent digital NCO) |
| **RF Channel Bandwidth** | **20 / 40 / 80 MHz** on 2.4 GHz (full ISM + BLE in one shot!) · **20 / 40 / 80 / 160 MHz** on 5 & 6 GHz (`±0.9 dB` flatness @ 160 MHz in 6 GHz) |
| **ADC/DFE ICAP Sample Rate** | **40 / 80 / 160 / 320 MSps** (SISO) · **20 / 40 / 80 / 160 MSps per chain** (2×2 MIMO, 320 Mwords/s aggregate) |
| **RX Channels & MIMO** | **1×1 SISO** (4,096 samples/burst) & **Phase-Coherent 2×2 MIMO** (`WF0 + WF1`, 2,048 samples/ch/burst, **`\|ρ\| = 0.9884 @ lag = 0`**, **`>54 dB`** per-chain gain isolation) |
| **Burst Streaming** | Direct **PSE → USB 3.0 UDMA (`EP 0x84`)** via AndesCore N45 PMA-accelerated Stock-FW hook (~1,270–1,365 bursts/s `raw14`, ~2,115 bursts/s `cs8`, zero drops) |
| **Sample Formats** | `CS16` (14-bit scaled to `int16_t`), `CF32` (normalized float), `CS8` (on-chip packed 8-bit), `RAW14` |
| **Manual RX Gain** | Independent per-chain (`WF0` & `WF1`) **LNA** (`0..5`), **LPF** (`0..8`), and **Digital** (`0..12`) stages (~30 dB monotonic range) + Auto AGC restore |
| **Supported USB IDs** | `0846:9072` (Netgear A9000), `0846:9050` (Netgear A8500), `0e8d:7925` & `0e8d:6639` (MediaTek MT7925U) |

<details>
<summary><strong>Tri-Band RF Bench Measurements (Live Silicon)</strong></summary>

Measured live on a stock Netgear Nighthawk A9000 (`0846:9072`):

| Band | Tune | RF BW | ICAP Rate | Mode | I/Q Ratio | Passband / Rejection / Coherence | Top-2-bit Errors |
|---|---|---|---|---|---|---|---|
| **2.4 GHz** | 2437 MHz (Ch 6) | 20 MHz | 40 MSps | SISO | 0.988 | 21.4 dB stopband rejection | 0 |
| **2.4 GHz** | 2437 MHz (Ch 6) | 20 MHz | 20 MSps/ch | **2×2 MIMO** | 0.99 | **`\|ρ\| = 0.9884` @ `lag = 0`**, `>54 dB` chain isolation | 0 |
| **2.4 GHz** | 2447 MHz (Ch 6/40+) | 40 MHz | 80 MSps | SISO | 0.998 | 16.7 dB stopband rejection | 0 |
| **2.4 GHz** | 2442 MHz (Ch 7, Full ISM) | **80 MHz** | 160 MSps | SISO / **2×2 MIMO** | **1.004** | **36 dB** stopband rejection · **`+41.1 dB`** MIMO isolation | 0 |
| **5 GHz** | 5210 MHz (Ch 36/42) | 80 MHz | 160 MSps | SISO | 0.969 | 19.8 dB stopband rejection | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 160 MSps | SISO | 1.006 | Full 160 MHz flat passband | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 320 MSps | SISO | 1.005 | **34.1 dB** symmetric stopband rejection | 0 |
| **6 GHz** | 6145 MHz (Ch 33/39) | 80 MHz | 160 MSps | SISO | 0.970 | 27.5 dB stopband rejection | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 160 MSps | SISO | 1.002 | **±0.9 dB** flatness across 160 MHz | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 320 MSps | SISO | 1.000 | **29.5 dB** symmetric stopband rejection | 0 |

*Note on 2.4 GHz 80 MHz Full-ISM:* Native `bw_code=1` works across **all `Ch 1..14` (`2412–2484 MHz` center; `2372–2524 MHz` passband edges)**, with `Ch 7 = 2442 MHz` covering `2402–2482 MHz` in one shot. 80 MHz is the true 2.4 GHz analog LPF hardware ceiling (verified by forcing `0x83081000=0x83100000` at 320 MSps). Because Stock FW AGC can saturate when many Wi-Fi/BLE transmitters are simultaneously in-band across all 80 MHz, manual gain (e.g. `LNA=2, LPF=3, DIG=4`) is recommended for zero clipping.

</details>

---

## System Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture-light.svg" />
  <img alt="a9000-sdr End-to-End Silicon-to-Browser Architecture" src="docs/architecture-dark.svg" width="100%" />
</picture>

Instead of discarding MediaTek's tri-band VCO, DCOC, and I/Q calibration stack, `liba9000sdr` runs the official MT7925 WM firmware and loads a compact **1.2 KiB RV32IMC resident hook** (`firmware/stream_hook.S`) into unused WM ILM (`0x0090b000`). The hook temporarily maps ICAP SYSRAM (`0x00418000`) and PSE SRAM (`0xb0000000`) as write-back cacheable (`Mem_WB_WA`) via **AndesCore N45 hardware PMA** (6.87× faster read, **197.4 MB/s**) and enqueues bursts directly to **PSE HIF Q2 → USB 3.0 UDMA (`EP 0x84`)**.

For full register tables, PMA details, and why Mode-1 (16 KiB) is hardware-optimal on MT7925U, see **[docs/architecture.md](docs/architecture.md)**.

---

## Prerequisites & Building

### 1. Stock MediaTek MT7925 Firmware (Not Included)
This repository contains **zero proprietary firmware blobs**. Provide the standard MediaTek MT7925 firmware files from your Linux distribution (`linux-firmware`):

- `WIFI_MT7925_PATCH_MCU_1_1_hdr.bin`
- `WIFI_RAM_CODE_MT7925_1_1.bin`

On Debian/Ubuntu systems where `/lib/firmware/mediatek/mt7925/*.bin.zst` is compressed, decompress a local copy once:

```bash
mkdir -p ~/.local/share/a9000-fw
zstd -d /lib/firmware/mediatek/mt7925/WIFI_MT7925_PATCH_MCU_1_1_hdr.bin.zst -o ~/.local/share/a9000-fw/WIFI_MT7925_PATCH_MCU_1_1_hdr.bin
zstd -d /lib/firmware/mediatek/mt7925/WIFI_RAM_CODE_MT7925_1_1.bin.zst -o ~/.local/share/a9000-fw/WIFI_RAM_CODE_MT7925_1_1.bin
export A9000_FW_DIR=~/.local/share/a9000-fw
```

### 2. USB Permissions (Linux udev)
```bash
sudo cp udev/99-a9000-sdr.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger
```

### 3. Build, Test & Install
```bash
sudo apt install build-essential cmake pkg-config libusb-1.0-0-dev libsoapysdr-dev soapysdr-tools

cmake -B build -S . -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
ctest --test-dir build --output-on-failure
```
*(Pre-assembled `src/a9000_hook_bin.h` and prebuilt `gui/web/` WebGL2/WASM assets are checked in, so zero RISC-V or Node/npm tools are required to build or run. `ctest` executes five offline suites — C decoder/channel/API tests, WASM-SIMD128 DSP & MIMO DoA/Click-to-Null tests, BLE GFSK & 802.11 OFDM protocol decoder tests, HTTP/WebSocket server integration tests against `a9000_web -D`, and Python tool tests. See [CONTRIBUTING.md](CONTRIBUTING.md) if modifying the firmware hook or WASM kernel.)*

Install system-wide (`liba9000sdr`, `pkg-config`, CLI tools, web assets, udev rules, and SoapySDR module) or build a local `.deb` package (pre-built `amd64` and `arm64` `.deb` packages are also attached to every tagged GitHub Release):
```bash
sudo cmake --install build
pkg-config --cflags --libs a9000sdr

# Or build & install a Debian/Ubuntu .deb package:
cmake -B build-deb -S . -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr
cmake --build build-deb -j && (cd build-deb && cpack -G DEB)
sudo apt install ./build-deb/a9000-sdr_*.deb
```

---

## Quick Start

### 1. Real-Time WebGL2 / WASM-SIMD128 GUI (`a9000_web`)
```bash
# Live hardware mode (open http://127.0.0.1:8090 in your browser)
# Tip: click the "2.4G-80" preset to view the entire 2.4 GHz Wi-Fi + BLE band at once!
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_web -H 127.0.0.1 -p 8090

# Bind to LAN/Tailscale or launch directly in 2x2 MIMO mode
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_web -H 0.0.0.0 -p 8090 -M

# Offline demo mode (synthetic tri-band + 2x2 MIMO RF without hardware attached)
./build/a9000_web -D -p 8090
```

### 2. Panoramic Tri-Band Spectrum Scanner (`a9000_scan`)

![Netgear Nighthawk A9000 Tri-Band Panoramic Spectrum (2.4 / 5 / 6 GHz)](docs/triband_spectrum.png)
*Live 3-sweep panoramic scan (~4.3 s/sweep across all 2.0 GHz of 2.4, 5, and 6 GHz spectrum) generated with `a9000_scan` + `a9000_plot_scan.py`.*

```bash
# Sweep 2.4 + 5 + 6 GHz with live ANSI 256-color waterfall, CSV export, and PNG plot
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_scan -B all -n 40 -l 3 -C -o triband_scan.csv
python3 tools/a9000_plot_scan.py triband_scan.csv -o triband_spectrum.png

# Continuous single-band live terminal waterfall (-l 0, Ctrl-C to stop)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_scan -B 6g -l 0 -C
```

### 3. Phase-Coherent 2×2 MIMO & Wideband CLI Receiver (`a9000_rx`)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/mimo-timing-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/mimo-timing-light.svg" />
  <img alt="Phase-Coherent 2x2 MIMO Mode-1 Interleaving Pipeline" src="docs/mimo-timing-dark.svg" width="100%" />
</picture>

```bash
# Full-ISM 2.4 GHz 80 MHz SigMF 1.2 recording (-m writes .sigmf-data + .sigmf-meta)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -m -f 2442 -b 80 -s 160 -g 2,3,4 -F cs16 -n 200 -S -o ism_24g_80m

# Phase-coherent 2x2 MIMO SigMF 1.2 recording (-M -m writes sample-interleaved 2-ch SigMF)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -M -m -f 2442 -b 80 -s 80 -g 2,3,4 -G 2,3,4 -F cf32 -n 200 -S -o mimo_24g

# Spectral mask-triggered SigMF 1.2 capture ("RF oscilloscope trigger", SISO or -M MIMO)
# Captures 8 pre-trigger + 24 post-trigger bursts whenever BLE Ch 39 (2478-2482 MHz) exceeds -42 dBFS
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 2442 -b 80 -s 80 -g 2,4,6 -T -42 -W 2478:2482 -P 8 -A 24 -X 3 -n 0 -o ble39_trig

# Offline BLE GFSK + 802.11 OFDM L-SIG protocol analysis on any recorded SigMF 1.2 capture
node examples/a9000_protocol_decode.mjs ble39_trig_trig001.sigmf-meta

# Sub-MHz / BLE Ch 37 hybrid LO + digital NCO tuning (1 Hz continuous resolution)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 2402.0 -b 80 -s 80 -g 2,3,4 -F cs16 -n 100 -S -o ble_ch37.cs16

# SISO 6 GHz 160 MHz wideband capture (819,200 CF32 samples) + offline FFT plot
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 6185 -b 160 -s 160 -F cf32 -n 200 -S -o capture_6g.cf32
python3 tools/a9000_spectrum.py capture_6g.cf32 -F cf32 -f 6185 -s 160 --fft 1024

# Continuous streaming (-n 0, Ctrl-C stops cleanly in <100 ms and restores AGC)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx -f 5210 -b 80 -s 80 -F cs8 -n 0 -S
```

### 4. SoapySDR Plugin (`driver=a9000`, 2 RX Channels) & GNU Radio Examples
Exposes **2 phase-coherent RX channels** (`RX0 = WF0`, `RX1 = WF1`) with band-aware filter bandwidth lists, software DC-offset removal (`hasDCOffsetMode`), monotonic burst timestamps (`SOAPY_SDR_HAS_TIME`), independent per-channel `LNA`/`LPF`/`DIG` gain, and automatic SISO (`{0}`, MTU 4096) vs 2×2 MIMO (`{0, 1}`, MTU 2048) streaming for GNU Radio, SDR++, and Python apps:
```bash
SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  SoapySDRUtil --probe="driver=a9000"

# Ready-to-run Python SoapySDR 2x2 MIMO beamformer & null-steering demo
SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  python3 examples/soapy_mimo_beamform.py --freq 2442 --bw 80 --rate 80 --dc
```
Ready-to-open GNU Radio Companion 3.10 flowgraphs are included in [`examples/`](examples/):
- [`examples/gnuradio_a9000_siso.grc`](examples/gnuradio_a9000_siso.grc) — Wideband SISO spectrum + waterfall sink
- [`examples/gnuradio_a9000_mimo_null.grc`](examples/gnuradio_a9000_mimo_null.grc) — Interactive 2×2 MIMO phase/amplitude null steerer
- [`examples/soapy_mimo_beamform.py`](examples/soapy_mimo_beamform.py) — CLI 2×2 MIMO coherence, Auto-Peak, and Auto-Null demonstration
- [`examples/a9000_protocol_decode.mjs`](examples/a9000_protocol_decode.mjs) — Offline SigMF 1.2 BLE 1M GFSK + IEEE 802.11 OFDM L-SIG protocol analyzer

---

## Documentation & Community

- **[docs/architecture.md](docs/architecture.md)** — Deep technical reference (AndesCore N45 PMA, direct PSE enqueue, SYSRAM bank de-interleaving, 2×2 MIMO register map, Mode-0 vs Mode-1 silicon proof)
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — Build instructions for the RV32IMC hook, WASM-SIMD128 kernel, and pull request guidelines
- **[CHANGELOG.md](CHANGELOG.md)** — Release history

## License & Credits

- `a9000-sdr` is licensed under the **MIT License** — see [LICENSE](LICENSE).
- The vendored [`whitehatgl`](gui/vendor/whitehatgl/LICENSE) WebGL2 visualization library and SIMD128 radix-4 FFT kernel (`gui/wasm/a9000_dsp.c`) are derived from [whitehatrf](https://github.com/jstockdale/whitehatrf) under the **BSD 3-Clause License** (Copyright © 2026 John Stockdale and Kitchen Sink Labs).
