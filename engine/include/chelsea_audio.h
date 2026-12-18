#pragma once
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct chelsea_audio_handle chelsea_audio_handle;
chelsea_audio_handle* chelsea_audio_create(const char* models,const float* target);
void chelsea_audio_destroy(chelsea_audio_handle* h);
const char* chelsea_audio_error(void);
int chelsea_audio_reset(chelsea_audio_handle* h);
int chelsea_audio_configure(chelsea_audio_handle* h,int steps,int past,int future,double pitch,int pre,int post,int vc,float pre_strength,float post_strength);
int chelsea_audio_adaptive(chelsea_audio_handle* h,const char* model);
int chelsea_audio_target(chelsea_audio_handle* h,const float* target);
/* Input: exactly 960 mono float samples at 48 kHz. Output valid until next call. */
int chelsea_audio_process(chelsea_audio_handle* h,const float* input,size_t count,const float** output,size_t* output_count);
/* Drain using 1.2 s zero padding; includes synthetic tail. Reset before reuse. */
int chelsea_audio_finish(chelsea_audio_handle* h,const float** output,size_t* output_count);
#ifdef __cplusplus
}
#endif
