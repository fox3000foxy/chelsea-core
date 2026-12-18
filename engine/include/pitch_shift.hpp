#pragma once
#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <vector>
#include <rubberband/rubberband-c.h>

namespace voracle {
class PitchShift {
 RubberBandState state=nullptr; unsigned discard=0;
public:
 PitchShift(){state=rubberband_new(22050,1,0x05000001,1.,1.);if(!state)throw std::runtime_error("Pitch init failed");rubberband_set_max_process_size(state,4096);reset(0);}
 ~PitchShift(){rubberband_delete(state);}
 PitchShift(const PitchShift&)=delete;PitchShift& operator=(const PitchShift&)=delete;
 void reset(double st){rubberband_reset(state);rubberband_set_pitch_scale(state,std::exp2(st/12));discard=rubberband_get_start_delay(state);process(std::vector<float>(rubberband_get_preferred_start_pad(state)));}
 void set_pitch(double st){rubberband_set_pitch_scale(state,std::exp2(st/12));}
 std::vector<float> process(const std::vector<float>& x){std::vector<float> y;for(size_t i=0;i<x.size();i+=4096){const float* p=x.data()+i;rubberband_process(state,&p,std::min<size_t>(4096,x.size()-i),0);int n;while((n=rubberband_available(state))>0){std::vector<float> a(n);float* q=a.data();unsigned got=rubberband_retrieve(state,&q,n);if(!got)break;unsigned skip=std::min(discard,got);discard-=skip;y.insert(y.end(),a.begin()+skip,a.begin()+got);}}return y;}
};
}
