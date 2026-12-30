/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * a9000_rx — Command-line wideband I/Q receiver for the Netgear Nighthawk A9000.
 */
#define _GNU_SOURCE
#include "a9000sdr.h"
#include <errno.h>
#include <getopt.h>
#include <math.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static a9000_dev_t *g_dev = NULL;
static volatile sig_atomic_t g_stop = 0;

static void on_sigint(int sig) {
    (void)sig;
    g_stop = 1;
    if (g_dev) a9000_stop_rx(g_dev);
}

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
}

static size_t bytes_per_sample(a9000_format_t fmt) {
    switch (fmt) {
    case A9000_FMT_CF32:  return 8u;
    case A9000_FMT_CS16:  return 4u;
    case A9000_FMT_RAW14: return 4u;
    case A9000_FMT_CS8:   return 2u;
    default:              return 4u;
    }
}

static const char *format_name(a9000_format_t fmt) {
    switch (fmt) {
    case A9000_FMT_CF32:  return "cf32";
    case A9000_FMT_CS16:  return "cs16";
    case A9000_FMT_RAW14: return "raw14";
    case A9000_FMT_CS8:   return "cs8";
    default:              return "unknown";
    }
}

struct rx_writer {
    FILE          *fp;
    a9000_format_t fmt;
    bool           compute_stats;
    uint64_t       samples_total;
    double         sum_i, sum_q, sum_i2, sum_q2;
    double         peak_abs;
    uint64_t       write_bytes;
    int            write_err;
};

static int rx_cb(const void *samples, size_t num_samples,
                 const a9000_burst_meta_t *meta, void *user_data) {
    (void)meta;
    struct rx_writer *w = (struct rx_writer *)user_data;

    if (w->fp) {
        size_t nbytes = num_samples * bytes_per_sample(w->fmt);
        if (fwrite(samples, 1, nbytes, w->fp) != nbytes) {
            w->write_err = errno ? errno : EIO;
            return 1;
        }
        w->write_bytes += nbytes;
    }

    if (w->compute_stats) {
        if (w->fmt == A9000_FMT_CF32) {
            const float *p = (const float *)samples;
            for (size_t k = 0; k < num_samples; ++k) {
                double i = p[k * 2], q = p[k * 2 + 1];
                w->sum_i += i; w->sum_q += q;
                w->sum_i2 += i * i; w->sum_q2 += q * q;
                double a = fmax(fabs(i), fabs(q));
                if (a > w->peak_abs) w->peak_abs = a;
            }
        } else if (w->fmt == A9000_FMT_CS8) {
            const int8_t *p = (const int8_t *)samples;
            for (size_t k = 0; k < num_samples; ++k) {
                double i = (double)p[k * 2], q = (double)p[k * 2 + 1];
                w->sum_i += i; w->sum_q += q;
                w->sum_i2 += i * i; w->sum_q2 += q * q;
                double a = fmax(fabs(i), fabs(q));
                if (a > w->peak_abs) w->peak_abs = a;
            }
        } else {
            const int16_t *p = (const int16_t *)samples;
            for (size_t k = 0; k < num_samples; ++k) {
                double i = (double)p[k * 2], q = (double)p[k * 2 + 1];
                w->sum_i += i; w->sum_q += q;
                w->sum_i2 += i * i; w->sum_q2 += q * q;
                double a = fmax(fabs(i), fabs(q));
                if (a > w->peak_abs) w->peak_abs = a;
            }
        }
        w->samples_total += num_samples;
    }

    return g_stop ? 1 : 0;
}

static void usage(const char *prog) {
    fprintf(stderr,
        "Usage: %s [options]\n"
        "\n"
        "Options:\n"
        "  -f <MHz>          Center frequency in MHz (default: 5210)\n"
        "                    2.4 GHz: 2412-2484 | 5 GHz: 5180-5885 | 6 GHz: 5955-7115\n"
        "  -b <MHz>          RF channel bandwidth: 20, 40, 80, or 160 (default: 80)\n"
        "  -s <MSps>         ICAP ADC sample rate: 40, 80, 160, or 320 (default: 80)\n"
        "  -F <fmt>          Output format: cs16, cf32, cs8, raw14 (default: cs16)\n"
        "  -n <bursts>       Number of 4096-sample bursts (0 = continuous, default: 200)\n"
        "  -g <lna,lpf,dig>  Manual RX gain: LNA 0..5, LPF 0..8, DIG 0..12 (default: auto AGC)\n"
        "  -o <path>         Output file path ('-' for stdout; omit for stats-only benchmark)\n"
        "  -w <fw_dir>       Directory containing MT7925 stock firmware .bin files\n"
        "  -d <index>        Device index if multiple A9000 adapters are attached (default: 0)\n"
        "  -R                Force firmware reload (WFSYS reset) on open\n"
        "  -S                Compute and print I/Q DC / RMS / balance statistics\n"
        "  -h                Show this help\n",
        prog);
}

int main(int argc, char **argv) {
    double freq_mhz = 5210.0;
    double bw_mhz   = 80.0;
    double rate_msps = 80.0;
    a9000_format_t fmt = A9000_FMT_CS16;
    uint32_t num_bursts = 200u;
    bool use_manual_gain = false;
    a9000_gain_t gain = {0, 0, 0};
    const char *out_path = NULL;
    const char *fw_dir = NULL;
    int dev_idx = 0;
    bool force_reload = false;
    bool do_stats = false;

    int opt;
    while ((opt = getopt(argc, argv, "f:b:s:F:n:g:o:w:d:RSh")) != -1) {
        switch (opt) {
        case 'f': freq_mhz = atof(optarg); break;
        case 'b': bw_mhz = atof(optarg); break;
        case 's': rate_msps = atof(optarg); break;
        case 'F':
            if (strcmp(optarg, "cs16") == 0) fmt = A9000_FMT_CS16;
            else if (strcmp(optarg, "cf32") == 0) fmt = A9000_FMT_CF32;
            else if (strcmp(optarg, "cs8") == 0) fmt = A9000_FMT_CS8;
            else if (strcmp(optarg, "raw14") == 0) fmt = A9000_FMT_RAW14;
            else {
                fprintf(stderr, "Unknown format '%s' (expected cs16|cf32|cs8|raw14)\n", optarg);
                return 2;
            }
            break;
        case 'n': num_bursts = (uint32_t)strtoul(optarg, NULL, 10); break;
        case 'g': {
            unsigned lna = 0, lpf = 0, dig = 0;
            if (sscanf(optarg, "%u,%u,%u", &lna, &lpf, &dig) != 3 ||
                lna > 5u || lpf > 8u || dig > 12u) {
                fprintf(stderr, "Invalid manual gain '%s' (expected lna,lpf,dig with 0..5,0..8,0..12)\n",
                        optarg);
                return 2;
            }
            gain.lna = (uint8_t)lna;
            gain.lpf = (uint8_t)lpf;
            gain.digital = (uint8_t)dig;
            use_manual_gain = true;
            break;
        }
        case 'o': out_path = optarg; break;
        case 'w': fw_dir = optarg; break;
        case 'd': dev_idx = atoi(optarg); break;
        case 'R': force_reload = true; break;
        case 'S': do_stats = true; break;
        case 'h':
        default:
            usage(argv[0]);
            return (opt == 'h') ? 0 : 2;
        }
    }

    uint32_t rate_hz = (uint32_t)llround(rate_msps * 1e6);
    if (rate_hz != 40000000u && rate_hz != 80000000u &&
        rate_hz != 160000000u && rate_hz != 320000000u) {
        fprintf(stderr, "Unsupported sample rate %.1f MSps (use 40, 80, 160, or 320)\n", rate_msps);
        return 2;
    }

    FILE *fp = NULL;
    if (out_path) {
        if (strcmp(out_path, "-") == 0) {
            fp = stdout;
        } else {
            fp = fopen(out_path, "wb");
            if (!fp) {
                fprintf(stderr, "Cannot open output file '%s': %s\n", out_path, strerror(errno));
                return 1;
            }
        }
    } else {
        do_stats = true;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigint;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);

    a9000_dev_t *dev = NULL;
    int rc = a9000_open(&dev, dev_idx, fw_dir, force_reload);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_open failed: %s (%d)\n", a9000_strerror(rc), rc);
        if (fp && fp != stdout) fclose(fp);
        return 1;
    }
    g_dev = dev;

    uint64_t actual_freq = 0;
    rc = a9000_set_frequency(dev, (uint64_t)llround(freq_mhz * 1e6),
                             (uint32_t)llround(bw_mhz * 1e6), &actual_freq);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_set_frequency failed: %s (%d)\n", a9000_strerror(rc), rc);
        goto cleanup;
    }

    rc = a9000_set_sample_rate(dev, rate_hz);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_set_sample_rate failed: %s (%d)\n", a9000_strerror(rc), rc);
        goto cleanup;
    }

    if (use_manual_gain) {
        rc = a9000_set_gain(dev, &gain);
        if (rc != A9000_OK) {
            fprintf(stderr, "a9000_set_gain failed: %s (%d)\n", a9000_strerror(rc), rc);
            goto cleanup;
        }
    }

    fprintf(stderr, "[a9000_rx] Tuned %.1f MHz (BW %.0f MHz) @ %.0f MSps | fmt=%s | gain=%s",
            (double)actual_freq / 1e6, (double)a9000_get_bandwidth(dev) / 1e6,
            (double)a9000_get_sample_rate(dev) / 1e6, format_name(fmt),
            use_manual_gain ? "manual" : "auto-AGC");
    if (use_manual_gain) {
        fprintf(stderr, "(lna=%u,lpf=%u,dig=%u)", gain.lna, gain.lpf, gain.digital);
    }
    fprintf(stderr, " | bursts=%u%s\n", num_bursts, num_bursts == 0 ? " (continuous)" : "");

    struct rx_writer w;
    memset(&w, 0, sizeof(w));
    w.fp = fp;
    w.fmt = fmt;
    w.compute_stats = do_stats;

    a9000_stats_t st;
    memset(&st, 0, sizeof(st));
    uint64_t t0 = now_us();
    rc = a9000_stream_rx(dev, fmt, num_bursts, rx_cb, &w, &st);
    uint64_t dt_us = now_us() - t0;
    double dt_s = (dt_us > 0) ? ((double)dt_us / 1e6) : 1e-6;

    fprintf(stderr,
            "[a9000_rx] Done (%s): bursts=%llu (mcu=%u, seq_ok=%llu, drop=%llu, spins=%u) "
            "samples=%llu in %.3fs (%.1f bursts/s, %.2f MSps eff, %.2f MB/s USB)\n",
            a9000_strerror(rc),
            (unsigned long long)st.bursts_rx, st.mcu_sent,
            (unsigned long long)st.seq_ok, (unsigned long long)st.seq_dropped,
            st.mcu_alloc_spins, (unsigned long long)st.samples_rx, dt_s,
            (double)st.bursts_rx / dt_s,
            (double)st.samples_rx / dt_s / 1e6,
            (double)st.usb_bytes / dt_s / 1e6);

    if (w.write_err) {
        fprintf(stderr, "[a9000_rx] Write error: %s\n", strerror(w.write_err));
        rc = A9000_ERR_USB;
    }

    if (w.compute_stats && w.samples_total > 0) {
        double n = (double)w.samples_total;
        double mi = w.sum_i / n, mq = w.sum_q / n;
        double vi = fmax(0.0, w.sum_i2 / n - mi * mi);
        double vq = fmax(0.0, w.sum_q2 / n - mq * mq);
        double rms_i = sqrt(vi), rms_q = sqrt(vq);
        double rms = sqrt(vi + vq);
        double iq_ratio = (rms_q > 1e-12) ? (rms_i / rms_q) : 0.0;
        fprintf(stderr,
                "[a9000_rx] Stats: DC=(%+.4f, %+.4f) RMS=%.4f (I=%.4f Q=%.4f I/Q=%.3f) peak=%.4f\n",
                mi, mq, rms, rms_i, rms_q, iq_ratio, w.peak_abs);
    }

cleanup:
    g_dev = NULL;
    a9000_close(dev);
    if (fp && fp != stdout) fclose(fp);
    return (rc == A9000_OK) ? 0 : 1;
}
