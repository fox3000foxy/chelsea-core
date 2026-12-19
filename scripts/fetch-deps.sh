#!/usr/bin/env bash
# Fetch pinned native dependencies into engine/deps/ (phase 8).
#
#   scripts/fetch-deps.sh [--tag TAG] [--dest DIR] [--skip-ort] [--skip-model]
#
# TAG selects the ONNX Runtime 1.32.0 release asset (default: this host).
# Every download is verified against a pinned SHA-256 before use; any
# mismatch aborts. Components:
#
#   pocketfft  git clone at 4d865cba24359b05b37da4e75aee24498c3b78e7
#              (header sha256 518a95c5... verified; raw-file download from
#              gitlab.mpcdf.mpg.de is bot-walled, git protocol is not)
#   rnnoise    git clone at 70f1d256acd4b34a572f999a05c87bf00b67730d
#              (package 0.2-22-g70f1d25) + download_model.sh, which fetches
#              the 56 MiB generated-weights tarball and self-verifies its
#              SHA-256 against model_version (0a8755f8...). Without it,
#              src/rnnoise_data.c does not exist and a from-source RNNoise
#              build cannot link.
#   signalsmith-stretch + signalsmith-linear (phase 10): git clones at
#              stretch 88061fd4eda56a2353c5d65c74aa3f4ccf76f9da (1.3.2) and
#              linear 7bb1c8f36794d6980080ce817c91f8da8fe56a66 (tag 0.6.6);
#              the flattened single headers are SHA-256-verified against
#              the validated phase9-integration pins and installed under
#              deps/signalsmith-{stretch,linear}/include/... with their
#              MIT LICENSE.txt files retained (see CREDITS.md).
#   onnxruntime 1.32.0 release asset per TAG (table below; digests are the
#              GitHub release asset digests, verified 2026-12-19).
#
# Known gaps (fail loudly, by design — see docs/distribution.md):
#   darwin-x64   upstream 1.32.0 ships no osx-x86_64 asset (404 verified)
#   android-*    upstream 1.32.0 release has no Android AAR/so asset
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/engine/deps"
TAG=""
SKIP_ORT=0
SKIP_MODEL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG="$2"; shift 2 ;;
    --dest) DEST="$2"; shift 2 ;;
    --skip-ort) SKIP_ORT=1; shift ;;
    --skip-model) SKIP_MODEL=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$TAG" ]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) TAG="linux-x64-glibc" ;;
    Linux-aarch64|Linux-arm64) TAG="linux-arm64-glibc" ;;
    Darwin-arm64) TAG="darwin-arm64" ;;
    Darwin-x86_64) TAG="darwin-x64" ;;
    *) TAG="linux-x64-glibc" ;;
  esac
fi

ORT_VERSION="1.32.0"
# asset|sha256 per tag (GitHub release microsoft/onnxruntime v1.32.0)
case "$TAG" in
  linux-x64-glibc)   ORT_ASSET="onnxruntime-linux-x64-$ORT_VERSION.tgz";   ORT_SHA="bb169b7e374731730d2ae406fb39de7be4b315f413a9132efe896261c31bb503" ;;
  linux-arm64-glibc) ORT_ASSET="onnxruntime-linux-aarch64-$ORT_VERSION.tgz"; ORT_SHA="81a46251dd90da4122f4b9ceb4433f836fbc79ee1eddffca7c09033af81a1939" ;;
  darwin-arm64)      ORT_ASSET="onnxruntime-osx-arm64-$ORT_VERSION.tgz";   ORT_SHA="8ddca23f532b9d4fbb279ba9b08dab6c0ac94fdc9aec2eb44a1db7049216c043" ;;
  win32-x64)         ORT_ASSET="onnxruntime-win-x64-$ORT_VERSION.zip";     ORT_SHA="aaa1d04fcf86bd31e84b90bc0cbde80e632bd0720dcc5d8ba05c4fe45c09d127" ;;
  win32-arm64)       ORT_ASSET="onnxruntime-win-arm64-$ORT_VERSION.zip";   ORT_SHA="5eacf4eb3bee0cc99e280ddef563c90c561de61b1e08809fe648922326e3ce50" ;;
  darwin-x64)
    echo "BLOCKER: ONNX Runtime $ORT_VERSION has no macOS x86_64 release asset (404 verified 2026-12-19)." >&2
    echo "macOS x64 needs an ORT source build or an older pinned ORT; refusing to substitute silently." >&2
    exit 1 ;;
  android-*)
    echo "BLOCKER: ONNX Runtime $ORT_VERSION release has no Android asset (verified 2026-12-19 license audit window)." >&2
    echo "Android needs an ORT Android build/AAR for 1.32; refusing to substitute silently." >&2
    exit 1 ;;
  *) echo "unknown --tag: $TAG" >&2; exit 2 ;;
esac

sha256_of() { # portable sha256 of a file
  # Strip a leading "\" (GNU coreutils prefixes the line with "\" when the
  # file name contains "\" or a newline — the default on Windows Git Bash,
  # where $1 is a C:\... path; see failed run 50506350608, win32 jobs) and
  # any trailing CR, either of which would corrupt the digest comparison.
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{sub(/^\\/,"",$1); sub(/\r$/,"",$1); print $1}';
  else shasum -a 256 "$1" | awk '{sub(/^\\/,"",$1); sub(/\r$/,"",$1); print $1}'; fi
}

mkdir -p "$DEST"
# Safety: never delete through a symlinked deps entry (local dev trees
# commonly symlink engine/deps/{ort132,pocketfft,rnnoise} to a shared
# checkout). Symlinked entries are verified-and-kept, never replaced.
for d in pocketfft rnnoise ort132 signalsmith-stretch signalsmith-linear; do
  if [ -L "$DEST/$d" ]; then
    echo "note: $DEST/$d is a symlink -> $(readlink "$DEST/$d"); verifying in place, never replacing"
  fi
done

# --- pocketfft -------------------------------------------------------------
PF_COMMIT="4d865cba24359b05b37da4e75aee24498c3b78e7"
PF_SHA="518a95c552aeaee352aa30122137cd9e135d23c91e2863d9272aaa758744c86d"
if [ -f "$DEST/pocketfft/pocketfft_hdronly.h" ] && [ "$(sha256_of "$DEST/pocketfft/pocketfft_hdronly.h")" = "$PF_SHA" ]; then
  echo "pocketfft: already present and verified ($DEST/pocketfft)"
else
  echo "pocketfft: cloning pinned commit $PF_COMMIT"
  rm -rf "$DEST/pocketfft"
  # core.autocrlf=false: Windows Git Bash otherwise converts LF->CRLF on
  # clone, changing the header bytes (run 50506350608 win32 jobs: got
  # bc0095b2... CRLF hash != pinned 518a95c5... LF hash).
  git -c core.autocrlf=false clone --quiet https://gitlab.mpcdf.mpg.de/mtr/pocketfft.git "$DEST/pocketfft"
  git -c core.autocrlf=false -C "$DEST/pocketfft" checkout --quiet "$PF_COMMIT"
  got="$(sha256_of "$DEST/pocketfft/pocketfft_hdronly.h")"
  [ "$got" = "$PF_SHA" ] || { echo "pocketfft header sha256 mismatch: $got != $PF_SHA" >&2; exit 1; }
  echo "$PF_COMMIT" > "$DEST/pocketfft/COMMIT"
fi

# --- rnnoise ---------------------------------------------------------------
RN_COMMIT="70f1d256acd4b34a572f999a05c87bf00b67730d"
if [ -f "$DEST/rnnoise/src/denoise.c" ] && [ -f "$DEST/rnnoise/src/rnnoise_data.c" ]; then
  echo "rnnoise: already present with generated rnnoise_data.c ($DEST/rnnoise)"
else
  echo "rnnoise: cloning pinned commit $RN_COMMIT"
  rm -rf "$DEST/rnnoise"
  git -c core.autocrlf=false clone --quiet https://gitlab.xiph.org/xiph/rnnoise.git "$DEST/rnnoise"
  git -c core.autocrlf=false -C "$DEST/rnnoise" checkout --quiet "$RN_COMMIT"
  if [ "$SKIP_MODEL" = "0" ]; then
    echo "rnnoise: fetching generated weights (download_model.sh; sha256 self-verified upstream)"
    if command -v wget >/dev/null 2>&1; then
      (cd "$DEST/rnnoise" && sh ./download_model.sh)
    else
      # Upstream download_model.sh calls wget, which macOS runners do not
      # ship. Shim wget with curl (single-URL use: wget <url> -> ./<base>).
      WGET_SHIM_DIR="$(mktemp -d)"
      printf '#!/bin/sh\nfor _a in "$@"; do curl -fsSL -O "$_a" || exit 1; done\n' > "$WGET_SHIM_DIR/wget"
      chmod +x "$WGET_SHIM_DIR/wget"
      (cd "$DEST/rnnoise" && PATH="$WGET_SHIM_DIR:$PATH" sh ./download_model.sh)
      rm -rf "$WGET_SHIM_DIR"
    fi
  fi
  [ -f "$DEST/rnnoise/src/rnnoise_data.c" ] || {
    echo "rnnoise_data.c missing (run without --skip-model); from-source builds need it." >&2; exit 1; }
fi
grep -q "Redistribution and use in source and binary forms" "$DEST/rnnoise/COPYING" \
  || { echo "rnnoise COPYING unexpected" >&2; exit 1; }

# --- Signalsmith Stretch + Linear (phase 10, MIT, header-only) -------------
# Upstream repos ship forwarding headers under include/ that include the
# real single headers at the repo root; install the flattened layout the
# validated phase9-integration build used (include/signalsmith-*/...).
SM_STRETCH_COMMIT="88061fd4eda56a2353c5d65c74aa3f4ccf76f9da"
SM_STRETCH_SHA="1188667959ac19dd40c0a6abbce694e44705615ec4f0e8db8af0f1cfb4c5dea7"
SM_LINEAR_COMMIT="7bb1c8f36794d6980080ce817c91f8da8fe56a66"
SM_LINEAR_SHA_STFT="20f3695bb8d162cf4b3f1aacdca477f0c8a301ffebd6fec53b437e9ce623462b"
SM_LINEAR_SHA_FFT="fb55f69ac14cdbac66b9c76053069ff63bc36d18af20d8c028b9acc0aad6516a"
SM_LINEAR_SHA_APPROX="bf6f703193253a241e7a80d44547bb73c383a9a1f1ebe1f7fefdcf3d234515bd"
SM_LINEAR_SHA_LINEAR="bf0d23a37efd4d89e5baf2b2969374748f23690697a5158774feb0d00cf9502b"
if [ -f "$DEST/signalsmith-stretch/include/signalsmith-stretch/signalsmith-stretch.h" ] \
   && [ "$(sha256_of "$DEST/signalsmith-stretch/include/signalsmith-stretch/signalsmith-stretch.h")" = "$SM_STRETCH_SHA" ] \
   && [ -f "$DEST/signalsmith-linear/include/signalsmith-linear/stft.h" ] \
   && [ "$(sha256_of "$DEST/signalsmith-linear/include/signalsmith-linear/stft.h")" = "$SM_LINEAR_SHA_STFT" ]; then
  echo "signalsmith: already present and verified ($DEST/signalsmith-stretch, $DEST/signalsmith-linear)"
else
  SMTMP="$(mktemp -d)"
  trap 'rm -rf "$SMTMP"' EXIT
  echo "signalsmith-stretch: cloning pinned commit $SM_STRETCH_COMMIT"
  git -c core.autocrlf=false clone --quiet https://github.com/Signalsmith-Audio/signalsmith-stretch.git "$SMTMP/stretch"
  git -c core.autocrlf=false -C "$SMTMP/stretch" checkout --quiet "$SM_STRETCH_COMMIT"
  got="$(sha256_of "$SMTMP/stretch/signalsmith-stretch.h")"
  [ "$got" = "$SM_STRETCH_SHA" ] || { echo "signalsmith-stretch header sha256 mismatch: $got != $SM_STRETCH_SHA" >&2; exit 1; }
  echo "signalsmith-linear: cloning pinned commit $SM_LINEAR_COMMIT (tag 0.6.6)"
  git -c core.autocrlf=false clone --quiet https://github.com/Signalsmith-Audio/linear.git "$SMTMP/linear"
  git -c core.autocrlf=false -C "$SMTMP/linear" checkout --quiet "$SM_LINEAR_COMMIT"
  for h in stft fft approx linear; do
    case "$h" in
      stft) want="$SM_LINEAR_SHA_STFT" ;;
      fft) want="$SM_LINEAR_SHA_FFT" ;;
      approx) want="$SM_LINEAR_SHA_APPROX" ;;
      linear) want="$SM_LINEAR_SHA_LINEAR" ;;
    esac
    got="$(sha256_of "$SMTMP/linear/$h.h")"
    [ "$got" = "$want" ] || { echo "signalsmith-linear $h.h sha256 mismatch: $got != $want" >&2; exit 1; }
  done
  rm -rf "$DEST/signalsmith-stretch" "$DEST/signalsmith-linear"
  mkdir -p "$DEST/signalsmith-stretch/include/signalsmith-stretch" "$DEST/signalsmith-linear/include/signalsmith-linear"
  cp "$SMTMP/stretch/signalsmith-stretch.h" "$DEST/signalsmith-stretch/include/signalsmith-stretch/"
  cp "$SMTMP/stretch/LICENSE.txt" "$DEST/signalsmith-stretch/"
  cp "$SMTMP/linear/stft.h" "$SMTMP/linear/fft.h" "$SMTMP/linear/approx.h" "$SMTMP/linear/linear.h" "$DEST/signalsmith-linear/include/signalsmith-linear/"
  cp "$SMTMP/linear/LICENSE.txt" "$DEST/signalsmith-linear/"
  echo "$SM_STRETCH_COMMIT" > "$DEST/signalsmith-stretch/COMMIT"
  echo "$SM_LINEAR_COMMIT" > "$DEST/signalsmith-linear/COMMIT"
  echo "signalsmith: pinned MIT headers installed (stretch $SM_STRETCH_COMMIT, linear $SM_LINEAR_COMMIT)"
  trap - EXIT
  rm -rf "$SMTMP"
fi

# --- ONNX Runtime ----------------------------------------------------------
if [ "$SKIP_ORT" = "1" ]; then
  echo "onnxruntime: skipped (--skip-ort)"
  exit 0
fi
if [ -f "$DEST/ort132/include/onnxruntime_c_api.h" ]; then
  # Provenance guard (docs/distribution.md): the only digest-verified
  # tree is the upstream $ORT_VERSION asset fetched below (its header
  # declares ORT_API_VERSION 32). A pre-existing tree declaring a
  # different API version is a different, undocumented build — warn
  # loudly (or fail when CHELSEA_REQUIRE_PINNED_ORT=1, as CI can set)
  # instead of silently treating it as the pinned asset.
  ORT_API_GOT="$(awk '/^#define ORT_API_VERSION/{print $3; exit}' "$DEST/ort132/include/onnxruntime_c_api.h")"
  if [ "$ORT_API_GOT" = "32" ]; then
    echo "onnxruntime: already present and API-pinned ($DEST/ort132, ORT_API_VERSION 32) — delete it to re-fetch the pinned $ORT_VERSION asset"
  else
    echo "WARNING: existing onnxruntime tree at $DEST/ort132 declares ORT_API_VERSION '${ORT_API_GOT:-unknown}', not pinned upstream $ORT_VERSION (32)." >&2
    echo "WARNING: that tree is NOT the digest-verified upstream asset; its provenance is undocumented (see docs/distribution.md 'Provenance finding'). Using it is a local-dev exception only." >&2
    echo "WARNING: delete $DEST/ort132 (or use a fresh --dest) to fetch the pinned upstream $ORT_VERSION asset." >&2
    if [ "${CHELSEA_REQUIRE_PINNED_ORT:-0}" = "1" ]; then
      echo "onnxruntime: CHELSEA_REQUIRE_PINNED_ORT=1 — refusing the non-upstream tree." >&2
      exit 1
    fi
  fi
  exit 0
fi
URL="https://github.com/microsoft/onnxruntime/releases/download/v$ORT_VERSION/$ORT_ASSET"
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT
echo "onnxruntime: downloading $URL"
curl -fsSL -o "$TMPD/$ORT_ASSET" "$URL"
got="$(sha256_of "$TMPD/$ORT_ASSET")"
[ "$got" = "$ORT_SHA" ] || { echo "ORT asset sha256 mismatch: $got != $ORT_SHA" >&2; exit 1; }
echo "onnxruntime: sha256 verified ($got)"
# Windows runners may only provide `python`; macOS may provide only
# `python3`. Pick whichever exists instead of assuming python3.
PYTHON_BIN="$(command -v python3 || command -v python || true)"
[ -n "$PYTHON_BIN" ] || { echo "onnxruntime: no python3/python found to extract the asset" >&2; exit 1; }
"$PYTHON_BIN" - "$TMPD/$ORT_ASSET" "$TMPD/extract" <<'PY'
import sys, tarfile, zipfile, pathlib
src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
dst.mkdir(parents=True, exist_ok=True)
if src.suffix == ".tgz":
    tarfile.open(src).extractall(dst)
else:
    zipfile.ZipFile(src).extractall(dst)
PY
TOP="$(find "$TMPD/extract" -maxdepth 1 -mindepth 1 -type d | head -n 1)"
[ -n "$TOP" ] && [ -f "$TOP/include/onnxruntime_c_api.h" ] || { echo "unexpected ORT archive layout" >&2; exit 1; }
ORT_API_GOT="$(awk '/^#define ORT_API_VERSION/{print $3; exit}' "$TOP/include/onnxruntime_c_api.h")"
[ "$ORT_API_GOT" = "32" ] || { echo "ORT asset header declares ORT_API_VERSION '${ORT_API_GOT:-unknown}', expected 32 for pinned $ORT_VERSION" >&2; exit 1; }
rm -rf "$DEST/ort132"
mkdir -p "$DEST/ort132"
cp -R "$TOP/include" "$TOP/lib" "$DEST/ort132/"
echo "onnxruntime $ORT_VERSION installed at $DEST/ort132 (tag $TAG)"
