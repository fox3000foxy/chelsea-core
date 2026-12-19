#!/usr/bin/env bash
# Adapted from itsrealfortune/module-template scripts/publish-package.sh
# (MIT License, Copyright (c) 2026 itsrealfortune - see THIRD_PARTY_NOTICES.md).
#
# Chelsea release flow (universal single-package layout):
#   * this script NEVER runs npm publish locally. It validates the exact
#     commit, creates and pushes the single annotated tag v<version>
#     embedding source_run_id, source_sha and release_sha, then creates
#     the GitHub release for that tag with the same metadata in its
#     body. The release published event then triggers publish.yml
#     automatically: no extra manual publish command in the normal
#     flow, no native recompilation, and no separate dry-run workflow.
#     Publishing itself happens only in GitHub Actions via OIDC trusted
#     publishing (no npm token), for the one chelsea-core package,
#     assembled in CI and tied to the verified native-v1 release
#     assets (rebuilt from the source run artifacts and hash-checked
#     against native/catalog.json before any upload). Manual dispatch
#     from main with an explicit release_tag remains available for
#     dry-run rehearsal and for recovery of releases whose tag
#     annotation predates the metadata lines above; the workflow
#     fails closed whenever the metadata is missing or inconsistent.
#   * the source run is explicit, never implicit: pass --source-run-id
#     (or CHELSEA_SOURCE_RUN_ID) for a successful native-distribution
#     run. scripts/verify-native-reuse.cjs fails closed unless that
#     run is a completed success of the correct workflow at the
#     source SHA, the source SHA is the release commit or an ancestor
#     of it, every changed file is in the exact reuse allowlist for
#     this release, the native input fingerprint (actual compile/
#     staging inputs only; the JS loader under lib/ is excluded) is
#     unchanged, and the release package.json satisfies the
#     universal-package contract. For 0.1.2 the verified source is
#     run 50512867211 at cafbd22; the five native prebuilds are
#     reused from it without recompilation, and their archives are
#     the pinned native-v1 release assets. The publish workflow
#     records both source and release SHAs.
#   * a deliberate acknowledgement gate (CHELSEA_PUBLISH_GATE=acknowledged)
#     is required for the real mode, so publication is always a reviewed
#     human action, never a side effect of pushing code.
#   * --dry-run validates everything it can (clean tree, version and
#     universal-package contract, pack audit, duplicate tag, npm and
#     models-v1/native-v1 checks) and creates nothing: no tag, no
#     release, no publish.
#   * an existing tag or an already published chelsea-core npm
#     version is refused, never deleted and republished. Bump the
#     version instead (0.1.2 exists because the immutable v0.1.1 tag
#     still describes the abandoned six-package layout).
#
# Usage:
#   bash scripts/publish-package.sh --dry-run --source-run-id 50512867211
#   CHELSEA_PUBLISH_GATE=acknowledged bash scripts/publish-package.sh --source-run-id 50512867211
# Optional: --source-sha SHA (defaults to the verified run head SHA),
# or CHELSEA_SOURCE_RUN_ID / CHELSEA_SOURCE_SHA environment variables.
set -euo pipefail

DRY_RUN=0
SOURCE_RUN_ID_INPUT="${CHELSEA_SOURCE_RUN_ID:-}"
SOURCE_SHA_INPUT="${CHELSEA_SOURCE_SHA:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --source-run-id)
      [[ $# -ge 2 ]] || { echo "Error: --source-run-id requires a value (try --help)" >&2; exit 2; }
      SOURCE_RUN_ID_INPUT="$2"; shift 2 ;;
    --source-sha)
      [[ $# -ge 2 ]] || { echo "Error: --source-sha requires a value (try --help)" >&2; exit 2; }
      SOURCE_SHA_INPUT="$2"; shift 2 ;;
    -h|--help)
      echo "usage: $0 [--dry-run] --source-run-id ID [--source-sha SHA]"
      echo "  --dry-run          validate only; create no tag, release or publish"
      echo "  --source-run-id ID successful native-distribution run to reuse (required in real mode)"
      echo "  --source-sha SHA   expected head SHA of that run (verified against gh when set)"
      echo "  (real mode) requires CHELSEA_PUBLISH_GATE=acknowledged"
      echo "  CHELSEA_SOURCE_RUN_ID / CHELSEA_SOURCE_SHA are accepted as fallbacks."
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1 (try --help)" >&2
      exit 2
      ;;
  esac
done

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Error: this command must run inside a git repository."
  exit 1
fi
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

fail() {
  echo "Error: $*" >&2
  exit 1
}

warn() {
  echo "Warning: $*" >&2
}

if [[ "$DRY_RUN" != "1" && "${CHELSEA_PUBLISH_GATE:-}" != "acknowledged" ]]; then
  echo "Error: npm publication requires a deliberate acknowledgement."
  echo "License: MIT Copyright (c) 2026 fox3000foxy (LICENSE) - confirmed."
  echo "First rehearse without side effects:"
  echo "  bash scripts/publish-package.sh --dry-run"
  echo "Then, after reviewing the exact commit and CI results:"
  echo "  CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package"
  exit 1
fi
if [[ "$DRY_RUN" == "1" ]]; then
  echo "Dry run: validating only. No tag, release or npm publish will happen."
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean. Commit or stash your changes first." >&2
  git status --short >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
[[ -n "$VERSION" ]] || fail "package.json version is empty."
TAG="v${VERSION}"
HEAD_SHA="$(git rev-parse HEAD)"
echo "Version ${VERSION} (tag ${TAG}) at commit ${HEAD_SHA}"

# Universal-package contract (root package.json and both catalogs) and
# the pack audit must pass before anything is tagged.
node scripts/assemble-release.cjs --check-only
node scripts/prepack-audit.cjs --check-only

# Duplicate tag check (local and remote). A dry run reports the same
# refusal as the real mode so the sandbox rehearsal is faithful.
if git fetch --tags --quiet 2>/dev/null; then
  :
else
  warn "git fetch --tags failed; continuing with local and ls-remote tag checks."
fi
TAG_EXISTS_LOCAL="false"
TAG_EXISTS_REMOTE="false"
if git rev-parse --verify --quiet "refs/tags/${TAG}" >/dev/null; then
  TAG_EXISTS_LOCAL="true"
fi
if git ls-remote --tags origin "refs/tags/${TAG}" 2>/dev/null | grep -q .; then
  TAG_EXISTS_REMOTE="true"
fi
if [[ "${TAG_EXISTS_LOCAL}" == "true" || "${TAG_EXISTS_REMOTE}" == "true" ]]; then
  echo "Error: tag ${TAG} already exists (local=${TAG_EXISTS_LOCAL}, remote=${TAG_EXISTS_REMOTE})." >&2
  echo "Refusing to delete or republish an existing release/tag." >&2
  echo "Bump the version in package.json to cut a new release instead." >&2
  exit 1
fi

# Release-commit checks. The tag must point at the exact release
# commit; the native artifacts may come from an explicitly selected
# source run at an ancestor (verified below and again in CI).
BRANCH="$(git branch --show-current)"
if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$BRANCH" != "main" ]]; then
    warn "dry run on branch '${BRANCH:-<detached>}'; the real mode requires main."
  fi
else
  [[ "$BRANCH" == "main" ]] || fail "real mode must run from branch main (current: ${BRANCH:-<detached>})."
  git fetch origin main --quiet || fail "git fetch origin main failed; cannot verify the exact commit is pushed."
  ORIGIN_MAIN="$(git rev-parse origin/main)"
  [[ "$HEAD_SHA" == "$ORIGIN_MAIN" ]] || fail "HEAD ${HEAD_SHA} is not origin/main (${ORIGIN_MAIN}); push the exact commit first."
fi

# Already-published npm versions are refused for every package. A 404
# from the registry means the version is free; any other failure is a
# hard stop in real mode and a warning in dry-run mode.
npm_version_state() { # prints exists|free|unknown
  local name="$1" err_file out
  err_file="$(mktemp)"
  if out="$(npm view "${name}@${VERSION}" version 2>"$err_file")"; then
    if [[ "$out" == "$VERSION" ]]; then echo exists; else echo unknown; fi
  elif grep -q "E404" "$err_file"; then
    echo free
  else
    echo unknown
  fi
  rm -f "$err_file"
}
for pkg_name in chelsea-core; do
  state="$(npm_version_state "$pkg_name")"
  case "$state" in
    exists)
      fail "${pkg_name}@${VERSION} already exists on npm. Refusing to republish; bump the version instead."
      ;;
    free) ;;
    *)
      if [[ "$DRY_RUN" == "1" ]]; then
        warn "could not verify npm state for ${pkg_name}@${VERSION} (network or auth); dry run continues."
      else
        fail "could not verify npm state for ${pkg_name}@${VERSION}; refusing to tag without registry certainty."
      fi
      ;;
  esac
done

# models-v1 release assets must exist with the catalog sizes. The five
# ONNX files are GitHub release assets only; they never enter npm.
check_models_v1() {
  command -v gh >/dev/null 2>&1 || return 1
  gh auth status >/dev/null 2>&1 || return 1
  local assets expected f size
  assets="$(gh api "repos/fox3000foxy/chelsea-core/releases/tags/models-v1" --jq '.assets[] | [.name, .size] | @tsv' 2>/dev/null)" || return 1
  expected="$(node -e "const c=require('./models/catalog.json'); for (const m of c.models) console.log(m.file+'\t'+m.bytes)")"
  while IFS=$'\t' read -r f size; do
    if ! printf '%s\n' "$assets" | grep -qx "${f}"$'\t'"${size}"; then
      echo "models-v1 asset ${f} (${size} bytes) missing or size-mismatched" >&2
      return 1
    fi
  done <<< "$expected"
  return 0
}
if check_models_v1; then
  echo "models-v1 release assets verified against models/catalog.json."
else
  if [[ "$DRY_RUN" == "1" ]]; then
    warn "could not verify models-v1 assets via gh (not installed, not authenticated, or release missing); dry run continues. Real mode requires: gh auth login, then the assets must match the catalog."
  else
    fail "models-v1 verification failed. Run 'gh auth login' and confirm the models-v1 release carries all five catalog assets (docs/release-models.md), then retry."
  fi
fi

# native-v1 release assets must exist with the catalog sizes/digests.
# The five chelsea-native-<tag>.tar.gz archives are GitHub release
# assets only; they never enter npm. The publish workflow rebuilds
# them from the verified source run and hash-checks them against
# native/catalog.json before uploading any missing asset.
check_native_v1() {
  command -v gh >/dev/null 2>&1 || return 1
  gh auth status >/dev/null 2>&1 || return 1
  local assets expected f size digest
  assets="$(gh api "repos/fox3000foxy/chelsea-core/releases/tags/native-v1" --jq '.assets[] | [.name, .size, .digest] | @tsv' 2>/dev/null)" || return 1
  expected="$(node -e "const c=require('./native/catalog.json'); for (const [tag,p] of Object.entries(c.platforms)) console.log(p.asset+'\t'+p.bytes+'\t'+p.sha256)")"
  while IFS=$'\t' read -r f size digest; do
    if ! printf '%s\n' "$assets" | grep -qx "${f}"$'\t'"${size}"$'\t'"sha256:${digest}"; then
      echo "native-v1 asset ${f} (${size} bytes, sha256:${digest}) missing or mismatched" >&2
      return 1
    fi
  done <<< "$expected"
  return 0
}
if check_native_v1; then
  echo "native-v1 release assets verified against native/catalog.json."
else
  if [[ "$DRY_RUN" == "1" ]]; then
    warn "could not verify native-v1 assets via gh (not installed, not authenticated, or release missing); dry run continues. Real mode requires: gh auth login, then the assets must match the catalog (or the publish workflow uploads hash-verified archives rebuilt from the source run)."
  else
    fail "native-v1 verification failed. Run 'gh auth login' and confirm the native-v1 release carries all five catalog archives (docs/release-models.md), then retry."
  fi
fi

# Explicit verified source-run selection. Real mode requires an
# explicit successful native-distribution run ID; when one is supplied
# (in either mode) verification is mandatory and fails closed. The
# publish workflow downloads that run's five artifacts and re-verifies
# independently before assembling anything.
SOURCE_RUN_ID_EFFECTIVE="${SOURCE_RUN_ID_INPUT:-}"
SOURCE_SHA_EFFECTIVE=""
if [[ -n "$SOURCE_RUN_ID_EFFECTIVE" ]]; then
  VERIFY_ARGS=(node scripts/verify-native-reuse.cjs --source-run-id "$SOURCE_RUN_ID_EFFECTIVE" --release-sha "$HEAD_SHA" --repo fox3000foxy/chelsea-core)
  if [[ -n "$SOURCE_SHA_INPUT" ]]; then
    VERIFY_ARGS+=(--source-sha "$SOURCE_SHA_INPUT")
  fi
  if ! VERIFY_OUT="$("${VERIFY_ARGS[@]}")"; then
    fail "explicit native reuse verification failed for source run ${SOURCE_RUN_ID_EFFECTIVE} at release ${HEAD_SHA}. Refusing to reuse artifacts; dispatch a fresh native-distribution run at the release commit instead: gh workflow run native-distribution.yml --ref main"
  fi
  echo "$VERIFY_OUT"
  SOURCE_SHA_EFFECTIVE="$(printf '%s\n' "$VERIFY_OUT" | sed -n 's/^source_sha=//p' | head -n 1)"
  echo "Verified native source run ${SOURCE_RUN_ID_EFFECTIVE} at ${SOURCE_SHA_EFFECTIVE} for release ${HEAD_SHA}."
else
  if [[ "$DRY_RUN" == "1" ]]; then
    warn "no explicit source run supplied; dry run continues without reuse verification. Real mode requires --source-run-id <successful native-distribution run id> (for 0.1.2: --source-run-id 50512867211)."
  else
    fail "real mode requires an explicit native source run: pass --source-run-id <id> (for 0.1.2: --source-run-id 50512867211). Refusing implicit selection."
  fi
fi

# Dispatch suffix carrying the explicit source run into publish.yml.
if [[ -n "$SOURCE_RUN_ID_EFFECTIVE" ]]; then
  SOURCE_DISPATCH_ARGS="-f source_run_id=${SOURCE_RUN_ID_EFFECTIVE}"
else
  SOURCE_DISPATCH_ARGS="-f source_run_id=<source-run-id>"
fi
if [[ -n "$SOURCE_SHA_EFFECTIVE" ]]; then
  SOURCE_DISPATCH_ARGS="${SOURCE_DISPATCH_ARGS} -f source_sha=${SOURCE_SHA_EFFECTIVE}"
fi

if [[ "$DRY_RUN" == "1" ]]; then
  echo ""
  echo "Dry run OK: clean tree, contract and pack audit pass, tag ${TAG} is free,"
  echo "npm versions are free (or flagged above), nothing was created or published."
  echo ""
  echo "Exact command to perform the real release after listening validation:"
  echo "  CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package -- --source-run-id ${SOURCE_RUN_ID_EFFECTIVE:-<source-run-id>}"
  echo "That creates the annotated tag (embedding source_run_id, source_sha and"
  echo "release_sha) and the GitHub release with the same metadata; the release"
  echo "published event then triggers publish.yml automatically. No extra manual"
  echo "publish command is needed in the normal flow."
  echo ""
  echo "Optional pre-tag CI rehearsal (dry run only, dispatch from main):"
  echo "  gh workflow run publish.yml --ref main -f confirm=dry-run -f dry_run=true ${SOURCE_DISPATCH_ARGS}"
  echo "Recovery after the tag exists (dispatch from main, explicit tag checkout):"
  echo "  gh workflow run publish.yml --ref main -f confirm=publish -f dry_run=false ${SOURCE_DISPATCH_ARGS} -f release_tag=${TAG}"
  exit 0
fi

TAG_MESSAGE="$(printf 'Release %s\n\nsource_run_id: %s\nsource_sha: %s\nrelease_sha: %s\n' "${TAG}" "${SOURCE_RUN_ID_EFFECTIVE}" "${SOURCE_SHA_EFFECTIVE}" "${HEAD_SHA}")"
git tag -a "${TAG}" -m "${TAG_MESSAGE}"
git push origin "${TAG}"
echo "Tag ${TAG} pushed for commit ${HEAD_SHA} (annotated; source run ${SOURCE_RUN_ID_EFFECTIVE} at ${SOURCE_SHA_EFFECTIVE})."

RELEASE_NOTES="$(printf 'Release %s\n\nAutomated npm publication is triggered by the release published event from the verified metadata below (the annotated tag carries the same values). Source run %s at %s is reused without recompilation; see docs/release-models.md.\n\nsource_run_id: %s\nsource_sha: %s\nrelease_sha: %s\n' "${TAG}" "${SOURCE_RUN_ID_EFFECTIVE}" "${SOURCE_SHA_EFFECTIVE}" "${SOURCE_RUN_ID_EFFECTIVE}" "${SOURCE_SHA_EFFECTIVE}" "${HEAD_SHA}")"
if gh release create "${TAG}" --title "${TAG}" --notes "${RELEASE_NOTES}"; then
  echo "GitHub release ${TAG} created; Publish Package should start automatically from the release published event."
else
  echo "Warning: GitHub release creation failed after the tag push." >&2
  echo "Create it manually WITH the source_run_id, source_sha and release_sha lines above, or recover by dispatching from main (below). Automatic publish fails closed without that metadata." >&2
fi

echo ""
echo "Done. This script never publishes to npm locally."
echo "Normal flow needs no extra manual command: the release published event above"
echo "triggers publish.yml (OIDC trusted publishing, exact-commit and native-reuse"
echo "verification in CI)."
echo "Recovery or rehearsal only (dispatch from main; explicit existing tag checkout):"
echo "  gh workflow run publish.yml --ref main -f confirm=dry-run -f dry_run=true ${SOURCE_DISPATCH_ARGS} -f release_tag=${TAG}"
echo "  gh workflow run publish.yml --ref main -f confirm=publish -f dry_run=false ${SOURCE_DISPATCH_ARGS} -f release_tag=${TAG}"
