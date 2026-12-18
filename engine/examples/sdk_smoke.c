#include <voracle/voracle_audio.h>
#include <stdio.h>
#include <math.h>
int main(int argc,char**argv){if(argc!=2)return 2;float target[256]={0},x[960]={0};target[0]=1;voracle_audio_handle*h=voracle_audio_create(argv[1],target);if(!h)return 1;const float*y;size_t n,total=0;int rc=1;for(int i=0;i<50;i++){if(voracle_audio_process(h,x,960,&y,&n))goto end;total+=n;}if(voracle_audio_finish(h,&y,&n)||!n)goto end;for(size_t i=0;i<n;i++)if(!isfinite(y[i]))goto end;total+=n;if(voracle_audio_finish(h,&y,&n)||n)goto end;if(!voracle_audio_process(h,x,960,&y,&n))goto end;if(voracle_audio_reset(h)||voracle_audio_process(h,x,960,&y,&n))goto end;printf("C SDK smoke: %zu samples\n",total);rc=0;end:voracle_audio_destroy(h);return rc;}
