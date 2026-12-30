/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#include "a9000_internal.h"
#include <math.h>

static int rate_to_tap448(uint32_t rate_hz, uint32_t *val_out) {
    switch (rate_hz) {
    case  40000000u: *val_out = 0x008c0400u; return A9000_OK;
    case  80000000u: *val_out = 0x00880400u; return A9000_OK;
    case 160000000u: *val_out = 0x00840400u; return A9000_OK;
    case 320000000u: *val_out = 0x00800400u; return A9000_OK;
    default:         return A9000_ERR_INVALID;
    }
}

static uint32_t bus_rate_for(uint32_t per_ch_rate_hz, a9000_rx_mode_t mode) {
    return (mode == A9000_RX_MIMO_2X2) ? (per_ch_rate_hz * 2u) : per_ch_rate_hz;
}

uint32_t a9k_icap_wait_us_for_rate(uint32_t rate_hz, a9000_rx_mode_t mode) {
    /* Time required to fill all 4,096 words of the 16 KiB Mode-1 ring + safety margin.
     * In 2x2 MIMO mode the hardware bus alternates WF0/WF1 at bus_rate = 2 * per_ch_rate
     * (40..320 Mwords/s total), so a full 4,096-word wrap takes 4096 / bus_rate. */
    uint32_t bus_hz = bus_rate_for(rate_hz, mode);
    switch (bus_hz) {
    case  40000000u: return 112u; /* 4096 /  40M = 102.4 us */
    case  80000000u: return  60u; /* 4096 /  80M =  51.2 us */
    case 160000000u: return  32u; /* 4096 / 160M =  25.6 us */
    case 320000000u: return  18u; /* 4096 / 320M =  12.8 us */
    default:         return  60u;
    }
}

int a9k_icap_arm(a9000_dev_t *d, uint32_t rate_hz) {
    bool mimo = (d->rx_mode == A9000_RX_MIMO_2X2);
    uint32_t tap448 = 0;
    int r = rate_to_tap448(bus_rate_for(rate_hz, d->rx_mode), &tap448);
    if (r != A9000_OK) return r;

    uint32_t v = 0;
    if (a9k_mcu_reg_rr(d, A9K_ICAP_CLK_MAC, &v) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_CLK_MAC, v | 0x100u) != A9000_OK) return A9000_ERR_USB;

    if (a9k_mcu_reg_rr(d, A9K_ICAP_CLK_SYSRAM, &v) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_CLK_SYSRAM, v & ~0x0ff0u) != A9000_OK) return A9000_ERR_USB;

    if (a9k_mcu_reg_rr(d, A9K_ICAP_PHY_B0_04, &v) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_B0_04, v | 0x02003840u) != A9000_OK) return A9000_ERR_USB;

    if (a9k_mcu_reg_rr(d, A9K_ICAP_PHY_B0_08, &v) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_B0_08, v | 0x02003840u) != A9000_OK) return A9000_ERR_USB;

    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A1_00, 0x04090100u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A1_04, 0x00000010u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A1_08, 0x00000000u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A1_1C, mimo ? 0xf0000000u : 0x70000000u) != A9000_OK)
        return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A3_08, 0x00000000u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_NODE,  0x00000013u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_RATE_CH0, tap448)   != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_RATE_CH1, mimo ? tap448 : 0u) != A9000_OK)
        return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_CTRL,  0x00000100u) != A9000_OK) return A9000_ERR_USB;
    return A9000_OK;
}

int a9000_set_sample_rate(a9000_dev_t *d, uint32_t rate_hz) {
    if (!d) return A9000_ERR_INVALID;
    int r = a9k_icap_arm(d, rate_hz);
    if (r == A9000_OK) d->sample_rate_hz = rate_hz;
    return r;
}

uint32_t a9000_get_sample_rate(const a9000_dev_t *d) {
    return d ? d->sample_rate_hz : 0;
}

int a9000_set_rx_mode(a9000_dev_t *d, a9000_rx_mode_t mode) {
    if (!d || (mode != A9000_RX_SISO_CH0 && mode != A9000_RX_MIMO_2X2))
        return A9000_ERR_INVALID;
    a9000_rx_mode_t prev = d->rx_mode;
    uint32_t prev_rate = d->sample_rate_hz;
    d->rx_mode = mode;

    uint32_t rate = d->sample_rate_hz ? d->sample_rate_hz : 80000000u;
    if (mode == A9000_RX_MIMO_2X2 && rate > 160000000u) rate = 160000000u;
    if (mode == A9000_RX_SISO_CH0 && rate < 40000000u)  rate = 40000000u;

    int r = a9k_icap_arm(d, rate);
    if (r != A9000_OK) {
        d->rx_mode = prev;
        d->sample_rate_hz = prev_rate;
        return r;
    }
    d->sample_rate_hz = rate;
    return A9000_OK;
}

a9000_rx_mode_t a9000_get_rx_mode(const a9000_dev_t *d) {
    return d ? d->rx_mode : A9000_RX_SISO_CH0;
}

/* Sign-extend 14-bit two's complement [0..16383] -> int16_t [-8192..8191]. */
static inline int16_t sext14(uint16_t raw) {
    uint16_t v = raw & 0x3fffu;
    return (v & 0x2000u) ? (int16_t)(v | 0xc000u) : (int16_t)v;
}

/* MT7925 Mode-1 128-bit bank-interleaved SYSRAM layout (verified from ROM/FW):
 * Record index k in [0..1023] (off = k * 4) stores 4 chronological complex samples
 * at word offsets [base + 0, base + 1, base + 1024, base + 1025] where:
 *   base = (off >> 11) * 2048 + (((off << 1) & 0xff8) >> 2)
 */
uint32_t a9000_decode_burst_raw14(const uint8_t raw16k[16384], uint16_t wr_ptr,
                                  a9000_format_t out_fmt, void *out_buf) {
    uint32_t linear[A9000_BURST_SAMPLES];
    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        linear[k * 4u + 0u] = get_le32(raw16k + (base +    0u) * 4u);
        linear[k * 4u + 1u] = get_le32(raw16k + (base +    1u) * 4u);
        linear[k * 4u + 2u] = get_le32(raw16k + (base + 1024u) * 4u);
        linear[k * 4u + 3u] = get_le32(raw16k + (base + 1025u) * 4u);
    }

    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    uint32_t top2_nz = 0;

    if (out_fmt == A9000_FMT_CF32) {
        float *dst = (float *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint32_t w = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            if (w & 0xc000c000u) top2_nz++;
            int16_t q = sext14((uint16_t)(w & 0xffffu));
            int16_t i = sext14((uint16_t)(w >> 16));
            dst[n * 2u + 0u] = (float)i * (1.0f / 8192.0f);
            dst[n * 2u + 1u] = (float)q * (1.0f / 8192.0f);
        }
    } else if (out_fmt == A9000_FMT_CS16) {
        int16_t *dst = (int16_t *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint32_t w = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            if (w & 0xc000c000u) top2_nz++;
            int16_t q = sext14((uint16_t)(w & 0xffffu));
            int16_t i = sext14((uint16_t)(w >> 16));
            dst[n * 2u + 0u] = (int16_t)(i << 2);
            dst[n * 2u + 1u] = (int16_t)(q << 2);
        }
    } else if (out_fmt == A9000_FMT_RAW14) {
        int16_t *dst = (int16_t *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint32_t w = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            if (w & 0xc000c000u) top2_nz++;
            dst[n * 2u + 0u] = sext14((uint16_t)(w >> 16));
            dst[n * 2u + 1u] = sext14((uint16_t)(w & 0xffffu));
        }
    } else { /* A9000_FMT_CS8 */
        int8_t *dst = (int8_t *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint32_t w = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            if (w & 0xc000c000u) top2_nz++;
            int16_t q = sext14((uint16_t)(w & 0xffffu));
            int16_t i = sext14((uint16_t)(w >> 16));
            dst[n * 2u + 0u] = (int8_t)(i >> 6);
            dst[n * 2u + 1u] = (int8_t)(q >> 6);
        }
    }
    return top2_nz;
}

void a9000_decode_burst_cs8(const uint8_t raw8k[8192], uint16_t wr_ptr,
                            a9000_format_t out_fmt, void *out_buf) {
    uint16_t linear[A9000_BURST_SAMPLES];
    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        linear[k * 4u + 0u] = get_le16(raw8k + (base +    0u) * 2u);
        linear[k * 4u + 1u] = get_le16(raw8k + (base +    1u) * 2u);
        linear[k * 4u + 2u] = get_le16(raw8k + (base + 1024u) * 2u);
        linear[k * 4u + 3u] = get_le16(raw8k + (base + 1025u) * 2u);
    }

    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    if (out_fmt == A9000_FMT_CS8) {
        int8_t *dst = (int8_t *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint16_t s = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            dst[n * 2u + 0u] = (int8_t)(s >> 8);
            dst[n * 2u + 1u] = (int8_t)(s & 0xffu);
        }
    } else if (out_fmt == A9000_FMT_CF32) {
        float *dst = (float *)out_buf;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint16_t s = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            dst[n * 2u + 0u] = (float)(int8_t)(s >> 8) * (1.0f / 128.0f);
            dst[n * 2u + 1u] = (float)(int8_t)(s & 0xffu) * (1.0f / 128.0f);
        }
    } else { /* CS16 / RAW14 */
        int16_t *dst = (int16_t *)out_buf;
        int sh = (out_fmt == A9000_FMT_RAW14) ? 6 : 8;
        for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
            uint16_t s = linear[(start + n) & (A9000_BURST_SAMPLES - 1u)];
            dst[n * 2u + 0u] = (int16_t)((int16_t)(int8_t)(s >> 8) << sh);
            dst[n * 2u + 1u] = (int16_t)((int16_t)(int8_t)(s & 0xffu) << sh);
        }
    }
}

uint32_t a9000_decode_burst_raw14_mimo(const uint8_t raw16k[16384], uint16_t wr_ptr,
                                       a9000_format_t out_fmt,
                                       void *out_ch0, void *out_ch1) {
    uint32_t linear[A9000_BURST_SAMPLES];
    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        linear[k * 4u + 0u] = get_le32(raw16k + (base +    0u) * 4u);
        linear[k * 4u + 1u] = get_le32(raw16k + (base +    1u) * 4u);
        linear[k * 4u + 2u] = get_le32(raw16k + (base + 1024u) * 4u);
        linear[k * 4u + 3u] = get_le32(raw16k + (base + 1025u) * 4u);
    }

    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    uint32_t top2_nz = 0;

    /* Even chronological words -> WF0 (ch0), Odd chronological words -> WF1 (ch1) */
    for (uint32_t n = 0; n < A9000_MIMO_BURST_SAMPLES; ++n) {
        uint32_t w0 = linear[(start + n * 2u + 0u) & (A9000_BURST_SAMPLES - 1u)];
        uint32_t w1 = linear[(start + n * 2u + 1u) & (A9000_BURST_SAMPLES - 1u)];
        if (w0 & 0xc000c000u) top2_nz++;
        if (w1 & 0xc000c000u) top2_nz++;

        int16_t i0 = sext14((uint16_t)(w0 >> 16)), q0 = sext14((uint16_t)(w0 & 0xffffu));
        int16_t i1 = sext14((uint16_t)(w1 >> 16)), q1 = sext14((uint16_t)(w1 & 0xffffu));

        if (out_fmt == A9000_FMT_CF32) {
            float *d0 = (float *)out_ch0, *d1 = (float *)out_ch1;
            d0[n * 2u + 0u] = (float)i0 * (1.0f / 8192.0f);
            d0[n * 2u + 1u] = (float)q0 * (1.0f / 8192.0f);
            d1[n * 2u + 0u] = (float)i1 * (1.0f / 8192.0f);
            d1[n * 2u + 1u] = (float)q1 * (1.0f / 8192.0f);
        } else if (out_fmt == A9000_FMT_CS16) {
            int16_t *d0 = (int16_t *)out_ch0, *d1 = (int16_t *)out_ch1;
            d0[n * 2u + 0u] = (int16_t)(i0 << 2);
            d0[n * 2u + 1u] = (int16_t)(q0 << 2);
            d1[n * 2u + 0u] = (int16_t)(i1 << 2);
            d1[n * 2u + 1u] = (int16_t)(q1 << 2);
        } else if (out_fmt == A9000_FMT_RAW14) {
            int16_t *d0 = (int16_t *)out_ch0, *d1 = (int16_t *)out_ch1;
            d0[n * 2u + 0u] = i0; d0[n * 2u + 1u] = q0;
            d1[n * 2u + 0u] = i1; d1[n * 2u + 1u] = q1;
        } else {
            int8_t *d0 = (int8_t *)out_ch0, *d1 = (int8_t *)out_ch1;
            d0[n * 2u + 0u] = (int8_t)(i0 >> 6);
            d0[n * 2u + 1u] = (int8_t)(q0 >> 6);
            d1[n * 2u + 0u] = (int8_t)(i1 >> 6);
            d1[n * 2u + 1u] = (int8_t)(q1 >> 6);
        }
    }
    return top2_nz;
}

void a9000_decode_burst_cs8_mimo(const uint8_t raw8k[8192], uint16_t wr_ptr,
                                 a9000_format_t out_fmt,
                                 void *out_ch0, void *out_ch1) {
    uint16_t linear[A9000_BURST_SAMPLES];
    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        linear[k * 4u + 0u] = get_le16(raw8k + (base +    0u) * 2u);
        linear[k * 4u + 1u] = get_le16(raw8k + (base +    1u) * 2u);
        linear[k * 4u + 2u] = get_le16(raw8k + (base + 1024u) * 2u);
        linear[k * 4u + 3u] = get_le16(raw8k + (base + 1025u) * 2u);
    }

    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    for (uint32_t n = 0; n < A9000_MIMO_BURST_SAMPLES; ++n) {
        uint16_t s0 = linear[(start + n * 2u + 0u) & (A9000_BURST_SAMPLES - 1u)];
        uint16_t s1 = linear[(start + n * 2u + 1u) & (A9000_BURST_SAMPLES - 1u)];
        int8_t i0 = (int8_t)(s0 >> 8), q0 = (int8_t)(s0 & 0xffu);
        int8_t i1 = (int8_t)(s1 >> 8), q1 = (int8_t)(s1 & 0xffu);

        if (out_fmt == A9000_FMT_CS8) {
            int8_t *d0 = (int8_t *)out_ch0, *d1 = (int8_t *)out_ch1;
            d0[n * 2u + 0u] = i0; d0[n * 2u + 1u] = q0;
            d1[n * 2u + 0u] = i1; d1[n * 2u + 1u] = q1;
        } else if (out_fmt == A9000_FMT_CF32) {
            float *d0 = (float *)out_ch0, *d1 = (float *)out_ch1;
            d0[n * 2u + 0u] = (float)i0 * (1.0f / 128.0f);
            d0[n * 2u + 1u] = (float)q0 * (1.0f / 128.0f);
            d1[n * 2u + 0u] = (float)i1 * (1.0f / 128.0f);
            d1[n * 2u + 1u] = (float)q1 * (1.0f / 128.0f);
        } else {
            int16_t *d0 = (int16_t *)out_ch0, *d1 = (int16_t *)out_ch1;
            int sh = (out_fmt == A9000_FMT_RAW14) ? 6 : 8;
            d0[n * 2u + 0u] = (int16_t)((int16_t)i0 << sh);
            d0[n * 2u + 1u] = (int16_t)((int16_t)q0 << sh);
            d1[n * 2u + 0u] = (int16_t)((int16_t)i1 << sh);
            d1[n * 2u + 1u] = (int16_t)((int16_t)q1 << sh);
        }
    }
}

void a9000_nco_mix(void *buf, size_t num_samples, a9000_format_t fmt,
                   double offset_hz, double sample_rate_hz) {
    if (!buf || num_samples == 0 || sample_rate_hz <= 0.0 || offset_hz == 0.0) return;

    const double dphi = -2.0 * 3.14159265358979323846 * offset_hz / sample_rate_hz;
    const double wr = cos(dphi);
    const double wi = sin(dphi);
    double cr = 1.0, ci = 0.0;

    if (fmt == A9000_FMT_CF32) {
        float *s = (float *)buf;
        for (size_t n = 0; n < num_samples; ++n) {
            double xr = (double)s[n * 2u + 0u];
            double xi = (double)s[n * 2u + 1u];
            s[n * 2u + 0u] = (float)(xr * cr - xi * ci);
            s[n * 2u + 1u] = (float)(xr * ci + xi * cr);
            double nr = cr * wr - ci * wi;
            double ni = cr * wi + ci * wr;
            cr = nr; ci = ni;
            if ((n & 255u) == 255u) {
                double inv = 1.0 / sqrt(cr * cr + ci * ci);
                cr *= inv; ci *= inv;
            }
        }
    } else if (fmt == A9000_FMT_CS8) {
        int8_t *s = (int8_t *)buf;
        for (size_t n = 0; n < num_samples; ++n) {
            double xr = (double)s[n * 2u + 0u];
            double xi = (double)s[n * 2u + 1u];
            long yr = lrint(xr * cr - xi * ci);
            long yi = lrint(xr * ci + xi * cr);
            if (yr > 127) yr = 127; else if (yr < -128) yr = -128;
            if (yi > 127) yi = 127; else if (yi < -128) yi = -128;
            s[n * 2u + 0u] = (int8_t)yr;
            s[n * 2u + 1u] = (int8_t)yi;
            double nr = cr * wr - ci * wi;
            double ni = cr * wi + ci * wr;
            cr = nr; ci = ni;
            if ((n & 255u) == 255u) {
                double inv = 1.0 / sqrt(cr * cr + ci * ci);
                cr *= inv; ci *= inv;
            }
        }
    } else {
        int16_t *s = (int16_t *)buf;
        const long lo = (fmt == A9000_FMT_RAW14) ? -8192 : -32768;
        const long hi = (fmt == A9000_FMT_RAW14) ?  8191 :  32767;
        for (size_t n = 0; n < num_samples; ++n) {
            double xr = (double)s[n * 2u + 0u];
            double xi = (double)s[n * 2u + 1u];
            long yr = lrint(xr * cr - xi * ci);
            long yi = lrint(xr * ci + xi * cr);
            if (yr > hi) yr = hi; else if (yr < lo) yr = lo;
            if (yi > hi) yi = hi; else if (yi < lo) yi = lo;
            s[n * 2u + 0u] = (int16_t)yr;
            s[n * 2u + 1u] = (int16_t)yi;
            double nr = cr * wr - ci * wi;
            double ni = cr * wi + ci * wr;
            cr = nr; ci = ni;
            if ((n & 255u) == 255u) {
                double inv = 1.0 / sqrt(cr * cr + ci * ci);
                cr *= inv; ci *= inv;
            }
        }
    }
}
