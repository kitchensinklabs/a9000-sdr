#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Kitchen Sink Labs
"""Offline functional tests for tools/a9000_spectrum.py and tools/a9000_plot_scan.py."""

import importlib.util
import math
import os
import subprocess
import sys
import tempfile
import numpy as np

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def test_spectrum_cli() -> None:
    with tempfile.TemporaryDirectory() as td:
        iq_path = os.path.join(td, "tone.cf32")
        n = 8192
        fs_mhz = 80.0
        fc_mhz = 5210.0
        offset_mhz = 10.0  # tone at 5220.0 MHz
        t = np.arange(n, dtype=np.float64)
        z = (0.5 * np.exp(1j * 2.0 * math.pi * (offset_mhz / fs_mhz) * t)).astype(np.complex64)
        z.tofile(iq_path)

        out = subprocess.check_output(
            [
                sys.executable,
                os.path.join(REPO, "tools", "a9000_spectrum.py"),
                iq_path,
                "-F", "cf32",
                "-f", str(fc_mhz),
                "-s", str(fs_mhz),
                "--fft", "1024",
            ],
            text=True,
        )
        assert "5220.0" in out or "5220." in out, f"Expected peak near 5220 MHz, got:\n{out}"


def test_plot_scan_cli() -> None:
    if importlib.util.find_spec("matplotlib") is None:
        print("Skipping a9000_plot_scan.py PNG test (matplotlib not installed).")
        return

    with tempfile.TemporaryDirectory() as td:
        csv_path = os.path.join(td, "scan.csv")
        png_path = os.path.join(td, "scan.png")
        with open(csv_path, "w") as f:
            f.write("sweep,band,freq_mhz,avg_db,max_db\n")
            for sw in (0, 1):
                for fm in np.linspace(2402.0, 2484.0, 64):
                    f.write(f"{sw},2.4G,{fm:.2f},-50.0,-42.0\n")
                # Include explicit 5 GHz UNII-2C gap (5330..5490 MHz) to exercise NaN splitting
                for fm in list(np.linspace(5170.0, 5330.0, 32)) + list(np.linspace(5490.0, 5895.0, 64)):
                    f.write(f"{sw},5G,{fm:.2f},-62.0,-55.0\n")
                for fm in np.linspace(5945.0, 7065.0, 96):
                    f.write(f"{sw},6G,{fm:.2f},-68.0,-60.0\n")

        env = dict(os.environ)
        env["MPLCONFIGDIR"] = td
        subprocess.check_call(
            [sys.executable, os.path.join(REPO, "tools", "a9000_plot_scan.py"), csv_path, "-o", png_path],
            env=env,
        )
        data = open(png_path, "rb").read()
        assert data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) > 10000


if __name__ == "__main__":
    test_spectrum_cli()
    test_plot_scan_cli()
    print("All a9000-sdr Python tool tests passed.")
