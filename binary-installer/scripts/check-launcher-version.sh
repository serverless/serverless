#!/bin/bash
# Run before a launcher release. Stops the release unless <version> is higher
# than the launcher installer-builds/latest.txt names now. Versioned builds are
# written once, so an unchanged version already stops at upload; this also
# stops a lower one, which npm and install.sh would otherwise hand out as the
# latest launcher while existing launchers refuse to update to it. The install
# host answers 403 or 404 for a file it does not have, and also when a file
# cannot be read, so that answer stops the release unless <first> is "true":
# the person releasing states that no launcher is published yet. That covers
# the first launcher, and a release after one whose run stopped before it
# published latest.txt.
#
#   check-launcher-version.sh <version> <base url> [first]
set -euo pipefail

version=$1
base=${2%/}
first=${3:-false}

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
    [ "$first" = true ] ||
      fail "$base/installer-builds/latest.txt returned HTTP $status, so the published launcher is unknown. If no launcher is published yet, run the release again with 'No launcher is published yet' selected."
    echo "No launcher is published yet ($base/installer-builds/latest.txt returned HTTP $status, and the release was started as the first one): releasing $version." >&2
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
