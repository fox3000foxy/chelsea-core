#pragma once
#include "onnx_model.hpp"
#include "audio_coefficients.hpp"
#include <algorithm>
#include <cmath>
#include <deque>
#include <optional>
namespace voracle {
inline std::vector<float> pitch_resample(const std::vector<float>& x){std::vector<float> y((x.size()*320+440)/441);for(size_t i=0;i<y.size();++i){long t=long(i)*441+4410;long lo=std::max(0L,(t-8820+319)/320);long hi=std::min(long(x.size())-1,t/320);float sum=0;for(long j=lo;j<=hi;++j)sum+=x[j]*pitch_fir[t-j*320];y[i]=sum;}return y;}
class F0Tracker {
 OnnxModel& model; bool resample; std::vector<float> buffer;
public:
 F0Tracker(OnnxModel& m,bool r):model(m),resample(r){}
 void reset(){buffer.clear();}
 std::optional<double> process(const std::vector<float>& x){auto a=resample?pitch_resample(x):x;buffer.insert(buffer.end(),a.begin(),a.end());if(buffer.size()>1024)buffer.erase(buffer.begin(),buffer.end()-1024);if(buffer.size()<1024)return {};double sum=0,sq=0;for(float v:buffer){sum+=v;sq+=double(v)*v;}if(std::sqrt(sq/1024)<.001)return {};double mean=sum/1024,sd=std::max(1e-10,std::sqrt(std::max(0.,(sq-sum*mean)/1023)));auto frame=buffer;for(auto& v:frame)v=float((v-mean)/sd);std::vector<Ort::Value> in;in.push_back(model.tensor(frame,{1,1024}));auto p=OnnxModel::extract(model.run(in)[0]);int lo=int(std::floor((1200*std::log2(6.5)-1997.3794084376191)/20)),hi=int(std::ceil((1200*std::log2(50.)-1997.3794084376191)/20));int bin=int(std::max_element(p.begin()+lo,p.begin()+hi)-p.begin());if(p[bin]<.5)return {};double w=0,c=0;for(int i=std::max(lo,bin-4);i<std::min(hi,bin+5);++i){double q=1/(1+std::exp(-p[i]));w+=q;c+=q*(20*i+1997.3794084376191);}return 10*std::exp2(c/w/1200);}
};
class AdaptivePitch {
 OnnxModel model;F0Tracker source,generated;std::deque<std::pair<double,std::optional<double>>> history;std::deque<double> baseline;double it=0,ot=0;std::optional<double> correction,fixed;
public:
 double strength=.85,target_base=218.;
 AdaptivePitch(Ort::Env& env,const Ort::SessionOptions& opts,const std::string& path):model(env,path,opts),source(model,false),generated(model,true){}
 void reset(){source.reset();generated.reset();history.clear();baseline.clear();it=ot=0;correction.reset();fixed.reset();}
 void observe(const std::vector<float>& x){for(size_t i=0;i<x.size();i+=640){std::vector<float> f(x.begin()+i,x.begin()+std::min(x.size(),i+640));auto p=source.process(f);it+=f.size()/16000.;if(p){baseline.push_back(*p);if(baseline.size()>500)baseline.pop_front();}history.emplace_back(it-.032,p);if(history.size()>500)history.pop_front();}}
 double get(const std::vector<float>& y,double shift){ot+=y.size()/22050.;auto g=generated.process(y);double prev=correction.value_or(shift);if(!g||history.empty()||baseline.size()<10)return prev;double t=ot-.032;auto h=std::min_element(history.begin(),history.end(),[&](auto& a,auto& b){return std::abs(a.first-t)<std::abs(b.first-t);});if(!h->second)return prev;if(!fixed){std::vector<double> b(baseline.begin(),baseline.end());std::sort(b.begin(),b.end());fixed=(b[(b.size()-1)/2]+b[b.size()/2])/2;}double desired=target_base*(*h->second / *fixed)*std::exp2(shift/12);double c=std::clamp(shift+strength*(12*std::log2(desired / *g)-shift),-12.,12.);correction=.15*prev+.85*c;return *correction;}
};
}
