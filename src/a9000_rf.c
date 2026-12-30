/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#include "a9000_internal.h"
#include <stdlib.h>

/* Map requested (freq_hz, bw_hz) to MT7925 UNI_SNIFFER_CONFIG parameters.
 * Supported bands:
 *   - 2.4 GHz: 2412..2484 MHz (20 / 40 / 80 MHz BW)
 *   - 5 GHz:   5180..5885 MHz (20 / 40 / 80 / 160 MHz BW)
 *   - 6 GHz:   5955..7115 MHz (20 / 40 / 80 / 160 MHz BW)
 */
int a9000_freq_to_chan(uint64_t freq_hz, uint32_t bw_hz,
                       uint8_t *ch_band_out, uint8_t *control_ch_out,
                       uint8_t *center_ch_out, uint8_t *bw_code_out,
                       uint8_t *sco_out, uint64_t *actual_freq_hz_out) {
    uint32_t mhz = (uint32_t)((freq_hz + 500000ull) / 1000000ull);
    uint8_t ch_band = 0, ctrl_ch = 0, cent_ch = 0, bw_code = 0, sco = 0;
    uint32_t actual_mhz = mhz;

    uint32_t bw_mhz = (bw_hz + 500000u) / 1000000u;
    if (bw_mhz <= 25u)       bw_mhz = 20u;
    else if (bw_mhz <= 60u)  bw_mhz = 40u;
    else if (bw_mhz <= 120u) bw_mhz = 80u;
    else                     bw_mhz = 160u;

    if (mhz >= 2400u && mhz <= 2500u) {
        ch_band = 1u;
        if (bw_mhz > 80u) bw_mhz = 80u;
        /* Signed arithmetic prevents uint32 underflow for 2400..2404 MHz */
        int ch = (mhz >= 2480u) ? 14 : (((int)mhz - 2407 + 2) / 5);
        if (ch < 1) ch = 1;
        if (ch > 14) ch = 14;
        if (bw_mhz == 80u) {
            /* Native MT7925U 80 MHz 2.4 GHz mode (bw_code=1, 0x83081000=0x82100000):
             * silicon-verified across Ch 1..14 (2412..2484 MHz; Ch 7 = 2442 MHz covers
             * 2402-2482 MHz ISM+BLE, Ch 1 = 2412 MHz reaches down to 2372 MHz). */
            ctrl_ch = (uint8_t)ch;
            cent_ch = (uint8_t)ch;
            sco = 0u;
            bw_code = 1u;
        } else if (bw_mhz == 40u) {
            if (ch < 3) ch = 3;
            if (ch > 11) ch = 11;
            ctrl_ch = (uint8_t)(ch - 2);
            cent_ch = (uint8_t)ch;
            sco = 1u; /* SCA: secondary above */
            bw_code = 0u;
        } else {
            ctrl_ch = (uint8_t)ch;
            cent_ch = (uint8_t)ch;
            sco = 0u;
            bw_code = 0u;
        }
        actual_mhz = (cent_ch == 14u) ? 2484u : (2407u + 5u * cent_ch);
    } else if (mhz >= 5150u && mhz <= 5900u) {
        ch_band = 2u;
        if (bw_mhz == 160u) {
            /* Standard 5 GHz 160 MHz center channels: 50 (5250) or 114 (5570) or 163 (5815) */
            static const uint8_t c160[][2] = {{36, 50}, {100, 114}, {149, 163}};
            int best = 0;
            uint32_t best_d = 9999u;
            for (int i = 0; i < 3; ++i) {
                uint32_t f = 5000u + 5u * c160[i][1];
                uint32_t d = (f > mhz) ? (f - mhz) : (mhz - f);
                if (d < best_d) { best_d = d; best = i; }
            }
            ctrl_ch = c160[best][0];
            cent_ch = c160[best][1];
            bw_code = 2u;
            actual_mhz = 5000u + 5u * cent_ch;
        } else if (bw_mhz == 80u) {
            static const uint8_t c80[][2] = {
                {36, 42}, {52, 58}, {100, 106}, {116, 122},
                {132, 138}, {149, 155}, {165, 171}
            };
            int best = 0;
            uint32_t best_d = 9999u;
            for (int i = 0; i < 7; ++i) {
                uint32_t f = 5000u + 5u * c80[i][1];
                uint32_t d = (f > mhz) ? (f - mhz) : (mhz - f);
                if (d < best_d) { best_d = d; best = i; }
            }
            ctrl_ch = c80[best][0];
            cent_ch = c80[best][1];
            bw_code = 1u;
            actual_mhz = 5000u + 5u * cent_ch;
        } else if (bw_mhz == 40u) {
            int ch = (int)((mhz - 5000u + 2u) / 5u);
            if (ch < 38) ch = 38;
            if (ch > 175) ch = 175;
            ctrl_ch = (uint8_t)(ch - 2);
            cent_ch = (uint8_t)ch;
            sco = 1u;
            bw_code = 0u;
            actual_mhz = 5000u + 5u * cent_ch;
        } else {
            int ch = (int)((mhz - 5000u + 2u) / 5u);
            if (ch < 36) ch = 36;
            if (ch > 177) ch = 177;
            ctrl_ch = (uint8_t)ch;
            cent_ch = (uint8_t)ch;
            bw_code = 0u;
            actual_mhz = 5000u + 5u * cent_ch;
        }
    } else if (mhz >= 5925u && mhz <= 7125u) {
        ch_band = 3u;
        if (bw_mhz == 160u) {
            /* 6 GHz 160 MHz blocks: center_ch = 15, 47, 79, 111, 143, 175, 207 */
            int best_idx = 0;
            uint32_t best_d = 9999u;
            for (int i = 0; i < 7; ++i) {
                uint32_t cc = (uint32_t)(15 + i * 32);
                uint32_t f = 5950u + 5u * cc;
                uint32_t d = (f > mhz) ? (f - mhz) : (mhz - f);
                if (d < best_d) { best_d = d; best_idx = i; }
            }
            cent_ch = (uint8_t)(15 + best_idx * 32);
            ctrl_ch = (uint8_t)(1 + best_idx * 32);
            bw_code = 2u;
            actual_mhz = 5950u + 5u * cent_ch;
        } else if (bw_mhz == 80u) {
            /* 6 GHz 80 MHz blocks: center_ch = 7, 23, 39, ..., 215 */
            int best_idx = 0;
            uint32_t best_d = 9999u;
            for (int i = 0; i < 14; ++i) {
                uint32_t cc = (uint32_t)(7 + i * 16);
                uint32_t f = 5950u + 5u * cc;
                uint32_t d = (f > mhz) ? (f - mhz) : (mhz - f);
                if (d < best_d) { best_d = d; best_idx = i; }
            }
            cent_ch = (uint8_t)(7 + best_idx * 16);
            ctrl_ch = (uint8_t)(1 + best_idx * 16);
            bw_code = 1u;
            actual_mhz = 5950u + 5u * cent_ch;
        } else if (bw_mhz == 40u) {
            int ch = ((int)mhz - 5950 + 2) / 5;
            if (ch < 3) ch = 3;
            if (ch > 227) ch = 227;
            /* Snap to odd primary + 2 */
            int p = ((ch - 1) / 4) * 4 + 1;
            ctrl_ch = (uint8_t)p;
            cent_ch = (uint8_t)(p + 2);
            sco = 1u;
            bw_code = 0u;
            actual_mhz = 5950u + 5u * cent_ch;
        } else {
            int ch = ((int)mhz - 5950 + 2) / 5;
            if (ch < 1) ch = 1;
            if (ch > 233) ch = 233;
            /* Snap to 6 GHz 20 MHz channel (1, 5, 9, ..., 233) */
            ch = ((ch - 1 + 2) / 4) * 4 + 1;
            if (ch > 233) ch = 233;
            ctrl_ch = (uint8_t)ch;
            cent_ch = (uint8_t)ch;
            bw_code = 0u;
            actual_mhz = 5950u + 5u * cent_ch;
        }
    } else {
        return A9000_ERR_INVALID;
    }

    if (ch_band_out)    *ch_band_out = ch_band;
    if (control_ch_out) *control_ch_out = ctrl_ch;
    if (center_ch_out)  *center_ch_out = cent_ch;
    if (bw_code_out)    *bw_code_out = bw_code;
    if (sco_out)        *sco_out = sco;
    if (actual_freq_hz_out) *actual_freq_hz_out = (uint64_t)actual_mhz * 1000000ull;
    return A9000_OK;
}

int a9000_set_frequency(a9000_dev_t *d, uint64_t freq_hz, uint32_t bw_hz,
                        uint64_t *actual_freq_hz) {
    if (!d) return A9000_ERR_INVALID;
    uint8_t ch_band, ctrl_ch, cent_ch, bw_code, sco;
    uint64_t actual = 0;
    int r = a9000_freq_to_chan(freq_hz, bw_hz, &ch_band, &ctrl_ch, &cent_ch,
                               &bw_code, &sco, &actual);
    if (r != A9000_OK) return r;

    uint8_t rsp[4096];
    int rlen = 0;
    uint8_t en[12] = {0};
    put_le16(en + 4, 0x0000u); /* UNI_SNIFFER_ENABLE */
    put_le16(en + 6, 8u);
    en[8] = 1u;
    r = a9k_mcu_send_uni(d, MCU_UNI_CMD_SNIFFER,
                         MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                         en, sizeof(en), rsp, sizeof(rsp), &rlen);
    if (r != A9000_OK) return r;

    uint8_t cfg[20] = {0};
    put_le16(cfg + 4, 0x0001u); /* UNI_SNIFFER_CONFIG */
    put_le16(cfg + 6, 16u);
    cfg[10] = ch_band;
    cfg[11] = bw_code;
    cfg[12] = ctrl_ch;
    cfg[13] = sco;
    cfg[14] = cent_ch;
    r = a9k_mcu_send_uni(d, MCU_UNI_CMD_SNIFFER,
                         MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                         cfg, sizeof(cfg), rsp, sizeof(rsp), &rlen);
    if (r != A9000_OK) return r;

    d->freq_hz = actual;
    if (bw_code == 2u)      d->bw_hz = 160000000u;
    else if (bw_code == 1u) d->bw_hz = 80000000u;
    else if (sco != 0u)     d->bw_hz = 40000000u;
    else                    d->bw_hz = 20000000u;
    if (actual_freq_hz) *actual_freq_hz = actual;

    /* Re-arm ICAP clocks/tap, refresh AGC baseline on auto channels, and re-apply manual gain */
    if (d->sample_rate_hz) a9k_icap_arm(d, d->sample_rate_hz);
    for (uint8_t ch = 0; ch < A9000_MAX_CHANNELS; ++ch) {
        if (d->gain_manual[ch]) {
            a9000_set_gain_ch(d, ch, &d->gain[ch]);
        } else {
            d->gain_baseline_saved[ch] = false;
        }
    }
    return A9000_OK;
}

uint64_t a9000_get_frequency(const a9000_dev_t *d) { return d ? d->freq_hz : 0; }
uint32_t a9000_get_bandwidth(const a9000_dev_t *d) { return d ? d->bw_hz : 0; }

static int gain_snapshot_ch(a9000_dev_t *d, uint8_t ch) {
    if (!d || ch >= A9000_MAX_CHANNELS) return A9000_ERR_INVALID;
    if (a9k_mcu_reg_rr(d, A9K_PHY_GAIN_C4(ch),  &d->gain_baseline[ch][0]) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_rr(d, A9K_PHY_GAIN_108(ch), &d->gain_baseline[ch][1]) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_rr(d, A9K_PHY_GAIN_150(ch), &d->gain_baseline[ch][2]) != A9000_OK) return A9000_ERR_USB;
    /* Ensure baseline has force bits cleared */
    d->gain_baseline[ch][0] &= ~7u;
    d->gain_baseline[ch][2] &= ~0x80000000u;
    d->gain_baseline_saved[ch] = true;
    return A9000_OK;
}

static int gain_restore_ch(a9000_dev_t *d, uint8_t ch) {
    if (!d || ch >= A9000_MAX_CHANNELS) return A9000_ERR_INVALID;
    if (!d->gain_baseline_saved[ch]) return A9000_OK;
    a9k_mcu_reg_wr(d, A9K_PHY_GAIN_108(ch), d->gain_baseline[ch][1]);
    a9k_mcu_reg_wr(d, A9K_PHY_GAIN_150(ch), d->gain_baseline[ch][2]);
    a9k_mcu_reg_wr(d, A9K_PHY_GAIN_C4(ch),  d->gain_baseline[ch][0]);
    d->gain_manual[ch] = false;
    return A9000_OK;
}

int a9k_gain_snapshot_baseline(a9000_dev_t *d) {
    if (!d) return A9000_ERR_INVALID;
    int r0 = gain_snapshot_ch(d, 0u);
    int r1 = gain_snapshot_ch(d, 1u);
    return (r0 != A9000_OK) ? r0 : r1;
}

int a9k_gain_restore_baseline(a9000_dev_t *d) {
    if (!d) return A9000_OK;
    gain_restore_ch(d, 0u);
    gain_restore_ch(d, 1u);
    return A9000_OK;
}

int a9000_set_gain_manual_ch(a9000_dev_t *d, uint8_t ch, bool manual) {
    if (!d || ch >= A9000_MAX_CHANNELS) return A9000_ERR_INVALID;
    if (!d->gain_baseline_saved[ch]) {
        int r = gain_snapshot_ch(d, ch);
        if (r != A9000_OK) return r;
    }
    if (!manual) return gain_restore_ch(d, ch);
    d->gain_manual[ch] = true;
    return a9000_set_gain_ch(d, ch, &d->gain[ch]);
}

int a9000_set_gain_ch(a9000_dev_t *d, uint8_t ch, const a9000_gain_t *gain) {
    if (!d || !gain || ch >= A9000_MAX_CHANNELS) return A9000_ERR_INVALID;
    if (gain->lna > 5u || gain->lpf > 8u || gain->digital > 12u)
        return A9000_ERR_INVALID;
    if (!d->gain_baseline_saved[ch]) {
        int r = gain_snapshot_ch(d, ch);
        if (r != A9000_OK) return r;
    }
    d->gain[ch] = *gain;
    d->gain_manual[ch] = true;

    uint32_t lna = gain->lna, lpf = gain->lpf, dig = gain->digital;
    uint32_t c4  = (d->gain_baseline[ch][0] & ~A9K_PHY_GAIN_C4_MASK) |
                   7u | (lna << 8) | (lpf << 12) | (lna << 16) |
                   (lpf << 20) | (lna << 24) | (lpf << 28);
    uint32_t r108 = (d->gain_baseline[ch][1] & ~A9K_PHY_GAIN_108_MASK) |
                    (dig << 24) | (dig << 16);
    uint32_t r150 = (d->gain_baseline[ch][2] & ~A9K_PHY_GAIN_150_MASK) |
                    0x80000000u | (lna << 20);

    if (a9k_mcu_reg_wr(d, A9K_PHY_GAIN_108(ch), r108) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_PHY_GAIN_150(ch), r150) != A9000_OK) return A9000_ERR_USB;
    if (a9k_mcu_reg_wr(d, A9K_PHY_GAIN_C4(ch),  c4)   != A9000_OK) return A9000_ERR_USB;
    return A9000_OK;
}

int a9000_get_gain_ch(const a9000_dev_t *d, uint8_t ch,
                      bool *manual_out, a9000_gain_t *gain_out) {
    if (!d || ch >= A9000_MAX_CHANNELS) return A9000_ERR_INVALID;
    if (manual_out) *manual_out = d->gain_manual[ch];
    if (gain_out)   *gain_out = d->gain[ch];
    return A9000_OK;
}

int a9000_set_gain_manual(a9000_dev_t *d, bool manual) {
    return a9000_set_gain_manual_ch(d, 0u, manual);
}

int a9000_set_gain(a9000_dev_t *d, const a9000_gain_t *gain) {
    return a9000_set_gain_ch(d, 0u, gain);
}

int a9000_get_gain(const a9000_dev_t *d, bool *manual_out, a9000_gain_t *gain_out) {
    return a9000_get_gain_ch(d, 0u, manual_out, gain_out);
}
