/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * liba9000sdr — Open-source wideband tri-band SDR driver for the Netgear
 * Nighthawk A9000 (MediaTek MT7925U Connac 3 Wi-Fi 7 USB 3.0 adapter).
 *
 * Verified hardware capabilities:
 *   - Bands:       2.4 GHz (2412–2484 MHz), 5 GHz (5180–5885 MHz), 6 GHz (5955–7115 MHz)
 *   - RF Filters:  20 / 40 / 80 MHz (2.4 GHz) · 20 / 40 / 80 / 160 MHz (5 / 6 GHz)
 *   - Sample Rate: 40 / 80 / 160 / 320 MSps complex 14-bit ADC/DFE capture
 *   - Formats:     CS16 (14-bit signed scaled to int16_t), CF32 (float I/Q), CS8 (packed 8-bit)
 *   - Manual Gain: Independent LNA (0..5), LPF (0..8), Digital (0..12) (~30 dB range) + Auto AGC
 *   - Safety:      100% volatile RAM/register execution (zero flash or eFuse writes)
 */
#ifndef A9000SDR_H
#define A9000SDR_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define A9000_USB_VID_NETGEAR   0x0846u
#define A9000_USB_PID_A9000     0x9072u
#define A9000_USB_PID_A8500     0x9050u
#define A9000_USB_VID_MEDIATEK  0x0e8du
#define A9000_USB_PID_MT7925    0x7925u
#define A9000_USB_PID_MT6639    0x6639u

#define A9000_BURST_SAMPLES      4096u  /* SISO Mode-1 ICAP ring = 4096 complex samples */
#define A9000_MIMO_BURST_SAMPLES 2048u  /* 2x2 MIMO Mode-1 ring  = 2048 complex samples/channel */
#define A9000_MAX_CHANNELS       2u

typedef enum {
    A9000_RX_SISO_CH0 = 0, /* Single-chain WF0 (4096 samples/burst) */
    A9000_RX_MIMO_2X2 = 1, /* Phase-coherent dual-chain WF0 + WF1 (2048 samples/ch/burst, planar) */
} a9000_rx_mode_t;

typedef struct a9000_dev a9000_dev_t;

typedef enum {
    A9000_OK              =  0,
    A9000_ERR_NO_DEVICE   = -1,
    A9000_ERR_USB         = -2,
    A9000_ERR_FIRMWARE    = -3,
    A9000_ERR_INVALID     = -4,
    A9000_ERR_TIMEOUT     = -5,
    A9000_ERR_STATE       = -6,
    A9000_ERR_NOMEM       = -7,
} a9000_status_t;

typedef enum {
    A9000_FMT_CS16 = 0,   /* interleaved int16_t I, Q (14-bit raw shifted << 2 to full scale) */
    A9000_FMT_CF32 = 1,   /* interleaved float   I, Q (normalized to [-1.0, +1.0)) */
    A9000_FMT_CS8  = 2,   /* interleaved int8_t  I, Q (on-chip packed 8-bit, ~2x higher burst rate) */
    A9000_FMT_RAW14 = 3,  /* interleaved int16_t I, Q (unshifted 14-bit signed [-8192, +8191]) */
} a9000_format_t;

typedef struct {
    uint8_t lna;          /* 0..5  (PHY/analog LNA index) */
    uint8_t lpf;          /* 0..8  (analog LPF gain index) */
    uint8_t digital;      /* 0..12 (digital stage gain index) */
} a9000_gain_t;

typedef struct {
    uint64_t bursts_rx;
    uint64_t samples_rx;
    uint64_t seq_ok;
    uint64_t seq_dropped;
    uint64_t usb_bytes;
    uint32_t mcu_sent;
    uint32_t mcu_alloc_spins;
    uint32_t mcu_elapsed_us;
} a9000_stats_t;

typedef struct {
    uint32_t burst_seq;
    uint16_t wr_ptr;
    uint8_t  is_cs8;
    uint8_t  num_channels; /* 1 = SISO (4096 samples), 2 = 2x2 MIMO planar [ch0][ch1] (2048/ch) */
} a9000_burst_meta_t;

/* Callback invoked for each de-interleaved, ring-rotated burst.
 * In SISO mode: num_samples == 4096, samples points to 4096 complex samples (WF0).
 * In 2x2 MIMO mode: num_samples == 2048 (per channel), samples holds two contiguous
 * planar channel buffers: [ch0: 2048 samples][ch1: 2048 samples].
 * Return 0 to continue streaming, non-zero to request clean stop. */
typedef int (*a9000_rx_cb_t)(const void *samples, size_t num_samples,
                             const a9000_burst_meta_t *meta, void *user_data);

/* ---- Device lifecycle ---- */

/* Enumerate attached Netgear A9000 devices; returns count (>= 0) or error. */
int a9000_device_count(void);

/* Open device at index (0 = first found).
 * If fw_dir is NULL, searches $A9000_FW_DIR and /lib/firmware/mediatek/mt7925.
 * If force_reload is false and Stock FW is already ready, attaches immediately. */
int a9000_open(a9000_dev_t **dev_out, int device_index,
               const char *fw_dir, bool force_reload);

/* Restore automatic gain baseline, stop any active stream, and close USB handle. */
void a9000_close(a9000_dev_t *dev);

/* ---- Frequency, bandwidth, sample rate, and gain ---- */

/* Tune center frequency in Hz with 1 Hz continuous resolution across:
 *   - 2.4 GHz: 2380..2516 MHz (hardware LO 2412..2484 MHz + phase-coherent digital NCO)
 *   - 5 / 6 GHz: 5120..7175 MHz (hardware LO 5180..5885 / 5955..7115 MHz + digital NCO)
 * and RF channel bandwidth in Hz (20/40/80 MHz on 2.4 GHz; 20/40/80/160 MHz on 5/6 GHz).
 * Returns actual center frequency via actual_freq_hz (optional). */
int a9000_set_frequency(a9000_dev_t *dev, uint64_t freq_hz, uint32_t bw_hz,
                        uint64_t *actual_freq_hz);

uint64_t a9000_get_frequency(const a9000_dev_t *dev);
uint64_t a9000_get_hw_frequency(const a9000_dev_t *dev);
int64_t  a9000_get_nco_offset(const a9000_dev_t *dev);
uint32_t a9000_get_bandwidth(const a9000_dev_t *dev);

/* Select per-chain ADC/DFE ICAP sample rate:
 * SISO: 40e6, 80e6, 160e6, or 320e6 Hz; 2x2 MIMO: 20e6, 40e6, 80e6, or 160e6 Hz/ch. */
int a9000_set_sample_rate(a9000_dev_t *dev, uint32_t rate_hz);
uint32_t a9000_get_sample_rate(const a9000_dev_t *dev);

/* Select SISO (WF0) or phase-coherent 2x2 MIMO (WF0 + WF1) capture mode. */
int a9000_set_rx_mode(a9000_dev_t *dev, a9000_rx_mode_t mode);
a9000_rx_mode_t a9000_get_rx_mode(const a9000_dev_t *dev);

/* Enable or disable manual RX gain override (false restores unforced AGC baseline).
 * Unsuffixed functions control Channel 0 (and in SISO mode, the active chain).
 * *_ch variants independently control Channel 0 (WF0) or Channel 1 (WF1). */
int a9000_set_gain_manual(a9000_dev_t *dev, bool manual);
int a9000_set_gain(a9000_dev_t *dev, const a9000_gain_t *gain);
int a9000_get_gain(const a9000_dev_t *dev, bool *manual_out, a9000_gain_t *gain_out);

int a9000_set_gain_manual_ch(a9000_dev_t *dev, uint8_t ch, bool manual);
int a9000_set_gain_ch(a9000_dev_t *dev, uint8_t ch, const a9000_gain_t *gain);
int a9000_get_gain_ch(const a9000_dev_t *dev, uint8_t ch,
                      bool *manual_out, a9000_gain_t *gain_out);

/* ---- Streaming ---- */

/* Stream num_bursts (0 = continuous until a9000_stop_rx() or callback returns non-zero)
 * in the requested sample format. Synchronous until stream completes or stops. */
int a9000_stream_rx(a9000_dev_t *dev, a9000_format_t fmt, uint32_t num_bursts,
                    a9000_rx_cb_t cb, void *user_data, a9000_stats_t *stats_out);

/* Thread-safe / signal-safe stop trigger for an active a9000_stream_rx(). */
void a9000_stop_rx(a9000_dev_t *dev);

/* ---- Offline decoding utilities (unit-testable) ---- */

/* Map requested (freq_hz, bw_hz) to MT7925 UNI_SNIFFER_CONFIG parameters. */
int a9000_freq_to_chan(uint64_t freq_hz, uint32_t bw_hz,
                       uint8_t *ch_band_out, uint8_t *control_ch_out,
                       uint8_t *center_ch_out, uint8_t *bw_code_out,
                       uint8_t *sco_out, uint64_t *actual_freq_hz_out);

/* De-interleave and rotate one 16 KiB raw Mode-1 SYSRAM burst into 4096 samples.
 * Returns number of samples with non-zero top-2 bits (0 = clean 14-bit data). */
uint32_t a9000_decode_burst_raw14(const uint8_t raw16k[16384], uint16_t wr_ptr,
                                  a9000_format_t out_fmt, void *out_buf);

/* De-interleave and rotate one 8 KiB on-chip cs8 burst into 4096 samples. */
void a9000_decode_burst_cs8(const uint8_t raw8k[8192], uint16_t wr_ptr,
                            a9000_format_t out_fmt, void *out_buf);

/* De-interleave one 16 KiB raw Mode-1 2x2 MIMO burst into planar ch0 (WF0, 2048 samples)
 * and ch1 (WF1, 2048 samples). Returns count of words with non-zero top-2 bits. */
uint32_t a9000_decode_burst_raw14_mimo(const uint8_t raw16k[16384], uint16_t wr_ptr,
                                       a9000_format_t out_fmt,
                                       void *out_ch0, void *out_ch1);

/* De-interleave one 8 KiB on-chip cs8 2x2 MIMO burst into planar ch0 & ch1 (2048 each). */
void a9000_decode_burst_cs8_mimo(const uint8_t raw8k[8192], uint16_t wr_ptr,
                                 a9000_format_t out_fmt,
                                 void *out_ch0, void *out_ch1);

/* In-place complex NCO frequency shift: x[n] *= exp(-j * 2*pi * offset_hz / sample_rate_hz * n).
 * Used for hybrid 1 Hz continuous tuning (offset_hz = target_freq_hz - hw_lo_hz). */
void a9000_nco_mix(void *buf, size_t num_samples, a9000_format_t fmt,
                   double offset_hz, double sample_rate_hz);

const char *a9000_strerror(int err);

#ifdef __cplusplus
}
#endif

#endif /* A9000SDR_H */
