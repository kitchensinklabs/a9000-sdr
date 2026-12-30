/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#ifndef A9000_INTERNAL_H
#define A9000_INTERNAL_H

#include "a9000sdr.h"
#include <libusb-1.0/libusb.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>

/* USB Vendor Requests (MT7925U / Connac 3) */
#define MT_VEND_DEV_MODE          0x01u
#define MT_VEND_WRITE             0x02u
#define MT_VEND_POWER_ON          0x04u
#define MT_VEND_READ_EXT          0x63u
#define MT_VEND_WRITE_EXT         0x66u
#define MT_USB_TYPE_VENDOR        0x5fu
#define MT_USB_TYPE_UHW_VENDOR    0x5eu

/* Verified MT7925U MMIO & UHW Registers */
#define MT_HW_CHIPID              0x70010200u
#define MT_CONN_ON_MISC           0x7c0600f0u
#define MT_TOP_MISC2_FW_PWR_ON    (1u << 0)
#define MT_TOP_MISC2_FW_N9_RDY    0x03u
#define MT_SWDEF_MODE             0x0041f23cu

#define MT7925_CBTOP_RGU_WF_SUBSYS_RST   0x70028600u
#define MT_CBTOP_RGU_WF_SUBSYS_RST_WHOLE (1u << 0)
#define MT7925_WFSYS_INIT_DONE_ADDR      0x184c1604u
#define MT7925_WFSYS_INIT_DONE           0x00001d1eu

#define MT_UDMA_TX_QSEL           0x74000008u
#define MT_FW_DL_EN               (1u << 3)
#define MT_UDMA_WLCFG_1           0x7400000cu
#define MT_UDMA_WLCFG_0           0x74000018u
#define MT_WL_RX_AGG_TO           0x000000ffu
#define MT_WL_RX_AGG_LMT          0x0000ff00u
#define MT_WL_TX_TMOUT_FUNC_EN    (1u << 16)
#define MT_WL_RX_MPSZ_PAD0        (1u << 18)
#define MT_WL_RX_FLUSH            (1u << 19)
#define MT_TICK_1US_EN            (1u << 20)
#define MT_WL_RX_EN               (1u << 22)
#define MT_WL_TX_EN               (1u << 23)
#define MT_WL_RX_BUSY             (1u << 30)
#define MT_WL_TX_BUSY             (1u << 31)

#define MT_SSUSB_EPCTL_CSR_EP_RST_OPT 0x74011890u

#define MT_UWFDMA0_GLO_CFG        0x7c024208u
#define MT_UWFDMA0_TX_EXT_CTRL(i) (0x7c024600u + (i) * 4u)
#define MT_WFDMA_HOST_CONFIG      0x7c027030u
#define MT_WFDMA_HOST_CONFIG_USB_RXEVT_EP4_EN (1u << 6)
#define MT_WFDMA_DUMMY_CR         0x54000120u

#define MT_DMASHDL_REFILL         0x7c026010u
#define MT_DMASHDL_PAGE           0x7c02600cu
#define MT_DMASHDL_PKT_MAX_SIZE   0x7c02601cu
#define MT_DMASHDL_GROUP_QUOTA(i) (0x7c026020u + (i) * 4u)
#define MT_DMASHDL_Q_MAP(i)       (0x7c026060u + (i) * 4u)
#define MT_DMASHDL_SCHED_SET(i)   (0x7c026070u + (i) * 4u)

/* Stock FW resident hook locations (MT7925 WM build 20261126 / Connac 3) */
#define A9K_HOOK_ILM_ADDR         0x0090b000u
#define A9K_UNI_8A_SLOT_ADDR      0x0221c328u
#define A9K_UNI_8A_ORIG_FN        0xe0072aaau
#define A9K_MBOX_ADDR             0x0225fe00u
#define A9K_HOOK_DONE_MAGIC       0x41393031u

/* Connac 3 MCU Commands */
#define MCU_CMD_TARGET_ADDRESS_LEN_REQ 0x01u
#define MCU_CMD_FW_START_REQ           0x02u
#define MCU_CMD_PATCH_START_REQ        0x05u
#define MCU_CMD_PATCH_FINISH_REQ       0x07u
#define MCU_CMD_PATCH_SEM_CONTROL      0x10u
#define MCU_CMD_FW_SCATTER             0xeeu

#define MCU_UNI_CMD_BAND_CONFIG        0x08u
#define MCU_UNI_CMD_REG_ACCESS         0x0du
#define MCU_UNI_CMD_CHIP_CONFIG        0x0eu
#define MCU_UNI_CMD_SNIFFER            0x24u
#define MCU_UNI_CMD_EFUSE_CTRL         0x2du
#define MCU_UNI_CMD_ICAP_CTRL          0x8au

#define MCU_CMD_OPT_ACK                (1u << 0)
#define MCU_CMD_OPT_UNI                (1u << 1)
#define MCU_CMD_OPT_SET                (1u << 2)

/* Verified MT7925 PHY Manual RX Gain Registers (WF0 @ 0x83000000, WF1 @ 0x83010000) */
#define A9K_PHY_GAIN_BASE(ch)     (0x83000000u + ((uint32_t)(ch) * 0x10000u))
#define A9K_PHY_GAIN_C4(ch)       (A9K_PHY_GAIN_BASE(ch) + 0x0c4u)
#define A9K_PHY_GAIN_108(ch)      (A9K_PHY_GAIN_BASE(ch) + 0x108u)
#define A9K_PHY_GAIN_150(ch)      (A9K_PHY_GAIN_BASE(ch) + 0x150u)
#define A9K_PHY_GAIN_C4_MASK      0xf7f7f707u
#define A9K_PHY_GAIN_108_MASK     0x3f3f0000u
#define A9K_PHY_GAIN_150_MASK     0x8070f000u

/* Verified MT7925 ICAP Control & Tap Registers */
#define A9K_ICAP_CLK_MAC          0x820e3000u
#define A9K_ICAP_CLK_SYSRAM       0x81023f08u
#define A9K_ICAP_PHY_B0_04        0x83080004u
#define A9K_ICAP_PHY_B0_08        0x83080008u
#define A9K_ICAP_PHY_A1_00        0x830a1000u
#define A9K_ICAP_PHY_A1_04        0x830a1004u
#define A9K_ICAP_PHY_A1_08        0x830a1008u
#define A9K_ICAP_PHY_A1_1C        0x830a101cu
#define A9K_ICAP_PHY_A3_08        0x830a3008u
#define A9K_ICAP_PHY_NODE         0x830ad440u
#define A9K_ICAP_PHY_RATE_CH0     0x830ad448u
#define A9K_ICAP_PHY_RATE_CH1     0x830ad44cu
#define A9K_ICAP_PHY_CTRL         0x830ad468u

struct a9000_dev {
    libusb_context       *ctx;
    libusb_device_handle *h;
    uint8_t ep_in_rx;      /* 0x84 */
    uint8_t ep_out_cmd;    /* 0x08 */
    uint8_t ep_out_dl;     /* 0x04 */
    uint8_t seq;

    bool     hook_loaded;
    uint32_t orig_8a_fn;

    uint64_t        freq_hz;
    uint64_t        hw_freq_hz;
    int64_t         nco_offset_hz;
    uint32_t        bw_hz;
    uint32_t        sample_rate_hz;
    a9000_rx_mode_t rx_mode;

    bool         gain_baseline_saved[A9000_MAX_CHANNELS];
    uint32_t     gain_baseline[A9000_MAX_CHANNELS][3];
    bool         gain_manual[A9000_MAX_CHANNELS];
    a9000_gain_t gain[A9000_MAX_CHANNELS];

    atomic_bool  stop_req;
    atomic_bool  streaming;
};

static inline uint16_t get_le16(const uint8_t *p) {
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}
static inline uint32_t get_le32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static inline void put_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8);
}
static inline void put_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}

/* USB / MMIO / MCU transport (a9000_usb.c) */
uint64_t a9k_now_us(void);
int a9k_mmio_rr(a9000_dev_t *d, uint32_t addr, uint32_t *val);
int a9k_mmio_wr(a9000_dev_t *d, uint32_t addr, uint32_t val);
int a9k_mmio_rmw(a9000_dev_t *d, uint32_t addr, uint32_t clr, uint32_t set);
int a9k_mcu_send_uni(a9000_dev_t *d, uint16_t cid, uint8_t opt,
                     const void *pl, size_t len,
                     uint8_t *rsp, size_t rsp_cap, int *rsp_len);
int a9k_mcu_reg_rr(a9000_dev_t *d, uint32_t addr, uint32_t *val);
int a9k_mcu_reg_wr(a9000_dev_t *d, uint32_t addr, uint32_t val);
int a9k_load_stock_fw(a9000_dev_t *d, const char *fw_dir, bool force_reload);
int a9k_init_radio(a9000_dev_t *d);

/* RF & gain (a9000_rf.c) */
int a9k_gain_snapshot_baseline(a9000_dev_t *d);
int a9k_gain_restore_baseline(a9000_dev_t *d);

/* ICAP (a9000_icap.c) */
int a9k_icap_arm(a9000_dev_t *d, uint32_t rate_hz);
uint32_t a9k_icap_wait_us_for_rate(uint32_t rate_hz, a9000_rx_mode_t mode);

#endif /* A9000_INTERNAL_H */
