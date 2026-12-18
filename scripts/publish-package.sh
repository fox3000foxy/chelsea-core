#!/usr/bin/env bash
# Adapted from itsrealfortune/module-template scripts/publish-package.sh
# (MIT License, Copyright (c) 2026 itsrealfortune — see LICENSE-MIT).
#
# Chelsea additions over the template:
#   * publication is gated: by default this script refuses to run until
#     Chelsea's license audit is resolved (see ROADMAP.md) and the gate
#     is explicitly lifted with CHELSEA_PUBLISH_GATE=acknowledged;
#   * an existing tag/release is refused, never deleted and republished.
set -euo pipefail

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Error: this command must run inside a git repository."
  exit 1
fi

# Publication gate: Chelsea has no selected project license yet (Rubber
# Band GPL linkage and model-weight rights are unresolved — see the
# dependency audit in ROADMAP.md). Do not publish until that audit is
# resolved and the gate is deliberately acknowledged.
if [[ "${CHELSEA_PUBLISH_GATE:-}" != "acknowledged" ]]; then
  echo "Error: npm publication is gated until Chelsea's license audit is resolved."
  echo "See ROADMAP.md (dependency licensing audit) and CREDITS.md."
  echo "When — and only when — the audit is resolved, lift the gate explicitly:"
  echo "  CHELSEA_PUBLISH_GATE=acknowledged npm run publish-package"
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean. Commit or stash your changes first."
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
TAG="v${VERSION}"

if [[ -z "${VERSION}" ]]; then
  echo "Error: package.json version is empty."
  exit 1
fi

git fetch --tags --quiet

TAG_EXISTS_LOCAL="false"
TAG_EXISTS_REMOTE="false"

if git rev-parse --verify --quiet "refs/tags/${TAG}" >/dev/null; then
  TAG_EXISTS_LOCAL="true"
fi

if git ls-remote --tags origin "refs/tags/${TAG}" | grep -q .; then
  TAG_EXISTS_REMOTE="true"
fi

if [[ "${TAG_EXISTS_LOCAL}" == "true" || "${TAG_EXISTS_REMOTE}" == "true" ]]; then
  echo "Error: tag ${TAG} already exists (local=${TAG_EXISTS_LOCAL}, remote=${TAG_EXISTS_REMOTE})."
  echo "Refusing to delete or republish an existing release/tag."
  echo "Bump the version in package.json to cut a new release instead."
  exit 1
fi

git tag -a "${TAG}" -m "Release ${TAG}"
git push origin "${TAG}"

echo "Tag ${TAG} pushed."

if command -v gh >/dev/null 2>&1; then
  gh release create "${TAG}" --title "${TAG}" --generate-notes
  echo "GitHub release ${TAG} created."
else
  echo "gh CLI not found; skipping GitHub release creation."
fi

echo "Done. The publish workflow should run from tag ${TAG}."
