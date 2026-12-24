#!/usr/bin/env bash
# Pass a checkout of the official skills repository at its main branch.
set -euo pipefail
upstream=${1:?usage: bash scripts/check-skills-source.sh <skills-main-checkout>}
commit=$(node -p 'require("./assets/skills/source.json").commit')
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]] || ! git -C "$upstream" merge-base --is-ancestor "$commit" HEAD; then
  echo "The recorded skills commit must be reachable from the checked-out skills main." >&2
  exit 1
fi

# Generate separately so verification never changes the CLI checkout or the package to publish.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/scripts"
cp scripts/refresh-skills.mjs scripts/skills-vendor.mjs "$scratch/scripts/"
node "$scratch/scripts/refresh-skills.mjs" "$upstream" "$commit"
diff -qr "$scratch/assets/skills" assets/skills
