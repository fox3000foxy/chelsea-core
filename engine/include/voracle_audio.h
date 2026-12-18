#pragma once
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct voracle_audio_handle voracle_audio_handle;
voracle_audio_handle* voracle_audio_create(const char* models,const float* target);
void voracle_audio_destroy(voracle_audio_handle* h);
const char* voracle_audio_error(void);
int voracle_audio_reset(voracle_audio_handle* h);
int voracle_audio_configure(voracle_audio_handle* h,int steps,int past,int future,double pitch,int pre,int post,int vc,float pre_strength,float post_strength);
int voracle_audio_adaptive(voracle_audio_handle* h,const char* model);
int voracle_audio_target(voracle_audio_handle* h,const float* target);
/* Input: exactly 960 mono float samples at 48 kHz. Output valid until next call. */
int voracle_audio_process(voracle_audio_handle* h,const float* input,size_t count,const float** output,size_t* output_count);
/* Drain using 1.2 s zero padding; includes synthetic tail. Reset before reuse. */
int voracle_audio_finish(voracle_audio_handle* h,const float** output,size_t* output_count);
#ifdef __cplusplus
}
#endif
