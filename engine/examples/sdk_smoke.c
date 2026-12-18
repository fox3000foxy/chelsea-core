#include <chelsea/chelsea_audio.h>
#include <stdio.h>
#include <math.h>
int main(int argc,char**argv){if(argc!=2)return 2;float target[256]={0},x[960]={0};target[0]=1;chelsea_audio_handle*h=chelsea_audio_create(argv[1],target);if(!h)return 1;const float*y;size_t n,total=0;int rc=1;for(int i=0;i<50;i++){if(chelsea_audio_process(h,x,960,&y,&n))goto end;total+=n;}if(chelsea_audio_finish(h,&y,&n)||!n)goto end;for(size_t i=0;i<n;i++)if(!isfinite(y[i]))goto end;total+=n;if(chelsea_audio_finish(h,&y,&n)||n)goto end;if(!chelsea_audio_process(h,x,960,&y,&n))goto end;if(chelsea_audio_reset(h)||chelsea_audio_process(h,x,960,&y,&n))goto end;printf("C SDK smoke: %zu samples\n",total);rc=0;end:chelsea_audio_destroy(h);return rc;}
