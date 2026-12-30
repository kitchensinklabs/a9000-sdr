# a9000-sdr

Open-source wideband tri-band SDR driver, CLI receiver, and SoapySDR plugin for the **Netgear Nighthawk A9000** (`A9000-100PAS`, BE6500 Wi-Fi 7 USB 3.0 adapter, USB `0846:9072`, MediaTek **MT7925U** Connac 3).

> **100% Volatile Operation:** Every operation runs strictly in RAM and volatile MMIO registers. Nothing is ever written to flash or eFuse. Unplugging the adapter restores stock Netgear Wi-Fi operation immediately.

## Hardware Capabilities (Bench-Verified on Live Silicon)

| Parameter | Verified Capability |
|---|---|
| **Frequency Coverage** | **2.4 GHz** (2412–2484 MHz), **5 GHz** (5180–5885 MHz), **6 GHz** (5955–7115 MHz) |
| **RF Channel Bandwidth** | **20 / 40 / 80 / 160 MHz** calibrated analog/digital passband (`±0.9 dB` flatness @ 160 MHz in 6 GHz) |
| **ADC/DFE ICAP Sample Rate** | **40 / 80 / 160 / 320 MSps** native complex 14-bit capture |
| **Burst Capture & Streaming** | **4,096 coherent samples/burst** over USB 3.0 (`EP 0x84`) via AndesCore N45 PMA-accelerated Stock-FW hook (~1,270 bursts/s `raw14`, ~2,115 bursts/s `cs8`, zero sequence drops) |
| **Sample Formats** | `CS16` (14-bit scaled to `int16_t`), `CF32` (normalized float), `CS8` (on-chip packed 8-bit), `RAW14` |
| **Manual RX Gain** | Independent **LNA** (`0..5`), **LPF** (`0..8`), and **Digital** (`0..12`) stages (~30 dB monotonic range) + Auto AGC restore |

### Tri-Band RF Bench Summary

Measured live on a stock Netgear Nighthawk A9000 (`0846:9072`):

| Band | Tune | RF BW | ICAP Rate | I/Q Ratio | Passband / Rejection | Top-2-bit Errors |
|---|---|---|---|---|---|---|
| **2.4 GHz** | 2437 MHz (Ch 6) | 20 MHz | 40 MSps | 0.988 | 21.4 dB stopband rejection | 0 |
| **2.4 GHz** | 2447 MHz (Ch 6/40+) | 40 MHz | 80 MSps | 0.998 | 16.7 dB stopband rejection | 0 |
| **5 GHz** | 5210 MHz (Ch 36/42) | 80 MHz | 160 MSps | 0.969 | 19.8 dB stopband rejection | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 160 MSps | 1.006 | Full 160 MHz flat passband | 0 |
| **5 GHz** | 5250 MHz (Ch 36/50) | 160 MHz | 320 MSps | 1.005 | **34.1 dB** symmetric stopband rejection | 0 |
| **6 GHz** | 6145 MHz (Ch 33/39) | 80 MHz | 160 MSps | 0.970 | 27.5 dB stopband rejection | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 160 MSps | 1.002 | **±0.9 dB** flatness across 160 MHz | 0 |
| **6 GHz** | 6185 MHz (Ch 33/47) | 160 MHz | 320 MSps | 1.000 | **29.5 dB** symmetric stopband rejection | 0 |

## Prerequisites

### 1. Stock MediaTek MT7925 Firmware (Not Included)
This repository contains **zero proprietary firmware blobs**. You must provide the standard MediaTek MT7925 firmware files from your Linux distribution (`linux-firmware`):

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
*(Optional, only needed if rebuilding `firmware/stream_hook.S`: `clang` + `lld` + `llvm-objcopy` with RISC-V target support. Pre-assembled source header `src/a9000_hook_bin.h` is already checked in and generated from `firmware/stream_hook.S`.)*

## Building & Running Unit Tests

```bash
cmake -B build -S .
cmake --build build -j
ctest --test-dir build --output-on-failure
```

To install the library, CLI, spectrum analyzer, and SoapySDR module system-wide:
```bash
sudo cmake --install build
```

## Quick Start

### CLI Receiver (`a9000_rx`)
Capture 200 coherent bursts (819,200 samples) of 160 MHz spectrum in the 6 GHz band (`6185 MHz`, `160 MSps`, `CF32`):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 6185 -b 160 -s 160 -F cf32 -n 200 -S -o capture_6g.cf32
```

Capture 5 GHz Wi-Fi (80 MHz BW @ 80 MSps, `CS16`) with manual gain (`LNA=4, LPF=6, DIG=8`):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 5210 -b 80 -s 80 -g 4,6,8 -F cs16 -n 500 -S -o capture_5g.cs16
```

Continuous streaming (`-n 0`, press `Ctrl-C` to stop cleanly and restore AGC):
```bash
A9000_FW_DIR=~/.local/share/a9000-fw ./build/a9000_rx \
  -f 2437 -b 20 -s 40 -F cs8 -n 0 -S
```

### Offline Spectrum Analyzer (`tools/a9000_spectrum.py`)
```bash
python3 tools/a9000_spectrum.py capture_6g.cf32 -F cf32 -f 6185 -s 160 --fft 1024
```

### SoapySDR Plugin (`driver=a9000`)
```bash
SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  SoapySDRUtil --find="driver=a9000"

SOAPY_SDR_PLUGIN_PATH=./build/soapy A9000_FW_DIR=~/.local/share/a9000-fw \
  SoapySDRUtil --probe="driver=a9000"
```

## Architecture & Internals

See [docs/architecture.md](docs/architecture.md) for the complete technical reference covering:
- Stock-FW resident RV32IMC hook (`firmware/stream_hook.S`)
- AndesCore N45 hardware PMA (`Mem_WB_WA` + `L1D_WBINVAL_ALL`) acceleration
- Direct PSE (`0x820c8000`) -> USB 3.0 UDMA (`EP 0x84`) zero-copy packet enqueue
- Mode-1 16 KiB SYSRAM bank-interleaved de-interleaving & `wr_ptr` ring rotation
- Native ICAP rate divider & manual PHY RX gain register maps

## License

MIT License — see [LICENSE](LICENSE).
