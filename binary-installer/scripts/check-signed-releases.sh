#!/bin/bash
# Run before a launcher release. A launcher refuses a versions list older than
# the one it was built with, and any release it cannot verify, so before one is
# built this checks that the current signed versions list verifies and that
# every release it lists is signed and matches its checksum. Prints the list's
# number, which the build compiles in as the launcher's floor.
#
#   check-signed-releases.sh <base url> <keys dir> <verify-published-release.sh>
#
# <keys dir> holds the stable public keys the launcher trusts (*.pem). A file
# signed by any of them is accepted, as the launcher does.
set -euo pipefail

base=${1%/}
keys=$2
verify=$3

fail() {
  echo "Launcher release stopped: $1" >&2
  exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pems=("$keys"/*.pem)
[ -e "${pems[0]}" ] || fail "no public keys in $keys."

# Verifies <name> (already in $work) against its .sha256 and a signature by
# any trusted key.
verify_local() {
  local name=$1 pem key_id sig
  curl -fsS --retry 3 -o "$work/$name.sha256" "$base/$name.sha256" || return 1
  for pem in "${pems[@]}"; do
    key_id=$(openssl pkey -pubin -in "$pem" -outform DER | sha256sum | cut -c1-8)
    sig="$name.sha256.$key_id.sig"
    curl -fsS --retry 3 -o "$work/$sig" "$base/$sig" 2> /dev/null || continue
    base64 -d < "$work/$sig" > "$work/sig.der" || continue
    if openssl dgst -sha256 -verify "$pem" -signature "$work/sig.der" \
      "$work/$name.sha256" > /dev/null 2>&1; then
      ( cd "$work" && sha256sum -c --quiet "$name.sha256" ) > /dev/null 2>&1
      return
    fi
  done
  return 1
}

floor=$(curl -fsS --retry 3 "$base/versions-latest.txt") ||
  fail "$base/versions-latest.txt could not be downloaded: the signed versions index must be published before a launcher that verifies it is released."
[[ "$floor" =~ ^[1-9][0-9]*$ ]] || fail "versions-latest.txt does not hold a list number."
list="versions-$floor.json"
curl -fsS --retry 3 -o "$work/$list" "$base/$list" ||
  fail "$base/$list could not be downloaded."
verify_local "$list" || fail "$list is not signed by a trusted key or does not match its checksum."
[ "$(jq -r .sequence "$work/$list")" = "$floor" ] ||
  fail "$list does not hold sequence $floor."

# Every listed release must install with this launcher. The archives are
# checked in parallel, each by the same script the release workflow uses after
# signing, with each trusted key in turn.
jq -r '.supportedVersions[]' "$work/$list" > "$work/versions"
[ -s "$work/versions" ] || fail "$list lists no releases."
export base verify
check_one() {
  local pem
  for pem in "${@:2}"; do
    bash "$verify" "$base/archives" "serverless-$1.tgz" "$pem" > /dev/null 2>&1 && return 0
  done
  echo "serverless-$1.tgz" >> "$UNSIGNED"
}
export -f check_one
export UNSIGNED="$work/unsigned"
: > "$UNSIGNED"
xargs -P 8 -I{} bash -c 'check_one "$@"' _ {} "${pems[@]}" < "$work/versions"
if [ -s "$UNSIGNED" ]; then
  fail "$(wc -l < "$UNSIGNED") listed release(s) are not signed or do not match their checksum, for example $(sort "$UNSIGNED" | head -3 | paste -sd ' ' -). Sign them (the backfill) before releasing this launcher."
fi
echo "Verified list $floor and its $(wc -l < "$work/versions") releases." >&2
echo "$floor"
