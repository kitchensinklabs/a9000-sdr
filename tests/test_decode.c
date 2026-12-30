/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * Offline unit tests for liba9000sdr channel mapping and Mode-1 ICAP decoders.
 */
#include "a9000sdr.h"
#include "a9000_internal.h"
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

    /* 2.4 GHz Ch 14 (2484 MHz) 20 MHz */
    CHECK(a9000_freq_to_chan(2484000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 14 && cent == 14 && bwc == 0 && sco == 0);
    CHECK(actual == 2484000000ull);

    /* 2.4 GHz 40 MHz Ch 6/8 (2447 MHz) */
    CHECK(a9000_freq_to_chan(2447000000ull, 40000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 6 && cent == 8 && bwc == 0 && sco == 1);
    CHECK(actual == 2447000000ull);

    /* 2.4 GHz native 80 MHz Full-ISM Ch 7 (2442 MHz) */
    CHECK(a9000_freq_to_chan(2442000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 7 && cent == 7 && bwc == 1 && sco == 0);
    CHECK(actual == 2442000000ull);

    /* 2.4 GHz >80 MHz safely clamps to 80 MHz across full Ch 1..14 range */
    CHECK(a9000_freq_to_chan(2412000000ull, 160000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 1 && cent == 1 && bwc == 1 && sco == 0);
    CHECK(actual == 2412000000ull);

    /* 2.4 GHz lower/upper edge regression: 2400 MHz must snap to Ch 1 (no uint32 underflow!),
     * and Ch 14 (2484 MHz) works natively at 80 MHz */
    CHECK(a9000_freq_to_chan(2400000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 1 && cent == 1 && bwc == 1 && sco == 0);
    CHECK(actual == 2412000000ull);
    CHECK(a9000_freq_to_chan(2400000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 1 && cent == 1 && bwc == 0 && sco == 0);
    CHECK(actual == 2412000000ull);
    CHECK(a9000_freq_to_chan(2484000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 14 && cent == 14 && bwc == 1 && sco == 0);
    CHECK(actual == 2484000000ull);

    /* 5 GHz 20 MHz & 40 MHz */
    CHECK(a9000_freq_to_chan(5180000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 2 && ctrl == 36 && cent == 36 && bwc == 0 && sco == 0 && actual == 5180000000ull);
    CHECK(a9000_freq_to_chan(5755000000ull, 40000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 2 && ctrl == 149 && cent == 151 && bwc == 0 && sco == 1 && actual == 5755000000ull);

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

    /* 6 GHz 20 MHz & 40 MHz (plus 5925 MHz lower-edge regression: no uint32 underflow!) */
    CHECK(a9000_freq_to_chan(5955000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 1 && cent == 1 && bwc == 0 && sco == 0 && actual == 5955000000ull);
    CHECK(a9000_freq_to_chan(5965000000ull, 40000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 1 && cent == 3 && bwc == 0 && sco == 1 && actual == 5965000000ull);
    CHECK(a9000_freq_to_chan(5925000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 1 && cent == 1 && bwc == 0 && sco == 0 && actual == 5955000000ull);
    CHECK(a9000_freq_to_chan(5925000000ull, 40000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && ctrl == 1 && cent == 3 && bwc == 0 && sco == 1 && actual == 5965000000ull);

    /* Extended passband hybrid-tuning bounds: 2380..2516, 5120..5924, 5925..7175 MHz */
    CHECK(a9000_freq_to_chan(2380000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 1 && cent == 1 && bwc == 1 && actual == 2412000000ull);
    CHECK(a9000_freq_to_chan(2516000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 1 && ctrl == 14 && cent == 14 && bwc == 1 && actual == 2484000000ull);
    CHECK(a9000_freq_to_chan(5910000000ull, 160000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 2 && bwc == 2);
    CHECK(a9000_freq_to_chan(7175000000ull, 160000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_OK);
    CHECK(band == 3 && bwc == 2);

    /* Out-of-band rejected */
    CHECK(a9000_freq_to_chan(915000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_ERR_INVALID);
    CHECK(a9000_freq_to_chan(5100000000ull, 20000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_ERR_INVALID);
    CHECK(a9000_freq_to_chan(8000000000ull, 80000000u,
                             &band, &ctrl, &cent, &bwc, &sco, &actual) == A9000_ERR_INVALID);
}

static void test_api_guards_and_timing(void) {
    /* ICAP ring fill wait_us: SISO bus == rate, 2x2 MIMO bus == 2 * rate */
    CHECK(a9k_icap_wait_us_for_rate( 40000000u, A9000_RX_SISO_CH0) == 112u);
    CHECK(a9k_icap_wait_us_for_rate( 80000000u, A9000_RX_SISO_CH0) ==  60u);
    CHECK(a9k_icap_wait_us_for_rate(160000000u, A9000_RX_SISO_CH0) ==  32u);
    CHECK(a9k_icap_wait_us_for_rate(320000000u, A9000_RX_SISO_CH0) ==  18u);
    CHECK(a9k_icap_wait_us_for_rate( 20000000u, A9000_RX_MIMO_2X2) == 112u);
    CHECK(a9k_icap_wait_us_for_rate( 40000000u, A9000_RX_MIMO_2X2) ==  60u);
    CHECK(a9k_icap_wait_us_for_rate( 80000000u, A9000_RX_MIMO_2X2) ==  32u);
    CHECK(a9k_icap_wait_us_for_rate(160000000u, A9000_RX_MIMO_2X2) ==  18u);

    /* NULL / out-of-range API guards */
    a9000_gain_t ok_g = {2, 3, 4};
    a9000_gain_t bad_lna = {6, 0, 0}, bad_lpf = {0, 9, 0}, bad_dig = {0, 0, 13};
    a9000_dev_t dummy;
    memset(&dummy, 0, sizeof(dummy));
    CHECK(a9000_set_frequency(NULL, 5210000000ull, 80000000u, NULL) == A9000_ERR_INVALID);
    CHECK(a9000_set_sample_rate(NULL, 80000000u) == A9000_ERR_INVALID);
    CHECK(a9000_set_sample_rate(&dummy, 12345678u) == A9000_ERR_INVALID);
    CHECK(a9000_set_rx_mode(NULL, A9000_RX_MIMO_2X2) == A9000_ERR_INVALID);
    CHECK(a9000_set_rx_mode(&dummy, (a9000_rx_mode_t)99) == A9000_ERR_INVALID);
    CHECK(a9000_set_gain_ch(NULL, 0, &ok_g) == A9000_ERR_INVALID);
    CHECK(a9000_set_gain_ch(&dummy, 2, &ok_g) == A9000_ERR_INVALID);
    CHECK(a9000_set_gain_ch(&dummy, 0, &bad_lna) == A9000_ERR_INVALID);
    CHECK(a9000_set_gain_ch(&dummy, 0, &bad_lpf) == A9000_ERR_INVALID);
    CHECK(a9000_set_gain_ch(&dummy, 0, &bad_dig) == A9000_ERR_INVALID);
    CHECK(a9000_get_gain_ch(NULL, 0, NULL, NULL) == A9000_ERR_INVALID);
    CHECK(a9000_get_gain_ch(&dummy, 2, NULL, NULL) == A9000_ERR_INVALID);
    CHECK(a9000_get_frequency(NULL) == 0);
    CHECK(a9000_get_bandwidth(NULL) == 0);
    CHECK(a9000_get_sample_rate(NULL) == 0);
    CHECK(a9000_get_rx_mode(NULL) == A9000_RX_SISO_CH0);
    CHECK(a9000_stream_rx(NULL, A9000_FMT_CS16, 1, NULL, NULL, NULL) == A9000_ERR_INVALID);
    CHECK(strcmp(a9000_strerror(A9000_OK), "OK") == 0);
    CHECK(strlen(a9000_strerror(A9000_ERR_NO_DEVICE)) > 0);
    CHECK(strlen(a9000_strerror(A9000_ERR_TIMEOUT)) > 0);
    CHECK(strlen(a9000_strerror(-999)) > 0);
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

static void test_nco_mix(void) {
    /* Generate a complex tone at +10 MHz on fs=80 MSps (N=1024 -> bin +128)
     * and mix with offset_hz=+10 MHz -> tone must move cleanly to DC (0 Hz)! */
    const size_t N = 1024;
    const double fs = 80e6;
    const double f_tone = 10e6;
    float cf0[2048], cf1[2048];
    int16_t cs16[2048];
    int8_t cs8[2048];
    const double mimo_phase = 0.75; /* ~43 deg fixed relative phase between WF0 and WF1 */
    for (size_t n = 0; n < N; ++n) {
        double ph = 2.0 * 3.14159265358979323846 * f_tone * (double)n / fs;
        cf0[2*n]     = (float)(0.8 * cos(ph));
        cf0[2*n + 1] = (float)(0.8 * sin(ph));
        cf1[2*n]     = (float)(0.8 * cos(ph - mimo_phase));
        cf1[2*n + 1] = (float)(0.8 * sin(ph - mimo_phase));
        cs16[2*n]     = (int16_t)lrint(20000.0 * cos(ph));
        cs16[2*n + 1] = (int16_t)lrint(20000.0 * sin(ph));
        cs8[2*n]      = (int8_t)lrint(100.0 * cos(ph));
        cs8[2*n + 1]  = (int8_t)lrint(100.0 * sin(ph));
    }

    a9000_nco_mix(cf0, N, A9000_FMT_CF32, f_tone, fs);
    a9000_nco_mix(cf1, N, A9000_FMT_CF32, f_tone, fs);
    a9000_nco_mix(cs16, N, A9000_FMT_CS16, f_tone, fs);
    a9000_nco_mix(cs8, N, A9000_FMT_CS8, f_tone, fs);

    double mr0 = 0, mi0 = 0, s16r = 0, s16i = 0, s8r = 0, s8i = 0;
    double xr = 0, xi = 0;
    for (size_t n = 0; n < N; ++n) {
        mr0 += cf0[2*n]; mi0 += cf0[2*n + 1];
        s16r += cs16[2*n]; s16i += cs16[2*n + 1];
        s8r += cs8[2*n]; s8i += cs8[2*n + 1];
        /* Cross-correlation z0 * conj(z1) must preserve exact mimo_phase! */
        xr += (double)cf0[2*n] * cf1[2*n] + (double)cf0[2*n+1] * cf1[2*n+1];
        xi += (double)cf0[2*n+1] * cf1[2*n] - (double)cf0[2*n] * cf1[2*n+1];
    }
    CHECK(fabs(mr0 / N - 0.8) < 1e-4 && fabs(mi0 / N) < 1e-4);
    CHECK(fabs(s16r / N - 20000.0) < 2.0 && fabs(s16i / N) < 2.0);
    CHECK(fabs(s8r / N - 100.0) < 1.0 && fabs(s8i / N) < 1.0);
    double measured_phase = atan2(xi, xr);
    CHECK(fabs(measured_phase - mimo_phase) < 1e-4);
}

int main(void) {
    test_freq_to_chan();
    test_api_guards_and_timing();
    test_decode_raw14();
    test_decode_cs8();
    test_decode_raw14_mimo();
    test_decode_cs8_mimo();
    test_nco_mix();
    printf("All liba9000sdr unit tests passed (SISO + 2x2 MIMO + Hybrid NCO + API guards).\n");
    return 0;
}
