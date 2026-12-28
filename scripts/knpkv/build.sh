#!/bin/bash
# build.sh <new checkout dir> <output dir>: builds knpkv Code for Apple silicon from HEAD.
# Needs the node, pnpm and Rust that T3 Code needs. The app is not signed with a certificate.
set -euo pipefail

absolute() { case $1 in /*) echo "$1" ;; *) echo "$PWD/$1" ;; esac; }
checkout=$(absolute "${1:?new checkout dir}")
output=$(absolute "${2:?output dir}")
repo=$(cd "$(dirname "$0")/../.." && pwd)

# package.json still holds the version before the release, so the version comes from T3's tag.
tag=$(git -C "$repo" describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-*') || {
  echo "No T3 release tag in this clone. Get it with: git fetch https://github.com/pingdotgg/t3code tag v<version> --no-tags" >&2
  exit 1
}

git -C "$repo" worktree add --detach "$checkout" HEAD
cd "$checkout"
# brand.ts rewrites hundreds of files, and only in a checkout with this mark.
touch "$(git rev-parse --absolute-git-dir)/knpkv-build"
pnpm install --frozen-lockfile --prefer-offline
node scripts/knpkv/brand.ts

# A release repository or T3's cloud keys would switch T3's updater or sign-in on.
unset GITHUB_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 \
  --build-version "${tag#v}" --output-dir "$output"

echo "Built in $output. Remove the checkout with: git worktree remove --force $checkout"
