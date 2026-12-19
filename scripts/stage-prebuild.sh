#!/usr/bin/env bash
# Stage a platform prebuild tree from a CMake build directory (phase 8).
#
# Copies the reviewed runtime binaries for one host platform into
#   prebuilds/<tag>/            (Node addon + libchelsea + companions), and
# optionally into a Python `chelsea_core/_native/` directory, dereferences
# symlinks, audits the result (scripts/audit-artifacts.cjs) and writes
# SHA256SUMS. No model weights or embeddings are ever copied.
#
# Usage:
#   scripts/stage-prebuild.sh --build-dir DIR --tag TAG [--ort-root DIR]
#       [--python-native DIR] [--with-jni]
#
# <tag> is the Node-style platform-arch directory name the loaders search
# for, e.g. linux-x64-glibc, linux-arm64-glibc, darwin-arm64, win32-x64.
#
# Pitch shifting uses Signalsmith Stretch/Linear (MIT, header-only,
# phase 10): it is compiled into libchelsea itself, so there is no
# companion pitch library to stage.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR=""
TAG=""
ORT_ROOT="$ROOT/engine/deps/ort132"
PYTHON_NATIVE=""
WITH_JNI=0

while [ $# -gt 0 ]; do
  case "$1" in
    --build-dir) BUILD_DIR="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --ort-root) ORT_ROOT="$2"; shift 2 ;;
    --python-native) PYTHON_NATIVE="$2"; shift 2 ;;
    --with-jni) WITH_JNI=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$BUILD_DIR" ] && [ -n "$TAG" ] || {
  echo "usage: $0 --build-dir DIR --tag TAG [--ort-root DIR] [--python-native DIR] [--with-jni]" >&2
  exit 2
}
case "$TAG" in
  linux-*|darwin-*|win32-*) ;;
  *) echo "refusing implausible platform tag: $TAG (expected linux-<arch>[-libc], darwin-<arch>, win32-<arch>)" >&2; exit 2 ;;
esac

OUT="$ROOT/prebuilds/$TAG"
mkdir -p "$OUT"

copy_one() { # copy_one SRC DESTDIR  (dereference, fail loudly if missing)
  [ -e "$1" ] || { echo "missing expected file: $1" >&2; exit 1; }
  cp -L "$1" "$2/"
  echo "staged $(basename "$1")"
}

find_in_build() { # find_in_build NAME -> path (build dir, install lib/bin, or VS Release/)
  local name="$1" d
  for d in "$BUILD_DIR" "$BUILD_DIR/lib" "$BUILD_DIR/bin" "$BUILD_DIR/Release" "$BUILD_DIR/Release/lib"; do
    if [ -e "$d/$name" ]; then echo "$d/$name"; return 0; fi
  done
  return 1
}

copy_build_file() { # copy_build_file NAME DESTDIR (required)
  local name="$1" dest="$2" src=""
  src="$(find_in_build "$name")" || { echo "missing expected build file: $name under $BUILD_DIR" >&2; exit 1; }
  copy_one "$src" "$dest"
}

copy_glob() { # copy_glob DESTDIR PATTERN... (each pattern: at least one match optional)
  local dest="$1"; shift
  local found=0
  for pat in "$@"; do
    # shellcheck disable=SC2086
    for f in $pat; do
      [ -e "$f" ] || continue
      cp -L "$f" "$dest/"
      echo "staged $(basename "$f")"
      found=1
    done
  done
  return 0
}

stage_libs() { # stage_libs DESTDIR
  local dest="$1"
  mkdir -p "$dest"
  case "$TAG" in
    win32-*)
      copy_build_file "chelsea.dll" "$dest"
      # Upstream ORT tree: lib/. CMake install tree: bin/ (RUNTIME dest).
      copy_glob "$dest" "$ORT_ROOT/lib/onnxruntime.dll" "$ORT_ROOT/bin/onnxruntime.dll" "$ORT_ROOT/lib/onnxruntime_providers_shared.dll" "$ORT_ROOT/bin/onnxruntime_providers_shared.dll"
      ;;
    darwin-*)
      copy_build_file "libchelsea.dylib" "$dest"
      # The Mach-O install name of libchelsea and the dependency recorded
      # in chelsea_node.node are both @rpath/libchelsea.2.dylib, so stage
      # that exact filename as a second copy (same bytes, no acoustic
      # change). Without it dyld cannot resolve the addon dependency.
      if find_in_build "libchelsea.2.dylib" >/dev/null; then
        copy_build_file "libchelsea.2.dylib" "$dest"
      else
        cp -L "$dest/libchelsea.dylib" "$dest/libchelsea.2.dylib"
        echo "staged libchelsea.2.dylib (copy of libchelsea.dylib)"
      fi
      copy_glob "$dest" "$ORT_ROOT/lib/libonnxruntime.dylib" "$ORT_ROOT/lib/libonnxruntime*.dylib" "$ORT_ROOT/lib/libonnxruntime_providers_shared.dylib"
      ;;
    linux-*)
      # Canonical SONAME file if present (libchelsea.so.2), else the plain name.
      # Prefer a `cmake --install` tree: only the installed libchelsea
      # carries the $ORIGIN INSTALL_RPATH (build-tree RUNPATHs embed
      # absolute ORT paths and are not relocatable). This script warns
      # when it detects an absolute RUNPATH in a staged Linux library.
      if find_in_build "libchelsea.so.2" >/dev/null; then
        copy_build_file "libchelsea.so.2" "$dest"
      else
        copy_build_file "libchelsea.so" "$dest"
      fi
      copy_glob "$dest" "$ORT_ROOT/lib/libonnxruntime.so.1" "$ORT_ROOT/lib/libonnxruntime_providers_shared.so"
      ;;
  esac
  if [ "$WITH_JNI" = "1" ]; then
    local jni=""
    for n in libchelsea_jni.so chelsea_jni.dll libchelsea_jni.dylib; do
      jni="$(find_in_build "$n" || true)"
      [ -n "$jni" ] && copy_one "$jni" "$dest"
    done
  fi
}

# Node addon (the .node module is named chelsea_node.node on all platforms).
if find_in_build "chelsea_node.node" >/dev/null; then
  copy_build_file "chelsea_node.node" "$OUT"
else
  echo "note: no chelsea_node.node under $BUILD_DIR (build with -DCHELSEA_BUILD_NODE=ON for a Node prebuild)" >&2
fi
stage_libs "$OUT"

# Relocatability guard (Linux): staged ELF libraries must not carry an
# absolute build-machine RUNPATH (e.g. /path/to/fetched-ort/lib).
case "$TAG" in
  linux-*)
    if command -v readelf >/dev/null 2>&1; then
      for f in "$OUT"/libchelsea.so* "$OUT"/chelsea_node.node; do
        [ -e "$f" ] || continue
        rp="$(readelf -d "$f" 2>/dev/null | grep -E 'RUNPATH|RPATH' || true)"
        case "$rp" in
          *'$ORIGIN'*|*"") ;;
          *) echo "WARNING: $f has non-\$ORIGIN RUNPATH/RPATH: $rp (stage from a cmake --install tree for a relocatable prebuild)" >&2 ;;
        esac
      done
    fi
    ;;
esac

if [ -n "$PYTHON_NATIVE" ]; then
  stage_libs "$PYTHON_NATIVE"
fi

# Audit + checksums (fails the stage on any forbidden file).
node "$ROOT/scripts/audit-artifacts.cjs" --write-sums "$OUT"
if [ -n "$PYTHON_NATIVE" ]; then
  node "$ROOT/scripts/audit-artifacts.cjs" --write-sums "$PYTHON_NATIVE"
fi
echo "staged prebuild for $TAG at $OUT"
ls -la "$OUT"
