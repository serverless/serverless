#!/bin/bash
# Run before a launcher release. Stops the release unless <version> is higher
# than the launcher installer-builds/latest.txt names now. Versioned builds are
# written once, so an unchanged version already stops at upload; this also
# stops a lower one, which npm and install.sh would otherwise hand out as the
# latest launcher while existing launchers refuse to update to it. The install
# host answers 403 or 404 for a file it does not have, and also when a file
# cannot be read, so that answer passes only for the first launcher, 1.0.0;
# any later release needs latest.txt to name the launcher it follows.
#
#   check-launcher-version.sh <version> <base url>
set -euo pipefail

version=$1
base=${2%/}
first_launcher=1.0.0

fail() {
  echo "Launcher release stopped: $1" >&2
  exit 1
}

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "binary-installer/VERSION must be x.y.z, not '$version'."

body=$(mktemp)
trap 'rm -f "$body"' EXIT
status=$(curl -sS --retry 3 -o "$body" -w '%{http_code}' "$base/installer-builds/latest.txt") ||
  fail "$base/installer-builds/latest.txt could not be read."
case "$status" in
  200) ;;
  403 | 404)
    [ "$version" = "$first_launcher" ] ||
      fail "$base/installer-builds/latest.txt returned HTTP $status, so the published launcher is unknown. Only the first launcher, $first_launcher, is released without it."
    echo "No launcher is published yet ($base/installer-builds/latest.txt returned HTTP $status): releasing the first one, $version." >&2
    exit 0
    ;;
  *) fail "$base/installer-builds/latest.txt returned HTTP $status." ;;
esac
published=$(sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$body" | tr -d '\n')
[[ "$published" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$base/installer-builds/latest.txt does not name a launcher version."

IFS=. read -r a1 a2 a3 <<< "$version"
IFS=. read -r b1 b2 b3 <<< "$published"
if ((10#$a1 > 10#$b1 || (10#$a1 == 10#$b1 && (10#$a2 > 10#$b2 || (10#$a2 == 10#$b2 && 10#$a3 > 10#$b3))))); then
  echo "Releasing launcher $version after $published." >&2
  exit 0
fi
fail "binary-installer/VERSION is $version, but launcher $published is already published: raise VERSION above $published."
