/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Kitchen Sink Labs
 *
 * SoapySDR 0.8 device plugin for the Netgear Nighthawk A9000 (MediaTek MT7925U).
 */
#include "a9000sdr.h"

#include <SoapySDR/Device.hpp>
#include <SoapySDR/Formats.hpp>
#include <SoapySDR/Logger.hpp>
#include <SoapySDR/Registry.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr size_t kMaxQueuedBursts = 64;

struct A9000Stream {
    a9000_format_t fmt = A9000_FMT_CS16;
    size_t elem_size = 4;

    std::mutex mtx;
    std::condition_variable cv;
    std::deque<std::vector<uint8_t>> queue;
    std::vector<uint8_t> cur_burst;
    size_t cur_offset_elems = 0;
    bool overflowed = false;
    bool finished = false;
    int stream_rc = A9000_OK;

    std::atomic<bool> active{false};
    std::thread worker;
};

size_t format_elem_size(a9000_format_t fmt) {
    switch (fmt) {
    case A9000_FMT_CF32: return 8;
    case A9000_FMT_CS16: return 4;
    case A9000_FMT_CS8:  return 2;
    default:             return 4;
    }
}

class SoapyA9000SDR : public SoapySDR::Device {
public:
    explicit SoapyA9000SDR(const SoapySDR::Kwargs &args) : dev_(nullptr) {
        int index = 0;
        if (args.count("index")) {
            index = std::stoi(args.at("index"));
        }
        const char *fw_dir = nullptr;
        std::string fw_dir_str;
        if (args.count("fw_dir")) {
            fw_dir_str = args.at("fw_dir");
            fw_dir = fw_dir_str.c_str();
        }
        bool force_reload = (args.count("force_reload") && args.at("force_reload") == "1");

        int rc = a9000_open(&dev_, index, fw_dir, force_reload);
        if (rc != A9000_OK || !dev_) {
            throw std::runtime_error(std::string("a9000_open failed: ") + a9000_strerror(rc));
        }
    }

    ~SoapyA9000SDR() override {
        if (stream_) {
            deactivateStream(reinterpret_cast<SoapySDR::Stream *>(stream_), 0, 0);
            closeStream(reinterpret_cast<SoapySDR::Stream *>(stream_));
        }
        if (dev_) {
            a9000_close(dev_);
            dev_ = nullptr;
        }
    }

    /* ---- Identification ---- */

    std::string getDriverKey() const override { return "a9000"; }
    std::string getHardwareKey() const override { return "MT7925U"; }

    SoapySDR::Kwargs getHardwareInfo() const override {
        SoapySDR::Kwargs info;
        info["device"] = "Netgear Nighthawk A9000";
        info["chipset"] = "MediaTek MT7925U (Connac 3)";
        info["usb_id"] = "0846:9072";
        info["capture_mode"] = "Mode-1 ICAP 4096-sample bursts (Andes N45 PMA)";
        return info;
    }

    /* ---- Channels ---- */

    size_t getNumChannels(const int direction) const override {
        return (direction == SOAPY_SDR_RX) ? 1 : 0;
    }

    bool getFullDuplex(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return false;
    }

    /* ---- Stream API ---- */

    std::vector<std::string> getStreamFormats(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {SOAPY_SDR_CS16, SOAPY_SDR_CF32, SOAPY_SDR_CS8};
    }

    std::string getNativeStreamFormat(const int direction, const size_t channel,
                                      double &fullScale) const override {
        (void)direction; (void)channel;
        fullScale = 32768.0; /* 14-bit signed scaled << 2 to int16_t */
        return SOAPY_SDR_CS16;
    }

    SoapySDR::Stream *setupStream(const int direction, const std::string &format,
                                  const std::vector<size_t> &channels,
                                  const SoapySDR::Kwargs &args) override {
        (void)args;
        if (direction != SOAPY_SDR_RX) {
            throw std::runtime_error("SoapyA9000SDR supports RX only");
        }
        if (channels.size() > 1 || (!channels.empty() && channels[0] != 0)) {
            throw std::runtime_error("SoapyA9000SDR supports RX channel 0 only");
        }
        if (stream_) {
            throw std::runtime_error("Only one active RX stream is supported");
        }

        a9000_format_t fmt = A9000_FMT_CS16;
        if (format == SOAPY_SDR_CS16 || format.empty()) fmt = A9000_FMT_CS16;
        else if (format == SOAPY_SDR_CF32)              fmt = A9000_FMT_CF32;
        else if (format == SOAPY_SDR_CS8)               fmt = A9000_FMT_CS8;
        else throw std::runtime_error("Unsupported stream format: " + format);

        auto *st = new A9000Stream();
        st->fmt = fmt;
        st->elem_size = format_elem_size(fmt);
        stream_ = st;
        return reinterpret_cast<SoapySDR::Stream *>(st);
    }

    void closeStream(SoapySDR::Stream *stream) override {
        auto *st = reinterpret_cast<A9000Stream *>(stream);
        if (!st) return;
        deactivateStream(stream, 0, 0);
        if (stream_ == st) stream_ = nullptr;
        delete st;
    }

    size_t getStreamMTU(SoapySDR::Stream *stream) const override {
        (void)stream;
        return A9000_BURST_SAMPLES;
    }

    int activateStream(SoapySDR::Stream *stream, const int flags,
                       const long long timeNs, const size_t numElems) override {
        (void)flags; (void)timeNs;
        auto *st = reinterpret_cast<A9000Stream *>(stream);
        if (!st) return SOAPY_SDR_STREAM_ERROR;
        if (st->active.exchange(true)) return 0;

        {
            std::lock_guard<std::mutex> lk(st->mtx);
            st->queue.clear();
            st->cur_burst.clear();
            st->cur_offset_elems = 0;
            st->overflowed = false;
            st->finished = false;
            st->stream_rc = A9000_OK;
        }

        uint32_t num_bursts = 0;
        if (numElems > 0) {
            num_bursts = static_cast<uint32_t>((numElems + A9000_BURST_SAMPLES - 1) / A9000_BURST_SAMPLES);
        }

        st->worker = std::thread([this, st, num_bursts]() {
            auto cb = [](const void *samples, size_t n_samples,
                         const a9000_burst_meta_t *meta, void *ud) -> int {
                (void)meta;
                auto *s = static_cast<A9000Stream *>(ud);
                const size_t nbytes = n_samples * s->elem_size;
                std::vector<uint8_t> buf(nbytes);
                std::memcpy(buf.data(), samples, nbytes);
                {
                    std::lock_guard<std::mutex> lk(s->mtx);
                    if (s->queue.size() >= kMaxQueuedBursts) {
                        s->queue.pop_front();
                        s->overflowed = true;
                    }
                    s->queue.push_back(std::move(buf));
                }
                s->cv.notify_one();
                return s->active.load() ? 0 : 1;
            };

            a9000_stats_t stats{};
            int rc = a9000_stream_rx(dev_, st->fmt, num_bursts, cb, st, &stats);
            {
                std::lock_guard<std::mutex> lk(st->mtx);
                st->stream_rc = rc;
                st->finished = true;
            }
            st->cv.notify_all();
        });
        return 0;
    }

    int deactivateStream(SoapySDR::Stream *stream, const int flags,
                         const long long timeNs) override {
        (void)flags; (void)timeNs;
        auto *st = reinterpret_cast<A9000Stream *>(stream);
        if (!st) return SOAPY_SDR_STREAM_ERROR;
        if (st->active.exchange(false)) {
            a9000_stop_rx(dev_);
            if (st->worker.joinable()) st->worker.join();
        } else if (st->worker.joinable()) {
            st->worker.join();
        }
        return 0;
    }

    int readStream(SoapySDR::Stream *stream, void *const *buffs, const size_t numElems,
                   int &flags, long long &timeNs, const long timeoutUs) override {
        auto *st = reinterpret_cast<A9000Stream *>(stream);
        if (!st || !buffs || !buffs[0]) return SOAPY_SDR_STREAM_ERROR;
        flags = 0;
        timeNs = 0;

        std::unique_lock<std::mutex> lk(st->mtx);
        if (st->cur_offset_elems >= st->cur_burst.size() / st->elem_size) {
            if (st->queue.empty()) {
                auto wait_us = std::chrono::microseconds(std::max<long>(timeoutUs, 0));
                st->cv.wait_for(lk, wait_us, [st]() {
                    return !st->queue.empty() || st->finished || !st->active.load();
                });
            }
            if (st->queue.empty()) {
                if (st->finished) {
                    flags |= SOAPY_SDR_END_BURST;
                    return (st->stream_rc != A9000_OK) ? SOAPY_SDR_STREAM_ERROR : SOAPY_SDR_TIMEOUT;
                }
                return SOAPY_SDR_TIMEOUT;
            }
            st->cur_burst = std::move(st->queue.front());
            st->queue.pop_front();
            st->cur_offset_elems = 0;
        }

        if (st->overflowed) {
            flags |= SOAPY_SDR_OVERFLOW;
            st->overflowed = false;
        }

        const size_t avail = (st->cur_burst.size() / st->elem_size) - st->cur_offset_elems;
        const size_t take = std::min(numElems, avail);
        std::memcpy(buffs[0],
                    st->cur_burst.data() + st->cur_offset_elems * st->elem_size,
                    take * st->elem_size);
        st->cur_offset_elems += take;
        if (st->cur_offset_elems >= st->cur_burst.size() / st->elem_size) {
            flags |= SOAPY_SDR_END_BURST;
        }
        return static_cast<int>(take);
    }

    /* ---- Antennas ---- */

    std::vector<std::string> listAntennas(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {"RX"};
    }

    void setAntenna(const int direction, const size_t channel, const std::string &name) override {
        (void)direction; (void)channel; (void)name;
    }

    std::string getAntenna(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return "RX";
    }

    /* ---- Gain ---- */

    bool hasGainMode(const int direction, const size_t channel) const override {
        (void)channel;
        return direction == SOAPY_SDR_RX;
    }

    void setGainMode(const int direction, const size_t channel, const bool automatic) override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return;
        std::lock_guard<std::mutex> lk(ctrl_mtx_);
        int rc = a9000_set_gain_manual(dev_, !automatic);
        if (rc != A9000_OK) {
            throw std::runtime_error(std::string("a9000_set_gain_manual failed: ") + a9000_strerror(rc));
        }
    }

    bool getGainMode(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        bool manual = false;
        a9000_get_gain(dev_, &manual, nullptr);
        return !manual;
    }

    std::vector<std::string> listGains(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {"LNA", "LPF", "DIG"};
    }

    SoapySDR::Range getGainRange(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return SoapySDR::Range(0.0, 25.0, 1.0);
    }

    SoapySDR::Range getGainRange(const int direction, const size_t channel,
                                 const std::string &name) const override {
        (void)direction; (void)channel;
        if (name == "LNA") return SoapySDR::Range(0.0, 5.0, 1.0);
        if (name == "LPF") return SoapySDR::Range(0.0, 8.0, 1.0);
        if (name == "DIG") return SoapySDR::Range(0.0, 12.0, 1.0);
        return SoapySDR::Range(0.0, 0.0, 1.0);
    }

    void setGain(const int direction, const size_t channel,
                 const std::string &name, const double value) override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return;
        std::lock_guard<std::mutex> lk(ctrl_mtx_);
        a9000_gain_t g{};
        a9000_get_gain(dev_, nullptr, &g);
        int iv = static_cast<int>(std::llround(value));
        if (name == "LNA")      g.lna     = static_cast<uint8_t>(std::clamp(iv, 0, 5));
        else if (name == "LPF") g.lpf     = static_cast<uint8_t>(std::clamp(iv, 0, 8));
        else if (name == "DIG") g.digital = static_cast<uint8_t>(std::clamp(iv, 0, 12));
        else return;
        int rc = a9000_set_gain(dev_, &g);
        if (rc != A9000_OK) {
            throw std::runtime_error(std::string("a9000_set_gain failed: ") + a9000_strerror(rc));
        }
    }

    double getGain(const int direction, const size_t channel,
                   const std::string &name) const override {
        (void)direction; (void)channel;
        a9000_gain_t g{};
        a9000_get_gain(dev_, nullptr, &g);
        if (name == "LNA") return static_cast<double>(g.lna);
        if (name == "LPF") return static_cast<double>(g.lpf);
        if (name == "DIG") return static_cast<double>(g.digital);
        return 0.0;
    }

    /* ---- Frequency & Bandwidth ---- */

    std::vector<std::string> listFrequencies(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {"RF"};
    }

    SoapySDR::RangeList getFrequencyRange(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {
            SoapySDR::Range(2412e6, 2484e6),
            SoapySDR::Range(5180e6, 5885e6),
            SoapySDR::Range(5955e6, 7115e6),
        };
    }

    SoapySDR::RangeList getFrequencyRange(const int direction, const size_t channel,
                                          const std::string &name) const override {
        (void)name;
        return getFrequencyRange(direction, channel);
    }

    void setFrequency(const int direction, const size_t channel,
                      const double frequency, const SoapySDR::Kwargs &args) override {
        (void)channel; (void)args;
        if (direction != SOAPY_SDR_RX) return;
        std::lock_guard<std::mutex> lk(ctrl_mtx_);
        uint32_t bw = a9000_get_bandwidth(dev_);
        if (bw == 0) bw = 80000000u;
        int rc = a9000_set_frequency(dev_, static_cast<uint64_t>(std::llround(frequency)), bw, nullptr);
        if (rc != A9000_OK) {
            throw std::runtime_error(std::string("a9000_set_frequency failed: ") + a9000_strerror(rc));
        }
    }

    void setFrequency(const int direction, const size_t channel,
                      const std::string &name, const double frequency,
                      const SoapySDR::Kwargs &args) override {
        (void)name;
        setFrequency(direction, channel, frequency, args);
    }

    double getFrequency(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return static_cast<double>(a9000_get_frequency(dev_));
    }

    double getFrequency(const int direction, const size_t channel,
                        const std::string &name) const override {
        (void)name;
        return getFrequency(direction, channel);
    }

    std::vector<double> listBandwidths(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {20e6, 40e6, 80e6, 160e6};
    }

    SoapySDR::RangeList getBandwidthRange(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {
            SoapySDR::Range(20e6, 20e6),
            SoapySDR::Range(40e6, 40e6),
            SoapySDR::Range(80e6, 80e6),
            SoapySDR::Range(160e6, 160e6),
        };
    }

    void setBandwidth(const int direction, const size_t channel, const double bw) override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return;
        std::lock_guard<std::mutex> lk(ctrl_mtx_);
        uint64_t freq = a9000_get_frequency(dev_);
        if (freq == 0) freq = 5210000000ull;
        int rc = a9000_set_frequency(dev_, freq, static_cast<uint32_t>(std::llround(bw)), nullptr);
        if (rc != A9000_OK) {
            throw std::runtime_error(std::string("a9000_set_frequency(bw) failed: ") + a9000_strerror(rc));
        }
    }

    double getBandwidth(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return static_cast<double>(a9000_get_bandwidth(dev_));
    }

    /* ---- Sample Rate ---- */

    std::vector<double> listSampleRates(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {40e6, 80e6, 160e6, 320e6};
    }

    SoapySDR::RangeList getSampleRateRange(const int direction, const size_t channel) const override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return {};
        return {
            SoapySDR::Range(40e6, 40e6),
            SoapySDR::Range(80e6, 80e6),
            SoapySDR::Range(160e6, 160e6),
            SoapySDR::Range(320e6, 320e6),
        };
    }

    void setSampleRate(const int direction, const size_t channel, const double rate) override {
        (void)channel;
        if (direction != SOAPY_SDR_RX) return;
        std::lock_guard<std::mutex> lk(ctrl_mtx_);
        /* Snap to nearest native ICAP clock divider: 40 / 80 / 160 / 320 MSps */
        uint32_t snapped = 80000000u;
        if (rate < 60e6)       snapped = 40000000u;
        else if (rate < 120e6) snapped = 80000000u;
        else if (rate < 240e6) snapped = 160000000u;
        else                   snapped = 320000000u;
        int rc = a9000_set_sample_rate(dev_, snapped);
        if (rc != A9000_OK) {
            throw std::runtime_error(std::string("a9000_set_sample_rate failed: ") + a9000_strerror(rc));
        }
    }

    double getSampleRate(const int direction, const size_t channel) const override {
        (void)direction; (void)channel;
        return static_cast<double>(a9000_get_sample_rate(dev_));
    }

private:
    a9000_dev_t *dev_;
    A9000Stream *stream_ = nullptr;
    mutable std::mutex ctrl_mtx_;
};

SoapySDR::KwargsList findA9000(const SoapySDR::Kwargs &args) {
    SoapySDR::KwargsList results;
    if (args.count("driver") && args.at("driver") != "a9000") {
        return results;
    }
    int count = a9000_device_count();
    for (int i = 0; i < count; ++i) {
        SoapySDR::Kwargs dev;
        dev["driver"] = "a9000";
        dev["index"] = std::to_string(i);
        dev["label"] = "Netgear Nighthawk A9000 (MT7925U) #" + std::to_string(i);
        results.push_back(dev);
    }
    return results;
}

SoapySDR::Device *makeA9000(const SoapySDR::Kwargs &args) {
    return new SoapyA9000SDR(args);
}

SoapySDR::Registry registerA9000("a9000", &findA9000, &makeA9000, SOAPY_SDR_ABI_VERSION);

} // namespace
