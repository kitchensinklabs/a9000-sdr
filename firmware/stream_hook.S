/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * MT7925U Stock-FW resident RV32IMC ICAP streamer hook @ 0x0090b000.
 *
 * Architecture:
 *   - Loaded into unused ILM @ 0x0090b000 (between patch_ilm end 0x00909a80 and
 *     wm_ilm start 0x0090d000) while stock MT7925 WM firmware is running at full
 *     PLL clock with calibrated 2.4 / 5 / 6 GHz radio.
 *   - Invoked by temporarily replacing UNI_CMD 0x8a handler slot @ 0x0221c328.
 *   - Uses AndesCore N45 hardware PMA (Mem_WB_WA 0x2f + L1D_WBINVAL_ALL) on
 *     ICAP SYSRAM (0x00418000..0x0041bfff) and PSE SRAM (0xb0000000) for 32-byte
 *     AXI burst transfers (197 MB/s SYSRAM read, 46.5 MB/s PSE write).
 *   - Streams directly to USB 3.0 EP 0x84 via direct hardware PSE registers
 *     (0x820c8350/354/324/320) with zero Boot ROM / gp dependencies.
 *   - Cleanly restores PMA, mcache_ctl, and mstatus before returning 0 to Stock FW.
 *
 * Mailbox @ 0x0225fe00 (unused g_icap DLM struct):
 *   +0x00: mode        (1 = ICAP burst/continuous stream, 2 = PSE raw USB bench)
 *   +0x04: num_bursts  (0 = stream continuously until stop != 0)
 *   +0x08: wait_us     (ICAP fill duration per 16 KiB ring, e.g. 110/55/30/16 us)
 *   +0x0c: stop        (host writes 1 to stop cleanly)
 *   +0x10: out_sent    (total packets enqueued to PSE -> EP 0x84)
 *   +0x14: out_spins   (PSE pool-full allocation retries)
 *   +0x18: out_time_us (elapsed microseconds via 1 MHz timer 0x81060068)
 *   +0x1c: out_last    (last wr_ptr or PSE ptr)
 *   +0x20: out_status  (0x41393031 = "A901" on clean completion)
 *   +0x3c: flags       (bit 0: 0 = raw14 16432 B/pkt, 1 = cs8 8240 B/pkt;
 *                       bits[15:8]: cs8 right-shift 0..6, default 6)
 */
    .section .text.entry, "ax"
    .global _start
    .option norelax

    .equ MBOX,          0x0225fe00
    .equ PSE_BASE,      0x820c8000
    .equ TIMER_US,      0x81060068
    .equ DONE_MAGIC,    0x41393031

_start:
    addi    sp, sp, -48
    sw      ra, 44(sp)
    sw      s0, 40(sp)
    sw      s1, 36(sp)
    sw      s2, 32(sp)
    sw      s3, 28(sp)
    sw      s4, 24(sp)
    sw      s5, 20(sp)
    sw      s6, 16(sp)
    sw      s7, 12(sp)
    sw      s8, 8(sp)
    sw      s9, 4(sp)

    li      s0, MBOX
    lw      t0, 0x00(s0)
    li      t1, 1
    beq     t0, t1, mode_icap_stream
    li      t1, 2
    beq     t0, t1, mode_pse_bench
    j       hook_exit

/* ---- Mode 1: PMA-accelerated live ICAP Mode-1 (16 KiB) streamer ---- */
mode_icap_stream:
    lw      s4, 0x04(s0)          /* target bursts (0 = infinite until stop) */
    li      s1, PSE_BASE
    li      s5, 0                 /* sent_pkts */
    li      s6, 0                 /* alloc_spins */
    li      s3, 0                 /* burst_idx */
    li      s9, 0                 /* last wr_ptr */

    /* Save mstatus, mcache_ctl, and Andes N45 PMA entries */
    csrrci  t6, mstatus, 8
    sw      t6, 0x30(s0)
    csrr    t0, 0x7ca             /* mcache_ctl */
    sw      t0, 0x34(s0)
    csrr    t1, 0xbc0             /* pmacfg0 */
    sw      t1, 0x40(s0)
    csrr    t2, 0xbc2             /* pmacfg2 */
    sw      t2, 0x44(s0)
    csrr    t3, 0xbc3             /* pmacfg3 */
    sw      t3, 0x48(s0)
    csrr    t4, 0xbd0             /* pmaaddr0 */
    sw      t4, 0x4c(s0)
    csrr    t5, 0xbde             /* pmaaddr14 */
    sw      t5, 0x50(s0)

    /* Relocate original pma[0] (0..0x3fffffff Mem_NC_NB) -> pma[14] */
    csrw    0xbde, t4
    li      a0, 0x00ff0000
    not     a1, a0
    and     a0, t3, a1
    li      a1, 0x000b0000
    or      a0, a0, a1
    csrw    0xbc3, a0

    /* pma[0] = 0x00418000..0x0041bfff (16 KiB NAPOT 0x001067ff) -> Mem_WB_WA (0x2f) */
    li      a0, 0x001067ff
    csrw    0xbd0, a0
    andi    a0, t1, -256
    ori     a0, a0, 0x2f
    csrw    0xbc0, a0

    /* pma[11] = 0x80000000..0xbfffffff (PSE/PLE) -> Mem_WB_WA (0x2f), DC_WAROUND=0 */
    li      a0, 0x00ffffff
    and     a0, t2, a0
    li      a1, 0x2f000000
    or      a0, a0, a1
    csrw    0xbc2, a0
    li      a0, 0x00000003
    csrw    0x7ca, a0
    csrwi   0x7cc, 6              /* L1D_WBINVAL_ALL */
    fence   rw, rw
    fence.i

    li      t0, TIMER_US
    lw      s7, 0(t0)             /* t_start_us */

is_burst_loop:
    beqz    s4, is_check_stop
    bgeu    s3, s4, is_done
is_check_stop:
    lw      t0, 0x0c(s0)
    bnez    t0, is_done

    /* Mux SYSRAM 0x00418000..0x0041bfff to ICAP Mode 1 and start free-run capture */
    li      t0, 0x88009000
    li      t1, 0xff000000
    sw      t1, 0x04(t0)
    li      t1, 0x02000000
    sw      t1, 0x24(t0)
    li      t1, 0x00000400
    sw      t1, 0x28(t0)
    li      t0, 0x82023000
    sw      zero, 0x98(t0)
    li      t1, 0x00000ffc
    sw      t1, 0x9c(t0)
    li      t1, 0x00000401
    sw      t1, 0x90(t0)
    fence   rw, rw
    li      t1, 0x00002403        /* START FREE-RUN */
    sw      t1, 0x90(t0)

    /* Wait wait_us (default 55 us) via 1 MHz hardware timer */
    lw      t5, 0x08(s0)
    bnez    t5, is_wait_go
    li      t5, 55
is_wait_go:
    li      t2, TIMER_US
    lw      t3, 0(t2)
is_wait_fill:
    lw      t4, 0(t2)
    sub     t4, t4, t3
    bltu    t4, t5, is_wait_fill

    /* Stop ICAP, latch wr_ptr, return SYSRAM to CPU */
    li      t1, 0x00000401
    sw      t1, 0x90(t0)
    fence   rw, rw
    lw      s9, 0xb4(t0)
    li      t0, 0x88009000
    sw      zero, 0x04(t0)
    sw      zero, 0x24(t0)
    sw      zero, 0x28(t0)
    fence   rw, rw

    /* Allocate single PSE frame: 16432 B (raw14) or 8240 B (cs8) */
    lw      s8, 0x3c(s0)
    andi    a6, s8, 1
    li      a4, 0x8000100c        /* 4108 words = 16432 B */
    beqz    a6, is_alloc_go
    li      a4, 0x8000080c        /* 2060 words = 8240 B */
is_alloc_go:
    li      t5, 0                 /* backpressure start timestamp (0 = not yet spinning) */
is_alloc:
    sw      a4, 0x350(s1)
is_w350:
    lw      t0, 0x350(s1)
    bltz    t0, is_w350
    li      t1, 0x80000000
    sw      t1, 0x354(s1)
is_w354:
    lw      t0, 0x354(s1)
    bltz    t0, is_w354
    li      t1, 0x1fff
    and     t2, t0, t1            /* fid */
    bne     t2, t1, is_got_fid
    addi    s6, s6, 1
    /* Exit cleanly if PSE stays full for >= 30 ms (host stopped draining EP 0x84) */
    li      t3, TIMER_US
    lw      t4, 0(t3)
    bnez    t5, is_chk_bp
    mv      t5, t4
    bnez    t5, is_alloc
    li      t5, 1                 /* avoid 0 sentinel */
    j       is_alloc
is_chk_bp:
    sub     t4, t4, t5
    li      t3, 30000
    bltu    t4, t3, is_alloc
    j       is_done

is_got_fid:
    slli    s2, t2, 15
    li      t1, 0xb0000000
    or      s2, s2, t1            /* PSE linear address */

    /* Stamp 48-byte Connac 3 RX_EVENT header (eid=0xf5) */
    li      t1, 0x38004030
    li      t3, 0x38004010
    beqz    a6, is_hdr_wr
    li      t1, 0x38002030
    li      t3, 0x38002010
is_hdr_wr:
    sw      t1, 0x00(s2)
    sw      zero, 0x04(s2)
    sw      zero, 0x08(s2)
    sw      zero, 0x0c(s2)
    sw      zero, 0x10(s2)
    sw      zero, 0x14(s2)
    sw      zero, 0x18(s2)
    sw      zero, 0x1c(s2)
    sw      t3, 0x20(s2)
    li      t1, 0x000201f5
    sw      t1, 0x24(s2)
    sw      s5, 0x28(s2)          /* burst_seq */
    slli    t1, s9, 16
    or      t1, t1, a6
    sw      t1, 0x2c(s2)          /* (wr_ptr << 16) | is_cs8 */

    li      t3, 0x00418000        /* src SYSRAM */
    addi    t4, s2, 48            /* dst PSE payload */
    bnez    a6, is_copy_cs8

    /* Raw 16 KiB copy (1024 x 16 B via L1D 32B AXI bursts) */
    li      t5, 1024
is_copy16:
    lw      a0, 0(t3)
    lw      a1, 4(t3)
    lw      a2, 8(t3)
    lw      a3, 12(t3)
    sw      a0, 0(t4)
    sw      a1, 4(t4)
    sw      a2, 8(t4)
    sw      a3, 12(t4)
    addi    t3, t3, 16
    addi    t4, t4, 16
    addi    t5, t5, -1
    bnez    t5, is_copy16
    j       is_flush

is_copy_cs8:
    /* Pack 4096 x 14-bit complex samples -> 4096 x 8-bit complex samples (8 KiB) */
    srli    a7, s8, 8
    andi    a7, a7, 0x7
    bnez    a7, is_cs8_sh_ok
    li      a7, 6                 /* default shift 6: top 8 bits of 14-bit signed */
is_cs8_sh_ok:
    addi    t6, a7, 16            /* I shift = 16 + shift */
    li      t5, 2048
    li      a5, 0xff
is_cs8_loop:
    lw      a0, 0(t3)
    lw      a1, 4(t3)
    srl     a2, a0, a7
    and     a2, a2, a5            /* q0 */
    srl     a3, a0, t6
    and     a3, a3, a5            /* i0 */
    slli    a3, a3, 8
    or      a2, a2, a3
    srl     a3, a1, a7
    and     a3, a3, a5            /* q1 */
    slli    a3, a3, 16
    or      a2, a2, a3
    srl     a3, a1, t6
    and     a3, a3, a5            /* i1 */
    slli    a3, a3, 24
    or      a2, a2, a3
    sw      a2, 0(t4)
    addi    t3, t3, 8
    addi    t4, t4, 4
    addi    t5, t5, -1
    bnez    t5, is_cs8_loop

is_flush:
    /* Single hardware CCTL: writeback PSE + invalidate SYSRAM for next burst */
    csrwi   0x7cc, 6              /* L1D_WBINVAL_ALL */
    fence   rw, rw

    /* Enqueue PSE frame to HIF PID=0, QID=2 (USB 3.0 EP 0x84) */
    li      t1, 0x1fff0000
    or      t1, t1, t2
    sw      t1, 0x324(s1)
    li      t1, 0x82010000
    sw      t1, 0x320(s1)
is_w320:
    lw      t0, 0x320(s1)
    bltz    t0, is_w320

    addi    s5, s5, 1
    addi    s3, s3, 1
    j       is_burst_loop

is_done:
    li      t0, TIMER_US
    lw      t1, 0(t0)
    sub     t1, t1, s7
    sw      s5, 0x10(s0)
    sw      s6, 0x14(s0)
    sw      t1, 0x18(s0)
    sw      s9, 0x1c(s0)

    /* Cleanly restore PMA, mcache_ctl, and mstatus */
    csrwi   0x7cc, 6
    fence   rw, rw
    lw      t0, 0x34(s0)
    csrw    0x7ca, t0
    lw      t1, 0x40(s0)
    csrw    0xbc0, t1
    lw      t4, 0x4c(s0)
    csrw    0xbd0, t4
    lw      t2, 0x44(s0)
    csrw    0xbc2, t2
    lw      t3, 0x48(s0)
    csrw    0xbc3, t3
    lw      t5, 0x50(s0)
    csrw    0xbde, t5
    fence   rw, rw
    fence.i
    lw      t6, 0x30(s0)
    csrw    mstatus, t6
    j       hook_exit

/* ---- Mode 2: Raw PSE -> USB 3.0 EP 0x84 throughput benchmark ---- */
mode_pse_bench:
    lw      s3, 0x04(s0)          /* pkt_len bytes (e.g. 16428) */
    lw      s4, 0x08(s0)          /* pkt_cnt */
    addi    s9, s3, 3
    srli    s9, s9, 2
    li      t0, 0x80000000
    or      s9, s9, t0
    li      s1, PSE_BASE
    li      s5, 0
    li      s6, 0
    li      t0, TIMER_US
    lw      s7, 0(t0)
    li      s2, 0

b_next:
    bgeu    s5, s4, b_done
    lw      t0, 0x0c(s0)
    bnez    t0, b_done
    li      s8, 2000000
b_alloc:
    csrrci  t6, mstatus, 8
    sw      s9, 0x350(s1)
b_w350:
    lw      t0, 0x350(s1)
    bltz    t0, b_w350
    li      t1, 0x80000000
    sw      t1, 0x354(s1)
b_w354:
    lw      t0, 0x354(s1)
    bltz    t0, b_w354
    csrw    mstatus, t6
    li      t1, 0x1fff
    and     t2, t0, t1
    bne     t2, t1, b_got_fid
    addi    s6, s6, 1
    addi    s8, s8, -1
    bnez    s8, b_alloc
    j       b_done
b_got_fid:
    slli    s2, t2, 15
    li      t1, 0xb0000000
    or      s2, s2, t1
    li      t1, 0x38000000
    or      t1, t1, s3
    sw      t1, 0x00(s2)
    sw      zero, 0x04(s2)
    sw      zero, 0x08(s2)
    sw      zero, 0x0c(s2)
    sw      zero, 0x10(s2)
    sw      zero, 0x14(s2)
    sw      zero, 0x18(s2)
    sw      zero, 0x1c(s2)
    addi    t1, s3, -32
    li      t3, 0x38000000
    or      t1, t1, t3
    sw      t1, 0x20(s2)
    li      t1, 0x000201f5
    sw      t1, 0x24(s2)
    sw      s5, 0x28(s2)
    fence   rw, rw
    csrrci  t6, mstatus, 8
    li      t1, 0x1fff0000
    or      t1, t1, t2
    sw      t1, 0x324(s1)
    li      t1, 0x82010000
    sw      t1, 0x320(s1)
b_w320:
    lw      t0, 0x320(s1)
    bltz    t0, b_w320
    csrw    mstatus, t6
    addi    s5, s5, 1
    j       b_next
b_done:
    li      t0, TIMER_US
    lw      t1, 0(t0)
    sub     t1, t1, s7
    sw      s5, 0x10(s0)
    sw      s6, 0x14(s0)
    sw      t1, 0x18(s0)
    sw      s2, 0x1c(s0)

hook_exit:
    li      t0, DONE_MAGIC
    sw      t0, 0x20(s0)
    fence   rw, rw

    lw      s9, 4(sp)
    lw      s8, 8(sp)
    lw      s7, 12(sp)
    lw      s6, 16(sp)
    lw      s5, 20(sp)
    lw      s4, 24(sp)
    lw      s3, 28(sp)
    lw      s2, 32(sp)
    lw      s1, 36(sp)
    lw      s0, 40(sp)
    lw      ra, 44(sp)
    addi    sp, sp, 48
    li      a0, 0
    ret
