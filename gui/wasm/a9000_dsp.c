/* SPDX-License-Identifier: BSD-3-Clause
 * Copyright (c) 2026 John Stockdale and Kitchen Sink Labs
 *
 * WebAssembly SIMD128 DSP kernel for a9000-sdr WebGL2 GUI:
 *   - Radix-4 / Radix-2 DIF SIMD128 windowed FFT + power/peak accumulator
 *     (adapted from whitehatrf's survey_kernel.c).
 *   - SIMD128 CS16 / CS8 -> normalized c32 float unpacking.
 *   - 2x2 MIMO mean-removed RMS & complex cross-correlation across lags [-L..+L].
 *
 * Built with:
 *   clang --target=wasm32 -O3 -msimd128 -ffast-math -fno-builtin -nostdlib \
 *     -Wl,--no-entry -Wl,--import-memory -Wl,--export=__heap_base -Wl,--strip-all \
 *     -Wl,-z,stack-size=4096 -o a9000_dsp.wasm a9000_dsp.c
 */
#include <stdint.h>
#include <wasm_simd128.h>

#define EXPORT(name) __attribute__((export_name(name)))

static void pass4(float *re, float *im, const float *tw, int n, int B) {
  const int q = B >> 2;
  const float *w1r = tw, *w1i = tw + q, *w2r = tw + 2 * q, *w2i = tw + 3 * q;
  for (int i = 0; i < n; i += B) {
    float *r0 = re + i, *r1 = r0 + q, *r2 = r1 + q, *r3 = r2 + q;
    float *i0 = im + i, *i1 = i0 + q, *i2 = i1 + q, *i3 = i2 + q;
    for (int j = 0; j < q; j += 4) {
      const v128_t ar = wasm_v128_load(r0 + j), ai = wasm_v128_load(i0 + j);
      const v128_t br = wasm_v128_load(r1 + j), bi = wasm_v128_load(i1 + j);
      const v128_t cr = wasm_v128_load(r2 + j), ci = wasm_v128_load(i2 + j);
      const v128_t dr = wasm_v128_load(r3 + j), di = wasm_v128_load(i3 + j);
      const v128_t ur = wasm_v128_load(w1r + j), ui = wasm_v128_load(w1i + j);
      const v128_t vr = wasm_v128_load(w2r + j), vi = wasm_v128_load(w2i + j);
      const v128_t sr = wasm_f32x4_add(ar, cr), si = wasm_f32x4_add(ai, ci);
      const v128_t tr = wasm_f32x4_add(br, dr), ti = wasm_f32x4_add(bi, di);
      const v128_t xr = wasm_f32x4_sub(ar, cr), xi = wasm_f32x4_sub(ai, ci);
      const v128_t yr = wasm_f32x4_sub(br, dr), yi = wasm_f32x4_sub(bi, di);
      const v128_t pr = wasm_f32x4_sub(wasm_f32x4_mul(xr, ur), wasm_f32x4_mul(xi, ui));
      const v128_t pi = wasm_f32x4_add(wasm_f32x4_mul(xr, ui), wasm_f32x4_mul(xi, ur));
      const v128_t gr = wasm_f32x4_sub(wasm_f32x4_mul(yr, ur), wasm_f32x4_mul(yi, ui));
      const v128_t gi = wasm_f32x4_add(wasm_f32x4_mul(yr, ui), wasm_f32x4_mul(yi, ur));
      wasm_v128_store(r0 + j, wasm_f32x4_add(sr, tr));
      wasm_v128_store(i0 + j, wasm_f32x4_add(si, ti));
      const v128_t er = wasm_f32x4_sub(sr, tr), ei = wasm_f32x4_sub(si, ti);
      wasm_v128_store(r1 + j, wasm_f32x4_sub(wasm_f32x4_mul(er, vr), wasm_f32x4_mul(ei, vi)));
      wasm_v128_store(i1 + j, wasm_f32x4_add(wasm_f32x4_mul(er, vi), wasm_f32x4_mul(ei, vr)));
      wasm_v128_store(r2 + j, wasm_f32x4_add(pr, gi));
      wasm_v128_store(i2 + j, wasm_f32x4_sub(pi, gr));
      const v128_t fr = wasm_f32x4_sub(pr, gi), fi = wasm_f32x4_add(pi, gr);
      wasm_v128_store(r3 + j, wasm_f32x4_sub(wasm_f32x4_mul(fr, vr), wasm_f32x4_mul(fi, vi)));
      wasm_v128_store(i3 + j, wasm_f32x4_add(wasm_f32x4_mul(fr, vi), wasm_f32x4_mul(fi, vr)));
    }
  }
}

static void pass2(float *re, float *im, const float *tw, int n, int h) {
  const float *twr = tw, *twi = tw + h;
  for (int i = 0; i < n; i += 2 * h) {
    float *ar = re + i, *ai = im + i, *br = re + i + h, *bi = im + i + h;
    for (int j = 0; j < h; j += 4) {
      const v128_t xr = wasm_v128_load(ar + j), xi = wasm_v128_load(ai + j);
      const v128_t yr = wasm_v128_load(br + j), yi = wasm_v128_load(bi + j);
      const v128_t wr = wasm_v128_load(twr + j), wi = wasm_v128_load(twi + j);
      const v128_t dr = wasm_f32x4_sub(xr, yr), di = wasm_f32x4_sub(xi, yi);
      wasm_v128_store(ar + j, wasm_f32x4_add(xr, yr));
      wasm_v128_store(ai + j, wasm_f32x4_add(xi, yi));
      wasm_v128_store(br + j, wasm_f32x4_sub(wasm_f32x4_mul(dr, wr), wasm_f32x4_mul(di, wi)));
      wasm_v128_store(bi + j, wasm_f32x4_add(wasm_f32x4_mul(dr, wi), wasm_f32x4_mul(di, wr)));
    }
  }
}

static void transform_core(float *re, float *im, const float *tw, int n) {
  int B = n;
  if ((__builtin_ctz(n) & 1) != 0) {
    pass2(re, im, tw, n, n >> 1);
    tw += n;
    B = n >> 1;
  }
  for (; B >= 16; B >>= 2) {
    pass4(re, im, tw, n, B);
    tw += B;
  }
  const v128_t sign_hi   = wasm_f32x4_make(1.0f, 1.0f, -1.0f, -1.0f);
  const v128_t sign_alt  = wasm_f32x4_make(1.0f, -1.0f, 1.0f, -1.0f);
  const v128_t sign_last = wasm_f32x4_make(1.0f, 1.0f, 1.0f, -1.0f);
  for (int i = 0; i < n; i += 4) {
    const v128_t r = wasm_v128_load(re + i), m = wasm_v128_load(im + i);
    const v128_t tr = wasm_f32x4_add(wasm_i32x4_shuffle(r, r, 0, 1, 0, 1),
                                     wasm_f32x4_mul(wasm_i32x4_shuffle(r, r, 2, 3, 2, 3), sign_hi));
    const v128_t ti = wasm_f32x4_add(wasm_i32x4_shuffle(m, m, 0, 1, 0, 1),
                                     wasm_f32x4_mul(wasm_i32x4_shuffle(m, m, 2, 3, 2, 3), sign_hi));
    const v128_t yr = wasm_i32x4_shuffle(tr, ti, 0, 1, 2, 7);
    const v128_t yi = wasm_f32x4_mul(wasm_i32x4_shuffle(ti, tr, 0, 1, 2, 7), sign_last);
    const v128_t zr = wasm_f32x4_add(wasm_i32x4_shuffle(yr, yr, 0, 0, 2, 2),
                                     wasm_f32x4_mul(wasm_i32x4_shuffle(yr, yr, 1, 1, 3, 3), sign_alt));
    const v128_t zi = wasm_f32x4_add(wasm_i32x4_shuffle(yi, yi, 0, 0, 2, 2),
                                     wasm_f32x4_mul(wasm_i32x4_shuffle(yi, yi, 1, 1, 3, 3), sign_alt));
    wasm_v128_store(re + i, zr);
    wasm_v128_store(im + i, zi);
  }
}

static void transform_accumulate(float *re, float *im, const float *tw, int n, float *sum, float *peak) {
  transform_core(re, im, tw, n);
  for (int i = 0; i < n; i += 4) {
    const v128_t zr = wasm_v128_load(re + i);
    const v128_t zi = wasm_v128_load(im + i);
    const v128_t p = wasm_f32x4_add(wasm_f32x4_mul(zr, zr), wasm_f32x4_mul(zi, zi));
    wasm_v128_store(sum + i, wasm_f32x4_add(wasm_v128_load(sum + i), p));
    wasm_v128_store(peak + i, wasm_f32x4_pmax(wasm_v128_load(peak + i), p));
  }
}

#define LOAD_WINDOWED(GET)                                                              \
  for (int i = 0; i < n; i += 4) {                                                      \
    v128_t a, b;                                                                        \
    GET(in + 2 * i, a, b)                                                               \
    const v128_t w = wasm_v128_load(win + i);                                           \
    wasm_v128_store(re + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a, b, 0, 2, 4, 6), w));  \
    wasm_v128_store(im + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a, b, 1, 3, 5, 7), w));  \
  }

#define GET_F32(p, a, b) a = wasm_v128_load(p); b = wasm_v128_load((p) + 4);
#define GET_I16(p, a, b) {                                                \
  const v128_t raw = wasm_v128_load(p);                                   \
  a = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(raw));         \
  b = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(raw));        \
}
#define GET_I8(p, a, b) {                                                 \
  const v128_t raw = wasm_i16x8_load8x8(p);                               \
  a = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(raw));         \
  b = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(raw));        \
}

EXPORT("psd_f32")
void psd_f32(const float *in, const float *win, float *re, float *im, const float *tw,
             int n, float *sum, float *peak) {
  LOAD_WINDOWED(GET_F32)
  transform_accumulate(re, im, tw, n, sum, peak);
}

EXPORT("psd_i16")
void psd_i16(const int16_t *in, const float *win, float *re, float *im, const float *tw,
             int n, float *sum, float *peak) {
  LOAD_WINDOWED(GET_I16)
  transform_accumulate(re, im, tw, n, sum, peak);
}

EXPORT("psd_i8")
void psd_i8(const int8_t *in, const float *win, float *re, float *im, const float *tw,
            int n, float *sum, float *peak) {
  LOAD_WINDOWED(GET_I8)
  transform_accumulate(re, im, tw, n, sum, peak);
}

/* SIMD128 interleaved int16 (CS16) -> normalized c32 float [-1, +1). */
EXPORT("unpack_i16_c32")
void unpack_i16_c32(const int16_t *in, float *out, int n) {
  const v128_t sc = wasm_f32x4_splat(1.0f / 32768.0f);
  int i = 0;
  for (; i + 4 <= n; i += 4) {
    const v128_t raw = wasm_v128_load(in + 2 * i);
    const v128_t lo  = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(raw)), sc);
    const v128_t hi  = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(raw)), sc);
    wasm_v128_store(out + 2 * i, lo);
    wasm_v128_store(out + 2 * i + 4, hi);
  }
  for (; i < n; ++i) {
    out[2 * i]     = (float)in[2 * i] * (1.0f / 32768.0f);
    out[2 * i + 1] = (float)in[2 * i + 1] * (1.0f / 32768.0f);
  }
}

/* SIMD128 interleaved int8 (CS8) -> normalized c32 float [-1, +1). */
EXPORT("unpack_i8_c32")
void unpack_i8_c32(const int8_t *in, float *out, int n) {
  const v128_t sc = wasm_f32x4_splat(1.0f / 128.0f);
  int i = 0;
  for (; i + 4 <= n; i += 4) {
    const v128_t raw = wasm_i16x8_load8x8(in + 2 * i);
    const v128_t lo  = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(raw)), sc);
    const v128_t hi  = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(raw)), sc);
    wasm_v128_store(out + 2 * i, lo);
    wasm_v128_store(out + 2 * i + 4, hi);
  }
  for (; i < n; ++i) {
    out[2 * i]     = (float)in[2 * i] * (1.0f / 128.0f);
    out[2 * i + 1] = (float)in[2 * i + 1] * (1.0f / 128.0f);
  }
}

/* 2x2 MIMO mean-removed RMS & complex cross-correlation across lags [-max_lag .. +max_lag].
 * ch0, ch1: n interleaved c32 floats each (length 2*n).
 * out_re, out_im: (2*max_lag + 1) normalized cross-correlation real/imag parts.
 * out_meta[4]: [rms0, rms1, dc0_mag, dc1_mag].
 */
EXPORT("mimo_xcorr_lags")
void mimo_xcorr_lags(const float *ch0, const float *ch1, int n, int max_lag,
                     float *out_re, float *out_im, float *out_meta) {
  if (n <= 0) return;
  float s0i = 0.0f, s0q = 0.0f, s1i = 0.0f, s1q = 0.0f;
  for (int k = 0; k < n; ++k) {
    s0i += ch0[2 * k];     s0q += ch0[2 * k + 1];
    s1i += ch1[2 * k];     s1q += ch1[2 * k + 1];
  }
  const float inv_n = 1.0f / (float)n;
  const float m0i = s0i * inv_n, m0q = s0q * inv_n;
  const float m1i = s1i * inv_n, m1q = s1q * inv_n;

  float p0 = 0.0f, p1 = 0.0f;
  for (int k = 0; k < n; ++k) {
    const float a0 = ch0[2 * k] - m0i, b0 = ch0[2 * k + 1] - m0q;
    const float a1 = ch1[2 * k] - m1i, b1 = ch1[2 * k + 1] - m1q;
    p0 += a0 * a0 + b0 * b0;
    p1 += a1 * a1 + b1 * b1;
  }
  const float rms0 = __builtin_sqrtf(p0 * inv_n);
  const float rms1 = __builtin_sqrtf(p1 * inv_n);
  out_meta[0] = rms0;
  out_meta[1] = rms1;
  out_meta[2] = __builtin_sqrtf(m0i * m0i + m0q * m0q);
  out_meta[3] = __builtin_sqrtf(m1i * m1i + m1q * m1q);

  const float denom = __builtin_sqrtf(p0 * p1) + 1e-12f;
  const float inv_denom = 1.0f / denom;

  for (int lag = -max_lag; lag <= max_lag; ++lag) {
    const int k0 = (lag >= 0) ? lag : 0;
    const int k1 = (lag >= 0) ? n : (n + lag);
    float cr = 0.0f, ci = 0.0f;
    for (int k = k0; k < k1; ++k) {
      const int j = k - lag;
      const float a0 = ch0[2 * k]     - m0i;
      const float b0 = ch0[2 * k + 1] - m0q;
      const float a1 = ch1[2 * j]     - m1i;
      const float b1 = ch1[2 * j + 1] - m1q;
      /* z0[k] * conj(z1[k - lag]) */
      cr += a0 * a1 + b0 * b1;
      ci += b0 * a1 - a0 * b1;
    }
    const int idx = lag + max_lag;
    out_re[idx] = cr * inv_denom;
    out_im[idx] = ci * inv_denom;
  }
}

/* Remove DC mean in-place on interleaved c32 I/Q samples (length 2*n). */
EXPORT("remove_dc_c32")
void remove_dc_c32(float *iq, int n) {
  if (n <= 0) return;
  float si = 0.0f, sq = 0.0f;
  for (int k = 0; k < n; ++k) {
    si += iq[2 * k];
    sq += iq[2 * k + 1];
  }
  const float inv_n = 1.0f / (float)n;
  const float mi = si * inv_n, mq = sq * inv_n;
  const v128_t vmean = wasm_f32x4_make(mi, mq, mi, mq);
  int k = 0;
  for (; k + 2 <= n; k += 2) {
    wasm_v128_store(iq + 2 * k, wasm_f32x4_sub(wasm_v128_load(iq + 2 * k), vmean));
  }
  for (; k < n; ++k) {
    iq[2 * k]     -= mi;
    iq[2 * k + 1] -= mq;
  }
}

/* 2x2 MIMO SIMD128 complex beamformer / null steerer:
 *   out[k] = norm * (ch0[k] + (w_re + j*w_im) * ch1[k])
 * Works on interleaved c32 arrays (length 2*n). */
EXPORT("mimo_beamform_c32")
void mimo_beamform_c32(const float *ch0, const float *ch1, float *out, int n,
                       float w_re, float w_im, float norm) {
  const v128_t vwre  = wasm_f32x4_splat(w_re);
  const v128_t vwim  = wasm_f32x4_make(-w_im, w_im, -w_im, w_im);
  const v128_t vnorm = wasm_f32x4_splat(norm);
  int k = 0;
  for (; k + 2 <= n; k += 2) {
    const v128_t x0 = wasm_v128_load(ch0 + 2 * k);           /* [r0, i0, r1, i1] */
    const v128_t x1 = wasm_v128_load(ch1 + 2 * k);           /* [a0, b0, a1, b1] */
    const v128_t x1_sw = wasm_i32x4_shuffle(x1, x1, 1, 0, 3, 2); /* [b0, a0, b1, a1] */
    const v128_t wx = wasm_f32x4_add(wasm_f32x4_mul(x1, vwre), wasm_f32x4_mul(x1_sw, vwim));
    wasm_v128_store(out + 2 * k, wasm_f32x4_mul(wasm_f32x4_add(x0, wx), vnorm));
  }
  for (; k < n; ++k) {
    const float a = ch1[2 * k], b = ch1[2 * k + 1];
    out[2 * k]     = (ch0[2 * k]     + a * w_re - b * w_im) * norm;
    out[2 * k + 1] = (ch0[2 * k + 1] + a * w_im + b * w_re) * norm;
  }
}

/* 2x2 MIMO per-bin cross-spectrum accumulator (Hann-windowed DIF FFT on ch0 & ch1):
 *   p0_acc[k]  += |X0[k]|^2
 *   p1_acc[k]  += |X1[k]|^2
 *   xre_acc[k] += Re(X0[k] * conj(X1[k]))
 *   xim_acc[k] += Im(X0[k] * conj(X1[k]))
 * Output bins are in bit-reversed order (unscrambled via JS shift-bitrev perm). */
EXPORT("mimo_xspec_accum")
void mimo_xspec_accum(const float *ch0, const float *ch1, const float *win,
                      float *re0, float *im0, float *re1, float *im1,
                      const float *tw, int n,
                      float *p0_acc, float *p1_acc, float *xre_acc, float *xim_acc) {
  for (int i = 0; i < n; i += 4) {
    const v128_t w = wasm_v128_load(win + i);
    const v128_t a0 = wasm_v128_load(ch0 + 2 * i), b0 = wasm_v128_load(ch0 + 2 * i + 4);
    const v128_t a1 = wasm_v128_load(ch1 + 2 * i), b1 = wasm_v128_load(ch1 + 2 * i + 4);
    wasm_v128_store(re0 + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a0, b0, 0, 2, 4, 6), w));
    wasm_v128_store(im0 + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a0, b0, 1, 3, 5, 7), w));
    wasm_v128_store(re1 + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a1, b1, 0, 2, 4, 6), w));
    wasm_v128_store(im1 + i, wasm_f32x4_mul(wasm_i32x4_shuffle(a1, b1, 1, 3, 5, 7), w));
  }
  transform_core(re0, im0, tw, n);
  transform_core(re1, im1, tw, n);
  for (int i = 0; i < n; i += 4) {
    const v128_t r0 = wasm_v128_load(re0 + i), i0 = wasm_v128_load(im0 + i);
    const v128_t r1 = wasm_v128_load(re1 + i), i1 = wasm_v128_load(im1 + i);
    const v128_t p0 = wasm_f32x4_add(wasm_f32x4_mul(r0, r0), wasm_f32x4_mul(i0, i0));
    const v128_t p1 = wasm_f32x4_add(wasm_f32x4_mul(r1, r1), wasm_f32x4_mul(i1, i1));
    const v128_t xr = wasm_f32x4_add(wasm_f32x4_mul(r0, r1), wasm_f32x4_mul(i0, i1));
    const v128_t xi = wasm_f32x4_sub(wasm_f32x4_mul(i0, r1), wasm_f32x4_mul(r0, i1));
    wasm_v128_store(p0_acc + i,  wasm_f32x4_add(wasm_v128_load(p0_acc + i),  p0));
    wasm_v128_store(p1_acc + i,  wasm_f32x4_add(wasm_v128_load(p1_acc + i),  p1));
    wasm_v128_store(xre_acc + i, wasm_f32x4_add(wasm_v128_load(xre_acc + i), xr));
    wasm_v128_store(xim_acc + i, wasm_f32x4_add(wasm_v128_load(xim_acc + i), xi));
  }
}
