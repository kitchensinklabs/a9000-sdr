/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * Offline unit tests for liba9000sdr channel mapping and Mode-1 ICAP decoders.
 */
#include "a9000sdr.h"
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

static void put_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

static uint16_t pack14(int16_t v) {
    return (uint16_t)(v & 0x3fff);
}

static void test_freq_to_chan(void) {
    uint8_t band, ctrl, cent, bwc, sco;
    uint64_t actual = 0;

    /* 2.4 GHz Ch 6 20 MHz */
    CHECK(a9000_freq_to_chan(2437000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 6 && cent == 6 && bwc == 0 && sco == 0);
    CHECK(actual == 2437000000ull);

    /* 2.4 GHz 40 MHz clamps >40 MHz to 40 MHz */
    CHECK(a9000_freq_to_chan(2447000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 6 && cent == 8 && bwc == 0 && sco == 1);
    CHECK(actual == 2447000000ull);

    /* 5 GHz 80 MHz Ch 36/42 (5210 MHz) */
    CHECK(a9000_freq_to_chan(5210000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 2 && ctrl == 36 && cent == 42 && bwc == 1 && sco == 0);
    CHECK(actual == 5210000000ull);

    /* 5 GHz 160 MHz Ch 36/50 (5250 MHz) */
    CHECK(a9000_freq_to_chan(5250000000ull, 160000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 2 && ctrl == 36 && cent == 50 && bwc == 2 && sco == 0);
    CHECK(actual == 5250000000ull);

    /* 6 GHz 80 MHz Ch 33/39 (6145 MHz) */
    CHECK(a9000_freq_to_chan(6145000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 33 && cent == 39 && bwc == 1 && sco == 0);
    CHECK(actual == 6145000000ull);

    /* 6 GHz 160 MHz Ch 33/47 (6185 MHz) — requests above 160 MHz safely clamp to 160 MHz */
    CHECK(a9000_freq_to_chan(6185000000ull, 320000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 33 && cent == 47 && bwc == 2 && sco == 0);
    CHECK(actual == 6185000000ull);

    /* Out-of-band rejected */
    CHECK(a9000_freq_to_chan(915000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_ERR_INVALID);
    CHECK(a9000_freq_to_chan(8000000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_ERR_INVALID);
}

/* Encode chronological samples into MT7925 Mode-1 bank-interleaved 16 KiB SYSRAM */
static void encode_raw14_sysram(const int16_t iq[A9000_BURST_SAMPLES * 2],
                                uint16_t wr_ptr, uint8_t raw16k[16384]) {
    memset(raw16k, 0, 16384);
    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    uint32_t ring[A9000_BURST_SAMPLES];
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
        uint16_t i14 = pack14(iq[n * 2 + 0]);
        uint16_t q14 = pack14(iq[n * 2 + 1]);
        ring[(start + n) & (A9000_BURST_SAMPLES - 1u)] = ((uint32_t)i14 << 16) | q14;
    }
    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        put_le32(raw16k + (base +    0u) * 4u, ring[k * 4u + 0u]);
        put_le32(raw16k + (base +    1u) * 4u, ring[k * 4u + 1u]);
        put_le32(raw16k + (base + 1024u) * 4u, ring[k * 4u + 2u]);
        put_le32(raw16k + (base + 1025u) * 4u, ring[k * 4u + 3u]);
    }
}

static void test_decode_raw14(void) {
    static int16_t expected[A9000_BURST_SAMPLES * 2];
    static uint8_t raw16k[16384];
    static int16_t out_raw14[A9000_BURST_SAMPLES * 2];
    static int16_t out_cs16[A9000_BURST_SAMPLES * 2];
    static float   out_cf32[A9000_BURST_SAMPLES * 2];
    static int8_t  out_cs8[A9000_BURST_SAMPLES * 2];

    for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
        /* Span full signed 14-bit range [-8192, +8191] including sign transitions */
        int16_t i = (int16_t)(((int32_t)(n * 7u) % 16384) - 8192);
        int16_t q = (int16_t)(((int32_t)(n * 13u + 123u) % 16384) - 8192);
        expected[n * 2 + 0] = i;
        expected[n * 2 + 1] = q;
    }

    const uint16_t wr_ptr = 0x07d3u; /* unaligned wr_ptr tests (wr_ptr >> 2) << 2 masking */
    encode_raw14_sysram(expected, wr_ptr, raw16k);

    uint32_t top2 = a9000_decode_burst_raw14(raw16k, wr_ptr, A9000_FMT_RAW14, out_raw14);
    CHECK(top2 == 0);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        CHECK(out_raw14[n] == expected[n]);
    }

    top2 = a9000_decode_burst_raw14(raw16k, wr_ptr, A9000_FMT_CS16, out_cs16);
    CHECK(top2 == 0);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        CHECK(out_cs16[n] == (int16_t)(expected[n] << 2));
    }

    top2 = a9000_decode_burst_raw14(raw16k, wr_ptr, A9000_FMT_CF32, out_cf32);
    CHECK(top2 == 0);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        float want = (float)expected[n] / 8192.0f;
        CHECK(fabsf(out_cf32[n] - want) < 1e-6f);
    }

    top2 = a9000_decode_burst_raw14(raw16k, wr_ptr, A9000_FMT_CS8, out_cs8);
    CHECK(top2 == 0);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        CHECK(out_cs8[n] == (int8_t)(expected[n] >> 6));
    }

    /* Inject top-2-bit corruption in one word and verify detection */
    raw16k[3] |= 0x40u;
    top2 = a9000_decode_burst_raw14(raw16k, wr_ptr, A9000_FMT_RAW14, out_raw14);
    CHECK(top2 == 1u);
}

static void test_decode_cs8(void) {
    static int8_t expected[A9000_BURST_SAMPLES * 2];
    static uint8_t raw8k[8192];
    static int8_t out_cs8[A9000_BURST_SAMPLES * 2];
    static float  out_cf32[A9000_BURST_SAMPLES * 2];
    static int16_t out_cs16[A9000_BURST_SAMPLES * 2];

    const uint16_t wr_ptr = 0x0b40u;
    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    uint16_t ring[A9000_BURST_SAMPLES];

    for (uint32_t n = 0; n < A9000_BURST_SAMPLES; ++n) {
        int8_t i = (int8_t)(((int32_t)(n * 5u) % 256) - 128);
        int8_t q = (int8_t)(((int32_t)(n * 11u + 17u) % 256) - 128);
        expected[n * 2 + 0] = i;
        expected[n * 2 + 1] = q;
        ring[(start + n) & (A9000_BURST_SAMPLES - 1u)] =
            (uint16_t)(((uint16_t)(uint8_t)i << 8) | (uint8_t)q);
    }

    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        put_le16(raw8k + (base +    0u) * 2u, ring[k * 4u + 0u]);
        put_le16(raw8k + (base +    1u) * 2u, ring[k * 4u + 1u]);
        put_le16(raw8k + (base + 1024u) * 2u, ring[k * 4u + 2u]);
        put_le16(raw8k + (base + 1025u) * 2u, ring[k * 4u + 3u]);
    }

    a9000_decode_burst_cs8(raw8k, wr_ptr, A9000_FMT_CS8, out_cs8);
    CHECK(memcmp(out_cs8, expected, sizeof(expected)) == 0);

    a9000_decode_burst_cs8(raw8k, wr_ptr, A9000_FMT_CF32, out_cf32);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        CHECK(fabsf(out_cf32[n] - (float)expected[n] / 128.0f) < 1e-6f);
    }

    a9000_decode_burst_cs8(raw8k, wr_ptr, A9000_FMT_CS16, out_cs16);
    for (uint32_t n = 0; n < A9000_BURST_SAMPLES * 2; ++n) {
        CHECK(out_cs16[n] == (int16_t)((int16_t)expected[n] << 8));
    }
}

static void test_decode_raw14_mimo(void) {
    static int16_t interleaved[A9000_BURST_SAMPLES * 2];
    static int16_t exp_ch0[A9000_MIMO_BURST_SAMPLES * 2];
    static int16_t exp_ch1[A9000_MIMO_BURST_SAMPLES * 2];
    static uint8_t raw16k[16384];
    static int16_t r0[A9000_MIMO_BURST_SAMPLES * 2], r1[A9000_MIMO_BURST_SAMPLES * 2];
    static float   f0[A9000_MIMO_BURST_SAMPLES * 2], f1[A9000_MIMO_BURST_SAMPLES * 2];
    static int8_t  b0[A9000_MIMO_BURST_SAMPLES * 2], b1[A9000_MIMO_BURST_SAMPLES * 2];

    for (uint32_t n = 0; n < A9000_MIMO_BURST_SAMPLES; ++n) {
        int16_t i0 = (int16_t)(((int32_t)(n * 9u + 11u) % 16384) - 8192);
        int16_t q0 = (int16_t)(((int32_t)(n * 15u + 77u) % 16384) - 8192);
        int16_t i1 = (int16_t)(((int32_t)(n * 17u + 3001u) % 16384) - 8192);
        int16_t q1 = (int16_t)(((int32_t)(n * 23u + 5003u) % 16384) - 8192);
        exp_ch0[n * 2u + 0u] = i0; exp_ch0[n * 2u + 1u] = q0;
        exp_ch1[n * 2u + 0u] = i1; exp_ch1[n * 2u + 1u] = q1;
        /* Even chronological word = WF0 (ch0), Odd chronological word = WF1 (ch1) */
        interleaved[(n * 2u + 0u) * 2u + 0u] = i0;
        interleaved[(n * 2u + 0u) * 2u + 1u] = q0;
        interleaved[(n * 2u + 1u) * 2u + 0u] = i1;
        interleaved[(n * 2u + 1u) * 2u + 1u] = q1;
    }

    const uint16_t wr_ptr = 0x05a7u;
    encode_raw14_sysram(interleaved, wr_ptr, raw16k);

    CHECK(a9000_decode_burst_raw14_mimo(raw16k, wr_ptr, A9000_FMT_RAW14, r0, r1) == 0u);
    CHECK(memcmp(r0, exp_ch0, sizeof(exp_ch0)) == 0);
    CHECK(memcmp(r1, exp_ch1, sizeof(exp_ch1)) == 0);

    CHECK(a9000_decode_burst_raw14_mimo(raw16k, wr_ptr, A9000_FMT_CS16, r0, r1) == 0u);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(r0[k] == (int16_t)(exp_ch0[k] << 2));
        CHECK(r1[k] == (int16_t)(exp_ch1[k] << 2));
    }

    CHECK(a9000_decode_burst_raw14_mimo(raw16k, wr_ptr, A9000_FMT_CF32, f0, f1) == 0u);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(fabsf(f0[k] - (float)exp_ch0[k] / 8192.0f) < 1e-6f);
        CHECK(fabsf(f1[k] - (float)exp_ch1[k] / 8192.0f) < 1e-6f);
    }

    CHECK(a9000_decode_burst_raw14_mimo(raw16k, wr_ptr, A9000_FMT_CS8, b0, b1) == 0u);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(b0[k] == (int8_t)(exp_ch0[k] >> 6));
        CHECK(b1[k] == (int8_t)(exp_ch1[k] >> 6));
    }

    /* Inject top-2-bit corruption in one even word and one odd word */
    raw16k[3] |= 0x40u;
    raw16k[7] |= 0x80u;
    CHECK(a9000_decode_burst_raw14_mimo(raw16k, wr_ptr, A9000_FMT_RAW14, r0, r1) == 2u);
}

static void test_decode_cs8_mimo(void) {
    static int8_t exp_ch0[A9000_MIMO_BURST_SAMPLES * 2];
    static int8_t exp_ch1[A9000_MIMO_BURST_SAMPLES * 2];
    static uint8_t raw8k[8192];
    static int8_t  b0[A9000_MIMO_BURST_SAMPLES * 2], b1[A9000_MIMO_BURST_SAMPLES * 2];
    static float   f0[A9000_MIMO_BURST_SAMPLES * 2], f1[A9000_MIMO_BURST_SAMPLES * 2];
    static int16_t s0[A9000_MIMO_BURST_SAMPLES * 2], s1[A9000_MIMO_BURST_SAMPLES * 2];

    const uint16_t wr_ptr = 0x0c34u;
    uint32_t start = ((uint32_t)(wr_ptr >> 2) << 2) & (A9000_BURST_SAMPLES - 1u);
    uint16_t ring[A9000_BURST_SAMPLES];

    for (uint32_t n = 0; n < A9000_MIMO_BURST_SAMPLES; ++n) {
        int8_t i0 = (int8_t)(((int32_t)(n * 3u + 5u) % 256) - 128);
        int8_t q0 = (int8_t)(((int32_t)(n * 7u + 19u) % 256) - 128);
        int8_t i1 = (int8_t)(((int32_t)(n * 11u + 61u) % 256) - 128);
        int8_t q1 = (int8_t)(((int32_t)(n * 13u + 97u) % 256) - 128);
        exp_ch0[n * 2u + 0u] = i0; exp_ch0[n * 2u + 1u] = q0;
        exp_ch1[n * 2u + 0u] = i1; exp_ch1[n * 2u + 1u] = q1;
        ring[(start + n * 2u + 0u) & (A9000_BURST_SAMPLES - 1u)] =
            (uint16_t)(((uint16_t)(uint8_t)i0 << 8) | (uint8_t)q0);
        ring[(start + n * 2u + 1u) & (A9000_BURST_SAMPLES - 1u)] =
            (uint16_t)(((uint16_t)(uint8_t)i1 << 8) | (uint8_t)q1);
    }

    for (uint32_t k = 0; k < 1024u; ++k) {
        uint32_t off = k << 2;
        uint32_t base = (off >> 11) * 2048u + (((off << 1) & 0xff8u) >> 2);
        put_le16(raw8k + (base +    0u) * 2u, ring[k * 4u + 0u]);
        put_le16(raw8k + (base +    1u) * 2u, ring[k * 4u + 1u]);
        put_le16(raw8k + (base + 1024u) * 2u, ring[k * 4u + 2u]);
        put_le16(raw8k + (base + 1025u) * 2u, ring[k * 4u + 3u]);
    }

    a9000_decode_burst_cs8_mimo(raw8k, wr_ptr, A9000_FMT_CS8, b0, b1);
    CHECK(memcmp(b0, exp_ch0, sizeof(exp_ch0)) == 0);
    CHECK(memcmp(b1, exp_ch1, sizeof(exp_ch1)) == 0);

    a9000_decode_burst_cs8_mimo(raw8k, wr_ptr, A9000_FMT_CF32, f0, f1);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(fabsf(f0[k] - (float)exp_ch0[k] / 128.0f) < 1e-6f);
        CHECK(fabsf(f1[k] - (float)exp_ch1[k] / 128.0f) < 1e-6f);
    }

    a9000_decode_burst_cs8_mimo(raw8k, wr_ptr, A9000_FMT_CS16, s0, s1);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(s0[k] == (int16_t)((int16_t)exp_ch0[k] << 8));
        CHECK(s1[k] == (int16_t)((int16_t)exp_ch1[k] << 8));
    }

    a9000_decode_burst_cs8_mimo(raw8k, wr_ptr, A9000_FMT_RAW14, s0, s1);
    for (uint32_t k = 0; k < A9000_MIMO_BURST_SAMPLES * 2u; ++k) {
        CHECK(s0[k] == (int16_t)((int16_t)exp_ch0[k] << 6));
        CHECK(s1[k] == (int16_t)((int16_t)exp_ch1[k] << 6));
    }
}

int main(void) {
    test_freq_to_chan();
    test_decode_raw14();
    test_decode_cs8();
    test_decode_raw14_mimo();
    test_decode_cs8_mimo();
    printf("All liba9000sdr unit tests passed (SISO + 2x2 MIMO).\n");
    return 0;
}
