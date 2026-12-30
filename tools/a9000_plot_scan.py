#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Kitchen Sink Labs
"""
a9000_plot_scan.py — Plot panoramic tri-band spectrum & waterfall PNGs from a9000_scan CSV output.
"""

import argparse
import csv
from collections import defaultdict
import numpy as np


def main() -> int:
    ap = argparse.ArgumentParser(description="Plot a9000_scan panoramic CSV.")
    ap.add_argument("csv_path", help="Input CSV produced by a9000_scan -o")
    ap.add_argument("-o", "--out", default="panoramic_spectrum.png", help="Output PNG path")
    ap.add_argument("--title", default="Netgear Nighthawk A9000 — Tri-Band Panoramic Spectrum")
    args = ap.parse_args()

    bands = defaultdict(lambda: defaultdict(list))
    with open(args.csv_path, newline="") as f:
        r = csv.DictReader(f)
        for row in r:
            sw = int(row["sweep"])
            b = row["band"]
            bands[b][sw].append((float(row["freq_mhz"]), float(row["avg_db"]), float(row["max_db"])))

    order = [b for b in ("2.4G", "5G", "6G") if b in bands]
    if not order:
        raise SystemExit("No data rows found in CSV.")

    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({
        "figure.facecolor": "#0d1117",
        "axes.facecolor": "#161b22",
        "axes.edgecolor": "#30363d",
        "axes.labelcolor": "#c9d1d9",
        "text.color": "#e6edf3",
        "xtick.color": "#8b949e",
        "ytick.color": "#8b949e",
        "grid.color": "#21262d",
    })

    fig, axes = plt.subplots(len(order), 1, figsize=(12, 3.3 * len(order)), dpi=140)
    if len(order) == 1:
        axes = [axes]

    colors = {"2.4G": "#3fb950", "5G": "#58a6ff", "6G": "#d2a8ff"}
    for ax, b in zip(axes, order):
        sw_list = sorted(bands[b].keys())
        # Aggregate across all sweeps: average of avg_db and max-hold of max_db
        by_f_avg = defaultdict(list)
        by_f_max = defaultdict(list)
        for sw in sw_list:
            for fm, avg_db, max_db in bands[b][sw]:
                key = round(fm, 2)
                by_f_avg[key].append(avg_db)
                by_f_max[key].append(max_db)
        freqs = np.array(sorted(by_f_avg.keys()))
        avgs = np.array([float(np.mean(by_f_avg[f])) for f in freqs])
        maxs = np.array([float(np.max(by_f_max[f])) for f in freqs])
        f_min, f_max = float(freqs[0]), float(freqs[-1])
        floor_db = float(np.min(avgs)) - 3.0

        # Insert NaN breaks across un-scanned frequency gaps (e.g., 5 GHz UNII-2C radar gap)
        gaps = np.where(np.diff(freqs) > 5.0)[0]
        if len(gaps) > 0:
            freqs = np.insert(freqs, gaps + 1, np.nan)
            avgs = np.insert(avgs, gaps + 1, np.nan)
            maxs = np.insert(maxs, gaps + 1, np.nan)

        ax.plot(freqs, maxs, color="#f78166", linewidth=0.75, alpha=0.85, label="Max Hold")
        ax.plot(freqs, avgs, color=colors.get(b, "#58a6ff"), linewidth=1.0, label="Average")
        ax.fill_between(freqs, floor_db, avgs, color=colors.get(b, "#58a6ff"), alpha=0.14)
        ax.set_title(f"{b} Band ({f_min:.0f}–{f_max:.0f} MHz, {len(sw_list)} sweep{'s' if len(sw_list)!=1 else ''})",
                     loc="left", fontsize=11, fontweight="bold")
        ax.set_xlabel("Frequency (MHz)")
        ax.set_ylabel("Power (dBFS/bin)")
        ax.grid(True, alpha=0.5)
        ax.legend(loc="upper right", frameon=True, facecolor="#0d1117", edgecolor="#30363d", fontsize=8.5)

    fig.suptitle(args.title, fontsize=13, fontweight="bold", y=0.995)
    fig.tight_layout(rect=[0, 0, 1, 0.97])
    fig.savefig(args.out)
    print(f"Saved panoramic plot to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
