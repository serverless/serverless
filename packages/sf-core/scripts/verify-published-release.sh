#!/bin/bash
# Downloads a published archive with its checksum file and signature, as a
# launcher or a person would, and verifies them. The release workflow runs it
# after signing and before the release is listed, so a release that users
# could not verify is never listed.
#
#   verify-published-release.sh <base url> <archive name> <public key pem>
#
# Every failure names its code; see RELEASE_PROCESS.md, section "Release signing".
set -euo pipefail

base=${1%/}
name=$2
pem=$3

fail() {
  echo "Release signing stopped, $1: $2 See RELEASE_PROCESS.md, section \"Release signing\"." >&2
  exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
key_id=$(openssl pkey -pubin -in "$pem" -outform DER | sha256sum | cut -c1-8)
sig="$name.sha256.$key_id.sig"

for file in "$name" "$name.sha256" "$sig"; do
  curl -fsS --retry 3 -o "$work/$file" "$base/$file" ||
    fail PUBLISHED_RELEASE_UNVERIFIED "$base/$file could not be downloaded."
done

base64 -d < "$work/$sig" > "$work/sig.der"
openssl dgst -sha256 -verify "$pem" -signature "$work/sig.der" \
  "$work/$name.sha256" > /dev/null 2>&1 ||
  fail PUBLISHED_RELEASE_UNVERIFIED "the published signature for $name does not verify with key id $key_id."
( cd "$work" && sha256sum -c --quiet "$name.sha256" ) > /dev/null 2>&1 ||
  fail PUBLISHED_RELEASE_UNVERIFIED "the published $name does not match its published checksum."
echo "Verified $base/$name with key $key_id."
