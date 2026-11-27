#!/bin/bash
# Publishes signed checksums for release archives already on an install host,
# by running sign-release-file.sh on each archive that has none yet.
#
#   backfill-release-signatures.sh <bucket> <prefix> <name pattern> <kms key> <public key pem> [--dry-run]
#
# <name pattern> is an extended regular expression for the archive file names
# to sign, for example '^serverless-[0-9]+\.[0-9]+\.[0-9]+\.tgz$'.
#
# An archive is signed only when it was never replaced after its release: in a
# versioned bucket it must have exactly one object version. Archives that fail
# this check are listed and left unsigned, for a person to look at; the run
# then exits with status 2. In a bucket without versioning a replacement cannot
# be detected, and the run says so.
#
# Release job logs are public: keys appear by key id only, never by ARN, alias
# or account. See RELEASE_PROCESS.md, section "Release signing".
set -euo pipefail

bucket=$1
prefix=${2%/}
pattern=$3
key=$4
pem=$5
dry_run=${6:-}

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

key_id=$(openssl pkey -pubin -in "$pem" -outform DER | sha256sum | cut -c1-8)
versioning=$(aws s3api get-bucket-versioning --bucket "$bucket" \
  --query Status --output text)
if [ "$versioning" != Enabled ]; then
  echo "Note: s3://$bucket has no versioning, so a replaced archive cannot be detected."
fi

exists() {
  aws s3api head-object --bucket "$bucket" --key "$1" > /dev/null 2>&1
}

signed=() already=() replaced=()
for object in $(aws s3api list-objects-v2 --bucket "$bucket" \
  --prefix "$prefix/" --query 'Contents[].Key' --output text); do
  name=${object##*/}
  [[ "$name" =~ $pattern ]] || continue

  if exists "$object.sha256" && exists "$object.sha256.$key_id.sig"; then
    already+=("$name")
    continue
  fi

  if [ "$versioning" = Enabled ]; then
    versions=$(aws s3api list-object-versions --bucket "$bucket" \
      --prefix "$object" \
      --query "length(Versions[?Key=='$object'])" --output text)
    if [ "$versions" != 1 ]; then
      replaced+=("$name ($versions versions)")
      continue
    fi
  fi

  if [ "$dry_run" = --dry-run ]; then
    signed+=("$name")
    continue
  fi
  aws s3api get-object --bucket "$bucket" --key "$object" "$work/$name" > /dev/null
  "$here/sign-release-file.sh" "$work/$name" "$bucket/$prefix" "$key" "$pem"
  rm -f "$work/$name"
  signed+=("$name")
done

verb=Signed
[ "$dry_run" = --dry-run ] && verb="Would sign"
echo "$verb ${#signed[@]}, already signed ${#already[@]}, left unsigned ${#replaced[@]} (key id $key_id)."
if [ ${#replaced[@]} -gt 0 ]; then
  printf 'Left unsigned, replaced after release: %s\n' "${replaced[@]}"
  exit 2
fi
