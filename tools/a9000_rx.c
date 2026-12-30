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

#define TRIG_FFT_N 512u

static void trig_fft512(float *re, float *im) {
    for (uint32_t i = 1u, j = 0u; i < TRIG_FFT_N; ++i) {
        uint32_t bit = TRIG_FFT_N >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float tr = re[i]; re[i] = re[j]; re[j] = tr;
            float ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    for (uint32_t len = 2u; len <= TRIG_FFT_N; len <<= 1) {
        double ang = -2.0 * M_PI / (double)len;
        float wr = (float)cos(ang), wi = (float)sin(ang);
        for (uint32_t i = 0u; i < TRIG_FFT_N; i += len) {
            float cr = 1.0f, ci = 0.0f;
            for (uint32_t j = 0u; j < (len >> 1); ++j) {
                uint32_t a = i + j, b = a + (len >> 1);
                float vr = re[b] * cr - im[b] * ci;
                float vi = re[b] * ci + im[b] * cr;
                re[b] = re[a] - vr; im[b] = im[a] - vi;
                re[a] += vr;        im[a] += vi;
                float nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
    }
}

struct ch_accum {
    double sum_i, sum_q, sum_i2, sum_q2;
    double peak_abs;
};

struct trig_state {
    bool     enabled;
    double   thresh_dbfs;
    double   mask_lo_hz;
    double   mask_hi_hz;
    uint32_t pre_bursts;
    uint32_t post_bursts;
    uint32_t max_events;
    uint32_t events_saved;
    uint64_t freq_hz;
    uint32_t rate_hz;
    uint32_t bw_hz;
    bool     use_gain0, use_gain1;
    a9000_gain_t gain0, gain1;
    const char *base_path;
    size_t   base_len;

    /* Circular pre-trigger ring (each slot = burst_bytes) */
    uint8_t *ring;
    size_t   burst_bytes;
    uint32_t ring_head;
    uint32_t ring_count;

    /* Active post-trigger capture */
    bool     capturing;
    FILE    *clip_fp;
    char     clip_data_path[512];
    char     clip_meta_path[512];
    char     clip_iso[32];
    uint32_t post_rem;
    uint32_t clip_bursts;
    uint64_t clip_samples;
    uint64_t trig_sample_start;
    double   trig_peak_dbfs;
    double   trig_peak_freq_hz;
    float    hann[TRIG_FFT_N];
    double   hann_sum;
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
    struct trig_state trig;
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

static void trig_eval_burst(const struct rx_writer *w, const uint8_t *ch0,
                            size_t num_samples, double *peak_db_out, double *peak_hz_out) {
    const struct trig_state *t = &w->trig;
    const uint32_t N = TRIG_FFT_N;
    float re[TRIG_FFT_N], im[TRIG_FFT_N];
    double fs_scale = (w->fmt == A9000_FMT_CF32) ? 1.0 :
                      (w->fmt == A9000_FMT_CS8)  ? 128.0 :
                      (w->fmt == A9000_FMT_RAW14) ? 8192.0 : 32768.0;
    double inv_fs = 1.0 / fs_scale;
    double mi = 0.0, mq = 0.0;
    uint32_t use_n = (num_samples < N) ? (uint32_t)num_samples : N;
    for (uint32_t k = 0; k < use_n; ++k) {
        double i0 = 0.0, q0 = 0.0;
        read_iq(ch0, w->fmt, k, &i0, &q0);
        mi += i0; mq += q0;
    }
    mi /= (double)use_n; mq /= (double)use_n;
    for (uint32_t k = 0; k < N; ++k) {
        if (k < use_n) {
            double i0 = 0.0, q0 = 0.0;
            read_iq(ch0, w->fmt, k, &i0, &q0);
            re[k] = (float)((i0 - mi) * inv_fs) * t->hann[k];
            im[k] = (float)((q0 - mq) * inv_fs) * t->hann[k];
        } else {
            re[k] = 0.0f; im[k] = 0.0f;
        }
    }
    trig_fft512(re, im);

    double start_hz = (double)t->freq_hz - 0.5 * (double)t->rate_hz;
    double step_hz  = (double)t->rate_hz / (double)N;
    double norm = 1.0 / (t->hann_sum * t->hann_sum);
    double best_p = 0.0;
    uint32_t best_k = N / 2u;
    for (uint32_t k = 2u; k < N - 2u; ++k) {
        double f_hz = start_hz + (double)k * step_hz;
        if (t->mask_hi_hz > t->mask_lo_hz) {
            if (f_hz < t->mask_lo_hz || f_hz > t->mask_hi_hz) continue;
        } else {
            if (k >= (N / 2u - 2u) && k <= (N / 2u + 2u)) continue; /* skip DC */
        }
        uint32_t idx = (k + (N / 2u)) & (N - 1u);
        double p = ((double)re[idx] * re[idx] + (double)im[idx] * im[idx]) * norm;
        if (p > best_p) { best_p = p; best_k = k; }
    }
    *peak_db_out = (best_p > 1e-15) ? (10.0 * log10(best_p)) : -150.0;
    *peak_hz_out = start_hz + (double)best_k * step_hz;
}

static void trig_finish_clip(struct rx_writer *w) {
    struct trig_state *t = &w->trig;
    if (t->clip_fp) { fclose(t->clip_fp); t->clip_fp = NULL; }
    FILE *fm = fopen(t->clip_meta_path, "w");
    if (fm) {
        double lo_hz = (t->mask_hi_hz > t->mask_lo_hz) ? t->mask_lo_hz
                       : ((double)t->freq_hz - 0.5 * (double)t->bw_hz);
        double hi_hz = (t->mask_hi_hz > t->mask_lo_hz) ? t->mask_hi_hz
                       : ((double)t->freq_hz + 0.5 * (double)t->bw_hz);
        fprintf(fm,
            "{\n"
            "  \"global\": {\n"
            "    \"core:datatype\": \"%s\",\n"
            "    \"core:sample_rate\": %u,\n"
            "    \"core:num_channels\": %u,\n"
            "    \"core:version\": \"1.2.0\",\n"
            "    \"core:hw\": \"Netgear Nighthawk A9000 (MediaTek MT7925U Connac 3)\",\n"
            "    \"core:recorder\": \"a9000_rx\",\n"
            "    \"core:description\": \"Spectral-triggered %s capture (%u bursts, peak %.1f dBFS @ %.2f MHz)\",\n"
            "    \"a9000:rf_bandwidth_hz\": %u,\n"
            "    \"a9000:burst_count\": %u,\n"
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
            "  \"annotations\": [\n"
            "    {\n"
            "      \"core:sample_start\": %llu,\n"
            "      \"core:sample_count\": %u,\n"
            "      \"core:freq_lower_edge\": %.0f,\n"
            "      \"core:freq_upper_edge\": %.0f,\n"
            "      \"core:label\": \"spectral-trigger\",\n"
            "      \"a9000:trigger_threshold_dbfs\": %.2f,\n"
            "      \"a9000:trigger_peak_dbfs\": %.2f,\n"
            "      \"a9000:trigger_peak_freq_hz\": %.0f\n"
            "    }\n"
            "  ]\n"
            "}\n",
            sigmf_datatype(w->fmt),
            t->rate_hz,
            w->mimo ? 2u : 1u,
            w->mimo ? "2x2 MIMO" : "SISO",
            t->clip_bursts, t->trig_peak_dbfs, t->trig_peak_freq_hz / 1e6,
            t->bw_hz,
            t->clip_bursts,
            t->use_gain0 ? "false" : "true",
            t->use_gain1 ? "false" : "true",
            t->gain0.lna, t->gain0.lpf, t->gain0.digital,
            t->gain1.lna, t->gain1.lpf, t->gain1.digital,
            (unsigned long long)t->freq_hz,
            t->clip_iso,
            (unsigned long long)t->trig_sample_start,
            w->mimo ? A9000_MIMO_BURST_SAMPLES : A9000_BURST_SAMPLES,
            lo_hz, hi_hz,
            t->thresh_dbfs,
            t->trig_peak_dbfs,
            t->trig_peak_freq_hz);
        fclose(fm);
    }
    t->events_saved++;
    fprintf(stderr,
            "[a9000_rx] Trigger #%u saved: '%s' (%u bursts, peak %.1f dBFS @ %.2f MHz)\n",
            t->events_saved, t->clip_data_path, t->clip_bursts,
            t->trig_peak_dbfs, t->trig_peak_freq_hz / 1e6);
    t->capturing = false;
    t->ring_count = 0;
    t->ring_head = 0;
}

static int rx_cb(const void *samples, size_t num_samples,
                 const a9000_burst_meta_t *meta, void *user_data) {
    struct rx_writer *w = (struct rx_writer *)user_data;
    const size_t nbytes_ch = num_samples * bytes_per_sample(w->fmt);
    const uint8_t *ch0 = (const uint8_t *)samples;
    const uint8_t *ch1 = (meta && meta->num_channels == 2u) ? (ch0 + nbytes_ch) : NULL;

    if (w->trig.enabled) {
        struct trig_state *t = &w->trig;
        const size_t bps = bytes_per_sample(w->fmt);
        const size_t bbytes = ch1 ? (nbytes_ch * 2u) : nbytes_ch;
        const uint8_t *src = ch0;
        if (ch1 && w->interleave_buf) {
            for (size_t k = 0; k < num_samples; ++k) {
                memcpy(w->interleave_buf + (2u * k) * bps,      ch0 + k * bps, bps);
                memcpy(w->interleave_buf + (2u * k + 1u) * bps, ch1 + k * bps, bps);
            }
            src = w->interleave_buf;
        }
        if (t->capturing) {
            if (t->clip_fp && fwrite(src, 1, bbytes, t->clip_fp) != bbytes) {
                w->write_err = errno ? errno : EIO;
                trig_finish_clip(w);
                return 1;
            }
            w->write_bytes += bbytes;
            t->clip_bursts++;
            t->clip_samples += num_samples;
            if (t->post_rem > 0u) t->post_rem--;
            if (t->post_rem == 0u) {
                trig_finish_clip(w);
                if (t->max_events > 0u && t->events_saved >= t->max_events) return 1;
            }
        } else {
            double pk_db = -150.0, pk_hz = (double)t->freq_hz;
            trig_eval_burst(w, ch0, num_samples, &pk_db, &pk_hz);
            if (pk_db >= t->thresh_dbfs) {
                unsigned idx = t->events_saved + 1u;
                snprintf(t->clip_data_path, sizeof(t->clip_data_path),
                         "%.*s_trig%03u.sigmf-data", (int)t->base_len, t->base_path, idx);
                snprintf(t->clip_meta_path, sizeof(t->clip_meta_path),
                         "%.*s_trig%03u.sigmf-meta", (int)t->base_len, t->base_path, idx);
                time_t now_s = time(NULL);
                struct tm gtm;
                gmtime_r(&now_s, &gtm);
                strftime(t->clip_iso, sizeof(t->clip_iso), "%Y-%m-%dT%H:%M:%SZ", &gtm);
                t->clip_fp = fopen(t->clip_data_path, "wb");
                if (!t->clip_fp) {
                    w->write_err = errno ? errno : EIO;
                    return 1;
                }
                t->clip_bursts = 0;
                t->clip_samples = 0;
                /* Flush pre-trigger ring oldest -> newest */
                if (t->ring && t->pre_bursts > 0u && t->ring_count > 0u) {
                    uint32_t start_slot = (t->ring_count < t->pre_bursts)
                        ? 0u : t->ring_head;
                    for (uint32_t i = 0u; i < t->ring_count; ++i) {
                        uint32_t slot = (start_slot + i) % t->pre_bursts;
                        if (fwrite(t->ring + (size_t)slot * t->burst_bytes, 1, bbytes, t->clip_fp) != bbytes) {
                            w->write_err = errno ? errno : EIO;
                            trig_finish_clip(w);
                            return 1;
                        }
                        w->write_bytes += bbytes;
                        t->clip_bursts++;
                        t->clip_samples += num_samples;
                    }
                }
                t->trig_sample_start = t->clip_samples;
                t->trig_peak_dbfs = pk_db;
                t->trig_peak_freq_hz = pk_hz;
                /* Write triggering burst itself */
                if (fwrite(src, 1, bbytes, t->clip_fp) != bbytes) {
                    w->write_err = errno ? errno : EIO;
                    trig_finish_clip(w);
                    return 1;
                }
                w->write_bytes += bbytes;
                t->clip_bursts++;
                t->clip_samples += num_samples;
                t->post_rem = t->post_bursts;
                t->capturing = true;
                if (t->post_rem == 0u) {
                    trig_finish_clip(w);
                    if (t->max_events > 0u && t->events_saved >= t->max_events) return 1;
                }
            } else if (t->ring && t->pre_bursts > 0u) {
                memcpy(t->ring + (size_t)t->ring_head * t->burst_bytes, src, bbytes);
                t->ring_head = (t->ring_head + 1u) % t->pre_bursts;
                if (t->ring_count < t->pre_bursts) t->ring_count++;
            }
        }
    } else if (w->fp_ch0) {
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
        "  -T <dBFS>         Arm spectral mask-triggered SigMF capture (RF oscilloscope trigger)\n"
        "                    Saves <path>_trigNNN.sigmf-data/.sigmf-meta with trigger annotation\n"
        "  -W <lo:hi_MHz>    Optional trigger frequency mask window (e.g. 2478:2482 for BLE Ch 39)\n"
        "  -P <bursts>       Pre-trigger ring buffer bursts saved before trigger (default: 8)\n"
        "  -A <bursts>       Post-trigger bursts saved after trigger (default: 24)\n"
        "  -X <events>       Number of triggered clips to capture (default: 1; 0 = continuous)\n"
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
    bool trig_en = false;
    double trig_thresh_db = -45.0;
    double trig_lo_mhz = 0.0, trig_hi_mhz = 0.0;
    uint32_t trig_pre = 8u, trig_post = 24u, trig_max_events = 1u;
    bool explicit_n = false;
    const char *fw_dir = NULL;
    int dev_idx = 0;
    bool force_reload = false;
    bool do_stats = false;

    int opt;
    while ((opt = getopt(argc, argv, "f:b:s:MF:n:g:G:o:mT:W:P:A:X:w:d:RSh")) != -1) {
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
        case 'n': num_bursts = (uint32_t)strtoul(optarg, NULL, 10); explicit_n = true; break;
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
        case 'T': trig_en = true; sigmf = true; trig_thresh_db = atof(optarg); break;
        case 'W':
            if (sscanf(optarg, "%lf:%lf", &trig_lo_mhz, &trig_hi_mhz) != 2 || trig_hi_mhz <= trig_lo_mhz) {
                fprintf(stderr, "Invalid trigger mask '%s' (expected lo_MHz:hi_MHz, e.g. 2478:2482)\n", optarg);
                return 2;
            }
            break;
        case 'P': trig_pre = (uint32_t)strtoul(optarg, NULL, 10); if (trig_pre > 256u) trig_pre = 256u; break;
        case 'A': trig_post = (uint32_t)strtoul(optarg, NULL, 10); break;
        case 'X': trig_max_events = (uint32_t)strtoul(optarg, NULL, 10); break;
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
    if (trig_en && !explicit_n) num_bursts = 0u; /* continuous until trigger events captured */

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
    uint8_t *trig_ring = NULL;
    size_t trig_base_len = 0;
    bool stdout_mimo = false;
    if (sigmf && (!out_path || strcmp(out_path, "-") == 0)) {
        fprintf(stderr, "SigMF / Trigger mode (-m / -T) requires a file output path via -o <base>\n");
        return 2;
    }
    if (out_path) {
        if (strcmp(out_path, "-") == 0) {
            fp_ch0 = stdout;
            stdout_mimo = mimo;
        } else if (trig_en) {
            trig_base_len = strlen(out_path);
            if (trig_base_len > 11 && strcmp(out_path + trig_base_len - 11, ".sigmf-data") == 0) trig_base_len -= 11;
            else if (trig_base_len > 11 && strcmp(out_path + trig_base_len - 11, ".sigmf-meta") == 0) trig_base_len -= 11;
            if (mimo) {
                interleave_buf = malloc(A9000_MIMO_BURST_SAMPLES * 2u * bytes_per_sample(fmt));
                if (!interleave_buf) return 1;
            }
            size_t bbytes = (mimo ? (A9000_MIMO_BURST_SAMPLES * 2u) : A9000_BURST_SAMPLES) * bytes_per_sample(fmt);
            if (trig_pre > 0u) {
                trig_ring = calloc(trig_pre, bbytes);
                if (!trig_ring) { free(interleave_buf); return 1; }
            }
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
    if (trig_en) {
        w.trig.enabled = true;
        w.trig.thresh_dbfs = trig_thresh_db;
        w.trig.mask_lo_hz = trig_lo_mhz * 1e6;
        w.trig.mask_hi_hz = trig_hi_mhz * 1e6;
        w.trig.pre_bursts = trig_pre;
        w.trig.post_bursts = trig_post;
        w.trig.max_events = trig_max_events;
        w.trig.freq_hz = actual_freq;
        w.trig.rate_hz = a9000_get_sample_rate(dev);
        w.trig.bw_hz = a9000_get_bandwidth(dev);
        w.trig.use_gain0 = use_gain0; w.trig.use_gain1 = use_gain1;
        w.trig.gain0 = gain0; w.trig.gain1 = gain1;
        w.trig.base_path = out_path;
        w.trig.base_len = trig_base_len;
        w.trig.ring = trig_ring;
        w.trig.burst_bytes = (mimo ? (A9000_MIMO_BURST_SAMPLES * 2u) : A9000_BURST_SAMPLES) * bytes_per_sample(fmt);
        w.trig.hann_sum = 0.0;
        for (uint32_t k = 0; k < TRIG_FFT_N; ++k) {
            float hw = 0.5f * (1.0f - cosf(2.0f * (float)M_PI * (float)k / (float)TRIG_FFT_N));
            w.trig.hann[k] = hw;
            w.trig.hann_sum += hw;
        }
        fprintf(stderr,
                "[a9000_rx] Spectral trigger ARMED: thresh=%.1f dBFS, mask=%s, pre=%u, post=%u, events=%u%s\n",
                trig_thresh_db,
                (trig_hi_mhz > trig_lo_mhz) ? "windowed" : "full-band",
                trig_pre, trig_post, trig_max_events, trig_max_events == 0 ? " (continuous)" : "");
    }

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

    if (w.trig.enabled && w.trig.capturing) {
        trig_finish_clip(&w);
    }

    if (sigmf && !trig_en && sigmf_meta_path && !w.write_err) {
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
    free(trig_ring);
    return (rc == A9000_OK) ? 0 : 1;
}
