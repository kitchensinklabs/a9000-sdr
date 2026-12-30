/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * a9000_scan — Sub-second tri-band (2.4 / 5 / 6 GHz) panoramic spectrum scanner
 * and live ANSI waterfall viewer for the Netgear Nighthawk A9000 (MT7925U).
 */
#define _GNU_SOURCE
#include "a9000sdr.h"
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

static volatile sig_atomic_t g_stop = 0;
static a9000_dev_t *g_dev = NULL;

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

/* In-place radix-2 Cooley-Tukey FFT (N must be power of two) */
static void fft_radix2(float *re, float *im, size_t n) {
    for (size_t i = 1, j = 0; i < n; ++i) {
        size_t bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float tr = re[i]; re[i] = re[j]; re[j] = tr;
            float ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    for (size_t len = 2; len <= n; len <<= 1) {
        double ang = -2.0 * M_PI / (double)len;
        float wlen_r = (float)cos(ang);
        float wlen_i = (float)sin(ang);
        for (size_t i = 0; i < n; i += len) {
            float wr = 1.0f, wi = 0.0f;
            for (size_t j = 0; j < len / 2; ++j) {
                float ur = re[i + j], ui = im[i + j];
                float vr = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
                float vi = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
                re[i + j]           = ur + vr;
                im[i + j]           = ui + vi;
                re[i + j + len / 2] = ur - vr;
                im[i + j + len / 2] = ui - vi;
                float nwr = wr * wlen_r - wi * wlen_i;
                wi = wr * wlen_i + wi * wlen_r;
                wr = nwr;
            }
        }
    }
}

struct hop_spec {
    const char *band_name;
    double      center_mhz;
    double      bw_mhz;
    uint32_t    rate_hz;
    double      keep_lo_mhz;
    double      keep_hi_mhz;
};

static const struct hop_spec kHops2G[] = {
    {"2.4G", 2422.0, 40.0,  80000000u, 2402.0, 2442.0},
    {"2.4G", 2462.0, 40.0,  80000000u, 2442.0, 2484.0},
};

static const struct hop_spec kHops5G[] = {
    {"5G",   5250.0, 160.0, 160000000u, 5170.0, 5330.0},
    {"5G",   5570.0, 160.0, 160000000u, 5490.0, 5650.0},
    {"5G",   5690.0,  80.0,  80000000u, 5650.0, 5730.0},
    {"5G",   5815.0, 160.0, 160000000u, 5735.0, 5895.0},
};

static const struct hop_spec kHops6G[] = {
    {"6G",   6025.0, 160.0, 160000000u, 5945.0, 6105.0},
    {"6G",   6185.0, 160.0, 160000000u, 6105.0, 6265.0},
    {"6G",   6345.0, 160.0, 160000000u, 6265.0, 6425.0},
    {"6G",   6505.0, 160.0, 160000000u, 6425.0, 6585.0},
    {"6G",   6665.0, 160.0, 160000000u, 6585.0, 6745.0},
    {"6G",   6825.0, 160.0, 160000000u, 6745.0, 6905.0},
    {"6G",   6985.0, 160.0, 160000000u, 6905.0, 7065.0},
};

struct fft_acc {
    size_t  nfft;
    float  *win;
    double  win_norm;
    double *psd_avg;
    double *psd_max;
    float  *re;
    float  *im;
    uint64_t frames;
};

static int hop_rx_cb(const void *samples, size_t num_samples,
                     const a9000_burst_meta_t *meta, void *ud) {
    (void)meta;
    struct fft_acc *acc = (struct fft_acc *)ud;
    const float *iq = (const float *)samples;
    size_t nfft = acc->nfft;

    /* Remove burst DC before windowing */
    double mi = 0.0, mq = 0.0;
    for (size_t k = 0; k < num_samples; ++k) {
        mi += iq[k * 2];
        mq += iq[k * 2 + 1];
    }
    float dci = (float)(mi / (double)num_samples);
    float dcq = (float)(mq / (double)num_samples);

    size_t segs = num_samples / nfft;
    for (size_t s = 0; s < segs; ++s) {
        const float *base = iq + s * nfft * 2;
        for (size_t k = 0; k < nfft; ++k) {
            acc->re[k] = (base[k * 2]     - dci) * acc->win[k];
            acc->im[k] = (base[k * 2 + 1] - dcq) * acc->win[k];
        }
        fft_radix2(acc->re, acc->im, nfft);
        for (size_t k = 0; k < nfft; ++k) {
            size_t sh = (k + nfft / 2) & (nfft - 1);
            double p = ((double)acc->re[sh] * acc->re[sh] +
                        (double)acc->im[sh] * acc->im[sh]) / acc->win_norm;
            acc->psd_avg[k] += p;
            if (p > acc->psd_max[k]) acc->psd_max[k] = p;
        }
        acc->frames++;
    }
    return g_stop ? 1 : 0;
}

static void render_waterfall_row(const double *db, size_t n, double db_min, double db_max,
                                 bool ansi_color, int width) {
    /* Shade ramp from noise floor to peak */
    static const char *ramp = " .:-=+*#%@";
    static const int colors[] = {236, 17, 19, 27, 39, 46, 118, 226, 208, 196};
    for (int col = 0; col < width; ++col) {
        size_t i0 = (size_t)col * n / (size_t)width;
        size_t i1 = (size_t)(col + 1) * n / (size_t)width;
        if (i1 <= i0) i1 = i0 + 1;
        if (i1 > n) i1 = n;
        double mx = -200.0;
        for (size_t i = i0; i < i1; ++i) {
            if (db[i] > mx) mx = db[i];
        }
        double norm = (mx - db_min) / fmax(1.0, db_max - db_min);
        int idx = (int)llround(norm * 9.0);
        if (idx < 0) idx = 0;
        if (idx > 9) idx = 9;
        if (ansi_color) {
            printf("\033[38;5;%dm%c", colors[idx], ramp[idx]);
        } else {
            putchar(ramp[idx]);
        }
    }
    if (ansi_color) printf("\033[0m");
}

static void usage(const char *prog) {
    fprintf(stderr,
        "Usage: %s [options]\n"
        "\n"
        "Options:\n"
        "  -B <band>         Band to scan: 2g, 5g, 6g, or all (default: all)\n"
        "  -n <bursts>       Bursts per hop (default: 32)\n"
        "  -l <sweeps>       Number of sweeps (0 = continuous waterfall, default: 1)\n"
        "  -N <nfft>         FFT size per burst: 256, 512, 1024 (default: 512)\n"
        "  -g <lna,lpf,dig>  Manual RX gain (default: auto AGC)\n"
        "  -o <csv_path>     Write full stitched spectrum CSV (freq_mhz,avg_db,max_db,band)\n"
        "  -w <fw_dir>       Directory containing MT7925 stock firmware .bin files\n"
        "  -C                Disable ANSI 256-color waterfall output\n"
        "  -W <cols>         Waterfall width in columns (default: 80)\n"
        "  -h                Show this help\n",
        prog);
}

int main(int argc, char **argv) {
    const char *band = "all";
    uint32_t bursts_per_hop = 32u;
    int sweeps = 1;
    size_t nfft = 512u;
    bool use_manual_gain = false;
    a9000_gain_t gain = {0, 0, 0};
    const char *csv_path = NULL;
    const char *fw_dir = NULL;
    bool ansi_color = true;
    int wf_width = 80;

    int opt;
    while ((opt = getopt(argc, argv, "B:n:l:N:g:o:w:CW:h")) != -1) {
        switch (opt) {
        case 'B': band = optarg; break;
        case 'n': bursts_per_hop = (uint32_t)strtoul(optarg, NULL, 10); break;
        case 'l': sweeps = atoi(optarg); break;
        case 'N': nfft = (size_t)strtoul(optarg, NULL, 10); break;
        case 'g': {
            unsigned lna, lpf, dig;
            if (sscanf(optarg, "%u,%u,%u", &lna, &lpf, &dig) != 3 ||
                lna > 5u || lpf > 8u || dig > 12u) {
                fprintf(stderr, "Invalid gain '%s'\n", optarg);
                return 2;
            }
            gain.lna = (uint8_t)lna; gain.lpf = (uint8_t)lpf; gain.digital = (uint8_t)dig;
            use_manual_gain = true;
            break;
        }
        case 'o': csv_path = optarg; break;
        case 'w': fw_dir = optarg; break;
        case 'C': ansi_color = false; break;
        case 'W': wf_width = atoi(optarg); break;
        case 'h':
        default:
            usage(argv[0]);
            return (opt == 'h') ? 0 : 2;
        }
    }

    if (nfft != 256u && nfft != 512u && nfft != 1024u) {
        fprintf(stderr, "FFT size must be 256, 512, or 1024\n");
        return 2;
    }
    if (bursts_per_hop == 0) bursts_per_hop = 16u;
    if (wf_width < 20) wf_width = 20;
    if (wf_width > 200) wf_width = 200;

    /* Build hop list */
    struct hop_spec hops[16];
    size_t nhops = 0;
    bool inc_2g = (strcmp(band, "all") == 0 || strcmp(band, "2g") == 0);
    bool inc_5g = (strcmp(band, "all") == 0 || strcmp(band, "5g") == 0);
    bool inc_6g = (strcmp(band, "all") == 0 || strcmp(band, "6g") == 0);
    if (!inc_2g && !inc_5g && !inc_6g) {
        fprintf(stderr, "Unknown band '%s' (expected 2g|5g|6g|all)\n", band);
        return 2;
    }
    if (inc_2g) for (size_t i = 0; i < sizeof(kHops2G)/sizeof(kHops2G[0]); ++i) hops[nhops++] = kHops2G[i];
    if (inc_5g) for (size_t i = 0; i < sizeof(kHops5G)/sizeof(kHops5G[0]); ++i) hops[nhops++] = kHops5G[i];
    if (inc_6g) for (size_t i = 0; i < sizeof(kHops6G)/sizeof(kHops6G[0]); ++i) hops[nhops++] = kHops6G[i];

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigint;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);

    a9000_dev_t *dev = NULL;
    int rc = a9000_open(&dev, 0, fw_dir, false);
    if (rc != A9000_OK) {
        fprintf(stderr, "a9000_open failed: %s (%d)\n", a9000_strerror(rc), rc);
        return 1;
    }
    g_dev = dev;

    struct fft_acc acc;
    memset(&acc, 0, sizeof(acc));
    acc.nfft = nfft;
    acc.win     = malloc(nfft * sizeof(float));
    acc.psd_avg = malloc(nfft * sizeof(double));
    acc.psd_max = malloc(nfft * sizeof(double));
    acc.re      = malloc(nfft * sizeof(float));
    acc.im      = malloc(nfft * sizeof(float));
    for (size_t k = 0; k < nfft; ++k) {
        acc.win[k] = 0.5f * (1.0f - cosf((float)(2.0 * M_PI * (double)k / (double)(nfft - 1))));
        acc.win_norm += (double)acc.win[k] * acc.win[k];
    }

    size_t max_bins = nhops * nfft;
    double *out_freq = malloc(max_bins * sizeof(double));
    double *out_avg  = malloc(max_bins * sizeof(double));
    double *out_max  = malloc(max_bins * sizeof(double));
    const char **out_band = malloc(max_bins * sizeof(const char *));

    FILE *csv = NULL;
    if (csv_path) {
        csv = fopen(csv_path, "w");
        if (!csv) {
            perror(csv_path);
            rc = A9000_ERR_USB;
            goto cleanup;
        }
        fprintf(csv, "sweep,band,freq_mhz,avg_db,max_db\n");
    }

    fprintf(stderr, "[a9000_scan] Band=%s (%zu hops, %u bursts/hop, FFT=%zu, gain=%s)\n",
            band, nhops, bursts_per_hop, nfft, use_manual_gain ? "manual" : "auto-AGC");

    for (int sw = 0; !g_stop && (sweeps == 0 || sw < sweeps); ++sw) {
        uint64_t t0 = now_us();
        size_t nbins = 0;
        double peak_db = -200.0, peak_mhz = 0.0;
        double floor_sum = 0.0;

        for (size_t h = 0; h < nhops && !g_stop; ++h) {
            uint64_t actual = 0;
            rc = a9000_set_frequency(dev, (uint64_t)llround(hops[h].center_mhz * 1e6),
                                     (uint32_t)llround(hops[h].bw_mhz * 1e6), &actual);
            if (rc != A9000_OK) break;
            rc = a9000_set_sample_rate(dev, hops[h].rate_hz);
            if (rc != A9000_OK) break;
            if (use_manual_gain) a9000_set_gain(dev, &gain);

            memset(acc.psd_avg, 0, nfft * sizeof(double));
            memset(acc.psd_max, 0, nfft * sizeof(double));
            acc.frames = 0;

            rc = a9000_stream_rx(dev, A9000_FMT_CF32, bursts_per_hop, hop_rx_cb, &acc, NULL);
            if (rc != A9000_OK) break;

            double fc_mhz = (double)actual / 1e6;
            double fs_mhz = (double)hops[h].rate_hz / 1e6;
            double df = fs_mhz / (double)nfft;
            double inv_f = (acc.frames > 0) ? (1.0 / (double)acc.frames) : 1.0;

            for (size_t k = 0; k < nfft; ++k) {
                /* Skip 1 central DC bin */
                if (k == nfft / 2) continue;
                double fmhz = fc_mhz + ((double)k - (double)(nfft / 2)) * df;
                if (fmhz < hops[h].keep_lo_mhz || fmhz > hops[h].keep_hi_mhz) continue;
                double avg_db = 10.0 * log10(fmax(acc.psd_avg[k] * inv_f, 1e-18));
                double max_db = 10.0 * log10(fmax(acc.psd_max[k], 1e-18));
                out_freq[nbins] = fmhz;
                out_avg[nbins]  = avg_db;
                out_max[nbins]  = max_db;
                out_band[nbins] = hops[h].band_name;
                floor_sum += avg_db;
                if (max_db > peak_db) { peak_db = max_db; peak_mhz = fmhz; }
                if (csv) {
                    fprintf(csv, "%d,%s,%.3f,%.2f,%.2f\n",
                            sw, hops[h].band_name, fmhz, avg_db, max_db);
                }
                nbins++;
            }
        }
        if (rc != A9000_OK || nbins == 0) break;

        double dt_ms = (double)(now_us() - t0) / 1000.0;
        double mean_db = floor_sum / (double)nbins;
        printf("[%03d %5.0fms] ", sw, dt_ms);
        render_waterfall_row(out_max, nbins, mean_db - 4.0, fmax(mean_db + 26.0, peak_db), ansi_color, wf_width);
        printf(" | avg=%.1fdB peak=%.1fdB @ %.1fMHz\n", mean_db, peak_db, peak_mhz);
        fflush(stdout);
    }

cleanup:
    if (csv) fclose(csv);
    free(out_freq); free(out_avg); free(out_max); free(out_band);
    free(acc.win); free(acc.psd_avg); free(acc.psd_max); free(acc.re); free(acc.im);
    g_dev = NULL;
    a9000_close(dev);
    return (rc == A9000_OK) ? 0 : 1;
}
