/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * a9000_rx — Command-line wideband I/Q receiver for the Netgear Nighthawk A9000.
 * Supports single-chain SISO (4,096 samples/burst) and phase-coherent 2x2 MIMO
 * (WF0 + WF1, 2,048 samples/channel/burst).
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

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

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

static const char *sigmf_datatype(a9000_format_t fmt) {
    switch (fmt) {
    case A9000_FMT_CF32:  return "cf32_le";
    case A9000_FMT_CS8:   return "ci8";
    case A9000_FMT_CS16:
    case A9000_FMT_RAW14:
    default:              return "ci16_le";
    }
}

struct ch_accum {
    double sum_i, sum_q, sum_i2, sum_q2;
    double peak_abs;
};

struct rx_writer {
    FILE          *fp_ch0;
    FILE          *fp_ch1;       /* non-NULL in MIMO mode when writing to files */
    bool           stdout_mimo;  /* true if '-o -' in MIMO mode (writes planar [ch0][ch1]) */
    bool           sigmf_interleave; /* true if '-m' in MIMO mode (sample-interleaved Ch0/Ch1) */
    uint8_t       *interleave_buf;
    a9000_format_t fmt;
    bool           mimo;
    bool           compute_stats;
    uint64_t       samples_total; /* per channel */
    struct ch_accum ch[2];
    double         xcorr_re;     /* sum(i0*i1 + q0*q1) */
    double         xcorr_im;     /* sum(q0*i1 - i0*q1) */
    uint64_t       write_bytes;
    int            write_err;
};

static inline void read_iq(const void *base, a9000_format_t fmt, size_t k,
                           double *i_out, double *q_out) {
    if (fmt == A9000_FMT_CF32) {
        const float *p = (const float *)base;
        *i_out = p[k * 2u];
        *q_out = p[k * 2u + 1u];
    } else if (fmt == A9000_FMT_CS8) {
        const int8_t *p = (const int8_t *)base;
        *i_out = (double)p[k * 2u];
        *q_out = (double)p[k * 2u + 1u];
    } else {
        const int16_t *p = (const int16_t *)base;
        *i_out = (double)p[k * 2u];
        *q_out = (double)p[k * 2u + 1u];
    }
}

static int rx_cb(const void *samples, size_t num_samples,
                 const a9000_burst_meta_t *meta, void *user_data) {
    struct rx_writer *w = (struct rx_writer *)user_data;
    const size_t nbytes_ch = num_samples * bytes_per_sample(w->fmt);
    const uint8_t *ch0 = (const uint8_t *)samples;
    const uint8_t *ch1 = (meta && meta->num_channels == 2u) ? (ch0 + nbytes_ch) : NULL;

    if (w->fp_ch0) {
        if (w->sigmf_interleave && ch1 && w->interleave_buf) {
            const size_t bps = bytes_per_sample(w->fmt);
            for (size_t k = 0; k < num_samples; ++k) {
                memcpy(w->interleave_buf + (2u * k) * bps,      ch0 + k * bps, bps);
                memcpy(w->interleave_buf + (2u * k + 1u) * bps, ch1 + k * bps, bps);
            }
            if (fwrite(w->interleave_buf, 1, nbytes_ch * 2u, w->fp_ch0) != nbytes_ch * 2u) {
                w->write_err = errno ? errno : EIO;
                return 1;
            }
            w->write_bytes += nbytes_ch * 2u;
        } else if (w->stdout_mimo && ch1) {
            if (fwrite(ch0, 1, nbytes_ch * 2u, w->fp_ch0) != nbytes_ch * 2u) {
                w->write_err = errno ? errno : EIO;
                return 1;
            }
            w->write_bytes += nbytes_ch * 2u;
        } else {
            if (fwrite(ch0, 1, nbytes_ch, w->fp_ch0) != nbytes_ch) {
                w->write_err = errno ? errno : EIO;
                return 1;
            }
            w->write_bytes += nbytes_ch;
            if (w->fp_ch1 && ch1) {
                if (fwrite(ch1, 1, nbytes_ch, w->fp_ch1) != nbytes_ch) {
                    w->write_err = errno ? errno : EIO;
                    return 1;
                }
                w->write_bytes += nbytes_ch;
            }
        }
    }

    if (w->compute_stats) {
        for (size_t k = 0; k < num_samples; ++k) {
            double i0 = 0.0, q0 = 0.0;
            read_iq(ch0, w->fmt, k, &i0, &q0);
            w->ch[0].sum_i  += i0;
            w->ch[0].sum_q  += q0;
            w->ch[0].sum_i2 += i0 * i0;
            w->ch[0].sum_q2 += q0 * q0;
            double a0 = fmax(fabs(i0), fabs(q0));
            if (a0 > w->ch[0].peak_abs) w->ch[0].peak_abs = a0;

            if (ch1) {
                double i1 = 0.0, q1 = 0.0;
                read_iq(ch1, w->fmt, k, &i1, &q1);
                w->ch[1].sum_i  += i1;
                w->ch[1].sum_q  += q1;
                w->ch[1].sum_i2 += i1 * i1;
                w->ch[1].sum_q2 += q1 * q1;
                double a1 = fmax(fabs(i1), fabs(q1));
                if (a1 > w->ch[1].peak_abs) w->ch[1].peak_abs = a1;

                /* Zero-lag cross-correlation z0 * conj(z1) */
                w->xcorr_re += i0 * i1 + q0 * q1;
                w->xcorr_im += q0 * i1 - i0 * q1;
            }
        }
        w->samples_total += num_samples;
    }

    return g_stop ? 1 : 0;
}

static bool parse_gain(const char *s, a9000_gain_t *out) {
    unsigned lna = 0, lpf = 0, dig = 0;
    if (sscanf(s, "%u,%u,%u", &lna, &lpf, &dig) != 3 ||
        lna > 5u || lpf > 8u || dig > 12u) {
        return false;
    }
    out->lna = (uint8_t)lna;
    out->lpf = (uint8_t)lpf;
    out->digital = (uint8_t)dig;
    return true;
}

static void print_ch_stats(const char *label, const struct ch_accum *a, uint64_t total) {
    double n = (double)total;
    double mi = a->sum_i / n, mq = a->sum_q / n;
    double vi = fmax(0.0, a->sum_i2 / n - mi * mi);
    double vq = fmax(0.0, a->sum_q2 / n - mq * mq);
    double rms_i = sqrt(vi), rms_q = sqrt(vq);
    double rms = sqrt(vi + vq);
    double iq_ratio = (rms_q > 1e-12) ? (rms_i / rms_q) : 0.0;
    fprintf(stderr,
            "[a9000_rx] %s: DC=(%+.4f, %+.4f) RMS=%.4f (I=%.4f Q=%.4f I/Q=%.3f) peak=%.4f\n",
            label, mi, mq, rms, rms_i, rms_q, iq_ratio, a->peak_abs);
}

static void usage(const char *prog) {
    fprintf(stderr,
        "Usage: %s [options]\n"
        "\n"
        "Options:\n"
        "  -f <MHz>          Center frequency in MHz (default: 5210)\n"
        "                    2.4 GHz: 2412-2484 | 5 GHz: 5180-5885 | 6 GHz: 5955-7115\n"
        "  -b <MHz>          RF channel bandwidth: 20, 40, 80, or 160 (default: 80)\n"
        "  -s <MSps>         Per-chain sample rate: 40/80/160/320 (SISO) or 20/40/80/160 (-M) (default: 80)\n"
        "  -M                Enable phase-coherent 2x2 MIMO mode (WF0 + WF1, 2048 samp/ch/burst)\n"
        "  -F <fmt>          Output format: cs16, cf32, cs8, raw14 (default: cs16)\n"
        "  -n <bursts>       Number of bursts (0 = continuous, default: 200)\n"
        "  -g <lna,lpf,dig>  Manual RX gain for Ch0 (and Ch1 in -M unless -G is set): 0..5,0..8,0..12\n"
        "  -G <lna,lpf,dig>  Independent manual RX gain for Ch1 (WF1) in 2x2 MIMO mode\n"
        "  -o <path>         Output file path ('-' for stdout; omit for stats-only benchmark)\n"
        "                    In -M mode, writes Ch0 to <path> and Ch1 to <path>.ch1\n"
        "  -m                Write SigMF 1.2 dataset (<path>.sigmf-data + <path>.sigmf-meta)\n"
        "                    (in -M mode, interleaves Ch0/Ch1 with core:num_channels = 2)\n"
        "  -w <fw_dir>       Directory containing MT7925 stock firmware .bin files\n"
        "  -d <index>        Device index if multiple adapters are attached (default: 0)\n"
        "  -R                Force firmware reload (WFSYS reset) on open\n"
        "  -S                Compute and print I/Q stats (plus MIMO zero-lag coherence in -M)\n"
        "  -h                Show this help\n",
        prog);
}

int main(int argc, char **argv) {
    double freq_mhz = 5210.0;
    double bw_mhz   = 80.0;
    double rate_msps = 80.0;
    bool mimo = false;
    a9000_format_t fmt = A9000_FMT_CS16;
    uint32_t num_bursts = 200u;
    bool use_gain0 = false, use_gain1 = false;
    a9000_gain_t gain0 = {0, 0, 0}, gain1 = {0, 0, 0};
    const char *out_path = NULL;
    bool sigmf = false;
    const char *fw_dir = NULL;
    int dev_idx = 0;
    bool force_reload = false;
    bool do_stats = false;

    int opt;
    while ((opt = getopt(argc, argv, "f:b:s:MF:n:g:G:o:mw:d:RSh")) != -1) {
        switch (opt) {
        case 'f': freq_mhz = atof(optarg); break;
        case 'b': bw_mhz = atof(optarg); break;
        case 's': rate_msps = atof(optarg); break;
        case 'M': mimo = true; break;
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
        case 'g':
            if (!parse_gain(optarg, &gain0)) {
                fprintf(stderr, "Invalid manual gain '%s' (expected lna,lpf,dig with 0..5,0..8,0..12)\n",
                        optarg);
                return 2;
            }
            use_gain0 = true;
            break;
        case 'G':
            if (!parse_gain(optarg, &gain1)) {
                fprintf(stderr, "Invalid Ch1 manual gain '%s' (expected lna,lpf,dig with 0..5,0..8,0..12)\n",
                        optarg);
                return 2;
            }
            use_gain1 = true;
            break;
        case 'o': out_path = optarg; break;
        case 'm': sigmf = true; break;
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
    bool rate_ok = mimo
        ? (rate_hz == 20000000u || rate_hz == 40000000u || rate_hz == 80000000u || rate_hz == 160000000u)
        : (rate_hz == 40000000u || rate_hz == 80000000u || rate_hz == 160000000u || rate_hz == 320000000u);
    if (!rate_ok) {
        fprintf(stderr, "Unsupported sample rate %.1f MSps for %s (use %s)\n",
                rate_msps, mimo ? "2x2 MIMO" : "SISO",
                mimo ? "20, 40, 80, or 160" : "40, 80, 160, or 320");
        return 2;
    }

    FILE *fp_ch0 = NULL, *fp_ch1 = NULL;
    char *ch1_path = NULL;
    char *sigmf_data_path = NULL;
    char *sigmf_meta_path = NULL;
    uint8_t *interleave_buf = NULL;
    bool stdout_mimo = false;
    if (sigmf && (!out_path || strcmp(out_path, "-") == 0)) {
        fprintf(stderr, "SigMF mode (-m) requires a file output path via -o <base>\n");
        return 2;
    }
    if (out_path) {
        if (strcmp(out_path, "-") == 0) {
            fp_ch0 = stdout;
            stdout_mimo = mimo;
        } else if (sigmf) {
            size_t blen = strlen(out_path);
            if (blen > 11 && strcmp(out_path + blen - 11, ".sigmf-data") == 0) blen -= 11;
            else if (blen > 11 && strcmp(out_path + blen - 11, ".sigmf-meta") == 0) blen -= 11;
            sigmf_data_path = malloc(blen + 16u);
            sigmf_meta_path = malloc(blen + 16u);
            if (!sigmf_data_path || !sigmf_meta_path) {
                free(sigmf_data_path); free(sigmf_meta_path); return 1;
            }
            snprintf(sigmf_data_path, blen + 16u, "%.*s.sigmf-data", (int)blen, out_path);
            snprintf(sigmf_meta_path, blen + 16u, "%.*s.sigmf-meta", (int)blen, out_path);
            fp_ch0 = fopen(sigmf_data_path, "wb");
            if (!fp_ch0) {
                fprintf(stderr, "Cannot open SigMF data file '%s': %s\n", sigmf_data_path, strerror(errno));
                free(sigmf_data_path); free(sigmf_meta_path); return 1;
            }
            if (mimo) {
                interleave_buf = malloc(A9000_MIMO_BURST_SAMPLES * 2u * bytes_per_sample(fmt));
                if (!interleave_buf) {
                    fclose(fp_ch0); free(sigmf_data_path); free(sigmf_meta_path); return 1;
                }
            }
        } else {
            fp_ch0 = fopen(out_path, "wb");
            if (!fp_ch0) {
                fprintf(stderr, "Cannot open output file '%s': %s\n", out_path, strerror(errno));
                return 1;
            }
            if (mimo) {
                size_t len = strlen(out_path) + 5u;
                ch1_path = malloc(len);
                if (!ch1_path) { fclose(fp_ch0); return 1; }
                snprintf(ch1_path, len, "%s.ch1", out_path);
                fp_ch1 = fopen(ch1_path, "wb");
                if (!fp_ch1) {
                    fprintf(stderr, "Cannot open Ch1 output file '%s': %s\n",
                            ch1_path, strerror(errno));
                    fclose(fp_ch0);
                    free(ch1_path);
                    return 1;
                }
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
        if (fp_ch0 && fp_ch0 != stdout) fclose(fp_ch0);
        if (fp_ch1) fclose(fp_ch1);
        free(ch1_path);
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

    rc = a9000_set_rx_mode(dev, mimo ? A9000_RX_MIMO_2X2 : A9000_RX_SISO_CH0);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_set_rx_mode failed: %s (%d)\n", a9000_strerror(rc), rc);
        goto cleanup;
    }

    rc = a9000_set_sample_rate(dev, rate_hz);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_set_sample_rate failed: %s (%d)\n", a9000_strerror(rc), rc);
        goto cleanup;
    }

    if (use_gain0) {
        rc = a9000_set_gain_ch(dev, 0u, &gain0);
        if (rc != A9000_OK) {
            fprintf(stderr, "a9000_set_gain_ch(0) failed: %s (%d)\n", a9000_strerror(rc), rc);
            goto cleanup;
        }
        if (mimo && !use_gain1) {
            gain1 = gain0;
            use_gain1 = true;
        }
    }
    if (use_gain1) {
        rc = a9000_set_gain_ch(dev, 1u, &gain1);
        if (rc != A9000_OK) {
            fprintf(stderr, "a9000_set_gain_ch(1) failed: %s (%d)\n", a9000_strerror(rc), rc);
            goto cleanup;
        }
    }

    fprintf(stderr, "[a9000_rx] Tuned %.1f MHz (BW %.0f MHz) @ %.0f MSps | mode=%s | fmt=%s",
            (double)actual_freq / 1e6, (double)a9000_get_bandwidth(dev) / 1e6,
            (double)a9000_get_sample_rate(dev) / 1e6,
            mimo ? "2x2-MIMO" : "SISO", format_name(fmt));
    if (mimo) {
        fprintf(stderr, " | ch0=");
        if (use_gain0) fprintf(stderr, "(%u,%u,%u)", gain0.lna, gain0.lpf, gain0.digital);
        else fprintf(stderr, "AGC");
        fprintf(stderr, " ch1=");
        if (use_gain1) fprintf(stderr, "(%u,%u,%u)", gain1.lna, gain1.lpf, gain1.digital);
        else fprintf(stderr, "AGC");
    } else {
        fprintf(stderr, " | gain=%s", use_gain0 ? "manual" : "auto-AGC");
        if (use_gain0) fprintf(stderr, "(lna=%u,lpf=%u,dig=%u)", gain0.lna, gain0.lpf, gain0.digital);
    }
    fprintf(stderr, " | bursts=%u%s\n", num_bursts, num_bursts == 0 ? " (continuous)" : "");
    if (fp_ch1 && ch1_path) {
        fprintf(stderr, "[a9000_rx] MIMO output files: Ch0='%s', Ch1='%s'\n", out_path, ch1_path);
    }

    struct rx_writer w;
    memset(&w, 0, sizeof(w));
    w.fp_ch0 = fp_ch0;
    w.fp_ch1 = fp_ch1;
    w.stdout_mimo = stdout_mimo;
    w.sigmf_interleave = sigmf && mimo;
    w.interleave_buf = interleave_buf;
    w.fmt = fmt;
    w.mimo = mimo;
    w.compute_stats = do_stats;

    char start_iso[32] = "1970-01-01T00:00:00Z";
    if (sigmf) {
        time_t now_s = time(NULL);
        struct tm gtm;
        gmtime_r(&now_s, &gtm);
        strftime(start_iso, sizeof(start_iso), "%Y-%m-%dT%H:%M:%SZ", &gtm);
    }

    a9000_stats_t st;
    memset(&st, 0, sizeof(st));
    uint64_t t0 = now_us();
    rc = a9000_stream_rx(dev, fmt, num_bursts, rx_cb, &w, &st);
    uint64_t dt_us = now_us() - t0;
    double dt_s = (dt_us > 0) ? ((double)dt_us / 1e6) : 1e-6;

    if (sigmf && sigmf_meta_path && !w.write_err) {
        FILE *fm = fopen(sigmf_meta_path, "w");
        if (fm) {
            fprintf(fm,
                "{\n"
                "  \"global\": {\n"
                "    \"core:datatype\": \"%s\",\n"
                "    \"core:sample_rate\": %u,\n"
                "    \"core:num_channels\": %u,\n"
                "    \"core:version\": \"1.2.0\",\n"
                "    \"core:hw\": \"Netgear Nighthawk A9000 (MediaTek MT7925U Connac 3)\",\n"
                "    \"core:recorder\": \"a9000_rx\",\n"
                "    \"core:description\": \"a9000-sdr %s Mode-1 ICAP capture (%llu bursts, %llu samples/ch)\",\n"
                "    \"a9000:rf_bandwidth_hz\": %u,\n"
                "    \"a9000:burst_count\": %llu,\n"
                "    \"a9000:seq_dropped\": %llu,\n"
                "    \"a9000:agc\": [%s, %s],\n"
                "    \"a9000:gain\": [[%u, %u, %u], [%u, %u, %u]]\n"
                "  },\n"
                "  \"captures\": [\n"
                "    {\n"
                "      \"core:sample_start\": 0,\n"
                "      \"core:frequency\": %llu,\n"
                "      \"core:datetime\": \"%s\"\n"
                "    }\n"
                "  ],\n"
                "  \"annotations\": []\n"
                "}\n",
                sigmf_datatype(fmt),
                a9000_get_sample_rate(dev),
                mimo ? 2u : 1u,
                mimo ? "2x2 phase-coherent MIMO" : "SISO",
                (unsigned long long)st.bursts_rx,
                (unsigned long long)st.samples_rx,
                a9000_get_bandwidth(dev),
                (unsigned long long)st.bursts_rx,
                (unsigned long long)st.seq_dropped,
                use_gain0 ? "false" : "true",
                use_gain1 ? "false" : "true",
                gain0.lna, gain0.lpf, gain0.digital,
                gain1.lna, gain1.lpf, gain1.digital,
                (unsigned long long)actual_freq,
                start_iso);
            fclose(fm);
            fprintf(stderr, "[a9000_rx] SigMF dataset written: '%s' + '%s'\n",
                    sigmf_data_path, sigmf_meta_path);
        }
    }

    fprintf(stderr,
            "[a9000_rx] Done (%s): bursts=%llu (mcu=%u, seq_ok=%llu, drop=%llu, spins=%u) "
            "samples=%llu%s in %.3fs (%.1f bursts/s, %.2f MSps/ch eff, %.2f MB/s USB)\n",
            a9000_strerror(rc),
            (unsigned long long)st.bursts_rx, st.mcu_sent,
            (unsigned long long)st.seq_ok, (unsigned long long)st.seq_dropped,
            st.mcu_alloc_spins, (unsigned long long)st.samples_rx,
            mimo ? "/ch" : "", dt_s,
            (double)st.bursts_rx / dt_s,
            (double)st.samples_rx / dt_s / 1e6,
            (double)st.usb_bytes / dt_s / 1e6);

    if (w.write_err) {
        fprintf(stderr, "[a9000_rx] Write error: %s\n", strerror(w.write_err));
        rc = A9000_ERR_USB;
    }

    if (w.compute_stats && w.samples_total > 0) {
        if (!mimo) {
            print_ch_stats("Stats", &w.ch[0], w.samples_total);
        } else {
            print_ch_stats("Ch0 (WF0)", &w.ch[0], w.samples_total);
            print_ch_stats("Ch1 (WF1)", &w.ch[1], w.samples_total);
            double n = (double)w.samples_total;
            double mi0 = w.ch[0].sum_i / n, mq0 = w.ch[0].sum_q / n;
            double mi1 = w.ch[1].sum_i / n, mq1 = w.ch[1].sum_q / n;
            double p0 = fmax(0.0, (w.ch[0].sum_i2 / n - mi0 * mi0) + (w.ch[0].sum_q2 / n - mq0 * mq0));
            double p1 = fmax(0.0, (w.ch[1].sum_i2 / n - mi1 * mi1) + (w.ch[1].sum_q2 / n - mq1 * mq1));
            double cov_re = (w.xcorr_re / n) - (mi0 * mi1 + mq0 * mq1);
            double cov_im = (w.xcorr_im / n) - (mq0 * mi1 - mi0 * mq1);
            double denom = sqrt(p0 * p1);
            double rho = (denom > 1e-12) ? (hypot(cov_re, cov_im) / denom) : 0.0;
            double phase_deg = atan2(cov_im, cov_re) * (180.0 / M_PI);
            fprintf(stderr,
                    "[a9000_rx] MIMO zero-lag coherence: |rho|=%.4f  phase=%+.2f deg (lag=0)\n",
                    rho, phase_deg);
        }
    }

cleanup:
    g_dev = NULL;
    a9000_close(dev);
    if (fp_ch0 && fp_ch0 != stdout) fclose(fp_ch0);
    if (fp_ch1) fclose(fp_ch1);
    free(ch1_path);
    free(sigmf_data_path);
    free(sigmf_meta_path);
    free(interleave_buf);
    return (rc == A9000_OK) ? 0 : 1;
}
