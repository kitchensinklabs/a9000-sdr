/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#include "a9000_internal.h"

static int rate_to_tap448(uint32_t rate_hz, uint32_t *val_out) {
    switch (rate_hz) {
    case  40000000u: *val_out = 0x008c0400u; return A9000_OK;
    case  80000000u: *val_out = 0x00880400u; return A9000_OK;
    case 160000000u: *val_out = 0x00840400u; return A9000_OK;
    case 320000000u: *val_out = 0x00800400u; return A9000_OK;
    default:         return A9000_ERR_INVALID;
    }
}

uint32_t a9k_icap_wait_us_for_rate(uint32_t rate_hz) {
    /* Time required to fill the 4096-sample Mode-1 ring + small margin */
    switch (rate_hz) {
    case  40000000u: return 110u; /* 4096 / 40M = 102.4 us */
    case  80000000u: return  56u; /* 4096 / 80M =  51.2 us */
    case 160000000u: return  30u; /* 4096 /160M =  25.6 us */
    case 320000000u: return  16u; /* 4096 /320M =  12.8 us */
    default:         return  60u;
    }
}

int a9k_icap_arm(a9000_dev_t *d, uint32_t rate_hz) {
    uint32_t tap448 = 0;
    int r = rate_to_tap448(rate_hz, &tap448);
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
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_A3_08, 0x00000000u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_NODE,  0x00000013u) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_ICAP_PHY_RATE,  tap448)      != A9000_OK) return A9000_ERR_USB;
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
