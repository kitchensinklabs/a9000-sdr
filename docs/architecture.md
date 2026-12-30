# Netgear Nighthawk A9000 (MT7925U) SDR Architecture

This document records the silicon-verified architecture of `liba9000sdr` on the **MediaTek MT7925U** (Connac 3 Wi-Fi 7 USB 3.0) inside the Netgear Nighthawk A9000 (`0846:9072`).

## 1. System Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="architecture-light.svg" />
  <img alt="a9000-sdr End-to-End Silicon-to-Browser Architecture" src="architecture-dark.svg" width="100%" />
</picture>

Unlike PCIe Connac 3 adapters that stream via WFDMA0 host rings, the USB 3.0 MT7925U routes bulk packets directly through **PSE (`0x820c8000`) → UDMA (`0x74000000`) → USB Bulk IN (`EP 0x84`)**.

Rather than replacing the entire MediaTek radio calibration stack, `liba9000sdr` runs the official MT7925 WM firmware (retaining full 2.4 / 5 / 6 GHz PLL, VCO, DCOC, I/Q calibration, and tri-band filter selection) and loads a compact **1.2 KiB RV32IMC resident hook** into unused WM ILM (`0x0090b000`):

```
Host (libusb)
  ├── EP0 Vendor R/W (0x63 / 0x66) ──► MMIO / ILM hook upload / mailbox control
  ├── EP 0x08 Bulk OUT             ──► UNI_CMD (radio enable, sniffer tune, PHY reg R/W, UNI_CMD 0x8a)
  └── EP 0x84 Bulk IN (32 URBs)    ◄── UDMA ◄── PSE HIF Q2 (16,432 B raw14 or 8,240 B cs8 bursts)
```

## 2. WM CPU Core & AndesCore N45 PMA Acceleration

Inspection of RISC-V machine CSRs on live silicon identified the MT7925 WM MCU core as an **AndesCore N45/D45**:
- `mvendorid = 0x31e` (Andes Technology), `marchid = 0x80000045` (N45/D45), `RV32IMAFCX`
- 16 KiB 4-way set-associative L1D cache (32-byte cache lines)
- 16 hardware Physical Memory Attribute (PMA) entries (`pmacfg0..3` @ `0xbc0..0xbc3`, `pmaaddr0..15` @ `0xbd0..0xbdf`)

By default, Stock FW maps both ICAP SYSRAM (`0x00418000..0x0041bfff`) and PSE SRAM (`0xb0000000`) as non-cacheable (`Mem_NC_NB`), limiting word-by-word AXI copies to ~28 MB/s read / ~19 MB/s write.

During each streaming session, `firmware/stream_hook.S` temporarily:
1. Saves `mstatus`, `mcache_ctl` (`0x7ca`), `pmacfg0/2/3`, `pmaaddr0`, and `pmaaddr14`.
2. Relocates Stock FW's catch-all `pma[0]` to `pma[14]`.
3. Maps `pma[0]` to ICAP SYSRAM (`0x00418000..0x0041bfff`, NAPOT `0x001067ff`) as **`Mem_WB_WA` (`0x2f`)**.
4. Maps `pma[11]` (`0x80000000..0xbfffffff`, covering PSE `0xb0000000`) as **`Mem_WB_WA` (`0x2f`)**, and clears `DC_WAROUND` (`mcache_ctl = 0x3`).
5. Executes Andes `L1D_WBINVAL_ALL` (`csrwi 0x7cc, 6`) before reading fresh ICAP SYSRAM and after writing each PSE packet so hardware DMA sees coherent data.
6. Restores all saved CSRs and PMA entries before returning `0` cleanly to Stock FW.

**Measured speedup on live silicon:**
- SYSRAM 16 KiB read: `570 µs → 83 µs` (**197.4 MB/s**, 6.87× faster)
- PSE 16 KiB write: `844 µs → 352 µs` (**46.5 MB/s**, 2.40× faster)
- Sustained USB 3.0 `PSE → EP 0x84` ceiling: **384.2 MB/s** MCU-to-UDMA (**318.3 MB/s** host wall-clock, 0 drops across 20,000 × 16 KiB frames)

## 3. Direct PSE Enqueue (`0x820c8000`)

The hook allocates and enqueues frames directly through hardware PSE control registers (zero Boot ROM or `gp` dependencies):
- **Alloc:** Write `0x80000000 | ((len + 127) >> 7)` to `0x820c8350`; poll `0x820c8350[31] == 0`; read FID from `0x820c8354[12:0]` (`0x1fff` = pool full, retry).
- **Buffer address:** `0xb0000000 | (fid << 15)` (32 KiB stride per FID).
- **Frame header (48 B):**
  - Bytes `0..3`: RXD0 = `(7 << 27) | frame_len` (`16432` for `raw14`, `8240` for `cs8`)
  - Byte `36`: `0xf5` (driver packet marker)
  - Bytes `40..43`: monotonic 32-bit `burst_seq`
  - Bytes `44..47`: `(wr_ptr << 16) | is_cs8`
- **Enqueue to USB HIF (`PID=0, QID=2`):** Write `0x1fff0000 | fid` to `0x820c8324`, then `0x82010000` to `0x820c8320`; poll `0x820c8320[31] == 0`.

## 4. Mode-1 ICAP Capture & SYSRAM De-Interleaving

### ICAP Control & Rate Registers
| Register | Value | Purpose |
|---|---|---|
| `0x820e3000` | `|= 0x100` | MAC ICAP clock enable |
| `0x81023f08` | `&= ~0x0ff0` | ICAP SYSRAM clock/mux enable |
| `0x83080004` / `0x83080008` | `|= 0x02003840` | PHY Band-0 ICAP tap enable |
| `0x830ad440` | `0x00000013` | PHY ICAP capture node (DFE ADC I/Q) |
| `0x830ad448` | `0x008c0400` / `0x00880400` / `0x00840400` / `0x00800400` | Sample rate divider: **40 / 80 / 160 / 320 MSps** (`bits[19:18] = 3, 2, 1, 0`) |
| `0x830ad468` | `0x00000100` | PHY ICAP enable |
| `0x820230b0` | `0x00000000` → `0x00000001` | Mode-1 ring trigger / stop |
| `0x820230b4` | read-only | Ring write pointer (`wr_ptr`) |

### 16 KiB SYSRAM Bank-Interleaved Layout
Mode-1 captures 4,096 complex 14-bit samples (`16,384` bytes) into `0x00418000..0x0041bfff` as 1,024 × 128-bit records. For record index `k ∈ [0..1023]` (`off = k << 2`):
```c
uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
// 4 chronological 32-bit words live at word offsets:
//   base + 0, base + 1, base + 1024, base + 1025
```
Each 32-bit little-endian word packs `(I[13:0] << 16) | Q[13:0]` in two's complement (top 2 bits of each 16-bit halfword are always `0`). The oldest sample begins at `start = ((wr_ptr >> 2) << 2) & 4095`.

## 5. RF Channel Tuning (`UNI_CMD 0x24`) & Manual RX Gain

### Tuning
`a9000_set_frequency()` enables sniffer mode (`UNI_SNIFFER_ENABLE`) and sends `UNI_SNIFFER_CONFIG`:
- `ch_band`: `1` = 2.4 GHz, `2` = 5 GHz, `3` = 6 GHz
- `bw_code`: `0` = 20 MHz (`sco=0`) or 40 MHz (`sco=1`), `1` = **80 MHz** (supported on **2.4, 5, and 6 GHz**!), `2` = **160 MHz** (5 and 6 GHz; hardware maximum on A9000 BE6500)
- **Full-ISM 80 MHz on 2.4 GHz (`bw_code = 1`, e.g. Ch 7 = 2442 MHz):** Verified live on MT7925U silicon — configures PHY digital BW class `0x83081000 = 0x82100000` and widens the 2.4 GHz RFIC analog LPF to capture the entire **2402–2482 MHz** Wi-Fi + BLE band in one shot (`I/Q = 1.004`, 36 dB stopband rejection, `+41.1 dB` 2×2 MIMO per-chain isolation; manual gain recommended to prevent multi-AP AGC saturation):

| 2.4 GHz Request (`UNI_SNIFFER_CONFIG`) | Resulting `0x83081000` | Observed Silicon Behavior |
|---|---|---|
| `bw_code=0, sco=0` (20 MHz) | `0x80000000` | Calibrated 20 MHz passband |
| `bw_code=0, sco=1` (40 MHz) | `0x81000000` | Calibrated 40 MHz passband (`±40 MHz` `sinc` notch if sampled at 160 MSps) |
| **`bw_code=1, sco=0` (80 MHz)** | **`0x82100000`** | **Flat 80 MHz passband across all `Ch 1..14` (`2412–2484 MHz` center; `2372–2524 MHz` passband edges, `Ch 7 = 2442 MHz` covers `2402–2482 MHz` full ISM+BLE), zero notch/mirroring, SISO + 2×2 MIMO** |
| `bw_code=2, sco=0` (160 MHz) | `0x82100000` (FW clamp) | Stock FW clamps 2.4 GHz to 80 MHz; forcing `0x83081000 = 0x83100000` @ 320 MSps removes the digital `±80 MHz` repeat image, but the 2.4 GHz RFIC analog LPF still rolls off outside `±40 MHz` |

  Probing the pre-filter capture node `0x830ad440 = 0x11` freezes/repeats the SYSRAM capture buffer, confirming `0x830ad440 = 0x13` is the sole live ADC/DFE capture tap and **80 MHz** is the true 2.4 GHz hardware passband ceiling.

### Hybrid Hardware LO + Phase-Coherent Digital NCO Tuning (1 Hz Continuous)
Disassembly of MT7925 Stock FW (`SxCalTop` / `Patch_RF_SX_*`) and live A-die RFIC probing via `MCU_UNI_CMD_REG_ACCESS` tag `1` (`UNI_CMD_ACCESS_RF_REG_BASIC`) established two key synthesizer facts:
1. The A-die exposes a 23-bit fractional-N register (`RF[0x0941] = INT[31:23] | FRAC[22:0]` against the 40 MHz XTAL, `RF[0x0922]` bit 31 VCO lock strobe, `RF[0x098e]` bit 15 lock detect), but engaging its manual override sequence (`RF[0x0010]`, `RF[0x088a]`, `RF[0x011c]`) routes the A-die front-end into internal loopback/calibration mode (`-34 dB` over-the-air RX attenuation).
2. Normal over-the-air RX tuning runs through the A-die's hardware channel-table engine via `UNI_SNIFFER_CONFIG` across `2412–2484 MHz` (`Ch 1..14`), `5180–5885 MHz` (`Ch 36..177`), and `5955–7115 MHz` (`Ch 1..233`); out-of-table channels (such as 4.9 GHz `Ch 184` or 6 GHz `Ch 2 = 5935 MHz`) trip a stock firmware assert.

To achieve **1 Hz continuous tuning** across the full analog passband without disturbing MediaTek's VCO/IQ calibration, `a9000_set_frequency()` combines the nearest calibrated hardware LO with an in-place **phase-coherent complex NCO mixer** (`a9000_nco_mix()`):
- **Continuous ranges:** **`2380–2516 MHz`** (2.4 GHz, covering BLE Ch 37 `2402 MHz`, Ch 38 `2426 MHz`, Ch 39 `2480 MHz`, and arbitrary sub-MHz channels) and **`5120–7175 MHz`** (unbroken 2.055 GHz span bridging 5 GHz UNII-4/C-V2X and 6 GHz UNII-5..8).
- When `freq_hz != hw_lo_hz`, `a9000_set_frequency()` automatically widens the analog filter (up to 80 MHz on 2.4 GHz / 160 MHz on 5/6 GHz) if needed so the target sits well inside the flat passband, then multiplies each burst by `exp(-j * 2π * offset_hz / fs * n)`.
- In 2×2 MIMO mode, the exact same NCO phasor is applied to both `WF0` and `WF1`, preserving relative phase (`0.000°` error) and cross-correlation coherence `|ρ(0)|`. Live silicon verification confirmed exact `0.00 MHz` DC-spur shift accuracy (`+2.50 MHz` at `2434.5 MHz`, `+10.00 MHz` at `2402.0 MHz`) and non-inverted `I + jQ` spectral polarity.

### Manual RX Gain (Independent WF0 & WF1 Chains)
Snapshotted after tuning so disabling manual gain restores the exact calibrated AGC baseline for each chain independently:
- **Chain 0 (`WF0`) base:** `0x83000000` (`0x830000c4`, `0x83000108`, `0x83000150`)
- **Chain 1 (`WF1`) base:** `0x83010000` (`0x830100c4`, `0x83010108`, `0x83010150`)
- `+0x0c4`: force bits `[2:0] = 7`, `LNA (0..5)` in bits `[10:8]`, `[18:16]`, `[26:24]`, `LPF (0..8)` in bits `[15:12]`, `[23:20]`, `[31:28]`
- `+0x108`: `DIG (0..12)` in bits `[29:24]` and `[21:16]`
- `+0x150`: force bit `31 = 1`, `LNA` in bits `[22:20]`

Verified live monotonic range: **+29.9 dB** (`LNA=0,LPF=0,DIG=0` to `LNA=5,LPF=8,DIG=12`), with exact `0.03 dB` AGC baseline restoration.

## 6. Phase-Coherent 2×2 MIMO Capture (`WF0` + `WF1`)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="mimo-timing-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="mimo-timing-light.svg" />
  <img alt="Phase-Coherent 2x2 MIMO Interleaving Pipeline" src="mimo-timing-dark.svg" width="100%" />
</picture>

The Netgear A9000 integrates two phase-locked tri-band RF front-ends sharing a single LO (`WF0` = Chain 0, `WF1` = Chain 1). Reversing Stock FW's `halICapSetCaptureNode` (`0xe00b417a`) uncovered the exact dual-chain Mode-1 hardware interleave path:

| Register | SISO (`WF0`) | 2×2 MIMO (`WF0` + `WF1`) | Purpose |
|---|---|---|---|
| `0x830a101c` | `0x70000000` | **`0xf0000000`** | Bit 31 enables dual-chain interleaved Mode-1 SYSRAM capture |
| `0x830ad440` | `0x00000013` | `0x00000013` | PHY ICAP node (DFE ADC I/Q) |
| `0x830ad448` | `tap448` | `tap448` | Chain 0 (`WF0`) rate divider (40 / 80 / 160 / 320 MSps) |
| `0x830ad44c` | `0x00000000` | **`tap448`** | Chain 1 (`WF1`) rate divider (40 / 80 / 160 / 320 MSps) |
| `0x830ad468` | `0x00000100` | `0x00000100` | PHY ICAP enable |

### Interleaving & Timing
- The ICAP bus operates at `40 / 80 / 160 / 320 Mwords/s` aggregate (`tap448` divider). In 2×2 MIMO mode, the bus alternates `WF0` and `WF1` samples, yielding **20 / 40 / 80 / 160 MSps per chain** (`2,048` simultaneous complex 14-bit samples per chain per 16 KiB burst — including simultaneous full-passband 160 MHz MIMO at 320 Mwords/s aggregate!).
- A full 4,096-word ring fill takes `4096 / bus_rate` (`102.4 / 51.2 / 25.6 / 12.8 µs`), so `liba9000sdr` automatically programs `tap448` to `2 × per_ch_rate` and sets `wait_us = 112 / 60 / 32 / 18 µs` to guarantee 100% ring wrap on every burst.
- After Mode-1 bank de-interleave and `wr_ptr` rotation into `linear[0..4095]`:
  - **Even words (`2n`)** → **Chain 0 (`WF0`)**
  - **Odd words (`2n + 1`)** → **Chain 1 (`WF1`)**

### Live Silicon Verification
- **Independent Chain Isolation (`>54 dB`):** Setting asymmetric manual gain `WF0=(0,0,0), WF1=(5,8,12)` yielded `RMS(even)=12.3` vs `RMS(odd)=5265.3` (`top2_nz=0`); flipping to `WF0=(5,8,12), WF1=(0,0,0)` yielded `RMS(even)=6274.4` vs `RMS(odd)=9.7` (`top2_nz=0`).
- **Zero-Skew Phase Coherence:** Over-the-air 2.4 GHz capture measured cross-correlation **`|ρ| = 0.9884`** at exact **`lag = 0`** (`Δφ = -70.47°`), confirming zero sample skew between antennas for beamforming, TDOA, and AoA/direction-finding.
- **All 4 Per-Chain Rates Verified (`top2_nz = 0`):** 20, 40, 80, and 160 MSps per chain (40, 80, 160, and 320 Mwords/s aggregate bus; verified via calibrated 80 MHz RF passband occupying 97.5% of FFT at 80 MSps/ch and 47.5% of FFT at 160 MSps/ch).

## 7. Why Mode-1 (16 KiB) Is Hardware-Optimal on MT7925U

Connac 3 router SoCs expose a larger "Mode-0" ICAP depth (`0x1fffc` = 512 KiB) via dedicated RBIST/UMAC SRAM. Exhaustive disassembly of MT7925 Stock FW and live silicon probing verified that Mode-0 has no CPU-readable 512 KiB backing memory on MT7925U:
1. `halICapReadData` (`0xe00b4572`) — the sole ICAP reader in MT7925 Stock FW — only maps Mode-1 (`0x00418000..0x0041bfff`, 16 KiB, offset `<= 0xffc`).
2. `WF_UMAC_SYSRAM` (`0x40000000`) is unpopulated (reads as zero) and the Mode-0 descriptor pointer (`0x02230768`) is `NULL` in live DLM.
3. Extending `0x88009004` beyond 16 KiB does not write into adjacent SYSRAM (`0x00414000..0x00417fff`) or PLE/PSE packet SRAM.

Consequently, **Mode-1 (16 KiB) + AndesCore N45 PMA `Mem_WB_WA` caching + direct PSE→UDMA enqueue** is the highest-throughput CPU-readable IQ capture architecture achievable on MT7925U silicon.

## 8. Offline Automated Test Suite & CI Verification

Every commit is validated by GitHub Actions CI (`.github/workflows/ci.yml`) under `-Wall -Wextra -Werror` with zero hardware required:

| Test Target | Runner | Coverage |
|---|---|---|
| `test_decode` | C11 (`ctest`) | Tri-band `a9000_freq_to_chan()` (including 2.4 GHz 80 MHz, Ch 14, extended `2380–2516` / `5120–7175 MHz` hybrid bounds), `a9000_nco_mix()` (`CF32`/`CS16`/`CS8` + 2×2 MIMO phase preservation), Mode-1 bank de-interleave & `wr_ptr` rotation for SISO + 2×2 MIMO, ICAP timing helpers, NULL/bounds API guards |
| `test_wasm_dsp` | Node.js (`ctest`) | 7.5 KiB WASM-SIMD128 `unpackIQ` (`CS16`/`CS8`), 1024/2048-pt Hann radix-4 FFT, SIMD128 `remove_dc_c32` (`>40 dB` notch), `mimo_beamform_c32` (`+3 dB` Auto-Peak, `>45 dB` Auto-Null), `mimo_xspec_accum` dual-emitter `∠S₀₁(f)` + `γ²(f)` + boresight calibration, and multi-lag MIMO cross-correlation |
| `test_web_server` | Node.js (`ctest`) | End-to-end HTTP + RFC 6455 WebSocket integration against `a9000_web -D`: static assets & MIME types, executable-relative `web_root` discovery from `/tmp`, path traversal (`400`) & `404` guards, SISO `0x01`, 2.4 GHz 80 MHz & Hybrid LO+NCO (`2402.0`, `2437.5 MHz`) tuning, 2×2 MIMO `0x01`, asymmetric gain isolation, 1-hop 2.4 GHz panoramic scan `0x02`, clean `SIGTERM` shutdown |
| `test_python_tools` | Python 3 (`ctest`) | Functional tests for `tools/a9000_spectrum.py` (synthetic `CF32` tone peak check) and `tools/a9000_plot_scan.py` (synthetic tri-band CSV with 5 GHz UNII-2C gap → PNG) |
| `SoapySDRUtil --check=a9000` | CI step | Verifies `liba9000Support.so` loads cleanly into SoapySDR 0.8 |
