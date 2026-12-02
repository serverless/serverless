#!/bin/bash
# Adds a released version to the signed versions index on the install host.
# Each release publishes a new numbered list and then moves a pointer to it:
#
#   versions-<n>.json     {"sequence": n, "supportedVersions": [...], "blockedVersions": [...]}
#                         written once and signed like an archive, by
#                         sign-release-file.sh: versions-<n>.json.sha256 and
#                         versions-<n>.json.sha256.<key id>.sig
#   versions-latest.txt   one line holding n; the only file that is replaced,
#                         and the last one uploaded
#
# Launchers read the pointer, verify versions-<n>.json, and accept it only when
# the sequence inside equals n and is not lower than the floor built into the
# launcher or the highest sequence they have verified, so an older list served
# again cannot hide a newer release.
#
#   sign-versions-index.sh <bucket> <version> <kms key> <signing key pem> <trusted keys dir>
#   sign-versions-index.sh <bucket> --initialize <kms key> <signing key pem> <trusted keys dir>
#   sign-versions-index.sh <bucket> --block <version> <kms key> <signing key pem> <trusted keys dir>
#   sign-versions-index.sh <bucket> --unblock <version> <kms key> <signing key pem> <trusted keys dir>
#
# DRY_RUN=1 prints the list a run would publish and changes nothing.
#
# --block adds a released version to blockedVersions (launchers then warn when
# it is pinned, as with versions.json); --unblock removes it. Both also update
# blockedVersions in the unsigned versions.json that older launchers read.
#
# Each new list is built from the latest one after verifying it against the
# trusted public keys, never from the unsigned versions.json, so a change made
# directly in the bucket is not carried into a signed list. --initialize
# creates versions-1.json from versions.json and refuses to run once a pointer
# exists. A repeated run after a partial failure finishes the same release.
#
# Release job logs are public: keys appear by key id only. Every failure names
# its code; see RELEASE_PROCESS.md, section "Release signing".
set -euo pipefail

bucket=$1
mode=add
case "$2" in
  --initialize) mode=initialize version=--initialize; shift 2 ;;
  --block | --unblock)
    mode=${2#--} version=$3; shift 3
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "--$mode needs a version such as 4.48.0, not '$version'." >&2; exit 1; }
    ;;
  *) version=$2; shift 2 ;;
esac
key=$1
pem=$2
trusted=$3

pointer=versions-latest.txt
# The pointer and versions.json change in place: launchers refuse a lower list
# number and a blocked version has to reach them soon, so the CDN keeps them
# for at most five minutes. Numbered lists never change once written.
short_cache=max-age=300
sign_file="$(dirname "$0")/sign-release-file.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "Release signing stopped, $1: $2 See RELEASE_PROCESS.md, section \"Release signing\"." >&2
  exit 1
}
aws_error() { sed -E -e 's#arn:aws:kms:[^ "]*#<kms key>#g' -e 's#alias/[A-Za-z0-9/_-]+#<kms alias>#g' -e 's/[0-9]{12}/<account id>/g' <<< "$1" >&2; }
key_id_of() { openssl pkey -pubin -in "$1" -outform DER | sha256sum | cut -c1-8; }
get() { aws s3api get-object --bucket "$bucket" --key "$1" "$2" --query ETag --output text 2>&1; }
missing() { [[ "$1" == *NoSuchKey* || "$1" == *"Not Found"* ]]; }

# Downloads versions-<n>.json into $2 and checks it as launchers do: its
# checksum file is signed by a trusted key, names this file and matches it,
# and the sequence inside is n.
fetch_verified() {
  local n=$1 out=$2 name="versions-$1.json" trusted_key kid
  get "$name" "$work/$name" > /dev/null || return 1
  get "$name.sha256" "$work/$name.sha256" > /dev/null || return 1
  [ "$(cd "$work" && sha256sum "$name")" = "$(cat "$work/$name.sha256")" ] || return 1
  for trusted_key in "$trusted"/*.pem; do
    kid=$(key_id_of "$trusted_key")
    get "$name.sha256.$kid.sig" "$work/$name.sig.b64" > /dev/null || continue
    base64 -d < "$work/$name.sig.b64" > "$work/$name.sig" 2> /dev/null || continue
    if openssl dgst -sha256 -verify "$trusted_key" -signature "$work/$name.sig" \
      "$work/$name.sha256" > /dev/null 2>&1; then
      [ "$(jq .sequence "$work/$name")" = "$n" ] || return 1
      cp "$work/$name" "$out"
      return 0
    fi
  done
  return 1
}

# Older launchers read the unsigned versions.json: block or unblock the version
# there too, replacing it only if it did not change since it was read. Also
# run when the signed index already had the change, so a re-run after a
# partial failure finishes the job.
update_legacy() {
  [[ "$mode" = block || "$mode" = unblock ]] || return 0
  local legacy_etag err
  legacy_etag=$(get versions.json "$work/legacy.json") || { aws_error "$legacy_etag"; exit 1; }
  if [ "$mode" = block ]; then
    jq -c --arg v "$version" '.blockedVersions = ((.blockedVersions // []) - [$v] + [$v])' "$work/legacy.json" > "$work/legacy.new.json"
  else
    jq -c --arg v "$version" '.blockedVersions = ((.blockedVersions // []) - [$v])' "$work/legacy.json" > "$work/legacy.new.json"
  fi
  if cmp -s <(jq -c .blockedVersions "$work/legacy.json") <(jq -c .blockedVersions "$work/legacy.new.json"); then
    echo "versions.json already has $version ${mode}ed."
    return 0
  fi
  if [ -n "${DRY_RUN:-}" ]; then
    echo "Dry run: would set blockedVersions in versions.json to $(jq -c .blockedVersions "$work/legacy.new.json"); nothing was changed."
    return 0
  fi
  if ! err=$(aws s3api put-object --bucket "$bucket" --key versions.json \
    --body "$work/legacy.new.json" --content-type application/json \
    --cache-control "$short_cache" --if-match "$legacy_etag" 2>&1 > /dev/null); then
    aws_error "$err"
    fail LEGACY_INDEX_NOT_UPDATED "the signed index has the change, but s3://$bucket/versions.json was not updated; run the job again to update it."
  fi
  echo "Updated blockedVersions in versions.json for older launchers."
}

# The KMS key must be the signing key the repository publishes; checked here
# too so that nothing is uploaded with a wrong key.
if ! out=$(aws kms get-public-key --key-id "$key" --query PublicKey --output text 2>&1); then
  aws_error "$out"
  exit 1
fi
base64 -d <<< "$out" > "$work/kms.der"
openssl pkey -pubin -in "$pem" -outform DER > "$work/repo.der"
key_id=$(sha256sum < "$work/repo.der" | cut -c1-8)
cmp -s "$work/kms.der" "$work/repo.der" ||
  fail SIGNING_KEY_MISMATCH "the signing key (key id $(sha256sum < "$work/kms.der" | cut -c1-8)) is not the public key in $pem (key id $key_id)."
trusted_ids=$(for f in "$trusted"/*.pem; do key_id_of "$f"; done)
grep -qx "$key_id" <<< "$trusted_ids" ||
  fail SIGNING_KEY_MISMATCH "the signing key (key id $key_id) is not one of the trusted keys in $trusted, so launchers would refuse the list; nothing was uploaded."

if out=$(get "$pointer" "$work/pointer"); then
  etag=$out
  [ "$version" != --initialize ] ||
    fail INDEX_EXISTS "s3://$bucket/$pointer already exists; --initialize only creates the first index."
  current=$(tr -d '[:space:]' < "$work/pointer")
  [[ "$current" =~ ^[1-9][0-9]{0,8}$ ]] ||
    fail INDEX_SIGNATURE_INVALID "s3://$bucket/$pointer does not hold a sequence number; nothing was changed."
  fetch_verified "$current" "$work/current.json" ||
    fail INDEX_SIGNATURE_INVALID "s3://$bucket/versions-$current.json, named by $pointer, does not verify with any trusted key; nothing was changed."
  next=$((current + 1))
  case "$mode" in
    add)
      if jq -e --arg v "$version" '.supportedVersions | index($v)' "$work/current.json" > /dev/null; then
        echo "Version $version is already in the signed index (sequence $current), nothing to change."
        exit 0
      fi
      jq -c --arg v "$version" '.sequence += 1 | .supportedVersions += [$v]' \
        "$work/current.json" > "$work/new.json"
      ;;
    block | unblock)
      jq -e --arg v "$version" '.supportedVersions | index($v)' "$work/current.json" > /dev/null ||
        fail VERSION_NOT_RELEASED "$version is not in the signed index (sequence $current); only a released version can be blocked or unblocked. Nothing was changed."
      blocked=$(jq --arg v "$version" '.blockedVersions | index($v) != null' "$work/current.json")
      if [[ "$mode" = block && "$blocked" = true ]] || [[ "$mode" = unblock && "$blocked" = false ]]; then
        echo "Version $version is already ${mode}ed in the signed index (sequence $current)."
        update_legacy
        exit 0
      fi
      if [ "$mode" = block ]; then
        jq -c --arg v "$version" '.sequence += 1 | .blockedVersions += [$v]' "$work/current.json" > "$work/new.json"
      else
        jq -c --arg v "$version" '.sequence += 1 | .blockedVersions -= [$v]' "$work/current.json" > "$work/new.json"
      fi
      ;;
  esac
  pointer_precondition=(--if-match "$etag")
elif missing "$out"; then
  [ "$mode" = initialize ] ||
    fail INDEX_MISSING "s3://$bucket/$pointer does not exist; create the first index once with --initialize."
  get versions.json "$work/unsigned.json" > /dev/null
  next=1
  jq -c '{sequence: 1, supportedVersions: .supportedVersions, blockedVersions: (.blockedVersions // [])}' \
    "$work/unsigned.json" > "$work/new.json"
  pointer_precondition=(--if-none-match '*')
else
  aws_error "$out"
  exit 1
fi

# DRY_RUN=1 shows the list this run would publish and changes nothing.
if [ -n "${DRY_RUN:-}" ]; then
  echo "Dry run: would publish versions-$next.json and point $pointer to it:"
  jq . "$work/new.json"
  [[ "$mode" = block || "$mode" = unblock ]] && echo "Dry run: would also $mode $version in versions.json."
  exit 0
fi

# The numbered list is written once. One already published is accepted only
# when it is the same list, as after a run that stopped before the pointer.
name="versions-$next.json"
mkdir "$work/out"
cp "$work/new.json" "$work/out/$name"
if ! err=$(aws s3api put-object --bucket "$bucket" --key "$name" \
  --body "$work/out/$name" --content-type application/json \
  --if-none-match '*' 2>&1 > /dev/null); then
  [[ "$err" == *PreconditionFailed* ]] || { aws_error "$err"; exit 1; }
  get "$name" "$work/existing.json" > /dev/null
  if ! cmp -s "$work/existing.json" "$work/out/$name"; then
    # Usually an earlier run wrote this list and stopped before moving the
    # pointer: name what it changed in the current list (the one this run
    # started from), so that run can be found and finished first.
    base="$work/current.json"
    [ -f "$base" ] || base="$work/out/$name"
    differs=$(jq -r --slurpfile mine "$base" '$mine[0] as $m
      | (.blockedVersions // []) as $b | ($m.blockedVersions // []) as $mb
      | (.supportedVersions - $m.supportedVersions | map(. + " added"))
        + (($b - $mb) | map(. + " blocked"))
        + (($mb - $b) | map(. + " unblocked"))
      | join(", ")' "$work/existing.json" 2> /dev/null || true)
    fail INDEX_CHANGED_DURING_RELEASE "s3://$bucket/$name is already published with other versions${differs:+ (compared with the current list, that list has: $differs)}. Usually an earlier run wrote it and stopped before moving $pointer: finish that run first (rerun the signing job of that release, or the block or unblock job), then rerun this one. Otherwise $pointer was moved back to an older list. Nothing was changed."
  fi
fi

"$sign_file" "$work/out/$name" "$bucket" "$key" "$pem" > /dev/null

# Read it back as launchers will, before pointing to it.
fetch_verified "$next" "$work/readback.json" && cmp -s "$work/readback.json" "$work/new.json" ||
  fail INDEX_SIGNATURE_INVALID "s3://$bucket/$name did not verify when read back; $pointer was not changed."

echo "$next" > "$work/pointer.new"
if ! err=$(aws s3api put-object --bucket "$bucket" --key "$pointer" \
  --body "$work/pointer.new" --content-type text/plain \
  --cache-control "$short_cache" "${pointer_precondition[@]}" 2>&1 > /dev/null); then
  if [[ "$err" == *PreconditionFailed* ]]; then
    fail INDEX_CHANGED_DURING_RELEASE "s3://$bucket/$pointer changed while this job ran; run the job again."
  fi
  aws_error "$err"
  exit 1
fi
echo "Signed versions index sequence $next with key $key_id."
update_legacy
