#include "audio_dsp.hpp"
#include <fstream>
#include <iostream>
int main(){std::vector<float>x(48000);for(size_t i=0;i<x.size();++i)x[i]=.1f*std::sin(i*.1)+.03f*std::cos(i*1.7);voracle::InputFilter f;std::vector<float> low;for(size_t i=0;i<x.size();i+=960){auto a=f.process({x.begin()+i,x.begin()+i+960});low.insert(low.end(),a.begin(),a.end());}auto up=voracle::upsample48(low);voracle::Gate g;g.observe(x);g.process(up);for(auto p:{std::make_pair("input.bin",&x),std::make_pair("low.bin",&low),std::make_pair("output.bin",&up)}){std::ofstream o(p.first,std::ios::binary);o.write(reinterpret_cast<char*>(p.second->data()),p.second->size()*4);}std::cout<<low.size()<<" "<<up.size()<<"\n";}
