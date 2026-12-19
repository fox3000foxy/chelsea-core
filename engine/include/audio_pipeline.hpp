#pragma once
#include "audio_dsp.hpp"
#include "engine.hpp"
#include "adaptive_pitch.hpp"
#include "pitch_shift.hpp" // Signalsmith Stretch (default pitch backend, phase 10)
#include <cmath>
namespace chelsea {
// Measured post-RNNoise policy (validated in phase9-integration; adopted
// phase 10 with the owner's Signalsmith approval). Scale factor applied to
// the requested post-RNNoise strength as a function of |pitch correction|
// in semitones: 1.0 for |st|<=3, then linear down to 0.25 at |st|=12.
// Rationale: at strength 1.0 the post filter nearly silences strongly
// up-shifted Signalsmith output (e.g. +12 retained RMS 0.01 in the phase-9
// sweep); the policy keeps the measured fraction (SM +12 retained 0.75).
// Set auto_post_policy=false to restore the legacy fixed-strength behavior.
inline double post_policy_scale(double abs_st) {
  if (abs_st <= 3.0) return 1.0;
  double s = 1.0 - (abs_st - 3.0) * (0.75 / 9.0);
  return std::clamp(s, 0.25, 1.0);
}
class AudioPipeline {
 Engine vc; InputFilter filter; NoiseFilter pre,post; Gate gate; PitchShift pitch; std::unique_ptr<AdaptivePitch> adaptive;
 float post_requested_ = 1.0f;
 float post_applied_ = -1.0f;
 bool pitched_any_ = false;
 bool flushed_ = false;
 long long pitch_in_ = 0, pitch_out_ = 0, pitch_flush_out_ = 0;
 long long post_pending_before_flush_ = 0;
 void apply_post_policy() {
   float eff = post_requested_;
   if (auto_post_policy) {
     double mag = pitched_any_ ? std::abs(correction) : std::abs(semitones);
     if (adaptive) mag = std::abs(correction);
     eff = (float)(post_requested_ * post_policy_scale(mag));
   }
   if (eff != post_applied_) { post.strength(eff); post_applied_ = eff; }
 }
 public:
  bool pre_enabled=true,post_enabled=true,vc_enabled=true;double semitones=0, correction=0;
  bool auto_post_policy=true; // measured policy ON (phase 10; was scratch-off)
  // vc_threads (default 1) forwards to Engine's intra-op thread count;
  // the C ABI still constructs pipelines with the default. See
  // Engine::make_options for the spin guard applied when > 1.
  AudioPipeline(const std::string& models,const std::vector<float>& target,int vc_threads=1):vc(models,target,vc_threads){}
  void enable_adaptive(const std::string& path){adaptive=std::make_unique<AdaptivePitch>(vc.env,vc.options,path);reset();}
  void disable_adaptive(){adaptive.reset();reset();}
  void set_target(const std::vector<float>& target){vc.set_target(target);reset();}
  void adaptive_strength(double s){if(adaptive)adaptive->strength=s;}
  void reset(){correction=0;if(adaptive)adaptive->reset();vc.reset();filter.reset();pre.reset();post.reset();gate.reset();pitch.reset(semitones);pitched_any_=false;flushed_=false;pitch_in_=pitch_out_=pitch_flush_out_=0;post_pending_before_flush_=0;post_applied_=-1;apply_post_policy();}
  void configure(int steps,int past,int future,double st){semitones=st;vc.configure(steps,past,future);reset();}
  void strengths(float a,float b){pre.strength(a);post_requested_=b;post_applied_=-1;apply_post_policy();}
  void threshold(double db){gate.threshold=db;}
  long long pitch_in_count() const { return pitch_in_; }
  long long pitch_out_count() const { return pitch_out_; }
  long long pitch_flush_count() const { return pitch_flush_out_; }
  float post_applied_strength() const { return post_applied_; }
  std::vector<float> process(std::vector<float> x){if(x.size()!=960)throw std::invalid_argument("Expected 960 samples at 48 kHz");gate.observe(x);if(pre_enabled)x=pre.process(x);if(vc_enabled){auto low=filter.process(x);if(adaptive)adaptive->observe(low);x=vc.process(low.data(),low.size());if(adaptive&&!x.empty()){correction=adaptive->get(x,semitones);pitch.set_pitch(correction);pitched_any_=true;auto _pin=x.size();x=pitch.process(x);pitch_in_+=_pin;pitch_out_+=(long long)x.size();}else if(semitones!=0){correction=semitones;pitched_any_=true;auto _pin=x.size();x=pitch.process(x);pitch_in_+=_pin;pitch_out_+=(long long)x.size();}x=upsample48(x);}apply_post_policy();if(post_enabled)x=post.process(x);if(vc_enabled)gate.process(x);for(auto& v:x)v=std::clamp(v,-1.f,1.f);return x;}
  // End-of-stream drain (call once; second call returns {}): pitch tail at
  // 22050 -> upsample48 -> post process -> post flush remainder -> gate.
  // No pitch tail when the pitch stage was bypassed (pitch 0, no adaptive);
  // the post-RNNoise remainder frame is still emitted (documented +480 at
  // pitch 0 in the standard streaming-finish scenario).
  std::vector<float> flush(){
    if (flushed_) return {};
    flushed_ = true;
    std::vector<float> out;
    if (vc_enabled && pitched_any_) {
      auto tail = pitch.flush();
      pitch_flush_out_ += (long long)tail.size();
      if (!tail.empty()) {
        auto t48 = upsample48(tail);
        apply_post_policy();
        if (post_enabled) t48 = post.process(t48);
        gate.process(t48);
        for (auto& v : t48) v = std::clamp(v, -1.f, 1.f);
        out.insert(out.end(), t48.begin(), t48.end());
      }
    }
    if (post_enabled) {
      post_pending_before_flush_ = (long long)post.pending_count();
      auto rest = post.flush();
      if (!rest.empty()) {
        if (vc_enabled) gate.process(rest);
        for (auto& v : rest) v = std::clamp(v, -1.f, 1.f);
        out.insert(out.end(), rest.begin(), rest.end());
      }
    }
    return out;
  }
};
}
