#!/usr/bin/env bash
# Stage the five pinned ONNX models for chelsea-core 0.1.0 (models-v1
# release assets / local development staging) from their pinned
# upstream sources. They are NOT packed into the npm tarball.
#
# Model binaries are NOT committed to git (*.onnx is gitignored);
# this script recreates models/ reproducibly and verifies every pin
# in models/catalog.json. Sources (see docs/model-audit.md):
#   fbank/asr/gtm/dit  kiarina/MeanVC2-ONNX conversion graphs
#                      (Apache-2.0; conversions of ASLP-lab/MeanVC2
#                      revision 39cdd195... weights, also Apache-2.0)
#   freev              Bakerbunker/FreeV_Model_Logs checkpoint export
#                      (weights Apache-2.0 per HF model card)
# Vocos is intentionally not fetched (unused by Chelsea); the phase-3
# local dit/gtm variants are intentionally not used (undocumented
# fine-tune variant, see docs/model-audit.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/models"
mkdir -p "$DEST"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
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

KIARINA="https://huggingface.co/kiarina/MeanVC2-ONNX/resolve/main"
fetch_verify "$KIARINA/fbank.onnx" "$DEST/fbank.onnx" "ecbe193170abe98a8c0ba9299e8fe21b418145aca924e351c667b9257c3e28c8"
fetch_verify "$KIARINA/asr.onnx" "$DEST/asr.onnx" "27b03b3c64ef89d7d0b60e686b62f84ee5ef4f9ca943d1fab6def306721e33d9"
fetch_verify "$KIARINA/gtm.onnx" "$DEST/gtm.onnx" "f03ff1e9da3c373445f7518fa36fc99980fe4326447235fa89ea1923f57ee224"
fetch_verify "$KIARINA/dit.onnx" "$DEST/dit.onnx" "6e56208ad1de532ffac9c0fc622049049908096dabb1b9816e9ded45a505dce3"

# FreeV: the published checkpoint is a PyTorch file, not ONNX. The
# bundled freev.onnx is the existing ONNX export whose initializers
# were tensor-verified against freev_g_01000000 (see
# docs/model-audit.md). Re-exporting is out of scope for staging;
# fail loudly if the verified export is absent and no local copy is
# supplied via FREEV_ONNX_SRC.
FREEV_SHA="ace4b57404849c518fe0741522f1d55c2246541508c7493cf71b76b35fa7cc0a"
if [ -f "$DEST/freev.onnx" ] && [ "$(sha256_of "$DEST/freev.onnx")" = "$FREEV_SHA" ]; then
  echo "present and verified: freev.onnx"
elif [ -n "${FREEV_ONNX_SRC:-}" ] && [ -f "${FREEV_ONNX_SRC}" ]; then
  cp "${FREEV_ONNX_SRC}" "$DEST/freev.onnx"
  [ "$(sha256_of "$DEST/freev.onnx")" = "$FREEV_SHA" ] || { echo "FREEV_ONNX_SRC sha256 mismatch" >&2; exit 1; }
  echo "staged and verified: freev.onnx (from FREEV_ONNX_SRC)"
else
  echo "BLOCKER: freev.onnx (sha256 $FREEV_SHA) is not staged and no FREEV_ONNX_SRC was given." >&2
  echo "The upstream checkpoint freev_g_01000000 (sha256 a2e92b9cb1278f49d41c43f8e05f09f61757e257fc1e63d2f97f4c91f4d45b9c) is PyTorch-format; producing the verified ONNX export from it is a separate, documented step (docs/model-audit.md)." >&2
  exit 1
fi

node "$ROOT/scripts/audit-models.cjs" --write-sums
echo "bundled models staged under $DEST (see models/LICENSES.md)"
