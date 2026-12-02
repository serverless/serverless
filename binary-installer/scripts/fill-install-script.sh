#!/bin/bash
# Writes install.sh with the launcher version and the SHA-256 of each Linux and
# macOS build filled in, so the installer checks the exact build it downloads.
#
#   fill-install-script.sh <version> <directory of versioned builds> <output>
#
# The builds are named serverless-<version>-<os>-<arch>. It stops, writing
# nothing, if a build is missing or any placeholder is left unfilled.
set -euo pipefail

version=$1
builds=${2%/}
out=$3
here=$(cd "$(dirname "$0")" && pwd)

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a launcher version: '$version'" >&2; exit 1; }

# sha256sum on Linux; macOS ships shasum instead.
sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-64
}

script=$(sed "s/__LAUNCHER_VERSION__/$version/" "$here/../install.sh")
for platform in linux_amd64 linux_arm64 darwin_amd64 darwin_arm64; do
  build="$builds/serverless-$version-${platform/_/-}"
  [ -f "$build" ] || { echo "Missing build: $build" >&2; exit 1; }
  sum=$(sha256 "$build")
  script=${script//__SHA256_${platform}__/$sum}
done
if grep -q '__[A-Za-z0-9_]*__' <<< "$script"; then
  echo "install.sh still has placeholders: $(grep -o '__[A-Za-z0-9_]*__' <<< "$script" | sort -u | tr '\n' ' ')" >&2
  exit 1
fi
printf '%s\n' "$script" > "$out"
