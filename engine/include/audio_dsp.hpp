#pragma once
#include "audio_coefficients.hpp"
#include "chelsea_nr.h"
#include <algorithm>
#include <cmath>
#include <vector>
#include <stdexcept>
#include <memory>
namespace chelsea {
class InputFilter {
 double z[4][2]{}; unsigned phase=0;
public:
 void reset(){for(auto& a:z) a[0]=a[1]=0;phase=0;}
 std::vector<float> process(const std::vector<float>& x){std::vector<float> y; y.reserve((x.size()+2)/3);for(float v:x){double a=v;for(int j=0;j<4;++j){auto& c=input_sos[j];double b=c[0]*a+z[j][0];z[j][0]=c[1]*a-c[4]*b+z[j][1];z[j][1]=c[2]*a-c[5]*b;a=b;}if(phase==0)y.push_back(float(a));phase=(phase+1)%3;}return y;}
};
// Compatibility with scipy.signal.resample_poly(x,320,147), zero padded per block.
inline std::vector<float> upsample48(const std::vector<float>& x){std::vector<float> y((x.size()*320+146)/147);for(size_t i=0;i<y.size();++i){long t=long(i)*147+3200;long lo=std::max(0L,(t-6400+319)/320);long hi=std::min(long(x.size())-1,t/320);float sum=0;for(long j=lo;j<=hi;++j)sum+=x[j]*resample_fir[t-j*320];y[i]=sum;}return y;}
class Gate {
 double remaining=0,gain=0;bool active=false;
public:
 double threshold=-45;
 void reset(){remaining=gain=0;active=false;}
 void observe(const std::vector<float>& x){if(x.empty())return;double sum=0;for(float v:x)sum+=double(v)*v;double db=20*std::log10(std::max(std::sqrt(sum/x.size()),1e-10));active=db>=threshold-(active?5:0);remaining=active?.480:std::max(0.,remaining-x.size()/48000.);}
 void process(std::vector<float>& y){double target=active||remaining>0;double a=std::exp(-1/(48000*(target?.005:.030)));for(float& v:y){gain=a*gain+(1-a)*target;v=float(v*(gain<.0001?0:gain));}}
};
class NoiseFilter {
 std::unique_ptr<void,decltype(&nr_destroy)> handle{nr_create(),nr_destroy};std::vector<float> pending;
public:
 NoiseFilter(){if(!handle)throw std::runtime_error("RNNoise init failed");}
 void reset(){if(nr_reset(handle.get()))throw std::runtime_error("RNNoise reset failed");pending.clear();}
 void strength(float v){nr_set_strength(handle.get(),v);}
 std::vector<float> process(const std::vector<float>& x){pending.insert(pending.end(),x.begin(),x.end());size_t n=pending.size()/480*480;std::vector<float> y(n);if(n&&nr_process(handle.get(),pending.data(),y.data(),int(n)))throw std::runtime_error("RNNoise process failed");pending.erase(pending.begin(),pending.begin()+n);return y;}
 size_t pending_count() const { return pending.size(); }
 // End-of-stream: zero-pad the <480 remainder to a full frame and emit it.
 // (Validated phase9-integration behavior; at pitch 0 the streaming-finish
 // total grows by exactly one 480-sample frame — see docs/distribution.md.)
 std::vector<float> flush(){if(pending.empty())return {};size_t pad=(480-pending.size()%480)%480;pending.insert(pending.end(),pad,0.f);std::vector<float> y(pending.size());if(nr_process(handle.get(),pending.data(),y.data(),int(y.size())))throw std::runtime_error("RNNoise flush failed");pending.clear();return y;}
};
}
