# a9000-sdr

Open-source wideband tri-band **2×2 MIMO** SDR driver, real-time **WebGL2 / WebAssembly SIMD128 GUI** (powered by [`whitehatgl`](https://github.com/jstockdale/whitehatrf)), panoramic spectrum scanner, CLI receiver, and SoapySDR plugin for the **Netgear Nighthawk A9000** (`A9000-100PAS`, BE6500 Wi-Fi 7 USB 3.0 adapter, MediaTek **MT7925U** Connac 3).

> **100% Volatile Operation:** Every operation runs strictly in RAM and volatile MMIO registers. Nothing is ever written to flash or eFuse. Unplugging the adapter restores stock Netgear Wi-Fi operation immediately.

![a9000-sdr Live 2x2 MIMO WebGL2/WASM GUI](docs/gui_mimo_live.png)
*Live phase-coherent 2×2 MIMO reception (`WF0 + WF1` @ 2437 MHz, 40 MSps/ch, `1,316 bursts/s`, `21.56 MB/s`, `drop 0`) in `a9000_web` with overlaid dual-chain spectrum, dual scrolling waterfalls, dual IQ constellations, and live zero-lag phase coherence compass (`whitehatgl` WebGL2 + WASM-SIMD128 DSP).*

![Netgear Nighthawk A9000 Tri-Band Panoramic Spectrum (2.4 / 5 / 6 GHz)](docs/triband_spectrum.png)
*Live tri-band panoramic sweep (~4.3 s/sweep across 2.0 GHz of 2.4, 5, and 6 GHz spectrum) captured directly on a stock Netgear Nighthawk A9000 with `a9000_scan`.*

## Hardware Capabilities (Bench-Verified on Live Silicon)

| Parameter | Verified Capability |
|---|---|
| **Frequency Coverage** | **2.4 GHz** (2412–2484 MHz), **5 GHz** (5180–5885 MHz), **6 GHz** (5955–7115 MHz) |
| **RF Channel Bandwidth** | **20 / 40 / 80 / 160 MHz** calibrated analog/digital passband (`±0.9 dB` flatness @ 160 MHz in 6 GHz) |
| **ADC/DFE ICAP Sample Rate** | **40 / 80 / 160 / 320 MSps** (SISO) · **20 / 40 / 80 / 160 MSps per chain** (2×2 MIMO, 320 Mwords/s aggregate) |
| **RX Channels & MIMO** | **1×1 SISO** (4,096 samples/burst) & **Phase-Coherent 2×2 MIMO** (`WF0 + WF1`, 2,048 samples/ch/burst, **`|ρ| = 0.9884 @ lag = 0`**, **`>54 dB`** per-chain gain isolation) |
| **Burst Streaming** | Direct **PSE → USB 3.0 UDMA (`EP 0x84`)** via AndesCore N45 PMA-accelerated Stock-FW hook (~1,270 bursts/s `raw14`, ~2,115 bursts/s `cs8`, zero sequence drops) |
| **Sample Formats** | `CS16` (14-bit scaled to `int16_t`), `CF32` (normalized float), `CS8` (on-chip packed 8-bit), `RAW14` |
| **Manual RX Gain** | Independent per-chain (`WF0` & `WF1`) **LNA** (`0..5`), **LPF** (`0..8`), and **Digital** (`0..12`) stages (~30 dB monotonic range) + Auto AGC restore |
| **Supported USB IDs** | `0846:9072` (Netgear A9000), `0846:9050` (Netgear A8500), `0e8d:7925` & `0e8d:6639` (MediaTek MT7925U) |

### Tri-Band RF Bench Summary

Measured live on a stock Netgear Nighthawk A9000 (`0846:9072`):

| Band | Tune | RF BW | ICAP Rate | Mode | I/Q Ratio | Passband / Rejection / Coherence | Top-2-bit Errors |
|---|---|---|---|---|---|---|---|
| **2.4 GHz** | 2437 MHz (Ch 6) | 20 MHz | 40 MSps | SISO | 0.988 | 21.4 dB stopband rejection | 0 |
| **2.4 GHz** | 2437 MHz (Ch 6) | 20 MHz | 20 MSps/ch | **2×2 MIMO** | 0.99 | **`\|ρ\| = 0.9884` @ `lag = 0`**, `>54 dB` chain isolation | 0 |
| **2.4 GHz** | 2447 MHz (Ch 6/40+) | 40 MHz | 80 MSps | SISO | 0.998 | 16.7 dB stopband rejection | 0 |
| **5 GHz** | 5210 MHz (Ch 36/42) | 80 MHz | 160 MSps | SISO | 0.969 | 19.8 dB stopband rejection | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 160 MSps | SISO | 1.006 | Full 160 MHz flat passband | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 320 MSps | SISO | 1.005 | **34.1 dB** symmetric stopband rejection | 0 |
| **6 GHz** | 6145 MHz (Ch 33/39) | 80 MHz | 160 MSps | SISO | 0.970 | 27.5 dB stopband rejection | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 160 MSps | SISO | 1.002 | **±0.9 dB** flatness across 160 MHz | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 320 MSps | SISO | 1.000 | **29.5 dB** symmetric stopband rejection | 0 |

## Prerequisites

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

### 3. Build Dependencies
```bash
sudo apt install build-essential cmake pkg-config libusb-1.0-0-dev libsoapysdr-dev soapysdr-tools
```
*(Optional, only needed if rebuilding `firmware/stream_hook.S`: `clang` + `lld` + `llvm-objcopy` with RISC-V target support. Pre-assembled `src/a9000_hook_bin.h` is checked in and generated directly from `firmware/stream_hook.S`.)*

## Building, Testing & Installing

```bash
cmake -B build -S .
cmake --build build -j
ctest --test-dir build --output-on-failure
```

Install the shared/static library, `pkg-config` manifest (`a9000sdr.pc`), CLI tools (`a9000_rx`, `a9000_scan`), Python plotters, and SoapySDR module system-wide:
```bash
sudo cmake --install build
pkg-config --cflags --libs a9000sdr
```

## Quick Start

### 1. Real-Time WebGL2 / WebAssembly SIMD128 GUI (`a9000_web`)
Zero external runtime dependencies (native POSIX C11 HTTP + WebSocket server linked to `liba9000sdr`, serving a `whitehatgl` WebGL2 workspace with automatic Canvas 2D fallback and a 5 KiB WASM-SIMD128 FFT + MIMO coherence kernel):
```bash
# Live hardware mode (open http://127.0.0.1:8090 in your browser)
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_web -H 127.0.0.1 -p 8090

# Bind to LAN/Tailscale or start directly in 2x2 MIMO mode
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_web -H 0.0.0.0 -p 8090 -M

# Offline demo mode (synthetic tri-band + 2x2 MIMO RF without hardware attached)
./build/a9000_web -D -p 8090
```
Features: live SISO & phase-coherent 2×2 MIMO views (overlaid WF0/WF1 spectrum, dual GPU waterfalls, dual IQ constellations, live phase compass & lag profile, one-click per-chain isolation test), live panoramic 2.4/5/6 GHz sweep mode, clickable Wi-Fi/BLE/UNII channel markers, and PNG snapshot export.

### 2. Panoramic Tri-Band Spectrum Scanner (`a9000_scan`)
Sweep **all 2.0 GHz of 2.4 + 5 + 6 GHz spectrum** with a live ANSI 256-color terminal waterfall and export CSV + publication-grade PNG:
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_scan \
  -B all -n 40 -l 3 -C -o triband_scan.csv

python3 tools/a9000_plot_scan.py triband_scan.csv -o triband_spectrum.png
```
Continuous single-band live waterfall (`-l 0`, press `Ctrl-C` to stop):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_scan -B 6g -l 0 -C
```

### 3. Wideband CLI Receiver (`a9000_rx`) — SISO & 2×2 MIMO
Capture 200 coherent bursts (819,200 samples) of 160 MHz spectrum in the 6 GHz band (`6185 MHz`, `160 MSps`, `CF32`):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 6185 -b 160 -s 160 -F cf32 -n 200 -S -o capture_6g.cf32
```

**Phase-Coherent 2×2 MIMO Capture (`-M`)** with independent per-chain gain (`-g` for WF0, `-G` for WF1) and live zero-lag cross-correlation (`|ρ|` & phase `Δφ`):
```bash
# Writes Ch0 (WF0) to mimo_24g.cf32 and Ch1 (WF1) to mimo_24g.cf32.ch1
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -M -f 2437 -b 20 -s 40 -g 4,6,8 -G 4,6,8 -F cf32 -n 200 -S -o mimo_24g.cf32
```

Continuous streaming (`-n 0`, press `Ctrl-C` to stop cleanly in <100 ms and restore AGC):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 5210 -b 80 -s 80 -F cs8 -n 0 -S
```

### 4. Offline Spectrum Analyzer (`tools/a9000_spectrum.py`)
```bash
python3 tools/a9000_spectrum.py capture_6g.cf32 -F cf32 -f 6185 -s 160 --fft 1024
```

### 5. SoapySDR Plugin (`driver=a9000`, 2 RX Channels)
Exposes **2 phase-coherent RX channels** (`RX0 = WF0`, `RX1 = WF1`) with independent per-channel `LNA`/`LPF`/`DIG` gain and automatic SISO (`{0}`, MTU 4096) vs 2×2 MIMO (`{0, 1}`, MTU 2048) streaming:
```bash
SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  SoapySDRUtil --find="driver=a9000"

SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  SoapySDRUtil --probe="driver=a9000"
```

## Architecture & Internals

See [docs/architecture.md](docs/architecture.md) for the complete silicon-verified technical reference covering:
- Stock-FW resident RV32IMC hook (`firmware/stream_hook.S`) & AndesCore N45 PMA (`Mem_WB_WA` + `L1D_WBINVAL_ALL`) acceleration
- Direct PSE (`0x820c8000`) → USB 3.0 UDMA (`EP 0x84`) zero-copy packet enqueue
- Mode-1 16 KiB SYSRAM bank-interleaved de-interleaving & `wr_ptr` ring rotation (plus why Mode-1 is hardware-optimal over Mode-0 on MT7925U)
- Phase-coherent 2×2 MIMO dual-chain capture (`0x830a101c`, `0x830ad448/44c`) and independent WF0/WF1 manual gain register maps

## License & Credits

- `a9000-sdr` is licensed under the **MIT License** — see [LICENSE](LICENSE).
- The vendored [`whitehatgl`](gui/vendor/whitehatgl/LICENSE) WebGL2 visualization library and SIMD128 radix-4 FFT kernel (`gui/wasm/a9000_dsp.c`) are derived from [whitehatrf](https://github.com/jstockdale/whitehatrf) under the **BSD 3-Clause License** (Copyright © 2026 John Stockdale and Kitchen Sink Labs).
