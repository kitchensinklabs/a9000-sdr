# Contributing to a9000-sdr

Thank you for your interest in contributing to **a9000-sdr**! We welcome pull requests covering additional MT7925U hardware IDs, DSP/decoder improvements, SoapySDR integrations, GUI enhancements, and documentation.

## Core Safety & Legal Rules

1. **100% Volatile Operation Only:** Never add code that writes to SPI flash, EEPROM, or eFuse (`efuse_write`, NVRAM mutations, or persistent calibration writes). Unplugging the adapter must always restore stock Netgear/MediaTek operation immediately.
2. **Zero Proprietary Firmware Blobs:** Never commit MediaTek `.bin` / `.zst` firmware files, extracted ROM dumps, or copyrighted third-party drivers. Stock firmware must always be supplied at runtime by the user from `linux-firmware`.
3. **Strict Compiler Hygiene:** All C/C++ targets compile with `-Wall -Wextra -Werror`. Keep builds warning-free on both GCC and Clang.

## Development Workflow

### 1. Build & Run Offline Unit Tests
```bash
cmake -B build -S . -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
ctest --test-dir build --output-on-failure
```
`ctest` runs both the C Mode-1 ICAP decoder tests (`test_decode`: SISO + 2×2 MIMO across `CS16`, `CF32`, `CS8`, `RAW14`) and the Node.js WebAssembly SIMD128 DSP tests (`test_wasm_dsp`).

### 2. Rebuilding the RV32IMC Resident Hook (`firmware/stream_hook.S`)
Pre-assembled bytecode is checked in at `src/a9000_hook_bin.h` so standard builds do not need a RISC-V toolchain. If you modify `firmware/stream_hook.S`, regenerate the header with LLVM (`clang` + `lld` + `llvm-objcopy`):
```bash
make -C firmware
```

### 3. Rebuilding the WebGL2 / WASM-SIMD128 GUI Assets (`gui/`)
Prebuilt browser assets (`gui/web/whitehatgl.js` and `gui/web/a9000_dsp_wasm.js`) are checked in so `a9000_web` builds and runs with zero Node/npm dependencies. If you modify `gui/wasm/a9000_dsp.c` or `gui/vendor/whitehatgl/`, regenerate them with `clang --target=wasm32` (LLVM 15+) and `esbuild`:
```bash
node gui/build_gui.mjs
node tests/test_wasm_dsp.mjs
```

### 4. Testing Without Hardware
You can test the web server and WebGL2/WASM GUI end-to-end without a physical A9000 attached:
```bash
./build/a9000_web -D -p 8090
```

## Pull Requests
- Keep commits focused and descriptive.
- Include offline unit tests for any new decoding, channel mapping, or DSP logic.
- If a change touches hardware registers or RF tuning, note the band, sample rate, and `top2_nz` / sequence-drop results tested on live silicon.
