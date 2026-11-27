#!/bin/bash
# Adds a released version to the signed versions index, versions.signed.json,
# on the install host. The index is a DSSE envelope
# (https://github.com/secure-systems-lab/dsse) whose payload is
#   {"sequence": <n>, "supportedVersions": [...], "blockedVersions": [...]}
# signed with an AWS KMS ECDSA P-256 key over the DSSE pre-authentication
# encoding. Launchers keep the highest sequence they have verified and refuse a
# lower one, so an older index served again cannot hide a newer release.
#
#   sign-versions-index.sh <bucket> <version> <kms key> <signing key pem> <trusted keys dir>
#   sign-versions-index.sh <bucket> --initialize <kms key> <signing key pem> <trusted keys dir>
#
# The current signed index is verified against the trusted public keys before
# anything is added, and the new index is built from its payload, never from
# the unsigned versions.json, so a change made directly in the bucket is not
# carried into a signed index. --initialize creates the first index from
# versions.json and refuses to run when a signed index already exists.
#
# Release job logs are public: keys appear by key id only. Every failure names
# its code; see RELEASE_PROCESS.md, section "Release signing".
set -euo pipefail

bucket=$1
version=$2
key=$3
pem=$4
trusted=$5

index=versions.signed.json
type=application/vnd.serverless.versions+json
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "Release signing stopped, $1: $2 See RELEASE_PROCESS.md, section \"Release signing\"." >&2
  exit 1
}
key_id_of() { openssl pkey -pubin -in "$1" -outform DER | sha256sum | cut -c1-8; }

# The DSSE pre-authentication encoding of a payload file.
pae() {
  printf 'DSSEv1 %d %s %d ' "${#type}" "$type" "$(wc -c < "$1")"
  cat "$1"
}

# Verifies an envelope against every trusted key; prints the payload file.
verify_envelope() {
  local envelope=$1 out=$2 sig_b64 trusted_key kid
  [ "$(jq -r .payloadType "$envelope")" = "$type" ] || return 1
  jq -r .payload "$envelope" | base64 -d > "$out"
  pae "$out" > "$work/verify.pae"
  for trusted_key in "$trusted"/*.pem; do
    kid=$(key_id_of "$trusted_key")
    sig_b64=$(jq -r --arg k "$kid" '.signatures[] | select(.keyid == $k) | .sig' "$envelope" | head -1)
    [ -n "$sig_b64" ] || continue
    base64 -d <<< "$sig_b64" > "$work/verify.sig"
    openssl dgst -sha256 -verify "$trusted_key" -signature "$work/verify.sig" \
      "$work/verify.pae" > /dev/null 2>&1 && return 0
  done
  return 1
}

aws_error() { sed -E 's/[0-9]{12}/<account id>/g' <<< "$1" >&2; }

# The KMS key must be the signing key the repository publishes.
aws kms get-public-key --key-id "$key" --query PublicKey --output text |
  base64 -d > "$work/kms.der"
openssl pkey -pubin -in "$pem" -outform DER > "$work/repo.der"
key_id=$(sha256sum < "$work/repo.der" | cut -c1-8)
cmp -s "$work/kms.der" "$work/repo.der" ||
  fail SIGNING_KEY_MISMATCH "the signing key (key id $(sha256sum < "$work/kms.der" | cut -c1-8)) is not the public key in $pem (key id $key_id)."

if err=$(aws s3api get-object --bucket "$bucket" --key "$index" "$work/current.json" \
  --query ETag --output text 2>&1); then
  etag=$err
  [ "$version" != --initialize ] ||
    fail INDEX_EXISTS "s3://$bucket/$index already exists; --initialize only creates the first index."
  verify_envelope "$work/current.json" "$work/payload.json" ||
    fail INDEX_SIGNATURE_INVALID "s3://$bucket/$index does not verify with any trusted key; nothing was changed."
  if jq -e --arg v "$version" '.supportedVersions | index($v)' "$work/payload.json" > /dev/null; then
    echo "Version $version is already in the signed index (sequence $(jq .sequence "$work/payload.json")), nothing to change."
    exit 0
  fi
  jq -c --arg v "$version" '.sequence += 1 | .supportedVersions += [$v]' \
    "$work/payload.json" > "$work/new.json"
  precondition=(--if-match "$etag")
elif [[ "$err" == *NoSuchKey* || "$err" == *"Not Found"* ]]; then
  [ "$version" = --initialize ] ||
    fail INDEX_MISSING "s3://$bucket/$index does not exist; create it once with --initialize."
  aws s3api get-object --bucket "$bucket" --key versions.json "$work/unsigned.json" > /dev/null
  jq -c '{sequence: 1, supportedVersions: .supportedVersions, blockedVersions: (.blockedVersions // [])}' \
    "$work/unsigned.json" > "$work/new.json"
  precondition=(--if-none-match '*')
else
  aws_error "$err"
  exit 1
fi

pae "$work/new.json" > "$work/new.pae"
openssl dgst -sha256 -binary "$work/new.pae" > "$work/new.digest"
aws kms sign --key-id "$key" --message "fileb://$work/new.digest" \
  --message-type DIGEST --signing-algorithm ECDSA_SHA_256 \
  --query Signature --output text > "$work/new.sig.b64"
base64 -d < "$work/new.sig.b64" > "$work/new.sig"
openssl dgst -sha256 -verify "$pem" -signature "$work/new.sig" "$work/new.pae" > /dev/null 2>&1 ||
  fail SIGNATURE_INVALID "the signature KMS returned for the versions index does not verify with $pem; nothing was uploaded."

jq -n --arg t "$type" --arg p "$(base64 -w0 < "$work/new.json")" \
  --arg k "$key_id" --arg s "$(tr -d '\n' < "$work/new.sig.b64")" \
  '{payloadType: $t, payload: $p, signatures: [{keyid: $k, sig: $s}]}' > "$work/envelope.json"

if ! err=$(aws s3api put-object --bucket "$bucket" --key "$index" \
  --body "$work/envelope.json" --content-type application/json \
  "${precondition[@]}" 2>&1 > /dev/null); then
  if [[ "$err" == *PreconditionFailed* ]]; then
    fail INDEX_CHANGED_DURING_RELEASE "s3://$bucket/$index changed while this job ran; run the job again."
  fi
  aws_error "$err"
  exit 1
fi

# Read it back as launchers will.
aws s3api get-object --bucket "$bucket" --key "$index" "$work/readback.json" > /dev/null
verify_envelope "$work/readback.json" "$work/readback-payload.json" &&
  cmp -s "$work/readback-payload.json" "$work/new.json" ||
  fail INDEX_SIGNATURE_INVALID "s3://$bucket/$index did not verify when read back."
echo "Signed versions index sequence $(jq .sequence "$work/new.json") with key $key_id."
