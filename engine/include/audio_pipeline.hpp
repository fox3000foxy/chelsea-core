#pragma once
#include "audio_dsp.hpp"
#include "engine.hpp"
#include "adaptive_pitch.hpp"
#include "pitch_shift.hpp"
namespace voracle {
class AudioPipeline {
 Engine vc; InputFilter filter; NoiseFilter pre,post; Gate gate; PitchShift pitch; std::unique_ptr<AdaptivePitch> adaptive;
public:
 bool pre_enabled=true,post_enabled=true,vc_enabled=true;double semitones=0, correction=0;
 AudioPipeline(const std::string& models,const std::vector<float>& target):vc(models,target){}
 void enable_adaptive(const std::string& path){adaptive=std::make_unique<AdaptivePitch>(vc.env,vc.options,path);reset();}
 void disable_adaptive(){adaptive.reset();reset();}
 void set_target(const std::vector<float>& target){vc.set_target(target);reset();}
 void adaptive_strength(double s){if(adaptive)adaptive->strength=s;}
 void reset(){correction=0;if(adaptive)adaptive->reset();vc.reset();filter.reset();pre.reset();post.reset();gate.reset();pitch.reset(semitones);}
 void configure(int steps,int past,int future,double st){semitones=st;vc.configure(steps,past,future);reset();}
 void strengths(float a,float b){pre.strength(a);post.strength(b);}
 void threshold(double db){gate.threshold=db;}
 std::vector<float> process(std::vector<float> x){if(x.size()!=960)throw std::invalid_argument("Expected 960 samples at 48 kHz");gate.observe(x);if(pre_enabled)x=pre.process(x);if(vc_enabled){auto low=filter.process(x);if(adaptive)adaptive->observe(low);x=vc.process(low.data(),low.size());if(adaptive&&!x.empty()){correction=adaptive->get(x,semitones);pitch.set_pitch(correction);x=pitch.process(x);}else if(semitones!=0){correction=semitones;x=pitch.process(x);}x=upsample48(x);}if(post_enabled)x=post.process(x);if(vc_enabled)gate.process(x);for(auto& v:x)v=std::clamp(v,-1.f,1.f);return x;}
};
}
