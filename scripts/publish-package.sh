#!/usr/bin/env bash
# Adapted from itsrealfortune/module-template scripts/publish-package.sh
# (MIT License, Copyright (c) 2026 itsrealfortune — see LICENSE-MIT).
#
# Chelsea additions over the template:
#   * publication requires a deliberate acknowledgement
#     (CHELSEA_PUBLISH_GATE=acknowledged) even though the license
#     audit is now resolved — publishing is a human-reviewed action,
#     never a side effect of pushing code (see docs/release-models.md);
#   * an existing tag/release is refused, never deleted and republished.
set -euo pipefail

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Error: this command must run inside a git repository."
  exit 1
fi

# Publication gate (deliberate-action acknowledgement): the owner has
# confirmed MIT, Copyright (c) 2026 fox3000foxy, for Chelsea's own code
# (LICENSE) and approved the five pinned models-v1 assets (Record17
# +7). rights are resolved (models/LICENSES.md, THIRD_PARTY_NOTICES.md).
# This script still refuses to run without an explicit acknowledgement
# so publication always follows a human review of the exact files.
if [[ "${CHELSEA_PUBLISH_GATE:-}" != "acknowledged" ]]; then
  echo "Error: npm publication requires a deliberate acknowledgement."
  echo "License: MIT Copyright (c) 2026 fox3000foxy (LICENSE) — confirmed."
  echo "Before publishing: create the models-v1 GitHub release assets and"
  echo "verify them (docs/release-models.md), run the pack audit, then:"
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
