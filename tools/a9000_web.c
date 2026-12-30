/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * a9000_web — Zero-dependency POSIX HTTP + RFC 6455 WebSocket server for the
 * Netgear Nighthawk A9000 WebGL2 / WebAssembly SIMD128 SDR GUI.
 *
 * Streams live SISO / 2x2 MIMO I/Q bursts and tri-band panoramic spectra from
 * liba9000sdr directly to the browser with live tuning, bandwidth, rate, MIMO,
 * and independent per-channel gain control.
 */
#define _GNU_SOURCE
#include "a9000sdr.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <math.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define MAX_WS_CLIENTS 16
#define BIN_MAGIC      0x39414951u /* "QIA9" little-endian */
#define MSG_IQ_BURST   1u
#define MSG_SCAN_FRAME 2u

static volatile sig_atomic_t g_quit = 0;

static void on_signal(int sig) {
    (void)sig;
    g_quit = 1;
}

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
}

static void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}
static void put_le64(uint8_t *p, uint64_t v) {
    put_le32(p, (uint32_t)v);
    put_le32(p + 4, (uint32_t)(v >> 32));
}

/* =========================================================================
 * Minimal RFC 3174 SHA-1 + Base64 (for RFC 6455 WebSocket handshake only)
 * ========================================================================= */
static uint32_t rol32(uint32_t v, unsigned n) { return (v << n) | (v >> (32u - n)); }

static void sha1_transform(uint32_t st[5], const uint8_t blk[64]) {
    uint32_t w[80];
    for (int i = 0; i < 16; ++i) {
        w[i] = ((uint32_t)blk[i * 4] << 24) | ((uint32_t)blk[i * 4 + 1] << 16) |
               ((uint32_t)blk[i * 4 + 2] << 8) | (uint32_t)blk[i * 4 + 3];
    }
    for (int i = 16; i < 80; ++i) w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = st[0], b = st[1], c = st[2], d = st[3], e = st[4];
    for (int i = 0; i < 80; ++i) {
        uint32_t f, k;
        if (i < 20)      { f = (b & c) | ((~b) & d); k = 0x5a827999u; }
        else if (i < 40) { f = b ^ c ^ d;            k = 0x6ed9eba1u; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdcu; }
        else             { f = b ^ c ^ d;            k = 0xca62c1d6u; }
        uint32_t tmp = rol32(a, 5) + f + e + k + w[i];
        e = d; d = c; c = rol32(b, 30); b = a; a = tmp;
    }
    st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e;
}

static void sha1_digest(const uint8_t *data, size_t len, uint8_t out[20]) {
    uint32_t st[5] = {0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u, 0xc3d2e1f0u};
    size_t i = 0;
    for (; i + 64u <= len; i += 64u) sha1_transform(st, data + i);
    uint8_t tail[128];
    memset(tail, 0, sizeof(tail));
    size_t rem = len - i;
    memcpy(tail, data + i, rem);
    tail[rem] = 0x80u;
    size_t pad_len = (rem < 56u) ? 64u : 128u;
    uint64_t bits = (uint64_t)len * 8ull;
    for (int k = 0; k < 8; ++k) tail[pad_len - 1u - (size_t)k] = (uint8_t)(bits >> (k * 8));
    sha1_transform(st, tail);
    if (pad_len == 128u) sha1_transform(st, tail + 64);
    for (int k = 0; k < 5; ++k) {
        out[k * 4 + 0] = (uint8_t)(st[k] >> 24);
        out[k * 4 + 1] = (uint8_t)(st[k] >> 16);
        out[k * 4 + 2] = (uint8_t)(st[k] >> 8);
        out[k * 4 + 3] = (uint8_t)(st[k]);
    }
}

static void base64_encode(const uint8_t *in, size_t len, char *out) {
    static const char T[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t j = 0;
    for (size_t i = 0; i < len; i += 3u) {
        uint32_t v = ((uint32_t)in[i] << 16) |
                     ((i + 1u < len) ? ((uint32_t)in[i + 1u] << 8) : 0u) |
                     ((i + 2u < len) ? (uint32_t)in[i + 2u] : 0u);
        out[j++] = T[(v >> 18) & 63u];
        out[j++] = T[(v >> 12) & 63u];
        out[j++] = (i + 1u < len) ? T[(v >> 6) & 63u] : '=';
        out[j++] = (i + 2u < len) ? T[v & 63u] : '=';
    }
    out[j] = '\0';
}

/* =========================================================================
 * Radio & Server Shared State
 * ========================================================================= */
typedef enum {
    SCAN_OFF = 0,
    SCAN_2G  = 1,
    SCAN_5G  = 2,
    SCAN_6G  = 3,
    SCAN_ALL = 4,
} scan_band_t;

struct radio_cfg {
    uint64_t       freq_hz;
    uint32_t       bw_hz;
    uint32_t       rate_hz;
    a9000_format_t fmt;
    bool           mimo;
    bool           agc[2];
    a9000_gain_t   gain[2];
    scan_band_t    scan_band;
    bool           paused;
    uint32_t       gen;
};

struct ws_client {
    int  fd;
    bool active;
};

struct server_ctx {
    a9000_dev_t     *dev;
    bool             demo;
    const char      *web_root;

    pthread_mutex_t  cfg_mtx;
    struct radio_cfg cfg;

    /* Live telemetry */
    double           stat_bursts_s;
    double           stat_mb_s;
    uint64_t         stat_drops;
    uint64_t         stat_actual_freq_hz;
    uint64_t         stat_hw_freq_hz;
    int64_t          stat_nco_hz;
    uint32_t         stat_actual_bw_hz;
    uint32_t         stat_actual_rate_hz;

    pthread_mutex_t  ws_mtx;
    struct ws_client clients[MAX_WS_CLIENTS];
    int              client_count;
};

static ssize_t send_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, p + sent, len - sent, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        sent += (size_t)n;
    }
    return (ssize_t)sent;
}

static void ws_send_frame_fd(int fd, uint8_t opcode, const void *payload, size_t len) {
    uint8_t hdr[10];
    size_t hlen = 2u;
    hdr[0] = (uint8_t)(0x80u | (opcode & 0x0fu));
    if (len < 126u) {
        hdr[1] = (uint8_t)len;
    } else if (len < 65536u) {
        hdr[1] = 126u;
        hdr[2] = (uint8_t)(len >> 8);
        hdr[3] = (uint8_t)(len & 0xffu);
        hlen = 4u;
    } else {
        hdr[1] = 127u;
        for (int i = 0; i < 8; ++i) hdr[2 + i] = (uint8_t)((uint64_t)len >> ((7 - i) * 8));
        hlen = 10u;
    }
    if (send_all(fd, hdr, hlen) < 0) return;
    if (len > 0) (void)send_all(fd, payload, len);
}

static void ws_broadcast(struct server_ctx *s, uint8_t opcode, const void *payload, size_t len) {
    pthread_mutex_lock(&s->ws_mtx);
    for (int i = 0; i < MAX_WS_CLIENTS; ++i) {
        if (!s->clients[i].active) continue;
        int fd = s->clients[i].fd;
        uint8_t hdr[10];
        size_t hlen = 2u;
        hdr[0] = (uint8_t)(0x80u | (opcode & 0x0fu));
        if (len < 126u) {
            hdr[1] = (uint8_t)len;
        } else if (len < 65536u) {
            hdr[1] = 126u;
            hdr[2] = (uint8_t)(len >> 8);
            hdr[3] = (uint8_t)(len & 0xffu);
            hlen = 4u;
        } else {
            hdr[1] = 127u;
            for (int k = 0; k < 8; ++k) hdr[2 + k] = (uint8_t)((uint64_t)len >> ((7 - k) * 8));
            hlen = 10u;
        }
        if (send_all(fd, hdr, hlen) < 0 || (len > 0 && send_all(fd, payload, len) < 0)) {
            close(fd);
            s->clients[i].active = false;
            s->clients[i].fd = -1;
            s->client_count--;
        }
    }
    pthread_mutex_unlock(&s->ws_mtx);
}

static const char *scan_band_name(scan_band_t b) {
    switch (b) {
    case SCAN_2G:  return "2g";
    case SCAN_5G:  return "5g";
    case SCAN_6G:  return "6g";
    case SCAN_ALL: return "all";
    default:       return "off";
    }
}

static void broadcast_status(struct server_ctx *s) {
    struct radio_cfg c;
    double bs, mbs;
    uint64_t drops, af, hwf;
    int64_t nco_hz;
    uint32_t abw, arate;
    pthread_mutex_lock(&s->cfg_mtx);
    c = s->cfg;
    bs = s->stat_bursts_s;
    mbs = s->stat_mb_s;
    drops = s->stat_drops;
    af = s->stat_actual_freq_hz ? s->stat_actual_freq_hz : c.freq_hz;
    hwf = s->stat_hw_freq_hz ? s->stat_hw_freq_hz : af;
    nco_hz = s->stat_nco_hz;
    abw = s->stat_actual_bw_hz ? s->stat_actual_bw_hz : c.bw_hz;
    arate = s->stat_actual_rate_hz ? s->stat_actual_rate_hz : c.rate_hz;
    pthread_mutex_unlock(&s->cfg_mtx);

    char json[768];
    int n = snprintf(
        json, sizeof(json),
        "{\"type\":\"status\",\"demo\":%s,\"mode\":\"%s\",\"scan_band\":\"%s\","
        "\"mimo\":%s,\"paused\":%s,\"fmt\":\"%s\","
        "\"freq_mhz\":%.3f,\"hw_freq_mhz\":%.3f,\"nco_khz\":%.2f,\"bw_mhz\":%.1f,\"rate_msps\":%.1f,"
        "\"agc\":[%s,%s],\"gain\":[[%u,%u,%u],[%u,%u,%u]],"
        "\"stats\":{\"bursts_s\":%.1f,\"mb_s\":%.2f,\"drops\":%llu}}",
        s->demo ? "true" : "false",
        (c.scan_band == SCAN_OFF) ? "live" : "scan",
        scan_band_name(c.scan_band),
        c.mimo ? "true" : "false",
        c.paused ? "true" : "false",
        (c.fmt == A9000_FMT_CS8) ? "cs8" : "cs16",
        (double)af / 1e6,
        (double)hwf / 1e6,
        (double)nco_hz / 1e3,
        (double)abw / 1e6,
        (double)arate / 1e6,
        c.agc[0] ? "true" : "false",
        c.agc[1] ? "true" : "false",
        c.gain[0].lna, c.gain[0].lpf, c.gain[0].digital,
        c.gain[1].lna, c.gain[1].lpf, c.gain[1].digital,
        bs, mbs, (unsigned long long)drops);
    if (n > 0) ws_broadcast(s, 0x01u, json, (size_t)n);
}

/* =========================================================================
 * Built-in Radix-2 FFT (for backend panoramic sweep mode)
 * ========================================================================= */
#define SCAN_FFT 512u
static float g_scan_win[SCAN_FFT];

static void init_scan_window(void) {
    for (uint32_t i = 0; i < SCAN_FFT; ++i) {
        g_scan_win[i] = 0.5f * (1.0f - cosf(2.0f * (float)M_PI * (float)i / (float)SCAN_FFT));
    }
}

static void fft512(float *re, float *im) {
    uint32_t j = 0;
    for (uint32_t i = 1; i < SCAN_FFT; ++i) {
        uint32_t bit = SCAN_FFT >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            float tr = re[i]; re[i] = re[j]; re[j] = tr;
            float ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    for (uint32_t len = 2; len <= SCAN_FFT; len <<= 1) {
        float ang = -2.0f * (float)M_PI / (float)len;
        float wlr = cosf(ang), wli = sinf(ang);
        for (uint32_t i = 0; i < SCAN_FFT; i += len) {
            float wr = 1.0f, wi = 0.0f;
            uint32_t half = len >> 1;
            for (uint32_t k = 0; k < half; ++k) {
                uint32_t u = i + k, v = u + half;
                float xr = re[v] * wr - im[v] * wi;
                float xi = re[v] * wi + im[v] * wr;
                re[v] = re[u] - xr; im[v] = im[u] - xi;
                re[u] += xr;        im[u] += xi;
                float nwr = wr * wlr - wi * wli;
                wi = wr * wli + wi * wlr;
                wr = nwr;
            }
        }
    }
}

struct scan_hop_spec {
    uint32_t freq_mhz;
    uint32_t bw_mhz;
    uint32_t rate_msps;
    double   keep_lo_mhz;
    double   keep_hi_mhz;
};

static const struct scan_hop_spec kHops2G[] = {
    {2442, 80, 80, 2402.0, 2482.0},
};
static const struct scan_hop_spec kHops5G[] = {
    {5250, 160, 160, 5170.0, 5330.0},
    {5570, 160, 160, 5490.0, 5650.0},
    {5710,  80, 160, 5650.0, 5730.0},
    {5815, 160, 160, 5735.0, 5895.0},
};
static const struct scan_hop_spec kHops6G[] = {
    {6025, 160, 160, 5945.0, 6105.0},
    {6185, 160, 160, 6105.0, 6265.0},
    {6345, 160, 160, 6265.0, 6425.0},
    {6505, 160, 160, 6425.0, 6585.0},
    {6665, 160, 160, 6585.0, 6745.0},
    {6825, 160, 160, 6745.0, 6905.0},
    {6985, 160, 160, 6905.0, 7065.0},
};

struct hop_accum {
    double sum[SCAN_FFT];
    double maxv[SCAN_FFT];
    uint32_t count;
};

static int hop_cb(const void *samples, size_t num_samples,
                  const a9000_burst_meta_t *meta, void *ud) {
    (void)meta;
    struct hop_accum *a = (struct hop_accum *)ud;
    const int16_t *iq = (const int16_t *)samples;
    float re[SCAN_FFT], im[SCAN_FFT];
    for (size_t off = 0; off + SCAN_FFT <= num_samples; off += SCAN_FFT) {
        double mi = 0.0, mq = 0.0;
        for (uint32_t k = 0; k < SCAN_FFT; ++k) {
            mi += iq[(off + k) * 2u];
            mq += iq[(off + k) * 2u + 1u];
        }
        mi /= (double)SCAN_FFT;
        mq /= (double)SCAN_FFT;
        for (uint32_t k = 0; k < SCAN_FFT; ++k) {
            re[k] = (float)((iq[(off + k) * 2u] - mi) / 32768.0) * g_scan_win[k];
            im[k] = (float)((iq[(off + k) * 2u + 1u] - mq) / 32768.0) * g_scan_win[k];
        }
        fft512(re, im);
        for (uint32_t k = 0; k < SCAN_FFT; ++k) {
            uint32_t s = (k + SCAN_FFT / 2u) & (SCAN_FFT - 1u);
            double p = (double)re[s] * re[s] + (double)im[s] * im[s];
            a->sum[k] += p;
            if (p > a->maxv[k]) a->maxv[k] = p;
        }
        a->count++;
    }
    return g_quit ? 1 : 0;
}

static void run_panoramic_sweep(struct server_ctx *s, scan_band_t band, uint32_t gen) {
    double start_mhz = 5170.0, end_mhz = 5895.0;
    const struct scan_hop_spec *hops[16];
    size_t nhops = 0;

    if (band == SCAN_2G) {
        start_mhz = 2402.0; end_mhz = 2482.0;
        for (size_t i = 0; i < sizeof(kHops2G) / sizeof(kHops2G[0]); ++i) hops[nhops++] = &kHops2G[i];
    } else if (band == SCAN_5G) {
        start_mhz = 5170.0; end_mhz = 5895.0;
        for (size_t i = 0; i < sizeof(kHops5G) / sizeof(kHops5G[0]); ++i) hops[nhops++] = &kHops5G[i];
    } else if (band == SCAN_6G) {
        start_mhz = 5945.0; end_mhz = 7065.0;
        for (size_t i = 0; i < sizeof(kHops6G) / sizeof(kHops6G[0]); ++i) hops[nhops++] = &kHops6G[i];
    } else {
        start_mhz = 2402.0; end_mhz = 7065.0;
        for (size_t i = 0; i < sizeof(kHops2G) / sizeof(kHops2G[0]); ++i) hops[nhops++] = &kHops2G[i];
        for (size_t i = 0; i < sizeof(kHops5G) / sizeof(kHops5G[0]); ++i) hops[nhops++] = &kHops5G[i];
        for (size_t i = 0; i < sizeof(kHops6G) / sizeof(kHops6G[0]); ++i) hops[nhops++] = &kHops6G[i];
    }

    const uint32_t NBINS = 1024u;
    const double step_mhz = (end_mhz - start_mhz) / (double)(NBINS - 1u);
    float avg_db[NBINS], max_db[NBINS];
    uint32_t hits[NBINS];
    for (uint32_t i = 0; i < NBINS; ++i) {
        avg_db[i] = -115.0f;
        max_db[i] = -115.0f;
        hits[i] = 0u;
    }

    if (s->demo) {
        double t = (double)now_us() * 1e-6;
        for (uint32_t i = 0; i < NBINS; ++i) {
            double f = start_mhz + i * step_mhz;
            double noise = -92.0 + 2.5 * sin(i * 0.7 + t * 5.0) + 1.5 * cos(i * 1.9 - t * 3.0);
            double sig = noise;
            /* Simulated Wi-Fi + BLE activity across 2.4 / 5 / 6 GHz */
            if (fabs(f - 2412.0) < 10.0) sig = fmax(sig, -42.0 + 4.0 * cos((f - 2412.0) * 0.5 + t));
            if (fabs(f - 2437.0) < 10.0) sig = fmax(sig, -38.0 + 5.0 * sin((f - 2437.0) * 0.6 - t * 2.0));
            if (fabs(f - 2462.0) < 10.0) sig = fmax(sig, -48.0 + 3.0 * cos(f + t));
            if (fabs(f - 2480.0) < 1.2)  sig = fmax(sig, -28.0 + 8.0 * sin(t * 7.0));
            if (fabs(f - 5210.0) < 38.0) sig = fmax(sig, -45.0 + 5.0 * sin((f - 5210.0) * 0.3 + t * 3.0));
            if (fabs(f - 5775.0) < 38.0) sig = fmax(sig, -52.0 + 4.0 * cos((f - 5775.0) * 0.25 - t));
            if (fabs(f - 6025.0) < 76.0) sig = fmax(sig, -49.0 + 5.0 * sin((f - 6025.0) * 0.15 + t * 2.0));
            if (fabs(f - 6505.0) < 38.0) sig = fmax(sig, -56.0 + 4.0 * cos((f - 6505.0) * 0.2 + t));
            avg_db[i] = (float)sig;
            max_db[i] = (float)(sig + 6.0 + 4.0 * fabs(sin(i * 0.37 + t * 4.0)));
        }
        usleep(120000);
    } else {
        a9000_set_rx_mode(s->dev, A9000_RX_SISO_CH0);
        const double norm = 1.0 / (256.0 * 256.0); /* Hann coherent gain for N=512 */
        for (size_t h = 0; h < nhops && !g_quit; ++h) {
            pthread_mutex_lock(&s->cfg_mtx);
            bool changed = (s->cfg.gen != gen || s->cfg.paused);
            pthread_mutex_unlock(&s->cfg_mtx);
            if (changed) return;

            uint64_t af = 0;
            if (a9000_set_frequency(s->dev, (uint64_t)hops[h]->freq_mhz * 1000000ull,
                                    hops[h]->bw_mhz * 1000000u, &af) != A9000_OK) continue;
            if (a9000_set_sample_rate(s->dev, hops[h]->rate_msps * 1000000u) != A9000_OK) continue;

            struct hop_accum acc;
            memset(&acc, 0, sizeof(acc));
            a9000_stream_rx(s->dev, A9000_FMT_CS16, 20u, hop_cb, &acc, NULL);
            if (acc.count == 0) continue;

            double fc = (double)af / 1e6;
            double fs = (double)hops[h]->rate_msps;
            for (uint32_t k = 0; k < SCAN_FFT; ++k) {
                double fm = fc + ((double)k - (double)SCAN_FFT / 2.0) * (fs / (double)SCAN_FFT);
                if (fm < hops[h]->keep_lo_mhz || fm > hops[h]->keep_hi_mhz) continue;
                int bi = (int)llround((fm - start_mhz) / step_mhz);
                if (bi < 0 || (uint32_t)bi >= NBINS) continue;
                double pa = (acc.sum[k] / (double)acc.count) * norm;
                double pm = acc.maxv[k] * norm;
                float dba = (pa > 1e-15) ? (float)(10.0 * log10(pa)) : -140.0f;
                float dbm = (pm > 1e-15) ? (float)(10.0 * log10(pm)) : -140.0f;
                if (hits[bi] == 0u || dba > avg_db[bi]) avg_db[bi] = dba;
                if (hits[bi] == 0u || dbm > max_db[bi]) max_db[bi] = dbm;
                hits[bi]++;
            }
        }
    }

    /* Pack Binary Frame Type 0x02: 32-byte header + interleaved c32 (avg_db, max_db) for whitehatgl! */
    size_t frame_len = 32u + NBINS * 8u;
    uint8_t *buf = malloc(frame_len);
    if (!buf) return;
    memset(buf, 0, 32u);
    put_le32(buf + 0, BIN_MAGIC);
    buf[4] = MSG_SCAN_FRAME;
    buf[5] = (uint8_t)band;
    put_le32(buf + 8, NBINS);
    put_le64(buf + 16, (uint64_t)llround(start_mhz * 1e6));
    put_le64(buf + 24, (uint64_t)llround(step_mhz * 1e6));
    float *dst = (float *)(buf + 32u);
    for (uint32_t i = 0; i < NBINS; ++i) {
        dst[i * 2u + 0u] = avg_db[i];
        dst[i * 2u + 1u] = max_db[i];
    }
    ws_broadcast(s, 0x02u, buf, frame_len);
    free(buf);
}

/* =========================================================================
 * Live Stream Callback + Demo Generator + Radio Worker Thread
 * ========================================================================= */
struct live_push_ctx {
    struct server_ctx *s;
    a9000_format_t     fmt;
    uint64_t           freq_hz;
    uint32_t           rate_hz;
    uint32_t           bw_hz;
    uint32_t           gen;
    uint64_t           last_push_us;
    uint64_t           last_stat_us;
    uint64_t           bursts_win;
    uint64_t           bytes_win;
    uint32_t           last_seq;
    bool               have_seq;
    uint8_t           *frame_buf;
};

static int live_rx_cb(const void *samples, size_t num_samples,
                      const a9000_burst_meta_t *meta, void *ud) {
    struct live_push_ctx *c = (struct live_push_ctx *)ud;
    struct server_ctx *s = c->s;
    uint64_t now = now_us();

    uint8_t nch = (meta && meta->num_channels == 2u) ? 2u : 1u;
    size_t bps = (c->fmt == A9000_FMT_CS8) ? 2u : 4u;
    size_t pay_bytes = num_samples * bps * nch;
    c->bursts_win++;
    c->bytes_win += pay_bytes;

    if (meta) {
        if (c->have_seq && meta->burst_seq > c->last_seq + 1u) {
            pthread_mutex_lock(&s->cfg_mtx);
            s->stat_drops += (uint64_t)(meta->burst_seq - c->last_seq - 1u);
            pthread_mutex_unlock(&s->cfg_mtx);
        }
        c->last_seq = meta->burst_seq;
        c->have_seq = true;
    }

    /* Update telemetry ~2 Hz */
    if (now - c->last_stat_us >= 500000ull) {
        double dt = (double)(now - c->last_stat_us) * 1e-6;
        pthread_mutex_lock(&s->cfg_mtx);
        s->stat_bursts_s = (double)c->bursts_win / dt;
        s->stat_mb_s = ((double)c->bytes_win / dt) / 1e6;
        pthread_mutex_unlock(&s->cfg_mtx);
        c->bursts_win = 0;
        c->bytes_win = 0;
        c->last_stat_us = now;
        broadcast_status(s);
    }

    /* Push binary burst frame at ~40 FPS whenever at least one browser is connected */
    if (s->client_count > 0 && (now - c->last_push_us >= 24000ull)) {
        c->last_push_us = now;
        uint8_t *b = c->frame_buf;
        memset(b, 0, 32u);
        put_le32(b + 0, BIN_MAGIC);
        b[4] = MSG_IQ_BURST;
        b[5] = (uint8_t)c->fmt;
        b[6] = nch;
        b[7] = 0u;
        put_le32(b + 8, (uint32_t)num_samples);
        put_le32(b + 12, meta ? meta->burst_seq : 0u);
        put_le64(b + 16, c->freq_hz);
        put_le32(b + 24, c->rate_hz);
        put_le32(b + 28, c->bw_hz);
        memcpy(b + 32u, samples, pay_bytes);
        ws_broadcast(s, 0x02u, b, 32u + pay_bytes);
    }

    pthread_mutex_lock(&s->cfg_mtx);
    bool stop = (g_quit != 0 || s->cfg.gen != c->gen || s->cfg.paused);
    pthread_mutex_unlock(&s->cfg_mtx);
    return stop ? 1 : 0;
}

static uint32_t g_rng = 0x12345678u;
static inline float randf_sym(void) {
    g_rng = g_rng * 1664525u + 1013904223u;
    return ((float)(int32_t)g_rng) * (1.0f / 2147483648.0f);
}

static void push_demo_burst(struct server_ctx *s, const struct radio_cfg *c, uint32_t seq, uint8_t *frame_buf) {
    uint8_t nch = c->mimo ? 2u : 1u;
    size_t nsamp = c->mimo ? A9000_MIMO_BURST_SAMPLES : A9000_BURST_SAMPLES;
    bool is_cs8 = (c->fmt == A9000_FMT_CS8);
    size_t bps = is_cs8 ? 2u : 4u;
    size_t pay_bytes = nsamp * bps * nch;

    double g0 = c->agc[0] ? 0.25 : (0.015 * pow(10.0, (double)(c->gain[0].lna * 3 + c->gain[0].lpf * 2 + c->gain[0].digital) / 22.0));
    double g1 = c->agc[1] ? 0.25 : (0.015 * pow(10.0, (double)(c->gain[1].lna * 3 + c->gain[1].lpf * 2 + c->gain[1].digital) / 22.0));
    double t = (double)now_us() * 1e-6;
    double ph_delta = -1.23 + 0.15 * sin(t * 0.6); /* ~ -70 deg coherent MIMO phase */
    double f_tone1 = 0.08 + 0.02 * sin(t * 0.4);
    double f_tone2 = -0.22;
    double burst_on = (sin(t * 5.0) > -0.2) ? 1.0 : 0.25;

    uint8_t *pay = frame_buf + 32u;
    for (size_t k = 0; k < nsamp; ++k) {
        double p1 = 2.0 * M_PI * f_tone1 * (double)k + t * 17.0;
        double p2 = 2.0 * M_PI * f_tone2 * (double)k - t * 11.0;
        /* Simulated OFDM-like wideband + narrowband carriers */
        double s_re = 0.55 * burst_on * cos(p1) + 0.25 * cos(p2) + 0.15 * cos(2.0 * M_PI * 0.13 * (double)k);
        double s_im = 0.55 * burst_on * sin(p1) + 0.25 * sin(p2) + 0.15 * sin(2.0 * M_PI * 0.13 * (double)k);

        double i0 = g0 * (s_re + 0.18 * randf_sym());
        double q0 = g0 * (s_im + 0.18 * randf_sym());
        if (i0 > 0.98) i0 = 0.98;
        if (i0 < -0.98) i0 = -0.98;
        if (q0 > 0.98) q0 = 0.98;
        if (q0 < -0.98) q0 = -0.98;

        if (is_cs8) {
            ((int8_t *)pay)[k * 2u + 0u] = (int8_t)(i0 * 127.0);
            ((int8_t *)pay)[k * 2u + 1u] = (int8_t)(q0 * 127.0);
        } else {
            ((int16_t *)pay)[k * 2u + 0u] = (int16_t)(i0 * 32767.0);
            ((int16_t *)pay)[k * 2u + 1u] = (int16_t)(q0 * 32767.0);
        }

        if (nch == 2u) {
            double cph = cos(ph_delta), sph = sin(ph_delta);
            double r1_re = s_re * cph - s_im * sph;
            double r1_im = s_re * sph + s_im * cph;
            double i1 = g1 * (r1_re + 0.18 * randf_sym());
            double q1 = g1 * (r1_im + 0.18 * randf_sym());
            if (i1 > 0.98) i1 = 0.98;
            if (i1 < -0.98) i1 = -0.98;
            if (q1 > 0.98) q1 = 0.98;
            if (q1 < -0.98) q1 = -0.98;
            uint8_t *pay1 = pay + nsamp * bps;
            if (is_cs8) {
                ((int8_t *)pay1)[k * 2u + 0u] = (int8_t)(i1 * 127.0);
                ((int8_t *)pay1)[k * 2u + 1u] = (int8_t)(q1 * 127.0);
            } else {
                ((int16_t *)pay1)[k * 2u + 0u] = (int16_t)(i1 * 32767.0);
                ((int16_t *)pay1)[k * 2u + 1u] = (int16_t)(q1 * 32767.0);
            }
        }
    }

    memset(frame_buf, 0, 32u);
    put_le32(frame_buf + 0, BIN_MAGIC);
    frame_buf[4] = MSG_IQ_BURST;
    frame_buf[5] = (uint8_t)c->fmt;
    frame_buf[6] = nch;
    put_le32(frame_buf + 8, (uint32_t)nsamp);
    put_le32(frame_buf + 12, seq);
    put_le64(frame_buf + 16, c->freq_hz);
    put_le32(frame_buf + 24, c->rate_hz);
    put_le32(frame_buf + 28, c->bw_hz);
    ws_broadcast(s, 0x02u, frame_buf, 32u + pay_bytes);
}

static void *radio_worker(void *arg) {
    struct server_ctx *s = (struct server_ctx *)arg;
    uint8_t *frame_buf = malloc(32u + A9000_BURST_SAMPLES * 4u);
    if (!frame_buf) return NULL;

    uint32_t applied_gen = 0xffffffffu;
    bool     have_rf = false;
    uint64_t rf_freq_hz = 0;
    uint32_t rf_bw_hz = 0;
    uint32_t rf_rate_hz = 0;
    bool     rf_mimo = false;
    uint32_t demo_seq = 0;
    uint64_t last_demo_stat = now_us();

    while (!g_quit) {
        struct radio_cfg c;
        pthread_mutex_lock(&s->cfg_mtx);
        c = s->cfg;
        pthread_mutex_unlock(&s->cfg_mtx);

        if (c.paused || s->client_count == 0) {
            usleep(40000);
            continue;
        }

        if (c.scan_band != SCAN_OFF) {
            have_rf = false;
            run_panoramic_sweep(s, c.scan_band, c.gen);
            continue;
        }

        if (s->demo) {
            if (applied_gen != c.gen) {
                applied_gen = c.gen;
                uint8_t b = 0, cc = 0, ce = 0, bwc = 0, sco = 0;
                uint64_t hw_lo = c.freq_hz;
                uint64_t af = c.freq_hz;
                int64_t nco = 0;
                uint32_t abw = c.bw_hz;
                if (a9000_freq_to_chan(c.freq_hz, c.bw_hz, &b, &cc, &ce, &bwc, &sco, &hw_lo) == A9000_OK) {
                    if (bwc == 2u)      abw = 160000000u;
                    else if (bwc == 1u) abw = 80000000u;
                    else if (sco != 0u) abw = 40000000u;
                    else                abw = 20000000u;
                    nco = (int64_t)c.freq_hz - (int64_t)hw_lo;
                    int64_t max_nco = (int64_t)(abw / 2u);
                    if (nco > max_nco) nco = max_nco;
                    if (nco < -max_nco) nco = -max_nco;
                    af = (uint64_t)((int64_t)hw_lo + nco);
                }
                pthread_mutex_lock(&s->cfg_mtx);
                s->stat_actual_freq_hz = af;
                s->stat_hw_freq_hz = hw_lo;
                s->stat_nco_hz = nco;
                s->stat_actual_bw_hz = abw;
                s->stat_actual_rate_hz = c.rate_hz;
                s->stat_bursts_s = 40.0;
                s->stat_mb_s = 0.66;
                pthread_mutex_unlock(&s->cfg_mtx);
                broadcast_status(s);
            }
            push_demo_burst(s, &c, demo_seq++, frame_buf);
            if (now_us() - last_demo_stat >= 1000000ull) {
                last_demo_stat = now_us();
                broadcast_status(s);
            }
            usleep(25000);
            continue;
        }

        /* Apply hardware configuration whenever generation changes.
         * Skip full PLL retune when only gain/AGC/format changed. */
        if (applied_gen != c.gen) {
            bool rf_changed = !have_rf ||
                              c.freq_hz != rf_freq_hz ||
                              c.bw_hz != rf_bw_hz ||
                              c.rate_hz != rf_rate_hz ||
                              c.mimo != rf_mimo;
            uint64_t actual_f = s->stat_actual_freq_hz ? s->stat_actual_freq_hz : c.freq_hz;
            if (rf_changed) {
                a9000_set_frequency(s->dev, c.freq_hz, c.bw_hz, &actual_f);
                a9000_set_rx_mode(s->dev, c.mimo ? A9000_RX_MIMO_2X2 : A9000_RX_SISO_CH0);
                a9000_set_sample_rate(s->dev, c.rate_hz);
                have_rf = true;
                rf_freq_hz = c.freq_hz;
                rf_bw_hz = c.bw_hz;
                rf_rate_hz = c.rate_hz;
                rf_mimo = c.mimo;
            }
            for (uint8_t ch = 0; ch < 2u; ++ch) {
                if (c.agc[ch]) a9000_set_gain_manual_ch(s->dev, ch, false);
                else a9000_set_gain_ch(s->dev, ch, &c.gain[ch]);
            }
            pthread_mutex_lock(&s->cfg_mtx);
            s->stat_actual_freq_hz = actual_f;
            s->stat_hw_freq_hz = a9000_get_hw_frequency(s->dev);
            s->stat_nco_hz = a9000_get_nco_offset(s->dev);
            s->stat_actual_bw_hz = a9000_get_bandwidth(s->dev);
            s->stat_actual_rate_hz = a9000_get_sample_rate(s->dev);
            pthread_mutex_unlock(&s->cfg_mtx);
            applied_gen = c.gen;
            broadcast_status(s);
        }

        struct live_push_ctx pctx;
        memset(&pctx, 0, sizeof(pctx));
        pctx.s = s;
        pctx.fmt = c.fmt;
        pctx.freq_hz = s->stat_actual_freq_hz;
        pctx.rate_hz = s->stat_actual_rate_hz;
        pctx.bw_hz = s->stat_actual_bw_hz;
        pctx.gen = c.gen;
        pctx.last_stat_us = now_us();
        pctx.frame_buf = frame_buf;

        a9000_stream_rx(s->dev, c.fmt, 0u, live_rx_cb, &pctx, NULL);
    }

    free(frame_buf);
    return NULL;
}

/* =========================================================================
 * Lightweight JSON Command Parser (Client -> Server)
 * ========================================================================= */
static bool json_find_double(const char *js, const char *key, double *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(js, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    char *end = NULL;
    double v = strtod(p + 1, &end);
    if (end == p + 1) return false;
    *out = v;
    return true;
}

static bool json_find_bool(const char *js, const char *key, bool *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(js, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (strncmp(p, "true", 4) == 0)  { *out = true;  return true; }
    if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
    return false;
}

static bool json_find_str(const char *js, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(js, pat);
    if (!p) return false;
    p = strchr(p + strlen(pat), ':');
    if (!p) return false;
    p = strchr(p + 1, '"');
    if (!p) return false;
    p++;
    const char *q = strchr(p, '"');
    if (!q) return false;
    size_t len = (size_t)(q - p);
    if (len >= cap) len = cap - 1u;
    memcpy(out, p, len);
    out[len] = '\0';
    return true;
}

static void handle_ws_command(struct server_ctx *s, const char *msg) {
    char cmd[32] = {0};
    if (!json_find_str(msg, "cmd", cmd, sizeof(cmd))) return;

    bool changed = false;
    pthread_mutex_lock(&s->cfg_mtx);

    if (strcmp(cmd, "tune") == 0) {
        double v = 0;
        if (json_find_double(msg, "freq_mhz", &v) && v >= 2380.0 && v <= 7175.0) {
            s->cfg.freq_hz = (uint64_t)llround(v * 1e6);
            s->cfg.scan_band = SCAN_OFF;
            changed = true;
        }
        if (json_find_double(msg, "bw_mhz", &v)) {
            uint32_t bw = (uint32_t)llround(v * 1e6);
            if (bw == 20000000u || bw == 40000000u || bw == 80000000u || bw == 160000000u) {
                s->cfg.bw_hz = bw;
                changed = true;
            }
        }
        if (json_find_double(msg, "rate_msps", &v)) {
            uint32_t r = (uint32_t)llround(v * 1e6);
            if (r == 20000000u || r == 40000000u || r == 80000000u ||
                r == 160000000u || r == 320000000u) {
                if (s->cfg.mimo && r > 160000000u) r = 160000000u;
                if (!s->cfg.mimo && r < 40000000u) r = 40000000u;
                s->cfg.rate_hz = r;
                changed = true;
            }
        }
    } else if (strcmp(cmd, "mode") == 0) {
        bool m = false;
        if (json_find_bool(msg, "mimo", &m)) {
            s->cfg.mimo = m;
            s->cfg.scan_band = SCAN_OFF;
            if (m && s->cfg.rate_hz > 160000000u) s->cfg.rate_hz = 160000000u;
            if (!m && s->cfg.rate_hz < 40000000u) s->cfg.rate_hz = 40000000u;
            changed = true;
        }
    } else if (strcmp(cmd, "format") == 0) {
        char f[16] = {0};
        if (json_find_str(msg, "fmt", f, sizeof(f))) {
            if (strcmp(f, "cs8") == 0)       { s->cfg.fmt = A9000_FMT_CS8;  changed = true; }
            else if (strcmp(f, "cs16") == 0) { s->cfg.fmt = A9000_FMT_CS16; changed = true; }
        }
    } else if (strcmp(cmd, "gain") == 0) {
        double chd = 0;
        int ch = json_find_double(msg, "ch", &chd) ? (int)chd : 0;
        if (ch >= 0 && ch < 2) {
            bool agc = false;
            if (json_find_bool(msg, "auto", &agc)) {
                s->cfg.agc[ch] = agc;
                changed = true;
            }
            double lna = 0, lpf = 0, dig = 0;
            if (json_find_double(msg, "lna", &lna)) {
                s->cfg.gain[ch].lna = (uint8_t)(lna < 0 ? 0 : (lna > 5 ? 5 : lna));
                s->cfg.agc[ch] = false;
                changed = true;
            }
            if (json_find_double(msg, "lpf", &lpf)) {
                s->cfg.gain[ch].lpf = (uint8_t)(lpf < 0 ? 0 : (lpf > 8 ? 8 : lpf));
                s->cfg.agc[ch] = false;
                changed = true;
            }
            if (json_find_double(msg, "dig", &dig)) {
                s->cfg.gain[ch].digital = (uint8_t)(dig < 0 ? 0 : (dig > 12 ? 12 : dig));
                s->cfg.agc[ch] = false;
                changed = true;
            }
        }
    } else if (strcmp(cmd, "scan") == 0) {
        char b[16] = {0};
        if (json_find_str(msg, "band", b, sizeof(b))) {
            if (strcmp(b, "2g") == 0)       s->cfg.scan_band = SCAN_2G;
            else if (strcmp(b, "5g") == 0)  s->cfg.scan_band = SCAN_5G;
            else if (strcmp(b, "6g") == 0)  s->cfg.scan_band = SCAN_6G;
            else if (strcmp(b, "all") == 0) s->cfg.scan_band = SCAN_ALL;
            else                            s->cfg.scan_band = SCAN_OFF;
            changed = true;
        }
    } else if (strcmp(cmd, "pause") == 0) {
        bool p = false;
        if (json_find_bool(msg, "paused", &p)) {
            s->cfg.paused = p;
            changed = true;
        }
    }

    if (changed) {
        s->cfg.gen++;
        if (s->dev) a9000_stop_rx(s->dev);
    }
    pthread_mutex_unlock(&s->cfg_mtx);
    if (changed) broadcast_status(s);
}

/* =========================================================================
 * HTTP Static File Serving & WebSocket Upgrade
 * ========================================================================= */
static const char *mime_type(const char *path) {
    const char *dot = strrchr(path, '.');
    if (!dot) return "application/octet-stream";
    if (strcmp(dot, ".html") == 0) return "text/html; charset=utf-8";
    if (strcmp(dot, ".js") == 0 || strcmp(dot, ".mjs") == 0) return "application/javascript; charset=utf-8";
    if (strcmp(dot, ".css") == 0)  return "text/css; charset=utf-8";
    if (strcmp(dot, ".wasm") == 0) return "application/wasm";
    if (strcmp(dot, ".json") == 0) return "application/json";
    if (strcmp(dot, ".png") == 0)  return "image/png";
    if (strcmp(dot, ".svg") == 0)  return "image/svg+xml";
    return "application/octet-stream";
}

static void serve_static_file(int fd, const char *web_root, const char *req_path) {
    char rel[256];
    if (strcmp(req_path, "/") == 0) {
        snprintf(rel, sizeof(rel), "index.html");
    } else {
        const char *p = (req_path[0] == '/') ? req_path + 1 : req_path;
        size_t len = strcspn(p, "?#");
        if (len == 0 || len >= sizeof(rel) || strstr(p, "..") != NULL) {
            const char *r400 = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            (void)send_all(fd, r400, strlen(r400));
            return;
        }
        memcpy(rel, p, len);
        rel[len] = '\0';
    }

    char full[512];
    snprintf(full, sizeof(full), "%s/%s", web_root, rel);
    FILE *f = fopen(full, "rb");
    if (!f) {
        const char *r404 = "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found";
        (void)send_all(fd, r404, strlen(r404));
        return;
    }
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    rewind(f);
    if (sz < 0) { fclose(f); return; }

    uint8_t *data = malloc((size_t)sz + 1u);
    if (!data) { fclose(f); return; }
    size_t got = fread(data, 1, (size_t)sz, f);
    fclose(f);

    char hdr[512];
    int hlen = snprintf(hdr, sizeof(hdr),
                        "HTTP/1.1 200 OK\r\n"
                        "Content-Type: %s\r\n"
                        "Content-Length: %zu\r\n"
                        "Cache-Control: no-cache\r\n"
                        "Connection: close\r\n\r\n",
                        mime_type(rel), got);
    (void)send_all(fd, hdr, (size_t)hlen);
    if (got > 0) (void)send_all(fd, data, got);
    free(data);
}

static bool handle_ws_client_read(struct server_ctx *s, int fd) {
    uint8_t hdr[2];
    ssize_t n = recv(fd, hdr, 2, MSG_WAITALL);
    if (n != 2) return false;
    uint8_t opcode = hdr[0] & 0x0fu;
    bool masked = (hdr[1] & 0x80u) != 0;
    uint64_t plen = hdr[1] & 0x7fu;

    if (plen == 126u) {
        uint8_t ext[2];
        if (recv(fd, ext, 2, MSG_WAITALL) != 2) return false;
        plen = ((uint64_t)ext[0] << 8) | ext[1];
    } else if (plen == 127u) {
        uint8_t ext[8];
        if (recv(fd, ext, 8, MSG_WAITALL) != 8) return false;
        plen = 0;
        for (int i = 0; i < 8; ++i) plen = (plen << 8) | ext[i];
    }
    if (plen > 65536u) return false;

    uint8_t mask[4] = {0};
    if (masked && recv(fd, mask, 4, MSG_WAITALL) != 4) return false;

    char *pay = malloc((size_t)plen + 1u);
    if (!pay) return false;
    if (plen > 0 && recv(fd, pay, (size_t)plen, MSG_WAITALL) != (ssize_t)plen) {
        free(pay);
        return false;
    }
    if (masked) {
        for (size_t i = 0; i < (size_t)plen; ++i) pay[i] ^= (char)mask[i & 3u];
    }
    pay[plen] = '\0';

    if (opcode == 0x08u) { /* close */
        free(pay);
        return false;
    } else if (opcode == 0x09u) { /* ping -> pong */
        pthread_mutex_lock(&s->ws_mtx);
        ws_send_frame_fd(fd, 0x0au, pay, (size_t)plen);
        pthread_mutex_unlock(&s->ws_mtx);
    } else if (opcode == 0x01u) { /* text JSON command */
        handle_ws_command(s, pay);
    }
    free(pay);
    return true;
}

static bool upgrade_websocket(struct server_ctx *s, int fd, const char *req) {
    const char *k = strcasestr(req, "Sec-WebSocket-Key:");
    if (!k) return false;
    k += strlen("Sec-WebSocket-Key:");
    while (*k == ' ' || *k == '\t') k++;
    const char *eol = strstr(k, "\r\n");
    if (!eol || (size_t)(eol - k) > 128u) return false;

    char concat[256];
    size_t klen = (size_t)(eol - k);
    memcpy(concat, k, klen);
    static const char GUID[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    memcpy(concat + klen, GUID, sizeof(GUID));

    uint8_t digest[20];
    sha1_digest((const uint8_t *)concat, klen + sizeof(GUID) - 1u, digest);
    char accept_b64[64];
    base64_encode(digest, 20, accept_b64);

    char resp[512];
    int rlen = snprintf(resp, sizeof(resp),
                        "HTTP/1.1 101 Switching Protocols\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        "Sec-WebSocket-Accept: %s\r\n\r\n",
                        accept_b64);
    if (send_all(fd, resp, (size_t)rlen) < 0) return false;

    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

    pthread_mutex_lock(&s->ws_mtx);
    int slot = -1;
    for (int i = 0; i < MAX_WS_CLIENTS; ++i) {
        if (!s->clients[i].active) { slot = i; break; }
    }
    if (slot >= 0) {
        s->clients[slot].fd = fd;
        s->clients[slot].active = true;
        s->client_count++;
    }
    pthread_mutex_unlock(&s->ws_mtx);
    if (slot < 0) return false;

    broadcast_status(s);
    return true;
}

static bool dir_has_index(const char *dir) {
    char p[1024];
    int n = snprintf(p, sizeof(p), "%s/index.html", dir);
    if (n <= 0 || (size_t)n >= sizeof(p)) return false;
    struct stat st;
    return stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

static const char *find_web_root(const char *explicit_root) {
    static char resolved[1024];
    if (explicit_root && dir_has_index(explicit_root)) return explicit_root;

    /* Prefer paths relative to the executable itself so invoking
     * /path/to/build/a9000_web from any working directory just works. */
    char exe[768];
    ssize_t len = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (len > 0) {
        exe[len] = '\0';
        char *slash = strrchr(exe, '/');
        if (slash) {
            *slash = '\0';
            static const char *rel_suffixes[] = {
                "/../gui/web",
                "/gui/web",
                "/../share/a9000-sdr/web",
            };
            for (size_t i = 0; i < sizeof(rel_suffixes) / sizeof(rel_suffixes[0]); ++i) {
                int n = snprintf(resolved, sizeof(resolved), "%s%s", exe, rel_suffixes[i]);
                if (n > 0 && (size_t)n < sizeof(resolved) && dir_has_index(resolved)) {
                    return resolved;
                }
            }
        }
    }

    static const char *cands[] = {
        "./gui/web",
        "../gui/web",
        "./a9000-sdr-oss/gui/web",
        "/usr/local/share/a9000-sdr/web",
        "/usr/share/a9000-sdr/web",
    };
    for (size_t i = 0; i < sizeof(cands) / sizeof(cands[0]); ++i) {
        if (dir_has_index(cands[i])) return cands[i];
    }
    const char *fallback = explicit_root ? explicit_root : "./gui/web";
    fprintf(stderr, "[a9000_web] WARNING: index.html not found (checked exe-relative and CWD); "
                    "pass -r <gui/web dir> (using %s)\n", fallback);
    return fallback;
}

static void usage(const char *prog) {
    fprintf(stderr,
            "Usage: %s [options]\n\n"
            "Options:\n"
            "  -H <addr>     Bind address (default: 127.0.0.1; use 0.0.0.0 for LAN/Tailscale)\n"
            "  -p <port>     HTTP/WebSocket port (default: 8090)\n"
            "  -r <dir>      Web GUI static assets directory (auto-detected by default)\n"
            "  -f <MHz>      Initial center frequency in MHz (default: 5210)\n"
            "  -b <MHz>      Initial RF bandwidth: 20, 40, 80, or 160 (default: 80)\n"
            "  -s <MSps>     Initial sample rate (default: 80)\n"
            "  -M            Start in 2x2 MIMO mode\n"
            "  -w <fw_dir>   Directory containing MT7925 stock firmware .bin files\n"
            "  -d <index>    Device index (default: 0)\n"
            "  -R            Force firmware reload on open\n"
            "  -D            Demo mode (synthetic tri-band + 2x2 MIMO RF without hardware)\n"
            "  -h            Show this help\n",
            prog);
}

int main(int argc, char **argv) {
    const char *bind_addr = "127.0.0.1";
    int port = 8090;
    const char *web_root_arg = NULL;
    const char *fw_dir = NULL;
    int dev_idx = 0;
    bool force_reload = false;
    bool demo = false;
    double freq_mhz = 5210.0, bw_mhz = 80.0, rate_msps = 80.0;
    bool mimo = false;

    int opt;
    while ((opt = getopt(argc, argv, "H:p:r:f:b:s:Mw:d:RDh")) != -1) {
        switch (opt) {
        case 'H': bind_addr = optarg; break;
        case 'p': port = atoi(optarg); break;
        case 'r': web_root_arg = optarg; break;
        case 'f': freq_mhz = atof(optarg); break;
        case 'b': bw_mhz = atof(optarg); break;
        case 's': rate_msps = atof(optarg); break;
        case 'M': mimo = true; break;
        case 'w': fw_dir = optarg; break;
        case 'd': dev_idx = atoi(optarg); break;
        case 'R': force_reload = true; break;
        case 'D': demo = true; break;
        case 'h':
        default:
            usage(argv[0]);
            return (opt == 'h') ? 0 : 2;
        }
    }

    init_scan_window();
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);

    struct server_ctx s;
    memset(&s, 0, sizeof(s));
    pthread_mutex_init(&s.cfg_mtx, NULL);
    pthread_mutex_init(&s.ws_mtx, NULL);
    for (int i = 0; i < MAX_WS_CLIENTS; ++i) s.clients[i].fd = -1;

    s.demo = demo;
    s.web_root = find_web_root(web_root_arg);
    s.cfg.freq_hz = (uint64_t)llround(freq_mhz * 1e6);
    s.cfg.bw_hz = (uint32_t)llround(bw_mhz * 1e6);
    s.cfg.rate_hz = (uint32_t)llround(rate_msps * 1e6);
    s.cfg.fmt = A9000_FMT_CS16;
    s.cfg.mimo = mimo;
    s.cfg.agc[0] = true;
    s.cfg.agc[1] = true;
    s.cfg.gain[0] = (a9000_gain_t){3, 4, 6};
    s.cfg.gain[1] = (a9000_gain_t){3, 4, 6};
    s.cfg.scan_band = SCAN_OFF;
    s.cfg.gen = 1u;

    if (!s.demo) {
        int rc = a9000_open(&s.dev, dev_idx, fw_dir, force_reload);
        if (rc != A9000_OK) {
            fprintf(stderr, "[a9000_web] a9000_open failed (%s). Run with -D for synthetic demo mode.\n",
                    a9000_strerror(rc));
            return 1;
        }
    }

    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) { perror("socket"); return 1; }
    int one = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, bind_addr, &addr.sin_addr) != 1) {
        fprintf(stderr, "[a9000_web] Invalid bind address: %s\n", bind_addr);
        close(srv);
        if (s.dev) a9000_close(s.dev);
        return 1;
    }
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(srv);
        if (s.dev) a9000_close(s.dev);
        return 1;
    }
    if (listen(srv, 16) < 0) {
        perror("listen");
        close(srv);
        if (s.dev) a9000_close(s.dev);
        return 1;
    }

    pthread_t worker;
    pthread_create(&worker, NULL, radio_worker, &s);

    fprintf(stderr, "[a9000_web] Listening on http://%s:%d (web_root=%s, mode=%s)\n",
            bind_addr, port, s.web_root, s.demo ? "DEMO" : "LIVE-A9000");

    while (!g_quit) {
        struct pollfd pfds[1 + MAX_WS_CLIENTS];
        int map[1 + MAX_WS_CLIENTS];
        nfds_t nfds = 0;

        pfds[nfds].fd = srv;
        pfds[nfds].events = POLLIN;
        map[nfds++] = -1;

        pthread_mutex_lock(&s.ws_mtx);
        for (int i = 0; i < MAX_WS_CLIENTS; ++i) {
            if (s.clients[i].active) {
                pfds[nfds].fd = s.clients[i].fd;
                pfds[nfds].events = POLLIN;
                map[nfds++] = i;
            }
        }
        pthread_mutex_unlock(&s.ws_mtx);

        int pr = poll(pfds, nfds, 100);
        if (pr <= 0) continue;

        if (pfds[0].revents & POLLIN) {
            int cfd = accept(srv, NULL, NULL);
            if (cfd >= 0) {
                struct timeval tv = {2, 0};
                setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
                char req[4096];
                ssize_t rlen = recv(cfd, req, sizeof(req) - 1u, 0);
                if (rlen > 0) {
                    req[rlen] = '\0';
                    char method[16] = {0}, path[256] = {0};
                    if (sscanf(req, "%15s %255s", method, path) == 2 && strcmp(method, "GET") == 0) {
                        if (strncmp(path, "/ws", 3) == 0 && strcasestr(req, "Upgrade: websocket")) {
                            struct timeval tv0 = {0, 0};
                            setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &tv0, sizeof(tv0));
                            if (!upgrade_websocket(&s, cfd, req)) close(cfd);
                        } else {
                            serve_static_file(cfd, s.web_root, path);
                            close(cfd);
                        }
                    } else {
                        close(cfd);
                    }
                } else {
                    close(cfd);
                }
            }
        }

        for (nfds_t k = 1; k < nfds; ++k) {
            if (!(pfds[k].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            int idx = map[k];
            bool ok = (pfds[k].revents & POLLIN) ? handle_ws_client_read(&s, pfds[k].fd) : false;
            if (!ok) {
                pthread_mutex_lock(&s.ws_mtx);
                if (s.clients[idx].active && s.clients[idx].fd == pfds[k].fd) {
                    close(s.clients[idx].fd);
                    s.clients[idx].active = false;
                    s.clients[idx].fd = -1;
                    s.client_count--;
                }
                pthread_mutex_unlock(&s.ws_mtx);
            }
        }
    }

    if (s.dev) a9000_stop_rx(s.dev);
    pthread_join(worker, NULL);

    pthread_mutex_lock(&s.ws_mtx);
    for (int i = 0; i < MAX_WS_CLIENTS; ++i) {
        if (s.clients[i].active) { close(s.clients[i].fd); s.clients[i].active = false; }
    }
    pthread_mutex_unlock(&s.ws_mtx);

    close(srv);
    if (s.dev) a9000_close(s.dev);
    fprintf(stderr, "[a9000_web] Shutdown clean.\n");
    return 0;
}
