cmake_minimum_required(VERSION 3.20)

project(Chelsea VERSION 2.9.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

find_package(Threads REQUIRED)

# ---------------------------------------------------------------------------
# Phase 8: distribution / reproducible-build options.
#
# ONNX Runtime is pinned to 1.32.0 (see docs/distribution.md for the
# per-platform release asset names + SHA-256 digests). Point ORT_ROOT at an
# extracted upstream release (include/ + lib/ layout below); the default is
# the gitignored local `deps/ort132` tree. The library filename is selected
# per platform so the same cache variable works for Linux, macOS and
# Windows (and Android, where ORT ships as part of an AAR/.so set).
# ---------------------------------------------------------------------------
set(ORT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/ort132" CACHE PATH "ONNX Runtime SDK (pinned 1.32.0 release tree)")
if(WIN32)
 set(_chelsea_ort_lib "onnxruntime.dll")
 set(_chelsea_ort_implib "onnxruntime.lib")
 set(_chelsea_origin "")
elseif(APPLE)
 set(_chelsea_ort_lib "libonnxruntime.dylib")
 set(_chelsea_origin "@loader_path")
else()
 set(_chelsea_ort_lib "libonnxruntime.so")
 set(_chelsea_origin "$ORIGIN")
endif()
if(NOT EXISTS "${ORT_ROOT}/include/onnxruntime_c_api.h" OR NOT EXISTS "${ORT_ROOT}/lib/${_chelsea_ort_lib}")
 message(FATAL_ERROR
  "ONNX Runtime 1.32.0 not found under ORT_ROOT='${ORT_ROOT}' "
  "(expected include/onnxruntime_c_api.h and lib/${_chelsea_ort_lib}). "
  "Download the pinned release asset for this platform (docs/distribution.md), "
  "extract it, and re-configure with -DORT_ROOT=<extracted-dir>.")
endif()
add_library(onnxruntime SHARED IMPORTED)
if(WIN32)
 set_target_properties(onnxruntime PROPERTIES IMPORTED_LOCATION "${ORT_ROOT}/lib/${_chelsea_ort_lib}" IMPORTED_IMPLIB "${ORT_ROOT}/lib/${_chelsea_ort_implib}")
else()
 set_target_properties(onnxruntime PROPERTIES IMPORTED_LOCATION "${ORT_ROOT}/lib/${_chelsea_ort_lib}")
endif()

set_target_properties(onnxruntime PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES
        "${ORT_ROOT}/include"
)

set(POCKETFFT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/pocketfft" CACHE PATH "pocketfft header directory (pinned commit 4d865cba)")

add_executable(smoke tests/smoke.cpp)

target_include_directories(smoke PRIVATE
    "${POCKETFFT_ROOT}"
)

target_link_libraries(smoke PRIVATE
    onnxruntime
    Threads::Threads
)

add_library(chelsea_dsp STATIC
    src/istft.cpp
)

target_include_directories(chelsea_dsp PUBLIC
    include
    "${POCKETFFT_ROOT}"
)

target_link_libraries(chelsea_dsp PRIVATE
    Threads::Threads
)

add_executable(test_istft tests/test_istft.cpp)

target_link_libraries(test_istft PRIVATE
    chelsea_dsp
)

add_executable(test_encoder tests/test_encoder.cpp)

target_include_directories(test_encoder PRIVATE include)

target_link_libraries(test_encoder PRIVATE
    onnxruntime
    Threads::Threads
)

add_executable(test_converter tests/test_converter.cpp)

target_include_directories(test_converter PRIVATE include)

target_link_libraries(test_converter PRIVATE
    onnxruntime
    Threads::Threads
)

add_executable(test_decoder tests/test_decoder.cpp)

target_include_directories(test_decoder PRIVATE include)

target_link_libraries(test_decoder PRIVATE
    chelsea_dsp
    onnxruntime
    Threads::Threads
)

add_executable(test_engine tests/test_engine.cpp)

target_include_directories(test_engine PRIVATE include)

target_link_libraries(test_engine PRIVATE
    chelsea_dsp
    onnxruntime
    Threads::Threads
)

set(RNNOISE_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/rnnoise" CACHE PATH "RNNoise source or SDK")
# RNNoise (BSD 3-clause, pinned source in deps/rnnoise; see docs/distribution.md).
# Historically a prebuilt `.libs/librnnoise.a` was imported on non-Windows
# platforms and the sources were compiled on Windows. For cross-platform /
# Android / macOS distribution builds, compile the same vendored sources
# everywhere: force it with -DCHELSEA_RNNOISE_FROM_SOURCE=ON, or omit the
# prebuilt archive (source build is then selected automatically).
option(CHELSEA_RNNOISE_FROM_SOURCE "Build RNNoise from deps/rnnoise sources" OFF)
set(_chelsea_rnnoise_prebuilt "${RNNOISE_ROOT}/.libs/librnnoise.a")
set(_chelsea_rnnoise_use_source ${CHELSEA_RNNOISE_FROM_SOURCE})
if(WIN32)
 set(_chelsea_rnnoise_use_source ON)
endif()
if(NOT _chelsea_rnnoise_use_source AND NOT EXISTS "${_chelsea_rnnoise_prebuilt}")
 message(STATUS "RNNoise prebuilt archive not found at ${_chelsea_rnnoise_prebuilt}; building RNNoise from source")
 set(_chelsea_rnnoise_use_source ON)
endif()
if(_chelsea_rnnoise_use_source)
 if(NOT EXISTS "${RNNOISE_ROOT}/src/denoise.c")
  message(FATAL_ERROR "RNNoise sources not found under RNNOISE_ROOT='${RNNOISE_ROOT}' (expected src/denoise.c).")
 endif()
 add_library(rnnoise STATIC)
 foreach(src denoise rnn pitch kiss_fft celt_lpc nnet nnet_default parse_lpcnet_weights rnnoise_data rnnoise_tables)
  target_sources(rnnoise PRIVATE "${RNNOISE_ROOT}/src/${src}.c")
 endforeach()
 target_include_directories(rnnoise PUBLIC "${RNNOISE_ROOT}/include" PRIVATE "${RNNOISE_ROOT}/src")
 target_compile_definitions(rnnoise PRIVATE RNNOISE_BUILD)
else()
add_library(rnnoise STATIC IMPORTED)

set_target_properties(rnnoise PROPERTIES
    IMPORTED_LOCATION
        "${_chelsea_rnnoise_prebuilt}"
    INTERFACE_INCLUDE_DIRECTORIES
        "${RNNOISE_ROOT}/include"
)

endif()

add_library(chelsea SHARED
    src/api.cpp
    src/builtin_embeddings.cpp
    src/embedding_catalog.cpp
    src/rnnoise.cpp
)

target_include_directories(chelsea PUBLIC include)

target_link_libraries(chelsea PRIVATE
    rnnoise
    chelsea_dsp
    onnxruntime
    Threads::Threads
)

set_target_properties(chelsea PROPERTIES
    VERSION 2.9.0
    SOVERSION 2
    WINDOWS_EXPORT_ALL_SYMBOLS ON
)

add_executable(test_audio_dsp tests/test_audio_dsp.cpp)
target_include_directories(test_audio_dsp PRIVATE include)

# Signalsmith Stretch + Linear (pitch shifting, MIT — see
# docs/distribution.md). Phase 10: owner-approved default backend
# (judged better than Rubber Band on Record17 Skye +7 comparisons,
# 2026-12-19); Rubber Band is no longer a dependency of any target.
# Header-only: the pinned headers are fetched into deps/ by
# scripts/fetch-deps.sh (stretch commit 88061fd4..., linear tag 0.6.6
# commit 7bb1c8f3...; SHA-256-verified, MIT LICENSE.txt retained in each
# tree). CHELSEA_SM_SMALL1024 (default ON) selects the low-latency
# 1024-sample block / 256-sample hop preset; OFF uses presetDefault.
option(CHELSEA_SM_SMALL1024 "Signalsmith low-latency 1024/256 block (default ON; OFF = presetDefault)" ON)
set(SIGNALSMITH_STRETCH_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/signalsmith-stretch" CACHE PATH "Signalsmith Stretch headers (pinned 88061fd, MIT; fetch via scripts/fetch-deps.sh)")
set(SIGNALSMITH_LINEAR_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/signalsmith-linear" CACHE PATH "Signalsmith Linear headers (pinned 0.6.6, MIT; fetch via scripts/fetch-deps.sh)")
if(NOT EXISTS "${SIGNALSMITH_STRETCH_ROOT}/include/signalsmith-stretch/signalsmith-stretch.h"
   OR NOT EXISTS "${SIGNALSMITH_LINEAR_ROOT}/include/signalsmith-linear/stft.h")
 message(FATAL_ERROR
  "Signalsmith Stretch/Linear headers not found "
  "(SIGNALSMITH_STRETCH_ROOT='${SIGNALSMITH_STRETCH_ROOT}', "
  "SIGNALSMITH_LINEAR_ROOT='${SIGNALSMITH_LINEAR_ROOT}'). "
  "Run scripts/fetch-deps.sh (fetches the pinned, SHA-256-verified MIT "
  "headers into engine/deps/) or pass -DSIGNALSMITH_STRETCH_ROOT/-DSIGNALSMITH_LINEAR_ROOT. "
  "See docs/distribution.md.")
endif()
target_include_directories(chelsea PRIVATE
    "${SIGNALSMITH_STRETCH_ROOT}/include" "${SIGNALSMITH_LINEAR_ROOT}/include")
if(CHELSEA_SM_SMALL1024)
 target_compile_definitions(chelsea PRIVATE CHELSEA_SM_SMALL1024=1)
endif()
add_executable(test_audio_pipeline tests/test_audio_pipeline.cpp)
target_include_directories(test_audio_pipeline PRIVATE include
    "${SIGNALSMITH_STRETCH_ROOT}/include" "${SIGNALSMITH_LINEAR_ROOT}/include")
if(CHELSEA_SM_SMALL1024)
 target_compile_definitions(test_audio_pipeline PRIVATE CHELSEA_SM_SMALL1024=1)
endif()
target_link_libraries(test_audio_pipeline PRIVATE chelsea chelsea_dsp onnxruntime Threads::Threads)

target_sources(chelsea PRIVATE src/audio_api.cpp)

option(CHELSEA_BUILD_SERVER "Build native HTTP/WebSocket server" OFF)
if(CHELSEA_BUILD_SERVER)
  add_executable(chelsea-server server/main.cpp)
  target_include_directories(chelsea-server PRIVATE include ${CHELSEA_SERVER_INCLUDE})
  target_link_libraries(chelsea-server PRIVATE chelsea chelsea_dsp onnxruntime Threads::Threads)
endif()

option(CHELSEA_BUILD_CLI "Build file CLI" ON)
if(CHELSEA_BUILD_CLI)
add_executable(chelsea-cli cli/main.cpp)
find_path(SNDFILE_INCLUDE sndfile.h REQUIRED)
find_path(SAMPLERATE_INCLUDE samplerate.h REQUIRED)
find_library(SNDFILE_LIBRARY NAMES sndfile libsndfile REQUIRED)
find_library(SAMPLERATE_LIBRARY NAMES samplerate libsamplerate REQUIRED)
target_include_directories(chelsea-cli PRIVATE ${SNDFILE_INCLUDE} ${SAMPLERATE_INCLUDE})
target_link_libraries(chelsea-cli PRIVATE chelsea ${SNDFILE_LIBRARY} ${SAMPLERATE_LIBRARY})

endif()
include(GNUInstallDirs)
install(TARGETS chelsea ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR} LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR} RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(FILES include/chelsea.h include/chelsea_audio.h include/chelsea_nr.h DESTINATION ${CMAKE_INSTALL_INCLUDEDIR}/chelsea)
# Built-in embedding data (phase 9; canonical copy, also embedded in
# libchelsea and shipped in the Node/Python packages).
install(DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/../embeddings/builtins/"
    DESTINATION ${CMAKE_INSTALL_DATADIR}/chelsea/embeddings
    FILES_MATCHING PATTERN "*.f32" PATTERN "catalog.json")
if(CHELSEA_BUILD_CLI)
 install(TARGETS chelsea-cli RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
 if(_chelsea_origin)
  set_target_properties(chelsea-cli PROPERTIES INSTALL_RPATH "${_chelsea_origin}/../${CMAKE_INSTALL_LIBDIR}")
 endif()
endif()
if(_chelsea_origin)
 set_target_properties(chelsea PROPERTIES INSTALL_RPATH "${_chelsea_origin}")
endif()
if(WIN32)
 install(FILES "${ORT_ROOT}/lib/onnxruntime.dll" DESTINATION ${CMAKE_INSTALL_BINDIR})
 install(FILES "${ORT_ROOT}/lib/onnxruntime_providers_shared.dll" DESTINATION ${CMAKE_INSTALL_BINDIR} OPTIONAL)
 install(FILES "${ORT_ROOT}/lib/onnxruntime.lib" DESTINATION ${CMAKE_INSTALL_LIBDIR} OPTIONAL)
elseif(APPLE)
 install(DIRECTORY "${ORT_ROOT}/lib/" DESTINATION ${CMAKE_INSTALL_LIBDIR} FILES_MATCHING PATTERN "libonnxruntime*.dylib")
else()
 install(DIRECTORY "${ORT_ROOT}/lib/" DESTINATION ${CMAKE_INSTALL_LIBDIR} FILES_MATCHING PATTERN "libonnxruntime*.so*")
endif()

option(CHELSEA_BUILD_NODE "Build Node N-API module" OFF)
if(CHELSEA_BUILD_NODE)
  set(NODE_ROOT "" CACHE PATH "Node.js install prefix (headers/lib for cross builds)")
  find_path(NODE_INCLUDE node_api.h HINTS "${NODE_ROOT}" PATH_SUFFIXES node include/node REQUIRED)
  add_library(chelsea_node MODULE node/addon.cpp)
  target_include_directories(chelsea_node PRIVATE ${NODE_INCLUDE})
  target_link_libraries(chelsea_node PRIVATE chelsea)
  if(WIN32)
    # The Windows Node zip ships node.lib at the package root (not lib/),
    # so search both suffixes; other platforms only use lib/ normally.
    find_library(NODE_LIBRARY NAMES node node_lib
        HINTS "${NODE_ROOT}" PATH_SUFFIXES lib "" REQUIRED)
    target_link_libraries(chelsea_node PRIVATE ${NODE_LIBRARY})
  endif()
  if(APPLE)
    # N-API symbols (napi_*) are provided by the host Node process when
    # the .node module is dlopen'ed; macOS does not ship a linkable
    # libnode for this. -undefined dynamic_lookup defers resolution to
    # load time (first revealed by the real darwin build in run
    # 50507641526; ELF permits undefined symbols by default).
    target_link_options(chelsea_node PRIVATE -undefined dynamic_lookup)
  endif()
  set_target_properties(chelsea_node PROPERTIES PREFIX "" SUFFIX ".node")
  if(_chelsea_origin)
    set_target_properties(chelsea_node PROPERTIES BUILD_RPATH "${_chelsea_origin}" INSTALL_RPATH "${_chelsea_origin}")
  endif()
  install(TARGETS chelsea_node LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR} RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR} ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR})
endif()

# JNI bridge for the Kotlin/Android binding (kotlin/JNI_ChelseaAudio.cpp).
# Desktop JVM builds need JAVA_HOME (jni.h). Android builds use the NDK
# toolchain sysroot jni.h instead of FindJNI (no JDK on the NDK path).
option(CHELSEA_BUILD_JNI "Build JNI bridge library" OFF)
if(CHELSEA_BUILD_JNI)
  set(_chelsea_jni_include "")
  if(ANDROID)
    if(EXISTS "${ANDROID_NDK}/toolchains/llvm/prebuilt/${ANDROID_HOST_TAG}/sysroot/usr/include/jni.h")
      set(_chelsea_jni_include "${ANDROID_NDK}/toolchains/llvm/prebuilt/${ANDROID_HOST_TAG}/sysroot/usr/include")
    elseif(EXISTS "${CMAKE_SYSROOT}/usr/include/jni.h")
      set(_chelsea_jni_include "${CMAKE_SYSROOT}/usr/include")
    endif()
    if(NOT _chelsea_jni_include)
      message(FATAL_ERROR "jni.h not found in the Android NDK sysroot; pass the NDK toolchain file (docs/distribution.md).")
    endif()
  else()
    find_package(JNI REQUIRED)
    set(_chelsea_jni_include ${JNI_INCLUDE_DIRS})
  endif()
  add_library(chelsea_jni SHARED kotlin/JNI_ChelseaAudio.cpp)
  target_include_directories(chelsea_jni PRIVATE include ${_chelsea_jni_include})
  target_link_libraries(chelsea_jni PRIVATE chelsea)
  if(_chelsea_origin)
    set_target_properties(chelsea_jni PROPERTIES BUILD_RPATH "${_chelsea_origin}" INSTALL_RPATH "${_chelsea_origin}")
  endif()
  install(TARGETS chelsea_jni LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR} RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR} ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR})
endif()

# C ABI registry/validation test (synthetic embeddings + public models).
add_executable(test_registry tests/test_registry.c)
target_link_libraries(test_registry PRIVATE chelsea)
install(TARGETS test_registry RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})

# Synthetic ISTFT round-trip (no fixture files required).
add_executable(test_istft_synthetic tests/test_istft_synthetic.cpp)
target_link_libraries(test_istft_synthetic PRIVATE chelsea_dsp)

# Embedding catalog/loader test (synthetic files only, no models needed).
add_executable(test_embedding_catalog tests/test_embedding_catalog.cpp)
target_include_directories(test_embedding_catalog PRIVATE include)
target_link_libraries(test_embedding_catalog PRIVATE chelsea)
target_compile_definitions(test_embedding_catalog PRIVATE CHELSEA_SOURCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}")
