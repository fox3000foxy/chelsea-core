#pragma once
// Signalsmith Stretch pitch shifter (22050 Hz mono) — the default (and only)
// pitch backend since phase 10. Adapted from the validated
// phase9-integration scratch implementation (deterministic seed 42).
//
// Owner acoustic approval (2026-12-19): Signalsmith was judged better than
// Rubber Band on Record17 Skye +7 comparisons. That approval covers this
// backend at the validated settings below (plain transpose, tonality limit
// 8000 Hz, no formant compensation — formants shift with pitch, a known
// cost vs Rubber Band), together with the pipeline flush() tail drain and
// the measured post-RNNoise policy (see audio_pipeline.hpp / docs).
// CHELSEA_SM_SMALL1024 (cmake default ON) selects the low-latency
// 1024-sample block / 256-sample hop configuration; without it,
// presetDefault is used. flush() emits exactly the remaining tail so
// totalOut == totalIn for pitched streams (short streams are zero-padded
// internally for the seek lookahead and still emit exactly input samples).
#ifndef CHELSEA_SM_TONALITY_HZ
#define CHELSEA_SM_TONALITY_HZ 8000.0
#endif
#include "signalsmith-stretch/signalsmith-stretch.h"
#include <algorithm>
#include <cmath>
#include <random>
#include <vector>
#include <stdexcept>
namespace chelsea {
class PitchShift {
  signalsmith::stretch::SignalsmithStretch<float, std::mt19937_64> stretch{42};
  bool primed = false;
  bool flushed = false;
  bool pitched = false;
  std::vector<float> pending;
  int primeLen = 0;
  double curSt = 0;
  long long totalIn = 0, totalOut = 0;
  void configure_stretch() {
#ifdef CHELSEA_SM_SMALL1024
    stretch.configure(1, 1024, 256, false);
#else
    stretch.presetDefault(1, 22050.f, false);
#endif
    primeLen = stretch.outputSeekLength(1.0f);
  }
  void restart_if_flushed() {
    if (!flushed) return;
    stretch.reset();
    primed = false; flushed = false; pitched = false; pending.clear();
    totalIn = totalOut = 0;
    set_pitch(curSt);
  }
 public:
  PitchShift() { configure_stretch(); reset(0); }
  PitchShift(const PitchShift&) = delete;
  PitchShift& operator=(const PitchShift&) = delete;
  void reset(double st) {
    stretch.reset();
    set_pitch(st);
    primed = false; flushed = false; pitched = false;
    pending.clear();
    totalIn = totalOut = 0;
  }
  void set_pitch(double st) {
    curSt = st;
    const double ton = CHELSEA_SM_TONALITY_HZ / 22050.0;
    stretch.setTransposeSemitones((float)st, (float)ton);
    // Plain mode (validated): no setFormantSemitones compensation.
  }
  int latency_samples() const { return primeLen; }
  long long input_count() const { return totalIn; }
  long long output_count() const { return totalOut; }
  std::vector<float> process(const std::vector<float>& x) {
    if (x.empty()) return {};
    restart_if_flushed();
    pitched = true;
    totalIn += (long long)x.size();
    if (!primed) {
      pending.insert(pending.end(), x.begin(), x.end());
      if ((int)pending.size() < primeLen) return {};
      float* in[1] = {pending.data()};
      stretch.outputSeek(in, primeLen);
      primed = true;
      std::vector<float> rest(pending.begin() + primeLen, pending.end());
      pending.clear(); pending.shrink_to_fit();
      if (rest.empty()) return {};
      totalIn -= (long long)rest.size(); // recursion will re-add rest once
      auto y = process(rest);
      return y;
    }
    std::vector<float> y(x.size());
    float* in[1] = {const_cast<float*>(x.data())};
    float* out[1] = {y.data()};
    stretch.process(in, (int)x.size(), out, (int)y.size());
    totalOut += (long long)y.size();
    return y;
  }
  // End-of-stream: emit exactly the remaining tail so totalOut == totalIn
  // (for pitched streams). Short streams (< primeLen) are zero-padded
  // internally for the seek lookahead; still emits exactly input samples.
  std::vector<float> flush() {
    if (flushed || !pitched) return {};
    flushed = true;
    if (!primed) {
      if (pending.empty()) return {};
      std::vector<float> ext = pending;
      const size_t n = ext.size();
      ext.resize((size_t)primeLen + n, 0.f);
      float* in[1] = {ext.data()};
      stretch.outputSeek(in, primeLen);
      primed = true;
      pending.clear(); pending.shrink_to_fit();
      std::vector<float> y(n);
      float* in2[1] = {ext.data() + primeLen};
      float* out[1] = {y.data()};
      stretch.process(in2, (int)n, out, (int)n);
      totalOut += (long long)n;
      return y;
    }
    std::vector<float> y((size_t)primeLen);
    float* out[1] = {y.data()};
    stretch.flush(out, primeLen, 1.0f);
    totalOut += (long long)y.size();
    return y;
  }
};
}
