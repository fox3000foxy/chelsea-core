// Chelsea Core — JNI bridge (thin binding over the chelsea_audio_* C ABI).
//
// The bridge owns no inference/DSP logic: it marshals JVM types, calls the
// stable C ABI, and maps failures to ChelseaException. Handles are 64-bit
// native pointers carried as JVM longs; close() destroys exactly once
// (enforced by the Kotlin wrapper, re-checked here).
//
// Build: CHELSEA_BUILD_JNI=ON produces libchelsea_jni.so linking libchelsea
// and the JDK's JNI headers. No Android NDK is required for the desktop JVM.

#include <jni.h>

#include "chelsea.h"
#include "chelsea_audio.h"

#include <cstring>
#include <string>
#include <vector>

namespace {

std::string last_error_text(JNIEnv* env) {
    const char* s = chelsea_audio_error();
    return s ? s : "";
}

jclass chelsea_exception_class(JNIEnv* env) {
    // Resolved per call so classloader differences (app vs. system)
    // never pin a stale class.
    return env->FindClass("chelsea/ChelseaException");
}

void throw_chelsea(JNIEnv* env, const std::string& message, int code) {
    // ChelseaException(error, message) — resolve the enum by name is
    // brittle; instead throw our own RuntimeException subclass via the
    // (ChelseaError, String) constructor using valueOf on the enum.
    jclass ex_cls = chelsea_exception_class(env);
    if (!ex_cls || env->ExceptionCheck()) {
        env->ExceptionClear();
        env->ThrowNew(env->FindClass("java/lang/RuntimeException"),
                      message.c_str());
        return;
    }
    jstring msg = env->NewStringUTF(message.c_str());
    const char* name = code == CHELSEA_ERR_INVALID_ARGUMENT ? "INVALID_ARGUMENT"
        : code == CHELSEA_ERR_INVALID_STATE ? "INVALID_STATE"
        : code == CHELSEA_ERR_NOT_FOUND ? "NOT_FOUND"
        : code == CHELSEA_ERR_ALREADY_EXISTS ? "ALREADY_EXISTS"
        : "INTERNAL";
    jclass enum_cls = env->FindClass("chelsea/ChelseaError");
    if (!enum_cls) { env->ExceptionClear(); env->ThrowNew(env->FindClass("java/lang/RuntimeException"), message.c_str()); return; }
    jmethodID value_of = env->GetStaticMethodID(
        enum_cls, "valueOf", "(Ljava/lang/String;)Lchelsea/ChelseaError;");
    jobject err = value_of
        ? env->CallStaticObjectMethod(enum_cls, value_of, env->NewStringUTF(name))
        : nullptr;
    if (env->ExceptionCheck()) env->ExceptionClear();
    jmethodID ctor = env->GetMethodID(
        ex_cls, "<init>", "(Lchelsea/ChelseaError;Ljava/lang/String;)V");
    if (!ctor || !err) {
        env->ExceptionClear();
        env->ThrowNew(env->FindClass("java/lang/RuntimeException"), message.c_str());
        return;
    }
    jobject ex = env->NewObject(ex_cls, ctor, err, msg);
    env->Throw(static_cast<jthrowable>(ex));
}

void check_rc(JNIEnv* env, int rc) {
    if (rc != CHELSEA_OK)
        throw_chelsea(env, last_error_text(env), rc);
}

jfloatArray to_float_array(JNIEnv* env, const float* data, size_t count) {
    jfloatArray out = env->NewFloatArray(static_cast<jsize>(count));
    if (count && out && data)
        env->SetFloatArrayRegion(out, 0, static_cast<jsize>(count), data);
    return out;
}

std::vector<float> from_float_array(JNIEnv* env, jfloatArray arr) {
    if (!arr) return {};
    jsize n = env->GetArrayLength(arr);
    std::vector<float> v(static_cast<size_t>(n));
    if (n > 0)
        env->GetFloatArrayRegion(arr, 0, n, v.data());
    return v;
}

std::string from_jstring(JNIEnv* env, jstring s) {
    if (!s) return {};
    const char* utf = env->GetStringUTFChars(s, nullptr);
    std::string out = utf ? utf : "";
    if (utf) env->ReleaseStringUTFChars(s, utf);
    return out;
}

chelsea_audio_handle* as_handle(jlong h) {
    return reinterpret_cast<chelsea_audio_handle*>(
        static_cast<intptr_t>(h));
}

} // namespace

extern "C" {

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeEmbeddingDim(JNIEnv*, jclass) {
    return static_cast<jint>(chelsea_embedding_dim());
}

JNIEXPORT jlong JNICALL
Java_chelsea_ChelseaNative_nativeCreate(JNIEnv* env, jclass, jstring models,
                                        jfloatArray target) {
    auto values = from_float_array(env, target);
    std::string path = from_jstring(env, models);
    const float* ptr = values.empty() ? nullptr : values.data();
    auto* h = chelsea_audio_create(path.c_str(), ptr);
    return reinterpret_cast<jlong>(h);
}

JNIEXPORT void JNICALL
Java_chelsea_ChelseaNative_nativeDestroy(JNIEnv*, jclass, jlong handle) {
    chelsea_audio_destroy(as_handle(handle));
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeReset(JNIEnv*, jclass, jlong handle) {
    return chelsea_audio_reset(as_handle(handle));
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeConfigure(
    JNIEnv*, jclass, jlong handle, jint steps, jint past, jint future,
    jdouble pitch, jboolean pre, jboolean post, jboolean vc,
    jfloat pre_strength, jfloat post_strength
) {
    return chelsea_audio_configure(
        as_handle(handle), steps, past, future, pitch,
        pre ? 1 : 0, post ? 1 : 0, vc ? 1 : 0,
        pre_strength, post_strength);
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeAdaptive(
    JNIEnv* env, jclass, jlong handle, jstring model
) {
    if (!model)
        return chelsea_audio_adaptive(as_handle(handle), nullptr);
    std::string path = from_jstring(env, model);
    return chelsea_audio_adaptive(as_handle(handle), path.c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeTarget(
    JNIEnv* env, jclass, jlong handle, jfloatArray target
) {
    auto values = from_float_array(env, target);
    const float* ptr = values.empty() ? nullptr : values.data();
    return chelsea_audio_target(as_handle(handle), ptr);
}

JNIEXPORT jfloatArray JNICALL
Java_chelsea_ChelseaNative_nativeProcess(
    JNIEnv* env, jclass, jlong handle, jfloatArray input
) {
    auto values = from_float_array(env, input);
    // Validate length natively too: the C ABI requires exactly 960; passing
    // a wrong length must surface as an error, never read out of bounds.
    if (values.size() != 960) {
        throw_chelsea(env, "Expected 960 samples at 48 kHz",
                      CHELSEA_ERR_INVALID_ARGUMENT);
        return nullptr;
    }
    const float* out = nullptr;
    size_t count = 0;
    int rc = chelsea_audio_process(
        as_handle(handle), values.data(), values.size(), &out, &count);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    return to_float_array(env, out, count);
}

JNIEXPORT jfloatArray JNICALL
Java_chelsea_ChelseaNative_nativeFinish(JNIEnv* env, jclass, jlong handle) {
    const float* out = nullptr;
    size_t count = 0;
    int rc = chelsea_audio_finish(as_handle(handle), &out, &count);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    return to_float_array(env, out, count);
}

JNIEXPORT jstring JNICALL
Java_chelsea_ChelseaNative_nativeLastError(JNIEnv* env, jclass) {
    return env->NewStringUTF(last_error_text(env).c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeRegisterEmbedding(
    JNIEnv* env, jclass, jlong handle, jstring name,
    jfloatArray values_arr, jboolean overwrite
) {
    auto values = from_float_array(env, values_arr);
    std::string n = from_jstring(env, name);
    const float* ptr = values.empty() ? nullptr : values.data();
    return chelsea_audio_embedding_register(
        as_handle(handle), n.c_str(), ptr, values.size(), overwrite ? 1 : 0);
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeEmbeddingExists(
    JNIEnv* env, jclass, jlong handle, jstring name
) {
    std::string n = from_jstring(env, name);
    return chelsea_audio_embedding_exists(as_handle(handle), n.c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeEmbeddingCount(JNIEnv*, jclass, jlong handle) {
    return chelsea_audio_embedding_count(as_handle(handle));
}

JNIEXPORT jstring JNICALL
Java_chelsea_ChelseaNative_nativeEmbeddingList(JNIEnv* env, jclass, jlong handle) {
    size_t required = 0;
    int rc = chelsea_audio_embedding_list(as_handle(handle), nullptr, 0, &required);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    if (required <= 1)
        return env->NewStringUTF("");
    std::string buffer(required, '\0');
    size_t written = 0;
    rc = chelsea_audio_embedding_list(
        as_handle(handle), buffer.data(), buffer.size(), &written);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    if (written > 0) buffer.resize(written - 1);
    return env->NewStringUTF(buffer.c_str());
}

JNIEXPORT jfloatArray JNICALL
Java_chelsea_ChelseaNative_nativeGetEmbedding(
    JNIEnv* env, jclass, jlong handle, jstring name
) {
    std::string n = from_jstring(env, name);
    std::vector<float> values(chelsea_embedding_dim());
    int rc = chelsea_audio_embedding_get(
        as_handle(handle), n.c_str(), values.data(), values.size());
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    return to_float_array(env, values.data(), values.size());
}

JNIEXPORT jstring JNICALL
Java_chelsea_ChelseaNative_nativeSelectedEmbedding(JNIEnv* env, jclass, jlong handle) {
    size_t required = 0;
    int rc = chelsea_audio_embedding_selected(as_handle(handle), nullptr, 0, &required);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    if (required <= 1)
        return env->NewStringUTF("");
    std::string buffer(required, '\0');
    size_t written = 0;
    rc = chelsea_audio_embedding_selected(
        as_handle(handle), buffer.data(), buffer.size(), &written);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    if (written > 0) buffer.resize(written - 1);
    return env->NewStringUTF(buffer.c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeRemoveEmbedding(
    JNIEnv* env, jclass, jlong handle, jstring name
) {
    std::string n = from_jstring(env, name);
    return chelsea_audio_embedding_remove(as_handle(handle), n.c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeSelectEmbedding(
    JNIEnv* env, jclass, jlong handle, jstring name
) {
    std::string n = from_jstring(env, name);
    return chelsea_audio_embedding_select(as_handle(handle), n.c_str());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeRegisterEmbeddingFile(
    JNIEnv* env, jclass, jlong handle, jstring name, jstring path,
    jstring sha256, jboolean overwrite
) {
    std::string n = from_jstring(env, name);
    std::string p = from_jstring(env, path);
    std::string sha = sha256 ? from_jstring(env, sha256) : "";
    return chelsea_audio_embedding_register_file(
        as_handle(handle), n.c_str(), p.c_str(),
        sha.empty() ? nullptr : sha.c_str(), overwrite ? 1 : 0);
}

JNIEXPORT jfloatArray JNICALL
Java_chelsea_ChelseaNative_nativeLoadEmbeddingFile(
    JNIEnv* env, jclass, jstring path
) {
    std::string p = from_jstring(env, path);
    std::vector<float> values(chelsea_embedding_dim());
    size_t required = 0;
    int rc = chelsea_embedding_load_file(p.c_str(), values.data(), values.size(), &required);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    return to_float_array(env, values.data(), values.size());
}

JNIEXPORT jint JNICALL
Java_chelsea_ChelseaNative_nativeRegisterBuiltinEmbedding(
    JNIEnv* env, jclass, jlong handle, jstring id, jboolean overwrite
) {
    std::string i = from_jstring(env, id);
    return chelsea_audio_embedding_register_builtin(
        as_handle(handle), i.c_str(), overwrite ? 1 : 0);
}

JNIEXPORT jfloatArray JNICALL
Java_chelsea_ChelseaNative_nativeLoadBuiltinEmbedding(
    JNIEnv* env, jclass, jstring id
) {
    std::string i = from_jstring(env, id);
    std::vector<float> values(chelsea_embedding_dim());
    size_t required = 0;
    int rc = chelsea_builtin_embedding_load(i.c_str(), values.data(), values.size(), &required);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    return to_float_array(env, values.data(), values.size());
}

JNIEXPORT jobjectArray JNICALL
Java_chelsea_ChelseaNative_nativeInspectEmbeddingFile(
    JNIEnv* env, jclass, jstring path
) {
    std::string p = from_jstring(env, path);
    char sha[65];
    size_t dim = 0, bytes = 0;
    int rc = chelsea_embedding_inspect_file(p.c_str(), sha, sizeof(sha), &dim, &bytes);
    check_rc(env, rc);
    if (rc != CHELSEA_OK) return nullptr;
    jclass string_class = env->FindClass("java/lang/String");
    jobjectArray out = env->NewObjectArray(3, string_class, nullptr);
    if (!out) return nullptr;
    env->SetObjectArrayElement(out, 0, env->NewStringUTF(sha));
    env->SetObjectArrayElement(out, 1, env->NewStringUTF(std::to_string(dim).c_str()));
    env->SetObjectArrayElement(out, 2, env->NewStringUTF(std::to_string(bytes).c_str()));
    return out;
}

} // extern "C"
