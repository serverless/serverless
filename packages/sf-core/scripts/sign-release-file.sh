#!/bin/bash
# Publishes a signed checksum next to a release file:
#   <file>.sha256             "<sha256>  <file name>", as sha256sum writes it
#   <file>.sha256.<key id>.sig  base64 ECDSA P-256 signature over that file
# The key id is the first 8 hex digits of the SHA-256 of the signing key's
# DER public key, so files signed by different keys sit side by side.
#
#   sign-release-file.sh <file> <s3 prefix> <kms key> <public key pem>
#
# The signature is checked against the public key in the repository before
# anything is uploaded, so a wrong key or a broken signature never reaches the
# host. Both files are uploaded write-once: a file already on the host is
# accepted only when it is byte for byte the same, so a repeated run succeeds
# and nothing published is ever replaced.
set -euo pipefail

# Every failure names its code; RELEASE_PROCESS.md, section "Release signing",
# has the steps for each. Release job logs are public: messages name keys by
# their key id, never by the KMS key's ARN or alias, and AWS errors are printed
# with account ids replaced.
fail() {
  echo "Release signing stopped, $1: $2 See RELEASE_PROCESS.md, section \"Release signing\"." >&2
  exit 1
}

# Prints AWS CLI error text with account ids, KMS key ARNs and aliases
# replaced, for the public release log.
redact() {
  sed -E -e 's#arn:aws:kms:[^ "]*#<kms key>#g' -e 's#alias/[A-Za-z0-9/_-]+#<kms alias>#g' -e 's/[0-9]{12}/<account id>/g' >&2
}

# Runs the AWS CLI and prints its output; on failure prints its error through
# redact and returns non-zero.
aws_checked() {
  local err_file status=0
  err_file=$(mktemp)
  aws "$@" 2> "$err_file" || status=$?
  if [ "$status" -ne 0 ]; then
    redact < "$err_file"
  fi
  rm -f "$err_file"
  return "$status"
}

file=$1
prefix=${2%/}
key=$3
pem=$4

name=$(basename "$file")
# The prefix is a bucket, optionally followed by a path inside it.
bucket=${prefix%%/*}
dir=${prefix#"$bucket"}
dir=${dir#/}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

( cd "$(dirname "$file")" && sha256sum "$name" ) > "$work/$name.sha256"

# The KMS key must be the key the repository publishes.
aws_checked kms get-public-key --key-id "$key" --query PublicKey --output text |
  base64 -d > "$work/kms.der"
openssl pkey -pubin -in "$pem" -outform DER > "$work/repo.der"
key_id=$(sha256sum < "$work/repo.der" | cut -c1-8)
if ! cmp -s "$work/kms.der" "$work/repo.der"; then
  fail SIGNING_KEY_MISMATCH "the signing key (key id $(sha256sum < "$work/kms.der" | cut -c1-8)) is not the public key in $pem (key id $key_id)."
fi
sig="$name.sha256.$key_id.sig"

aws_checked kms sign --key-id "$key" --message "fileb://$work/$name.sha256" \
  --message-type RAW --signing-algorithm ECDSA_SHA_256 \
  --query Signature --output text > "$work/$sig"

base64 -d < "$work/$sig" > "$work/sig.der"
openssl dgst -sha256 -verify "$pem" -signature "$work/sig.der" \
  "$work/$name.sha256" > /dev/null 2>&1 ||
  fail SIGNATURE_INVALID "the signature KMS returned for $name does not verify with $pem; nothing was uploaded."

# Uploads a file write-once. When the object is already there, `accept`
# decides whether it may stay: the checksum file must be the same bytes; a
# signature must verify (ECDSA signatures differ on every run).
upload() {
  local local_file=$1 key_name=$2 accept=$3 err
  if err=$(aws s3api put-object --bucket "$bucket" \
    --key "${dir:+$dir/}$key_name" --body "$local_file" \
    --if-none-match '*' 2>&1 > /dev/null); then
    return
  fi
  if [[ "$err" != *PreconditionFailed* ]]; then
    redact <<< "$err"
    return 1
  fi
  aws_checked s3api get-object --bucket "$bucket" \
    --key "${dir:+$dir/}$key_name" "$work/existing" > /dev/null
  "$accept" "$local_file" "$work/existing" ||
    fail PUBLISHED_FILE_MISMATCH "s3://$prefix/$key_name is already published and does not match this release."
}
same_bytes() { cmp -s "$1" "$2"; }
valid_signature() {
  base64 -d < "$2" > "$work/existing.der" &&
    openssl dgst -sha256 -verify "$pem" -signature "$work/existing.der" \
      "$work/$name.sha256" > /dev/null 2>&1
}

upload "$work/$name.sha256" "$name.sha256" same_bytes
upload "$work/$sig" "$sig" valid_signature
echo "Signed $name with key $key_id"
