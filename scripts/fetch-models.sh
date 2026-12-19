#!/usr/bin/env bash
# Stage the five pinned ONNX models for chelsea-core 0.1.0 from the
# GitHub release `models-v1` (release assets; they are NOT packed into
# the npm tarball). Every file is verified against the pinned SHA-256
# in models/catalog.json before use; any mismatch aborts.
#
#   scripts/fetch-models.sh
#
# The release base URL defaults to the catalog download URL and can be
# overridden with $CHELSEA_MODELS_BASE_URL (same override the runtime
# downloader honours). Model binaries are NOT committed to git
# (*.onnx is gitignored); this script recreates models/ reproducibly.
# Provenance of each asset (upstream conversions + licenses) is in
# models/catalog.json and docs/model-audit.md — notably freev.onnx is
# the verified ONNX export of Bakerbunker/FreeV_Model_Logs checkpoint
# freev_g_01000000, shipped as a release asset, so no local
# FREEV_ONNX_SRC staging step is needed any more (the override is
# still honoured for freev.onnx when explicitly set).
# Vocos is intentionally not fetched (unused by Chelsea); the phase-3
# local dit/gtm variants are intentionally not used (undocumented
# fine-tune variant, see docs/model-audit.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/models"
mkdir -p "$DEST"

sha256_of() {
  # Strip a leading "\" (GNU coreutils escape prefix for file names
  # containing "\" — Windows Git Bash) and any trailing CR.
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{sub(/^\\/,"",$1); sub(/\r$/,"",$1); print $1}';
  else shasum -a 256 "$1" | awk '{sub(/^\\/,"",$1); sub(/\r$/,"",$1); print $1}'; fi
}

fetch_verify() { # URL DESTFILE PINNED_SHA256
  local url="$1" dest="$2" want="$3" got=""
  if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$want" ]; then
    echo "present and verified: $(basename "$dest")"
    return 0
  fi
  echo "downloading $(basename "$dest") from $url"
  curl -fsSL -o "$dest.tmp" "$url"
  got="$(sha256_of "$dest.tmp")"
  [ "$got" = "$want" ] || { echo "sha256 mismatch for $(basename "$dest"): got $got want $want" >&2; rm -f "$dest.tmp"; exit 1; }
  mv "$dest.tmp" "$dest"
  echo "staged and verified: $(basename "$dest")"
}

BASE_URL="${CHELSEA_MODELS_BASE_URL:-https://github.com/fox3000foxy/chelsea-core/releases/download/models-v1}"
BASE_URL="${BASE_URL%/}"

# Pinned SHA-256s = models/catalog.json (models-v1 release assets,
# verified against the actual release download 2026-12-19).
fetch_verify "$BASE_URL/fbank.onnx" "$DEST/fbank.onnx" "ecbe193170abe98a8c0ba9299e8fe21b418145aca924e351c667b9257c3e28c8"
fetch_verify "$BASE_URL/asr.onnx" "$DEST/asr.onnx" "27b03b3c64ef89d7d0b60e686b62f84ee5ef4f9ca943d1fab6def306721e33d9"
fetch_verify "$BASE_URL/gtm.onnx" "$DEST/gtm.onnx" "f03ff1e9da3c373445f7518fa36fc99980fe4326447235fa89ea1923f57ee224"
fetch_verify "$BASE_URL/dit.onnx" "$DEST/dit.onnx" "6e56208ad1de532ffac9c0fc622049049908096dabb1b9816e9ded45a505dce3"

FREEV_SHA="ace4b57404849c518fe0741522f1d55c2246541508c7493cf71b76b35fa7cc0a"
if [ -f "$DEST/freev.onnx" ] && [ "$(sha256_of "$DEST/freev.onnx")" = "$FREEV_SHA" ]; then
  echo "present and verified: freev.onnx"
elif [ -n "${FREEV_ONNX_SRC:-}" ] && [ -f "${FREEV_ONNX_SRC}" ]; then
  cp "${FREEV_ONNX_SRC}" "$DEST/freev.onnx"
  [ "$(sha256_of "$DEST/freev.onnx")" = "$FREEV_SHA" ] || { echo "FREEV_ONNX_SRC sha256 mismatch" >&2; exit 1; }
  echo "staged and verified: freev.onnx (from FREEV_ONNX_SRC)"
else
  fetch_verify "$BASE_URL/freev.onnx" "$DEST/freev.onnx" "$FREEV_SHA"
fi

node "$ROOT/scripts/audit-models.cjs" --write-sums
echo "bundled models staged under $DEST (see models/LICENSES.md)"
