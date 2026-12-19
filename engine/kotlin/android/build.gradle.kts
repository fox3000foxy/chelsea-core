// Chelsea Core — Android library skeleton (phase 8, UNTESTED locally).
//
// This is the packaging shape for the Kotlin/JNI binding on Android
// (arm64-v8a only at this time; see ../docs/distribution.md for why no
// other ABI or APK/AAB is claimed yet). It has NOT been run on this host:
// an Android build still needs (a) an Android ONNX Runtime 1.32.0 .so
// set and (b) this Gradle file wired into a real Android app/library
// module. (Pitch shifting is Signalsmith, header-only/MIT since phase
// 10 — no cross-built pitch library is needed.) The Kotlin sources
// themselves compile and run on the host JVM via libchelsea_jni
// (validated again in phase 10); that is not an Android build.
//
// Native build: the NDK CMake toolchain drives ../../CMakeLists.txt
// with CHELSEA_BUILD_JNI=ON. The companion libraries (libchelsea.so,
// libonnxruntime.so) must be staged next to
// libchelsea_jni.so under src/main/jniLibs/arm64-v8a/ before packaging
// (scripts/stage-prebuild.sh --with-jni does this for a desktop-style
// staging tree; copy its arm64-v8a output here). Kotlin then loads via
// System.loadLibrary("chelsea_jni") (see ../ChelseaAudio.kt).
//
// Replace the two <...> placeholders with your pinned, checksummed
// cross-built prefixes before attempting a build. Nothing downloads
// or publishes from this file.

plugins {
    id("com.android.library")
    kotlin("android")
}

android {
    namespace = "chelsea.core"
    compileSdk = 36
    ndkVersion = "27.1.12297006"

    defaultConfig {
        minSdk = 26
        ndk {
            abiFilters += "arm64-v8a"
        }
        externalNativeBuild {
            cmake {
                arguments += listOf(
                    "-DCHELSEA_BUILD_NODE=OFF",
                    "-DCHELSEA_BUILD_CLI=OFF",
                    "-DCHELSEA_BUILD_SERVER=OFF",
                    "-DCHELSEA_BUILD_JNI=ON",
                    "-DCHELSEA_RNNOISE_FROM_SOURCE=ON",
                    // "-DORT_ROOT=<android-ort-1.32.0-prefix>",
                    // "-DSIGNALSMITH_STRETCH_ROOT=<pinned-headers-dir>",
                    // "-DSIGNALSMITH_LINEAR_ROOT=<pinned-headers-dir>",
                )
            }
        }
    }

    sourceSets {
        getByName("main") {
            java.srcDirs("../../") // ChelseaAudio.kt / EmbeddingCatalog.kt live in engine/kotlin/
            jniLibs.srcDirs("src/main/jniLibs")
        }
    }

    externalNativeBuild {
        cmake {
            path = file("../../CMakeLists.txt")
        }
    }
}

dependencies {
    implementation(kotlin("stdlib"))
}
