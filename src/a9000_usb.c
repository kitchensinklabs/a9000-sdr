/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 */
#define _GNU_SOURCE
#include "a9000_internal.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define DL_MODE_ENCRYPT          (1u << 0)
#define DL_MODE_RESET_SEC_IV     (1u << 3)
#define DL_CONFIG_ENCRY_MODE_SEL (1u << 6)
#define DL_MODE_NEED_RSP         (1u << 31)

#define FW_FEATURE_SET_ENCRYPT   (1u << 0)
#define FW_FEATURE_ENCRY_MODE    (1u << 4)
#define FW_FEATURE_OVERRIDE_ADDR (1u << 5)
#define FW_FEATURE_NON_DL        (1u << 6)

#define PATCH_SEC_NOT_SUPPORT    0xffffffffu
#define PATCH_SEC_TYPE_MASK      0x0000ffffu
#define PATCH_SEC_TYPE_INFO      0x00000002u
#define PATCH_SEC_ENC_TYPE_AES   0x01u
#define PATCH_SEC_ENC_TYPE_SCRAM 0x02u

uint64_t a9k_now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
}

const char *a9000_strerror(int err) {
    switch (err) {
    case A9000_OK:            return "OK";
    case A9000_ERR_NO_DEVICE: return "Netgear A9000 (0846:9072) not found";
    case A9000_ERR_USB:       return "USB I/O error";
    case A9000_ERR_FIRMWARE:  return "Firmware load or MCU error";
    case A9000_ERR_INVALID:   return "Invalid argument";
    case A9000_ERR_TIMEOUT:   return "Operation timed out";
    case A9000_ERR_STATE:     return "Invalid device state";
    case A9000_ERR_NOMEM:     return "Out of memory";
    default:                  return "Unknown error";
    }
}

int a9k_mmio_rr(a9000_dev_t *d, uint32_t addr, uint32_t *val) {
    uint8_t b[4];
    int r = libusb_control_transfer(d->h, LIBUSB_ENDPOINT_IN | MT_USB_TYPE_VENDOR,
                                    MT_VEND_READ_EXT, (uint16_t)(addr >> 16),
                                    (uint16_t)(addr & 0xffffu), b, 4, 1000);
    if (r != 4) return A9000_ERR_USB;
    *val = get_le32(b);
    return A9000_OK;
}

int a9k_mmio_wr(a9000_dev_t *d, uint32_t addr, uint32_t val) {
    uint8_t b[4];
    put_le32(b, val);
    int r = libusb_control_transfer(d->h, LIBUSB_ENDPOINT_OUT | MT_USB_TYPE_VENDOR,
                                    MT_VEND_WRITE_EXT, (uint16_t)(addr >> 16),
                                    (uint16_t)(addr & 0xffffu), b, 4, 1000);
    return (r == 4) ? A9000_OK : A9000_ERR_USB;
}

int a9k_mmio_rmw(a9000_dev_t *d, uint32_t addr, uint32_t clr, uint32_t set) {
    uint32_t v = 0;
    int r = a9k_mmio_rr(d, addr, &v);
    if (r != A9000_OK) return r;
    return a9k_mmio_wr(d, addr, (v & ~clr) | set);
}

static int mmio_poll(a9000_dev_t *d, uint32_t addr, uint32_t mask,
                     uint32_t val, uint32_t timeout_ms) {
    uint64_t deadline = a9k_now_us() + (uint64_t)timeout_ms * 1000ull;
    while (a9k_now_us() < deadline) {
        uint32_t cur = 0;
        if (a9k_mmio_rr(d, addr, &cur) != A9000_OK) return A9000_ERR_USB;
        if ((cur & mask) == val) return A9000_OK;
        usleep(1000);
    }
    return A9000_ERR_TIMEOUT;
}

static int uhw_rr(a9000_dev_t *d, uint32_t addr, uint32_t *val) {
    uint8_t b[4];
    int r = libusb_control_transfer(d->h, LIBUSB_ENDPOINT_IN | MT_USB_TYPE_UHW_VENDOR,
                                    MT_VEND_DEV_MODE, (uint16_t)(addr >> 16),
                                    (uint16_t)(addr & 0xffffu), b, 4, 1000);
    if (r != 4) return A9000_ERR_USB;
    *val = get_le32(b);
    return A9000_OK;
}

static int uhw_wr(a9000_dev_t *d, uint32_t addr, uint32_t val) {
    uint8_t b[4];
    put_le32(b, val);
    int r = libusb_control_transfer(d->h, LIBUSB_ENDPOINT_OUT | MT_USB_TYPE_UHW_VENDOR,
                                    MT_VEND_WRITE, (uint16_t)(addr >> 16),
                                    (uint16_t)(addr & 0xffffu), b, 4, 1000);
    return (r == 4) ? A9000_OK : A9000_ERR_USB;
}

static int epctl_rst_opt(a9000_dev_t *d, bool reset) {
    uint32_t v = 0;
    if (uhw_rr(d, MT_SSUSB_EPCTL_CSR_EP_RST_OPT, &v) != A9000_OK) return A9000_ERR_USB;
    const uint32_t mask = 0x007003f0u;
    v = reset ? (v | mask) : (v & ~mask);
    return uhw_wr(d, MT_SSUSB_EPCTL_CSR_EP_RST_OPT, v);
}

static int wfsys_reset(a9000_dev_t *d) {
    if (a9k_mmio_rmw(d, MT_UDMA_WLCFG_0, 0, MT_WL_RX_FLUSH) == A9000_OK) {
        mmio_poll(d, MT_UDMA_WLCFG_0, MT_WL_RX_BUSY | MT_WL_TX_BUSY, 0, 1000);
    }
    if (epctl_rst_opt(d, false) != A9000_OK) return A9000_ERR_USB;

    uint32_t v = 0;
    if (uhw_rr(d, MT7925_CBTOP_RGU_WF_SUBSYS_RST, &v) != A9000_OK) return A9000_ERR_USB;
    if (uhw_wr(d, MT7925_CBTOP_RGU_WF_SUBSYS_RST, v | MT_CBTOP_RGU_WF_SUBSYS_RST_WHOLE) != A9000_OK)
        return A9000_ERR_USB;
    usleep(20000);
    if (uhw_rr(d, MT7925_CBTOP_RGU_WF_SUBSYS_RST, &v) != A9000_OK) return A9000_ERR_USB;
    if (uhw_wr(d, MT7925_CBTOP_RGU_WF_SUBSYS_RST, v & ~MT_CBTOP_RGU_WF_SUBSYS_RST_WHOLE) != A9000_OK)
        return A9000_ERR_USB;

    for (int i = 0; i < 15; ++i) {
        if (uhw_rr(d, MT7925_WFSYS_INIT_DONE_ADDR, &v) != A9000_OK) return A9000_ERR_USB;
        if (v == MT7925_WFSYS_INIT_DONE) return A9000_OK;
        usleep(100000);
    }
    return A9000_ERR_TIMEOUT;
}

static int mcu_power_on(a9000_dev_t *d) {
    int r = libusb_control_transfer(d->h, LIBUSB_ENDPOINT_OUT | MT_USB_TYPE_VENDOR,
                                    MT_VEND_POWER_ON, 0, 1, NULL, 0, 1000);
    if (r < 0) return A9000_ERR_USB;
    return mmio_poll(d, MT_CONN_ON_MISC, MT_TOP_MISC2_FW_PWR_ON,
                     MT_TOP_MISC2_FW_PWR_ON, 500);
}

static int dma_init(a9000_dev_t *d) {
    static const struct { uint32_t idx, base; } pref[] = {
        {0, 0x080}, {1, 0x0c0}, {2, 0x100}, {3, 0x140},
        {4, 0x180}, {16, 0x280}, {17, 0x2c0}
    };
    for (size_t i = 0; i < sizeof(pref) / sizeof(pref[0]); ++i) {
        if (a9k_mmio_rmw(d, MT_UWFDMA0_TX_EXT_CTRL(pref[i].idx),
                         0xffff00ffu, (pref[i].base << 16) | 4u) != A9000_OK)
            return A9000_ERR_USB;
    }
    if (a9k_mmio_rmw(d, MT_UWFDMA0_GLO_CFG, 1u << 27,
                     (1u << 28) | (1u << 21) | (1u << 9) | (1u << 0) | (1u << 2)) != A9000_OK)
        return A9000_ERR_USB;
    a9k_mmio_rmw(d, MT_DMASHDL_REFILL, 0xffff0000u, 0xffe00000u);
    a9k_mmio_rmw(d, MT_DMASHDL_PAGE, 1u << 16, 0);
    a9k_mmio_rmw(d, MT_DMASHDL_PKT_MAX_SIZE, 0x0fff0fffu, 1u);
    for (uint32_t i = 0; i < 5; ++i) a9k_mmio_wr(d, MT_DMASHDL_GROUP_QUOTA(i), (0xfffu << 16) | 3u);
    for (uint32_t i = 5; i < 16; ++i) a9k_mmio_wr(d, MT_DMASHDL_GROUP_QUOTA(i), 0);
    a9k_mmio_wr(d, MT_DMASHDL_Q_MAP(0), 0x32013201u);
    a9k_mmio_wr(d, MT_DMASHDL_Q_MAP(1), 0x32013201u);
    a9k_mmio_wr(d, MT_DMASHDL_Q_MAP(2), 0x55555444u);
    a9k_mmio_wr(d, MT_DMASHDL_Q_MAP(3), 0x55555444u);
    a9k_mmio_wr(d, MT_DMASHDL_SCHED_SET(0), 0x76540132u);
    a9k_mmio_wr(d, MT_DMASHDL_SCHED_SET(1), 0xfedcba98u);
    a9k_mmio_rmw(d, MT_WFDMA_DUMMY_CR, 0, 1u << 1);

    a9k_mmio_rmw(d, MT_UDMA_WLCFG_0, MT_WL_RX_FLUSH, 0);
    a9k_mmio_rmw(d, MT_UDMA_WLCFG_0, 0,
                 MT_WL_RX_EN | MT_WL_TX_EN | MT_WL_RX_MPSZ_PAD0 | MT_TICK_1US_EN);
    a9k_mmio_rmw(d, MT_UDMA_WLCFG_1, 0x0fffff00u, 50000u << 8);
    a9k_mmio_rmw(d, MT_UDMA_WLCFG_0, 0, MT_WL_TX_TMOUT_FUNC_EN);
    a9k_mmio_rmw(d, MT_UDMA_WLCFG_0, MT_WL_RX_AGG_TO | MT_WL_RX_AGG_LMT, 0);
    a9k_mmio_rmw(d, MT_UDMA_WLCFG_1, 0xffu, 0);

    mmio_poll(d, MT_UWFDMA0_GLO_CFG, 1u << 3, 0, 1000);
    a9k_mmio_rmw(d, MT_UWFDMA0_GLO_CFG, 1u << 2, 0);
    a9k_mmio_rmw(d, MT_WFDMA_HOST_CONFIG, 0, MT_WFDMA_HOST_CONFIG_USB_RXEVT_EP4_EN);
    a9k_mmio_rmw(d, MT_UWFDMA0_GLO_CFG, 0, 1u << 2);
    epctl_rst_opt(d, false);
    return A9000_OK;
}

static void drain_ep_rx(a9000_dev_t *d) {
    uint8_t buf[4096];
    int actual = 0;
    for (int i = 0; i < 4; ++i) {
        int r = libusb_bulk_transfer(d->h, d->ep_in_rx, buf, sizeof(buf), &actual, 20);
        if (r != 0 || actual == 0) break;
    }
}

static int mcu_send_rom_cmd(a9000_dev_t *d, uint8_t cid,
                            const void *pl, size_t len,
                            uint8_t *rsp, size_t rsp_cap, int *rsp_len) {
    uint8_t frame[4096 + 128];
    bool is_scatter = (cid == MCU_CMD_FW_SCATTER);
    size_t body = len + (is_scatter ? 0u : 64u);
    size_t total = (((4u + body) + 3u) & ~3u) + 4u;
    if (total > sizeof(frame)) return A9000_ERR_INVALID;
    memset(frame, 0, total);

    d->seq = (uint8_t)((d->seq + 1u) & 0x0fu);
    if (d->seq == 0) d->seq = 1;

    put_le32(frame, (uint32_t)body);
    if (!is_scatter) {
        uint8_t *hdr = frame + 4;
        put_le32(hdr + 0, (uint32_t)body | (2u << 23) | (0x20u << 25));
        put_le32(hdr + 4, 1u << 14);
        put_le16(hdr + 32, (uint16_t)(body - 32u));
        put_le16(hdr + 34, 0x8000u);
        hdr[36] = cid;
        hdr[37] = 0xa0u;
        hdr[38] = 3u;
        hdr[39] = d->seq;
    }
    if (len > 0) memcpy(frame + 4 + (is_scatter ? 0u : 64u), pl, len);

    int xfer = 0;
    int r = libusb_bulk_transfer(d->h, is_scatter ? d->ep_out_dl : d->ep_out_cmd,
                                 frame, (int)total, &xfer, 2000);
    if (r < 0 || xfer != (int)total) return A9000_ERR_USB;
    if (!rsp || !rsp_len) return A9000_OK;

    uint64_t deadline = a9k_now_us() + 3000000ull;
    while (a9k_now_us() < deadline) {
        int actual = 0;
        r = libusb_bulk_transfer(d->h, d->ep_in_rx, rsp, (int)rsp_cap, &actual, 300);
        if (r == LIBUSB_ERROR_TIMEOUT) continue;
        if (r < 0) return A9000_ERR_USB;
        if (actual >= 40 && rsp[37] == d->seq) {
            *rsp_len = actual;
            return A9000_OK;
        }
    }
    return A9000_ERR_TIMEOUT;
}

static int rom_init_dl(a9000_dev_t *d, uint32_t addr, uint32_t len, uint32_t mode) {
    uint8_t pl[12], rsp[4096];
    int rlen = 0;
    put_le32(pl + 0, addr);
    put_le32(pl + 4, len);
    put_le32(pl + 8, mode);
    uint8_t cid = (addr == 0x00900000u || addr == 0xe0002800u)
                  ? MCU_CMD_PATCH_START_REQ : MCU_CMD_TARGET_ADDRESS_LEN_REQ;
    int r = mcu_send_rom_cmd(d, cid, pl, sizeof(pl), rsp, sizeof(rsp), &rlen);
    if (r != A9000_OK) return r;
    if (rlen >= 44 && rsp[40] != 0) return A9000_ERR_FIRMWARE;
    return A9000_OK;
}

static int rom_scatter(a9000_dev_t *d, const uint8_t *data, size_t len) {
    for (size_t off = 0; off < len; off += 4096u) {
        size_t chunk = (len - off > 4096u) ? 4096u : (len - off);
        int r = mcu_send_rom_cmd(d, MCU_CMD_FW_SCATTER, data + off, chunk, NULL, 0, NULL);
        if (r != A9000_OK) return r;
    }
    return A9000_OK;
}

static uint8_t *slurp_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long sz = ftell(f);
    if (sz <= 0) { fclose(f); return NULL; }
    rewind(f);
    uint8_t *buf = malloc((size_t)sz);
    if (!buf) { fclose(f); return NULL; }
    if (fread(buf, 1, (size_t)sz, f) != (size_t)sz) { free(buf); fclose(f); return NULL; }
    fclose(f);
    *out_len = (size_t)sz;
    return buf;
}

static uint32_t get_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint32_t connac2_patch_mode(uint32_t info) {
    uint32_t mode = DL_MODE_NEED_RSP;
    if (info == PATCH_SEC_NOT_SUPPORT) return mode;
    uint32_t enc_type = (info >> 24) & 0xffu;
    if (enc_type == PATCH_SEC_ENC_TYPE_AES) {
        mode |= DL_MODE_ENCRYPT | (((info & 0xffu) << 1) & 0x6u) | DL_MODE_RESET_SEC_IV;
    } else if (enc_type == PATCH_SEC_ENC_TYPE_SCRAM) {
        mode |= DL_MODE_ENCRYPT | DL_CONFIG_ENCRY_MODE_SEL | DL_MODE_RESET_SEC_IV;
    }
    return mode;
}

static uint32_t connac_ram_mode(uint8_t feat) {
    uint32_t mode = DL_MODE_NEED_RSP;
    if (feat & FW_FEATURE_SET_ENCRYPT) mode |= DL_MODE_ENCRYPT | DL_MODE_RESET_SEC_IV;
    if (feat & FW_FEATURE_ENCRY_MODE)  mode |= DL_CONFIG_ENCRY_MODE_SEL;
    mode |= (uint32_t)(feat & 0x6u);
    return mode;
}

int a9k_load_stock_fw(a9000_dev_t *d, const char *fw_dir, bool force_reload) {
    uint32_t misc = 0;
    bool mmio_ok = (a9k_mmio_rr(d, MT_CONN_ON_MISC, &misc) == A9000_OK);
    if (mmio_ok && !force_reload &&
        (misc & MT_TOP_MISC2_FW_N9_RDY) == MT_TOP_MISC2_FW_N9_RDY)
        return A9000_OK;

    const char *dirs[4];
    size_t ndirs = 0;
    if (fw_dir && fw_dir[0]) dirs[ndirs++] = fw_dir;
    const char *env = getenv("A9000_FW_DIR");
    if (env && env[0]) dirs[ndirs++] = env;
    dirs[ndirs++] = "/lib/firmware/mediatek/mt7925";
    dirs[ndirs++] = ".";

    uint8_t *patch = NULL, *ram = NULL;
    size_t patch_sz = 0, ram_sz = 0;
    char ppath[512], rpath[512];
    for (size_t i = 0; i < ndirs; ++i) {
        snprintf(ppath, sizeof(ppath), "%s/WIFI_MT7925_PATCH_MCU_1_1_hdr.bin", dirs[i]);
        snprintf(rpath, sizeof(rpath), "%s/WIFI_RAM_CODE_MT7925_1_1.bin", dirs[i]);
        patch = slurp_file(ppath, &patch_sz);
        ram   = slurp_file(rpath, &ram_sz);
        if (patch && ram) break;
        free(patch); free(ram);
        patch = ram = NULL;
    }
    if (!patch || !ram) {
        fprintf(stderr, "[a9000sdr] MT7925 stock firmware files not found.\n"
                        "  Expected WIFI_MT7925_PATCH_MCU_1_1_hdr.bin and WIFI_RAM_CODE_MT7925_1_1.bin\n"
                        "  in $A9000_FW_DIR or /lib/firmware/mediatek/mt7925/ (uncompressed).\n");
        free(patch); free(ram);
        return A9000_ERR_FIRMWARE;
    }

    int rc = A9000_ERR_FIRMWARE;
    if (!mmio_ok || force_reload || (misc & MT_TOP_MISC2_FW_N9_RDY) == MT_TOP_MISC2_FW_N9_RDY) {
        if (wfsys_reset(d) != A9000_OK) goto out;
    }
    if (mcu_power_on(d) != A9000_OK) goto out;
    if (dma_init(d) != A9000_OK) goto out;
    if (a9k_mmio_wr(d, MT_SWDEF_MODE, 0u) != A9000_OK) goto out;
    if (a9k_mmio_rmw(d, MT_UDMA_TX_QSEL, 0, MT_FW_DL_EN) != A9000_OK) goto out;
    drain_ep_rx(d);

    /* 1. Patch download */
    uint8_t sem_pl[4] = {1, 0, 0, 0}, rsp[4096];
    int rlen = 0;
    if (mcu_send_rom_cmd(d, MCU_CMD_PATCH_SEM_CONTROL, sem_pl, 4, rsp, sizeof(rsp), &rlen) != A9000_OK)
        goto out;
    uint8_t sem_st = (rlen > 40) ? rsp[40] : 0xffu;
    if (sem_st == 2u) {
        if (patch_sz < 96u) goto out;
        uint32_t n_sec = get_be32(patch + 44);
        for (uint32_t i = 0; i < n_sec; ++i) {
            const uint8_t *sec = patch + 96u + i * 64u;
            if ((size_t)(sec - patch) + 64u > patch_sz) goto out;
            uint32_t stype = get_be32(sec + 0);
            uint32_t offs  = get_be32(sec + 4);
            uint32_t addr  = get_be32(sec + 12);
            uint32_t slen  = get_be32(sec + 16);
            uint32_t sinfo = get_be32(sec + 20);
            if ((stype & PATCH_SEC_TYPE_MASK) != PATCH_SEC_TYPE_INFO) goto out;
            if ((size_t)offs + slen > patch_sz) goto out;
            uint32_t mode = connac2_patch_mode(sinfo);
            if (rom_init_dl(d, addr, slen, mode) != A9000_OK) goto out;
            if (rom_scatter(d, patch + offs, slen) != A9000_OK) goto out;
        }
        uint8_t fin[4] = {0};
        if (mcu_send_rom_cmd(d, MCU_CMD_PATCH_FINISH_REQ, fin, 4, rsp, sizeof(rsp), &rlen) != A9000_OK)
            goto out;
        sem_pl[0] = 0;
        mcu_send_rom_cmd(d, MCU_CMD_PATCH_SEM_CONTROL, sem_pl, 4, rsp, sizeof(rsp), &rlen);
    } else if (sem_st != 1u) {
        goto out;
    }

    /* 2. RAM code download */
    if (ram_sz < 36u) goto out;
    const uint8_t *trl = ram + ram_sz - 36u;
    uint8_t n_reg = trl[2];
    if (ram_sz < 36u + (size_t)n_reg * 40u) goto out;
    size_t data_off = 0;
    uint32_t override_addr = 0;
    for (uint8_t i = 0; i < n_reg; ++i) {
        const uint8_t *reg = trl - (size_t)(n_reg - i) * 40u;
        uint32_t addr = get_le32(reg + 16);
        uint32_t rsz  = get_le32(reg + 20);
        uint8_t feat  = reg[24];
        if (feat & FW_FEATURE_NON_DL) {
            data_off += rsz;
            continue;
        }
        if (data_off + rsz > ram_sz) goto out;
        if (feat & FW_FEATURE_OVERRIDE_ADDR) override_addr = addr;
        uint32_t mode = connac_ram_mode(feat);
        if (rom_init_dl(d, addr, rsz, mode) != A9000_OK) goto out;
        if (rom_scatter(d, ram + data_off, rsz) != A9000_OK) goto out;
        data_off += rsz;
    }

    /* 3. Start WM firmware */
    uint8_t start_pl[8];
    put_le32(start_pl + 0, override_addr ? 1u : 0u);
    put_le32(start_pl + 4, override_addr);
    if (mcu_send_rom_cmd(d, MCU_CMD_FW_START_REQ, start_pl, sizeof(start_pl), rsp, sizeof(rsp), &rlen) != A9000_OK)
        goto out;
    if (mmio_poll(d, MT_CONN_ON_MISC, MT_TOP_MISC2_FW_N9_RDY, MT_TOP_MISC2_FW_N9_RDY, 2000) != A9000_OK)
        goto out;
    a9k_mmio_rmw(d, MT_UDMA_TX_QSEL, MT_FW_DL_EN, 0);
    rc = A9000_OK;

out:
    free(patch);
    free(ram);
    return rc;
}

int a9k_mcu_send_uni(a9000_dev_t *d, uint16_t cid, uint8_t opt,
                     const void *pl, size_t len,
                     uint8_t *rsp, size_t rsp_cap, int *rsp_len) {
    uint8_t frame[2048];
    size_t body = 48u + len;
    size_t total = (((4u + body) + 3u) & ~3u) + 4u;
    if (total > sizeof(frame)) return A9000_ERR_INVALID;
    memset(frame, 0, total);

    d->seq = (uint8_t)((d->seq + 1u) & 0x0fu);
    if (d->seq == 0) d->seq = 1;

    put_le32(frame, (uint32_t)body);
    uint8_t *hdr = frame + 4;
    put_le32(hdr + 0, (uint32_t)body | (2u << 23) | (0x20u << 25));
    put_le32(hdr + 4, 1u << 14);
    put_le16(hdr + 32, (uint16_t)(body - 32u));
    put_le16(hdr + 34, cid);
    hdr[37] = 0xa0u;
    hdr[39] = d->seq;
    hdr[43] = opt;
    if (len > 0) memcpy(frame + 4 + 48, pl, len);

    int xfer = 0;
    int r = libusb_bulk_transfer(d->h, d->ep_out_cmd, frame, (int)total, &xfer, 2000);
    if (r < 0 || xfer != (int)total) return A9000_ERR_USB;
    if (!rsp || !rsp_len) return A9000_OK;

    uint64_t deadline = a9k_now_us() + 3000000ull;
    while (a9k_now_us() < deadline) {
        int actual = 0;
        r = libusb_bulk_transfer(d->h, d->ep_in_rx, rsp, (int)rsp_cap, &actual, 200);
        if (r == LIBUSB_ERROR_TIMEOUT) continue;
        if (r < 0) return A9000_ERR_USB;
        if (actual >= 4 && (get_le32(rsp) >> 27) != 7u) continue; /* skip sniffer 802.11 */
        if (actual >= 37 && rsp[36] == 0xf5u) continue; /* skip stale ICAP stream frames */
        if (actual >= 44 && rsp[37] == d->seq) {
            *rsp_len = actual;
            return A9000_OK;
        }
    }
    return A9000_ERR_TIMEOUT;
}

int a9k_mcu_reg_rr(a9000_dev_t *d, uint32_t addr, uint32_t *val) {
    uint8_t pl[16] = {0}, rsp[4096];
    int rlen = 0;
    put_le16(pl + 4, 0u);  /* UNI_CMD_ACCESS_REG_BASIC */
    put_le16(pl + 6, 12u);
    put_le32(pl + 8, addr);
    int r = a9k_mcu_send_uni(d, MCU_UNI_CMD_REG_ACCESS,
                             MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI,
                             pl, sizeof(pl), rsp, sizeof(rsp), &rlen);
    if (r != A9000_OK) return r;
    if (rlen < 60) return A9000_ERR_FIRMWARE;
    *val = get_le32(rsp + 56);
    return A9000_OK;
}

int a9k_mcu_reg_wr(a9000_dev_t *d, uint32_t addr, uint32_t val) {
    uint8_t pl[16] = {0}, rsp[4096];
    int rlen = 0;
    put_le16(pl + 4, 0u);  /* UNI_CMD_ACCESS_REG_BASIC */
    put_le16(pl + 6, 12u);
    put_le32(pl + 8, addr);
    put_le32(pl + 12, val);
    return a9k_mcu_send_uni(d, MCU_UNI_CMD_REG_ACCESS,
                            MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                            pl, sizeof(pl), rsp, sizeof(rsp), &rlen);
}

int a9k_init_radio(a9000_dev_t *d) {
    uint8_t rsp[4096];
    int rlen = 0;

    /* 1. Query NIC capability */
    uint8_t cap[8] = {0};
    put_le16(cap + 4, 0x0003u); /* UNI_CHIP_CONFIG_NIC_CAPA */
    put_le16(cap + 6, 4u);
    if (a9k_mcu_send_uni(d, MCU_UNI_CMD_CHIP_CONFIG,
                         MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                         cap, sizeof(cap), rsp, sizeof(rsp), &rlen) != A9000_OK)
        return A9000_ERR_FIRMWARE;

    /* 2. Enable eFuse buffer mode */
    uint8_t ef[12] = {0};
    put_le16(ef + 4, 0x0002u); /* UNI_EFUSE_BUFFER_MODE */
    put_le16(ef + 6, 8u);
    ef[8] = 0u; /* EE_MODE_EFUSE */
    ef[9] = 1u; /* EE_FORMAT_WHOLE */
    if (a9k_mcu_send_uni(d, MCU_UNI_CMD_EFUSE_CTRL,
                         MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                         ef, sizeof(ef), rsp, sizeof(rsp), &rlen) != A9000_OK)
        return A9000_ERR_FIRMWARE;

    /* 3. Enable Band 0 radio */
    uint8_t band[12] = {0};
    put_le16(band + 4, 0x0000u); /* UNI_BAND_CONFIG_RADIO_ENABLE */
    put_le16(band + 6, 8u);
    band[8] = 1u;
    if (a9k_mcu_send_uni(d, MCU_UNI_CMD_BAND_CONFIG,
                         MCU_CMD_OPT_ACK | MCU_CMD_OPT_UNI | MCU_CMD_OPT_SET,
                         band, sizeof(band), rsp, sizeof(rsp), &rlen) != A9000_OK)
        return A9000_ERR_FIRMWARE;

    return A9000_OK;
}

static bool is_supported_usb_id(uint16_t vid, uint16_t pid) {
    return (vid == A9000_USB_VID_NETGEAR  && (pid == A9000_USB_PID_A9000  || pid == A9000_USB_PID_A8500)) ||
           (vid == A9000_USB_VID_MEDIATEK && (pid == A9000_USB_PID_MT7925 || pid == A9000_USB_PID_MT6639));
}

int a9000_device_count(void) {
    libusb_context *ctx = NULL;
    if (libusb_init(&ctx) != 0) return A9000_ERR_USB;
    libusb_device **list = NULL;
    ssize_t n = libusb_get_device_list(ctx, &list);
    int count = 0;
    for (ssize_t i = 0; i < n; ++i) {
        struct libusb_device_descriptor desc;
        if (libusb_get_device_descriptor(list[i], &desc) == 0 &&
            is_supported_usb_id(desc.idVendor, desc.idProduct)) {
            count++;
        }
    }
    if (list) libusb_free_device_list(list, 1);
    libusb_exit(ctx);
    return count;
}

int a9000_open(a9000_dev_t **dev_out, int device_index,
               const char *fw_dir, bool force_reload) {
    if (!dev_out || device_index < 0) return A9000_ERR_INVALID;
    *dev_out = NULL;

    a9000_dev_t *d = calloc(1, sizeof(*d));
    if (!d) return A9000_ERR_NOMEM;
    d->ep_in_rx   = 0x84u;
    d->ep_out_cmd = 0x08u;
    d->ep_out_dl  = 0x04u;
    d->sample_rate_hz = 80000000u;

    if (libusb_init(&d->ctx) != 0) { free(d); return A9000_ERR_USB; }

    libusb_device **list = NULL;
    ssize_t n = libusb_get_device_list(d->ctx, &list);
    int found = 0;
    for (ssize_t i = 0; i < n; ++i) {
        struct libusb_device_descriptor desc;
        if (libusb_get_device_descriptor(list[i], &desc) == 0 &&
            is_supported_usb_id(desc.idVendor, desc.idProduct)) {
            if (found == device_index) {
                if (libusb_open(list[i], &d->h) != 0) d->h = NULL;
                break;
            }
            found++;
        }
    }
    if (list) libusb_free_device_list(list, 1);
    if (!d->h) { libusb_exit(d->ctx); free(d); return A9000_ERR_NO_DEVICE; }

    if (libusb_kernel_driver_active(d->h, 0) == 1)
        libusb_detach_kernel_driver(d->h, 0);
    if (libusb_claim_interface(d->h, 0) != 0) {
        libusb_close(d->h); libusb_exit(d->ctx); free(d);
        return A9000_ERR_USB;
    }

    uint32_t misc = 0;
    bool was_ready = (a9k_mmio_rr(d, MT_CONN_ON_MISC, &misc) == A9000_OK &&
                      (misc & MT_TOP_MISC2_FW_N9_RDY) == MT_TOP_MISC2_FW_N9_RDY);

    int rc = a9k_load_stock_fw(d, fw_dir, force_reload);
    if (rc != A9000_OK) { a9000_close(d); return rc; }

    if (!was_ready || force_reload) {
        rc = a9k_init_radio(d);
        if (rc != A9000_OK) { a9000_close(d); return rc; }
    }

    /* Default tune: 5 GHz Ch 36 (5210 MHz, 80 MHz BW) @ 80 MSps */
    rc = a9000_set_frequency(d, 5210000000ull, 80000000u, NULL);
    if (rc != A9000_OK) { a9000_close(d); return rc; }

    a9k_gain_snapshot_baseline(d);
    rc = a9000_set_sample_rate(d, 80000000u);
    if (rc != A9000_OK) { a9000_close(d); return rc; }

    *dev_out = d;
    return A9000_OK;
}

void a9000_close(a9000_dev_t *d) {
    if (!d) return;
    if (d->h) {
        if (d->gain_manual[0] || d->gain_manual[1]) a9k_gain_restore_baseline(d);
        if (d->rx_mode == A9000_RX_MIMO_2X2) {
            d->rx_mode = A9000_RX_SISO_CH0;
            a9k_icap_arm(d, d->sample_rate_hz ? d->sample_rate_hz : 80000000u);
        }
        if (d->hook_loaded && d->orig_8a_fn)
            a9k_mmio_wr(d, A9K_UNI_8A_SLOT_ADDR, d->orig_8a_fn);
        libusb_release_interface(d->h, 0);
        libusb_close(d->h);
    }
    if (d->ctx) libusb_exit(d->ctx);
    free(d);
}
