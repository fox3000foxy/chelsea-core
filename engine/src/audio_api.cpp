#include "voracle_audio.h"
#include "audio_pipeline.hpp"
struct voracle_audio_handle {voracle::AudioPipeline pipeline;std::vector<float> output;bool ended=false;voracle_audio_handle(const char* m,const float* t):pipeline(m,{t,t+256}){}};
static thread_local std::string error;
template<class F> static int protect_audio(F f){try{error.clear();f();return 0;}catch(const std::exception& e){error=e.what();return -1;}catch(...){error="Unknown error";return -1;}}
static void check(bool b){if(!b)throw std::invalid_argument("Invalid audio argument");}
extern "C" {
const char* voracle_audio_error(){return error.c_str();}
voracle_audio_handle* voracle_audio_create(const char* m,const float* t){voracle_audio_handle* h=nullptr;protect_audio([&]{check(m&&t);for(int i=0;i<256;++i)check(std::isfinite(t[i]));h=new voracle_audio_handle(m,t);});return h;}
void voracle_audio_destroy(voracle_audio_handle* h){delete h;}
int voracle_audio_reset(voracle_audio_handle* h){return protect_audio([&]{check(h);h->pipeline.reset();h->output.clear();h->ended=false;});}
int voracle_audio_configure(voracle_audio_handle* h,int steps,int past,int future,double pitch,int pre,int post,int vc,float a,float b){return protect_audio([&]{check(h&&steps>=1&&steps<=8&&past>=0&&past<=30&&future>=0&&future<=30&&std::isfinite(pitch)&&std::abs(pitch)<=12&&std::isfinite(a)&&std::isfinite(b));h->pipeline.pre_enabled=pre;h->pipeline.post_enabled=post;h->pipeline.vc_enabled=vc;h->pipeline.strengths(a,b);h->pipeline.configure(steps,past,future,pitch);h->ended=false;});}
int voracle_audio_adaptive(voracle_audio_handle* h,const char* model){return protect_audio([&]{check(h);if(model)h->pipeline.enable_adaptive(model);else h->pipeline.disable_adaptive();h->ended=false;});}
int voracle_audio_target(voracle_audio_handle* h,const float* t){return protect_audio([&]{check(h&&t);for(int i=0;i<256;++i)check(std::isfinite(t[i]));h->pipeline.set_target({t,t+256});h->ended=false;});}
int voracle_audio_process(voracle_audio_handle* h,const float* x,size_t n,const float** y,size_t* count){if(y)*y=nullptr;if(count)*count=0;return protect_audio([&]{check(h&&x&&n==960&&y&&count&&!h->ended);for(size_t i=0;i<n;++i)check(std::isfinite(x[i]));h->output=h->pipeline.process({x,x+n});*y=h->output.data();*count=h->output.size();});}
int voracle_audio_finish(voracle_audio_handle* h,const float** y,size_t* count){if(y)*y=nullptr;if(count)*count=0;return protect_audio([&]{check(h&&y&&count);h->output.clear();if(!h->ended){for(int i=0;i<60;++i){auto a=h->pipeline.process(std::vector<float>(960));h->output.insert(h->output.end(),a.begin(),a.end());}h->ended=true;}*y=h->output.data();*count=h->output.size();});}
}
