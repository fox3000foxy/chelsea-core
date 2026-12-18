#include "audio_pipeline.hpp"
#include <fstream>
#include <iostream>
#include <chrono>
int main(int argc,char**argv){if(argc<4||argc>6)return 2;std::vector<float> target(256);std::ifstream t(argv[2],std::ios::binary);t.read(reinterpret_cast<char*>(target.data()),1024);if(!t)return 2;voracle::AudioPipeline p(argv[1],target);if(argc>=5)p.configure(2,8,4,std::stod(argv[4]));if(argc==6)p.enable_adaptive(argv[5]);std::ifstream in(argv[3],std::ios::binary);std::ofstream out("pipeline.bin",std::ios::binary);std::vector<float>x(960);size_t n=0,m=0;auto start=std::chrono::steady_clock::now();while(in.read(reinterpret_cast<char*>(x.data()),3840)){auto y=p.process(x);for(float v:y)if(!std::isfinite(v))return 3;out.write(reinterpret_cast<char*>(y.data()),y.size()*4);n+=960;m+=y.size();}std::cout<<"input "<<n<<" output "<<m<<" RTF "<<std::chrono::duration<double>(std::chrono::steady_clock::now()-start).count()/(n/48000.)<<"\n";return m?0:4;}
