#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Kitchen Sink Labs
"""
a9000_spectrum.py — Offline spectrum & signal analyzer for Netgear A9000 I/Q captures.

Reads cs16, cf32, cs8, or raw14 files written by a9000_rx (composed of 4096-sample
coherent ICAP bursts), computes an averaged Hann-windowed power spectrum, reports
DC offset, I/Q balance, noise floor, peak SNR, and renders an ASCII spectrum (plus
optional matplotlib PNG export).
"""

import argparse
import sys
import numpy as np


def load_iq(path: str, fmt: str) -> np.ndarray:
    if fmt == "cf32":
        raw = np.fromfile(path, dtype=np.float32)
        iq = raw[0::2] + 1j * raw[1::2]
    elif fmt == "cs16":
        raw = np.fromfile(path, dtype=np.int16).astype(np.float32)
        iq = (raw[0::2] + 1j * raw[1::2]) / 32768.0
    elif fmt == "raw14":
        raw = np.fromfile(path, dtype=np.int16).astype(np.float32)
        iq = (raw[0::2] + 1j * raw[1::2]) / 8192.0
    elif fmt == "cs8":
        raw = np.fromfile(path, dtype=np.int8).astype(np.float32)
        iq = (raw[0::2] + 1j * raw[1::2]) / 128.0
    else:
        raise ValueError(f"Unsupported format: {fmt}")
    return iq


def render_ascii(freqs_mhz: np.ndarray, psd_db: np.ndarray, width: int = 72, height: int = 16) -> str:
    # Bin PSD into `width` columns by taking max per column to preserve narrowband peaks
    bins = np.array_split(psd_db, width)
    cols = np.array([float(np.max(b)) for b in bins])
    hi = float(np.ceil(np.max(cols) / 5.0) * 5.0)
    lo = max(hi - 60.0, float(np.floor(np.min(cols) / 5.0) * 5.0))
    if hi <= lo:
        hi = lo + 10.0

    lines = []
    for row in range(height):
        thresh = hi - (row / max(1, height - 1)) * (hi - lo)
        chars = "".join("#" if v >= thresh else " " for v in cols)
        label = f"{thresh:6.1f} dB |" if (row % 3 == 0 or row == height - 1) else "          |"
        lines.append(f"{label}{chars}|")
    lines.append("          +" + "-" * width + "+")
    f_lo, f_mid, f_hi = freqs_mhz[0], 0.5 * (freqs_mhz[0] + freqs_mhz[-1]), freqs_mhz[-1]
    left = f"{f_lo:.1f} MHz"
    mid = f"{f_mid:.1f} MHz"
    right = f"{f_hi:.1f} MHz"
    pad1 = max(1, width // 2 - len(left) - len(mid) // 2)
    pad2 = max(1, width - len(left) - pad1 - len(mid) - len(right))
    lines.append("           " + left + " " * pad1 + mid + " " * pad2 + right)
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="Analyze A9000 I/Q captures.")
    ap.add_argument("input", help="Input I/Q file path")
    ap.add_argument("-F", "--format", choices=["cs16", "cf32", "cs8", "raw14"], default="cs16")
    ap.add_argument("-f", "--freq", type=float, default=5210.0, help="Center frequency in MHz")
    ap.add_argument("-s", "--rate", type=float, default=80.0, help="Sample rate in MSps")
    ap.add_argument("--fft", type=int, default=1024, help="FFT size (divides 4096, default 1024)")
    ap.add_argument("--png", type=str, default=None, help="Optional PNG output path (requires matplotlib)")
    args = ap.parse_args()

    iq = load_iq(args.input, args.format)
    n_bursts = len(iq) // 4096
    if n_bursts == 0:
        print(f"Error: file contains only {len(iq)} samples (< 1 burst of 4096)", file=sys.stderr)
        return 1

    iq = iq[: n_bursts * 4096]
    i_ch, q_ch = iq.real, iq.imag
    dc_i, dc_q = float(np.mean(i_ch)), float(np.mean(q_ch))
    rms_i = float(np.std(i_ch))
    rms_q = float(np.std(q_ch))
    iq_ratio = rms_i / rms_q if rms_q > 1e-12 else 0.0
    rms_dbfs = 20.0 * np.log10(max(1e-12, np.sqrt(rms_i**2 + rms_q**2)))

    nfft = args.fft
    segs_per_burst = 4096 // nfft
    win = np.hanning(nfft).astype(np.float32)
    win_norm = float(np.sum(win**2))

    # Compute coherent FFTs strictly inside each 4096-sample burst boundary
    bursts = iq.reshape(n_bursts, 4096)
    acc = np.zeros(nfft, dtype=np.float64)
    count = 0
    for b in bursts:
        b = b - np.mean(b)
        for s in range(segs_per_burst):
            seg = b[s * nfft : (s + 1) * nfft] * win
            spec = np.fft.fftshift(np.fft.fft(seg))
            acc += (spec.real**2 + spec.imag**2) / win_norm
            count += 1

    psd_db = 10.0 * np.log10(np.maximum(acc / max(1, count), 1e-18))
    freqs_mhz = args.freq + np.fft.fftshift(np.fft.fftfreq(nfft, d=1.0 / args.rate))

    # Exclude central 3 DC bins when measuring floor & peak
    mid = nfft // 2
    mask = np.ones(nfft, dtype=bool)
    mask[mid - 1 : mid + 2] = False
    floor_db = float(np.median(psd_db[mask]))
    peak_idx = int(np.argmax(np.where(mask, psd_db, -1e9)))
    peak_db = float(psd_db[peak_idx])
    peak_mhz = float(freqs_mhz[peak_idx])

    print(f"File: {args.input} ({args.format}) | {n_bursts} bursts ({len(iq):,} samples)")
    print(f"Tune: {args.freq:.2f} MHz @ {args.rate:.1f} MSps | FFT={nfft} ({count} averages)")
    print(f"I/Q:  DC=({dc_i:+.5f}, {dc_q:+.5f}) | I/Q balance={iq_ratio:.4f} | RMS={rms_dbfs:.2f} dBFS")
    print(f"Spec: floor={floor_db:.1f} dB | peak={peak_db:.1f} dB @ {peak_mhz:.2f} MHz (SNR={peak_db - floor_db:+.1f} dB)")
    print()
    print(render_ascii(freqs_mhz, psd_db))

    if args.png:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        fig, ax = plt.subplots(figsize=(10, 4.5), dpi=140)
        ax.plot(freqs_mhz, psd_db, linewidth=0.9, color="#1f77b4")
        ax.set_title(f"Netgear A9000 Spectrum — {args.freq:.1f} MHz @ {args.rate:.0f} MSps ({n_bursts} bursts)")
        ax.set_xlabel("Frequency (MHz)")
        ax.set_ylabel("Power (dBFS/bin)")
        ax.grid(True, alpha=0.3)
        fig.tight_layout()
        fig.savefig(args.png)
        print(f"\nSaved plot to {args.png}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
