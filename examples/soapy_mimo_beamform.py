#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Kitchen Sink Labs
"""Live 2x2 MIMO phase coherence & spatial null/peak beamformer using SoapySDR (driver=a9000)."""

import argparse
import numpy as np
import SoapySDR
from SoapySDR import SOAPY_SDR_RX, SOAPY_SDR_CF32


def main():
    ap = argparse.ArgumentParser(description="a9000-sdr SoapySDR 2x2 MIMO coherence & beamformer demo")
    ap.add_argument("-f", "--freq", type=float, default=2442.0, help="Center frequency in MHz (default: 2442)")
    ap.add_argument("-b", "--bw", type=float, default=80.0, help="RF bandwidth in MHz (default: 80)")
    ap.add_argument("-s", "--rate", type=float, default=80.0, help="Per-channel rate in MSps (default: 80)")
    ap.add_argument("-n", "--bursts", type=int, default=20, help="Bursts to average (default: 20)")
    ap.add_argument("--dc", action="store_true", help="Enable software DC offset removal")
    args = ap.parse_args()

    sdr = SoapySDR.Device({"driver": "a9000"})
    sdr.setFrequency(SOAPY_SDR_RX, 0, args.freq * 1e6)
    sdr.setBandwidth(SOAPY_SDR_RX, 0, args.bw * 1e6)
    sdr.setSampleRate(SOAPY_SDR_RX, 0, args.rate * 1e6)
    sdr.setDCOffsetMode(SOAPY_SDR_RX, 0, args.dc)

    stream = sdr.setupStream(SOAPY_SDR_RX, SOAPY_SDR_CF32, [0, 1])
    mtu = sdr.getStreamMTU(stream)
    b0 = np.empty(mtu, dtype=np.complex64)
    b1 = np.empty(mtu, dtype=np.complex64)

    sdr.activateStream(stream)
    try:
        xcorr = 0j
        p0 = p1 = 0.0
        for _ in range(args.bursts):
            sr = sdr.readStream(stream, [b0, b1], mtu, timeoutUs=500000)
            if sr.ret <= 0:
                continue
            z0 = b0[: sr.ret] - np.mean(b0[: sr.ret])
            z1 = b1[: sr.ret] - np.mean(b1[: sr.ret])
            xcorr += np.vdot(z1, z0)  # sum(z0 * conj(z1))
            p0 += float(np.vdot(z0, z0).real)
            p1 += float(np.vdot(z1, z1).real)

        rho = abs(xcorr) / (np.sqrt(p0 * p1) + 1e-12)
        phase_rad = np.angle(xcorr)
        phase_deg = np.degrees(phase_rad)

        # Demonstrate constructive sum vs spatial null on the last burst
        w_peak = np.exp(1j * phase_rad)
        ratio = np.sqrt(p0 / (p1 + 1e-12))
        w_null = ratio * np.exp(1j * (phase_rad + np.pi))
        y_peak = (z0 + w_peak * z1) / np.sqrt(2.0)
        y_null = (z0 + w_null * z1) / np.sqrt(1.0 + ratio * ratio)

        ref_db = 10.0 * np.log10(np.mean(np.abs(z0) ** 2) + 1e-15)
        pk_db = 10.0 * np.log10(np.mean(np.abs(y_peak) ** 2) + 1e-15)
        nl_db = 10.0 * np.log10(np.mean(np.abs(y_null) ** 2) + 1e-15)

        print(f"Tuned {sdr.getFrequency(SOAPY_SDR_RX, 0)/1e6:.1f} MHz | BW {sdr.getBandwidth(SOAPY_SDR_RX, 0)/1e6:.0f} MHz | {sdr.getSampleRate(SOAPY_SDR_RX, 0)/1e6:.0f} MSps/ch")
        print(f"Zero-lag coherence |rho| = {rho:.4f} | phase = {phase_deg:+.1f} deg")
        print(f"WF0 ref: {ref_db:.1f} dBFS | Auto-Peak: {pk_db:.1f} dBFS ({pk_db - ref_db:+.1f} dB) | Auto-Null: {nl_db:.1f} dBFS ({nl_db - ref_db:+.1f} dB)")
    finally:
        sdr.deactivateStream(stream)
        sdr.closeStream(stream)


if __name__ == "__main__":
    main()
