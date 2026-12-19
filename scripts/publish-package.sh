#!/usr/bin/env bash
# Adapted from itsrealfortune/module-template scripts/publish-package.sh
# (MIT License, Copyright (c) 2026 itsrealfortune - see LICENSE-MIT).
#
# Chelsea release flow for 0.1.1 (multiplatform npm layout):
#   * this script NEVER runs npm publish locally. It validates the exact
#     commit, creates and pushes the single annotated tag v<version>,
#     creates the GitHub release for that tag, and prints the exact
#     publish.yml dispatch commands. Publishing itself happens only in
#     GitHub Actions via OIDC trusted publishing (no npm token), from
#     tarballs assembled in CI from the native-distribution artifacts
#     built for that same commit (scripts/assemble-release.cjs).
#   * a deliberate acknowledgement gate (CHELSEA_PUBLISH_GATE=acknowledged)
#     is required for the real mode, so publication is always a reviewed
#     human action, never a side effect of pushing code.
#   * --dry-run validates everything it can (clean tree, version and
#     platform contract, pack audit, duplicate tag, npm and models-v1
#     checks) and creates nothing: no tag, no release, no publish.
#   * an existing tag or an already published npm version for any of
#     the six packages (main plus five platform packages) is refused,
#     never deleted and republished. Bump the version instead.
#
# Usage:
#   bash scripts/publish-package.sh --dry-run
#   CHELSEA_PUBLISH_GATE=acknowledged bash scripts/publish-package.sh
set -euo pipefail

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      echo "usage: $0 [--dry-run]"
      echo "  --dry-run   validate only; create no tag, release or publish"
      echo "  (real mode) requires CHELSEA_PUBLISH_GATE=acknowledged"
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $arg (try --help)" >&2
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

PLATFORMS="chelsea-core-linux-x64-glibc chelsea-core-linux-arm64-glibc chelsea-core-darwin-arm64 chelsea-core-win32-x64 chelsea-core-win32-arm64"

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

# Version/platform contract (root, templates, optionalDependencies) and
# the main-package pack audit must pass before anything is tagged.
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

# Exact-commit checks. The tag must point at the commit that CI built:
# the publish workflow re-verifies tag == dispatched commit == the
# native-distribution run headSha before assembling anything.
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
for pkg_name in chelsea-core $PLATFORMS; do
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

# A successful native-distribution run for this exact commit must exist
# in real mode. The publish workflow downloads its five artifacts and
# re-verifies the headSha independently.
check_ci_run() {
  command -v gh >/dev/null 2>&1 || return 1
  gh auth status >/dev/null 2>&1 || return 1
  local run_id
  run_id="$(gh run list --workflow native-distribution.yml --commit "$HEAD_SHA" --status success --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null)" || return 1
  [[ -n "$run_id" && "$run_id" != "null" ]] || return 1
  echo "$run_id"
}
CI_RUN_ID="$(check_ci_run || true)"
if [[ -n "$CI_RUN_ID" ]]; then
  echo "Native-distribution CI run ${CI_RUN_ID} succeeded for ${HEAD_SHA}."
else
  if [[ "$DRY_RUN" == "1" ]]; then
    warn "no successful native-distribution run found for ${HEAD_SHA} via gh yet (not authenticated, still running, or not started). Real mode requires one; trigger it with: gh workflow run native-distribution.yml --ref main"
  else
    fail "no successful native-distribution run for exact commit ${HEAD_SHA}. Trigger and await it first: gh workflow run native-distribution.yml --ref main"
  fi
fi

if [[ "$DRY_RUN" == "1" ]]; then
  echo ""
  echo "Dry run OK: clean tree, contract and pack audit pass, tag ${TAG} is free,"
  echo "npm versions are free (or flagged above), nothing was created or published."
  echo ""
  echo "Exact commands to perform the real release after listening validation:"
  echo "  CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package"
  echo "  gh workflow run publish.yml --ref ${TAG} -f confirm=dry-run -f dry_run=true"
  echo "  gh workflow run publish.yml --ref ${TAG} -f confirm=publish -f dry_run=false"
  exit 0
fi

git tag -a "${TAG}" -m "Release ${TAG}"
git push origin "${TAG}"
echo "Tag ${TAG} pushed for commit ${HEAD_SHA}."

if gh release create "${TAG}" --title "${TAG}" --generate-notes; then
  echo "GitHub release ${TAG} created."
else
  echo "Warning: GitHub release creation failed after the tag push." >&2
  echo "Create it manually, then dispatch the publish workflow (below)." >&2
fi

echo ""
echo "Done. This script never publishes to npm. Publish from CI with OIDC:"
echo "  gh workflow run publish.yml --ref ${TAG} -f confirm=dry-run -f dry_run=true"
echo "  gh workflow run publish.yml --ref ${TAG} -f confirm=publish -f dry_run=false"
