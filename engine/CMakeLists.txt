cmake_minimum_required(VERSION 3.20)

project(Chelsea VERSION 2.9.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

find_package(Threads REQUIRED)

set(ORT_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/ort132" CACHE PATH "ONNX Runtime SDK")
add_library(onnxruntime SHARED IMPORTED)
if(WIN32)
 set_target_properties(onnxruntime PROPERTIES IMPORTED_LOCATION "${ORT_ROOT}/lib/onnxruntime.dll" IMPORTED_IMPLIB "${ORT_ROOT}/lib/onnxruntime.lib")
else()
 set_target_properties(onnxruntime PROPERTIES IMPORTED_LOCATION "${ORT_ROOT}/lib/libonnxruntime.so")
endif()

set_target_properties(onnxruntime PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES
        "${ORT_ROOT}/include"
)

add_executable(smoke tests/smoke.cpp)

target_include_directories(smoke PRIVATE
    deps/pocketfft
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
    deps/pocketfft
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
if(WIN32)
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
        "${CMAKE_CURRENT_SOURCE_DIR}/deps/rnnoise/.libs/librnnoise.a"
    INTERFACE_INCLUDE_DIRECTORIES
        "${CMAKE_CURRENT_SOURCE_DIR}/deps/rnnoise/include"
)

endif()

add_library(chelsea SHARED
    src/api.cpp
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

find_library(RUBBERBAND_LIBRARY rubberband REQUIRED)
find_path(RUBBERBAND_INCLUDE rubberband/rubberband-c.h REQUIRED)
include_directories(${RUBBERBAND_INCLUDE})
target_include_directories(chelsea PRIVATE ${RUBBERBAND_INCLUDE})
add_executable(test_audio_pipeline tests/test_audio_pipeline.cpp)
target_include_directories(test_audio_pipeline PRIVATE include)
target_link_libraries(test_audio_pipeline PRIVATE chelsea chelsea_dsp onnxruntime Threads::Threads ${RUBBERBAND_LIBRARY})

target_sources(chelsea PRIVATE src/audio_api.cpp)
target_link_libraries(chelsea PRIVATE ${RUBBERBAND_LIBRARY})

option(CHELSEA_BUILD_SERVER "Build native HTTP/WebSocket server" OFF)
if(CHELSEA_BUILD_SERVER)
  add_executable(chelsea-server server/main.cpp)
  target_include_directories(chelsea-server PRIVATE include ${CHELSEA_SERVER_INCLUDE})
  target_link_libraries(chelsea-server PRIVATE chelsea chelsea_dsp onnxruntime Threads::Threads ${RUBBERBAND_LIBRARY})
endif()

option(CHELSEA_BUILD_CLI "Build file CLI" ON)
if(CHELSEA_BUILD_CLI)
add_executable(chelsea-cli cli/main.cpp)
find_path(SNDFILE_INCLUDE sndfile.h REQUIRED)
find_path(SAMPLERATE_INCLUDE samplerate.h REQUIRED)
find_library(SNDFILE_LIBRARY NAMES sndfile libsndfile.so.1 REQUIRED)
find_library(SAMPLERATE_LIBRARY NAMES samplerate libsamplerate.so.0 REQUIRED)
target_include_directories(chelsea-cli PRIVATE ${SNDFILE_INCLUDE} ${SAMPLERATE_INCLUDE})
target_link_libraries(chelsea-cli PRIVATE chelsea ${SNDFILE_LIBRARY} ${SAMPLERATE_LIBRARY})

endif()
include(GNUInstallDirs)
install(TARGETS chelsea ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR} LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR} RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(FILES include/chelsea.h include/chelsea_audio.h include/chelsea_nr.h DESTINATION ${CMAKE_INSTALL_INCLUDEDIR}/chelsea)
if(CHELSEA_BUILD_CLI)
 install(TARGETS chelsea-cli RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
 set_target_properties(chelsea-cli PROPERTIES INSTALL_RPATH "$ORIGIN/../${CMAKE_INSTALL_LIBDIR}")
endif()
set_target_properties(chelsea PROPERTIES INSTALL_RPATH "$ORIGIN")
if(WIN32)
 install(FILES "${ORT_ROOT}/lib/onnxruntime.dll" DESTINATION ${CMAKE_INSTALL_BINDIR})
else()
 install(DIRECTORY "${ORT_ROOT}/lib/" DESTINATION ${CMAKE_INSTALL_LIBDIR} FILES_MATCHING PATTERN "libonnxruntime*.so*")
endif()

option(CHELSEA_BUILD_NODE "Build Node N-API module" OFF)
if(CHELSEA_BUILD_NODE)
  find_path(NODE_INCLUDE node_api.h PATH_SUFFIXES node REQUIRED)
  add_library(chelsea_node MODULE node/addon.cpp)
  target_include_directories(chelsea_node PRIVATE ${NODE_INCLUDE})
  target_link_libraries(chelsea_node PRIVATE chelsea)
  if(WIN32)
    find_library(NODE_LIBRARY node REQUIRED)
    target_link_libraries(chelsea_node PRIVATE ${NODE_LIBRARY})
  endif()
  set_target_properties(chelsea_node PROPERTIES PREFIX "" SUFFIX ".node" BUILD_RPATH "$ORIGIN")
endif()

# JNI bridge for the Kotlin/Android binding (kotlin/JNI_ChelseaAudio.cpp).
# Desktop JVM builds need JAVA_HOME (jni.h); Android builds need the NDK
# toolchain and are not exercised by this option on a host without an NDK.
option(CHELSEA_BUILD_JNI "Build JNI bridge library" OFF)
if(CHELSEA_BUILD_JNI)
  find_package(JNI REQUIRED)
  add_library(chelsea_jni SHARED kotlin/JNI_ChelseaAudio.cpp)
  target_include_directories(chelsea_jni PRIVATE include ${JNI_INCLUDE_DIRS})
  target_link_libraries(chelsea_jni PRIVATE chelsea)
  set_target_properties(chelsea_jni PROPERTIES BUILD_RPATH "$ORIGIN")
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
