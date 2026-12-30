/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#define _GNU_SOURCE
#include "a9000_internal.h"
#include "a9000_hook_bin.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define NUM_URBS 32
#define URB_SIZE 65536

static int ensure_hook_loaded(a9000_dev_t *d) {
    if (d->hook_loaded) return A9000_OK;

    uint32_t orig = 0;
    if (a9k_mmio_rr(d, A9K_UNI_8A_SLOT_ADDR, &orig) != A9000_OK) return A9000_ERR_USB;
    d->orig_8a_fn = (orig == A9K_HOOK_ILM_ADDR) ? A9K_UNI_8A_ORIG_FN : orig;

    for (uint32_t off = 0; off < a9000_hook_bin_len; off += 4u) {
        if (a9k_mmio_wr(d, A9K_HOOK_ILM_ADDR + off, get_le32(a9000_hook_bin + off)) != A9000_OK)
            return A9000_ERR_USB;
    }
    for (uint32_t off = 0; off < a9000_hook_bin_len; off += 4u) {
        uint32_t rb = 0, exp = get_le32(a9000_hook_bin + off);
        if (a9k_mmio_rr(d, A9K_HOOK_ILM_ADDR + off, &rb) != A9000_OK || rb != exp)
            return A9000_ERR_FIRMWARE;
    }
    d->hook_loaded = true;
    return A9000_OK;
}

static int kick_uni_8a(a9000_dev_t *d) {
    uint8_t pl[8] = {0};
    put_le16(pl + 4, 0u);
    put_le16(pl + 6, 4u);
    return a9k_mcu_send_uni(d, MCU_UNI_CMD_ICAP_CTRL,
                            MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                            pl, sizeof(pl), NULL, 0, NULL);
}

struct rx_ctx {
    a9000_dev_t    *dev;
    a9000_format_t  fmt;
    a9000_rx_mode_t rx_mode;
    bool            use_cs8;
    int64_t         nco_offset_hz;
    uint32_t        sample_rate_hz;
    uint32_t        target_bursts;
    a9000_rx_cb_t   cb;
    void           *user_data;
    a9000_stats_t   stats;
    uint32_t        expect_seq;
    int             active_urbs;
    bool            cb_stopped;
    bool            draining_done;
    uint8_t         decode_buf[A9000_BURST_SAMPLES * 8u]; /* up to CF32 = 32 KiB */
};

static size_t fmt_elem_bytes(a9000_format_t fmt) {
    switch (fmt) {
    case A9000_FMT_CF32: return 8u;
    case A9000_FMT_CS8:  return 2u;
    default:             return 4u;
    }
}

static void LIBUSB_CALL on_urb(struct libusb_transfer *x) {
    struct rx_ctx *c = (struct rx_ctx *)x->user_data;
    if (x->status == LIBUSB_TRANSFER_COMPLETED && x->actual_length > 0) {
        c->stats.usb_bytes += (uint64_t)x->actual_length;
        const uint8_t *p = x->buffer;
        int rem = x->actual_length;
        while (rem >= 48) {
            uint32_t rxd0 = get_le32(p);
            if (rxd0 == 0) { p += 4; rem -= 4; continue; }
            uint32_t ptype = rxd0 >> 27;
            uint32_t plen  = rxd0 & 0xffffu;
            if (plen < 32u || (int)plen > rem) break;
            if (ptype == 7u && p[36] == 0xf5u && plen >= 8240u) {
                uint32_t seq  = get_le32(p + 40);
                uint32_t meta_w = get_le32(p + 44);
                if (seq == c->expect_seq) {
                    c->stats.seq_ok++;
                } else if (seq > c->expect_seq) {
                    c->stats.seq_dropped += (uint64_t)(seq - c->expect_seq);
                }
                c->expect_seq = seq + 1u;
                bool mimo = (c->rx_mode == A9000_RX_MIMO_2X2);
                size_t n_per_ch = mimo ? A9000_MIMO_BURST_SAMPLES : A9000_BURST_SAMPLES;
                c->stats.bursts_rx++;
                c->stats.samples_rx += n_per_ch;

                a9000_burst_meta_t meta;
                meta.burst_seq    = seq;
                meta.wr_ptr       = (uint16_t)(meta_w >> 16);
                meta.is_cs8       = (uint8_t)(meta_w & 1u);
                meta.num_channels = mimo ? 2u : 1u;

                if (c->cb && !c->cb_stopped && !atomic_load(&c->dev->stop_req)) {
                    if (mimo) {
                        size_t ch_bytes = A9000_MIMO_BURST_SAMPLES * fmt_elem_bytes(c->fmt);
                        uint8_t *ch0 = c->decode_buf;
                        uint8_t *ch1 = c->decode_buf + ch_bytes;
                        if (meta.is_cs8 && plen >= 8240u) {
                            a9000_decode_burst_cs8_mimo(p + 48, meta.wr_ptr, c->fmt, ch0, ch1);
                        } else if (!meta.is_cs8 && plen >= 16432u) {
                            a9000_decode_burst_raw14_mimo(p + 48, meta.wr_ptr, c->fmt, ch0, ch1);
                        }
                        if (c->nco_offset_hz != 0 && c->sample_rate_hz > 0u) {
                            /* Apply identical NCO phasor to both chains to preserve 2x2 MIMO phase coherence */
                            a9000_nco_mix(ch0, n_per_ch, c->fmt,
                                          (double)c->nco_offset_hz, (double)c->sample_rate_hz);
                            a9000_nco_mix(ch1, n_per_ch, c->fmt,
                                          (double)c->nco_offset_hz, (double)c->sample_rate_hz);
                        }
                    } else {
                        if (meta.is_cs8 && plen >= 8240u) {
                            a9000_decode_burst_cs8(p + 48, meta.wr_ptr, c->fmt, c->decode_buf);
                        } else if (!meta.is_cs8 && plen >= 16432u) {
                            a9000_decode_burst_raw14(p + 48, meta.wr_ptr, c->fmt, c->decode_buf);
                        }
                        if (c->nco_offset_hz != 0 && c->sample_rate_hz > 0u) {
                            a9000_nco_mix(c->decode_buf, n_per_ch, c->fmt,
                                          (double)c->nco_offset_hz, (double)c->sample_rate_hz);
                        }
                    }
                    if (c->cb(c->decode_buf, n_per_ch, &meta, c->user_data) != 0) {
                        c->cb_stopped = true;
                        atomic_store(&c->dev->stop_req, true);
                    }
                }
            }
            uint32_t step = (plen + 3u) & ~3u;
            if ((int)step > rem) break;
            p += step;
            rem -= (int)step;
        }
    }
    if (!c->draining_done &&
        (c->target_bursts == 0 || c->stats.bursts_rx < c->target_bursts) &&
        (x->status == LIBUSB_TRANSFER_COMPLETED || x->status == LIBUSB_TRANSFER_TIMED_OUT)) {
        if (libusb_submit_transfer(x) == 0) return;
    }
    c->active_urbs--;
}

void a9000_stop_rx(a9000_dev_t *d) {
    if (d) atomic_store(&d->stop_req, true);
}

int a9000_stream_rx(a9000_dev_t *d, a9000_format_t fmt, uint32_t num_bursts,
                    a9000_rx_cb_t cb, void *user_data, a9000_stats_t *stats_out) {
    if (!d) return A9000_ERR_INVALID;
    if (atomic_exchange(&d->streaming, true)) return A9000_ERR_STATE;
    atomic_store(&d->stop_req, false);

    int rc = ensure_hook_loaded(d);
    if (rc != A9000_OK) { atomic_store(&d->streaming, false); return rc; }

    /* Patch UNI_CMD 0x8a slot -> resident hook */
    if (a9k_mmio_wr(d, A9K_UNI_8A_SLOT_ADDR, A9K_HOOK_ILM_ADDR) != A9000_OK) {
        atomic_store(&d->streaming, false);
        return A9000_ERR_USB;
    }

    /* Disable UDMA RX aggregation so 16 KiB / 8 KiB frames deliver cleanly */
    uint32_t wl0 = 0;
    a9k_mmio_rr(d, MT_UDMA_WLCFG_0, &wl0);
    a9k_mmio_wr(d, MT_UDMA_WLCFG_0, wl0 & ~0x0020ffffu);

    bool use_cs8 = (fmt == A9000_FMT_CS8);
    uint32_t wait_us = a9k_icap_wait_us_for_rate(d->sample_rate_hz, d->rx_mode);

    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x00u, 1u);               /* mode = ICAP stream */
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x04u, num_bursts);       /* 0 = continuous */
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x08u, wait_us);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x0cu, 0u);               /* stop = 0 */
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x10u, 0u);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x14u, 0u);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x18u, 0u);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x1cu, 0u);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x20u, 0u);
    a9k_mmio_wr(d, A9K_MBOX_ADDR + 0x3cu, use_cs8 ? (1u | (6u << 8)) : 0u);

    struct rx_ctx *c = calloc(1, sizeof(*c));
    if (!c) {
        a9k_mmio_wr(d, MT_UDMA_WLCFG_0, wl0);
        a9k_mmio_wr(d, A9K_UNI_8A_SLOT_ADDR, d->orig_8a_fn);
        atomic_store(&d->streaming, false);
        return A9000_ERR_NOMEM;
    }
    c->dev = d;
    c->fmt = fmt;
    c->rx_mode = d->rx_mode;
    c->use_cs8 = use_cs8;
    c->nco_offset_hz = d->nco_offset_hz;
    c->sample_rate_hz = d->sample_rate_hz;
    c->target_bursts = num_bursts;
    c->cb = cb;
    c->user_data = user_data;

    struct libusb_transfer *urbs[NUM_URBS];
    uint8_t *bufs[NUM_URBS];
    for (int i = 0; i < NUM_URBS; ++i) {
        bufs[i] = malloc(URB_SIZE);
        urbs[i] = libusb_alloc_transfer(0);
        libusb_fill_bulk_transfer(urbs[i], d->h, d->ep_in_rx, bufs[i], URB_SIZE, on_urb, c, 250);
        if (libusb_submit_transfer(urbs[i]) == 0) c->active_urbs++;
    }

    rc = kick_uni_8a(d);
    uint32_t done_st = 0;

    /* Pure bulk-IN event loop: avoid EP0 vendor control transfers while MCU hook
     * is actively streaming with interrupts masked. For finite streams, exit as soon
     * as target_bursts arrive; for continuous streams, cancelling URBs triggers the
     * hook's deterministic 30 ms PSE backpressure auto-exit. */
    uint64_t last_rx_us = a9k_now_us();
    uint64_t last_bursts = 0;
    while (rc == A9000_OK) {
        if (atomic_load(&d->stop_req)) break;
        if (num_bursts > 0 && c->stats.bursts_rx >= num_bursts) break;

        struct timeval tv = {0, 10000};
        libusb_handle_events_timeout_completed(d->ctx, &tv, NULL);

        uint64_t now = a9k_now_us();
        if (c->stats.bursts_rx != last_bursts) {
            last_bursts = c->stats.bursts_rx;
            last_rx_us = now;
        } else if (now - last_rx_us > 1500000ull) {
            /* No packets for 1.5 s: check if hook already finished */
            if (a9k_mmio_rr(d, A9K_MBOX_ADDR + 0x20u, &done_st) == A9000_OK &&
                done_st == A9K_HOOK_DONE_MAGIC)
                break;
            last_rx_us = now;
        }
    }

    c->draining_done = true;
    atomic_store(&d->stop_req, true);
    for (int i = 0; i < NUM_URBS; ++i) libusb_cancel_transfer(urbs[i]);
    while (c->active_urbs > 0) {
        struct timeval tv = {0, 50000};
        libusb_handle_events_timeout_completed(d->ctx, &tv, NULL);
    }

    /* Wait for hook clean exit (immediate for finite bursts, ~35 ms for continuous stop) */
    for (int k = 0; k < 40; ++k) {
        if (a9k_mmio_rr(d, A9K_MBOX_ADDR + 0x20u, &done_st) == A9000_OK &&
            done_st == A9K_HOOK_DONE_MAGIC)
            break;
        usleep(10000);
    }

    /* Drain any residual PSE frames queued on EP 0x84 before next UNI_CMD */
    for (int k = 0; k < 64; ++k) {
        int actual = 0;
        int r = libusb_bulk_transfer(d->h, d->ep_in_rx, bufs[0], URB_SIZE, &actual, 15);
        if (r != 0 || actual == 0) break;
    }

    a9k_mmio_wr(d, MT_UDMA_WLCFG_0, wl0);
    a9k_mmio_wr(d, A9K_UNI_8A_SLOT_ADDR, d->orig_8a_fn);

    a9k_mmio_rr(d, A9K_MBOX_ADDR + 0x10u, &c->stats.mcu_sent);
    a9k_mmio_rr(d, A9K_MBOX_ADDR + 0x14u, &c->stats.mcu_alloc_spins);
    a9k_mmio_rr(d, A9K_MBOX_ADDR + 0x18u, &c->stats.mcu_elapsed_us);

    if (stats_out) *stats_out = c->stats;
    for (int i = 0; i < NUM_URBS; ++i) { libusb_free_transfer(urbs[i]); free(bufs[i]); }
    free(c);
    atomic_store(&d->streaming, false);
    return (done_st == A9K_HOOK_DONE_MAGIC) ? rc : A9000_ERR_TIMEOUT;
}
