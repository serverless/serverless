#!/bin/bash
# Runs the launchers users already have against the live install host:
#   current  the build users download today (installer-builds/serverless-<os>-<arch>)
#   older    the oldest launcher in this repository, built from <older commit>
#   install  the hosted install.sh (curl https://install.serverless.com | bash),
#            on Linux and macOS
#   npm      published versions of the `serverless` npm package, which download
#            that same build (with install scripts, and without them, where the
#            first command downloads it)
# Each one installs the latest release and a pinned older release with an
# empty home directory. The current and the oldest launchers also run
# `serverless update`, which is how existing users move to a new launcher: the
# oldest one must be replaced by the build the host serves, and the current
# one is either replaced or reported as already the latest, never left
# unchanged with a warning. Once a launcher newer than 1.0.0 is published,
# launcher 1.0.0, the first that verifies its updates, must be replaced by the
# versioned build latest.txt names.
#
#   check-launchers-in-use.sh <older commit>
#
# Run from the repository root, with Node.js, npm and Go on PATH. Works in Git
# Bash on Windows. Every failure is printed and the script exits 1 at the end.
set -uo pipefail

older_commit=$1
host=https://install.serverless.com
pinned=4.4.0
work=$(mktemp -d)
failures=0

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) os=windows ;;
  *) echo "unsupported OS $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
exe=serverless
[ "$os" = windows ] && exe=serverless.exe

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

# Runs a launcher with a home directory of its own, in a directory of its own.
run_launcher() {
  local launcher=$1 dir=$2
  shift 2
  ( cd "$dir" && HOME="$work/home-$(basename "$dir")" USERPROFILE="$work/home-$(basename "$dir")" \
    SLS_TELEMETRY_DISABLED=1 "$launcher" "$@" )
}

check_installs() {
  local name=$1 launcher=$2 out
  mkdir -p "$work/$name-latest" "$work/$name-pinned" "$work/home-$name-latest" "$work/home-$name-pinned"
  if out=$(run_launcher "$launcher" "$work/$name-latest" --version 2>&1) &&
    grep -q 'Framework' <<< "$out"; then
    echo "ok: $name launcher installs the latest release ($(grep -o -m1 'Framework v[0-9.]*' <<< "$out"))"
  else
    fail "$name launcher could not install the latest release:"$'\n'"$out"
  fi
  printf 'service: launcher-check\nframeworkVersion: %s\nprovider:\n  name: aws\n' "$pinned" \
    > "$work/$name-pinned/serverless.yml"
  if out=$(run_launcher "$launcher" "$work/$name-pinned" --version 2>&1) &&
    grep -q "$pinned" <<< "$out"; then
    echo "ok: $name launcher installs pinned $pinned"
  else
    fail "$name launcher could not install pinned $pinned:"$'\n'"$out"
  fi
}

# The build users download today.
mkdir -p "$work/current"
if curl -fsSL --retry 3 -o "$work/current/$exe" "$host/installer-builds/serverless-$os-$arch"; then
  chmod +x "$work/current/$exe"
  check_installs current "$work/current/$exe"
  # serverless update replaces the launcher with the latest versioned build,
  # or replaces nothing when it is already the latest; the launcher it leaves
  # must still work.
  mkdir -p "$work/update" "$work/home-update"
  cp "$work/current/$exe" "$work/current-before"
  if ! out=$(run_launcher "$work/current/$exe" "$work/update" update 2>&1); then
    fail "serverless update failed:"$'\n'"$out"
  elif grep -q 'launcher was not updated' <<< "$out"; then
    fail "serverless update kept the current launcher with a warning:"$'\n'"$out"
  elif cmp -s "$work/current/$exe" "$work/current-before"; then
    echo "ok: current launcher ran serverless update and is unchanged: it is already the build the host serves"
  else
    echo "ok: serverless update replaced the current launcher"
    check_installs updated "$work/current/$exe"
  fi
else
  fail "could not download $host/installer-builds/serverless-$os-$arch"
fi

# The first launcher that verifies its updates, updating to the latest one:
# serverless update must replace it with the versioned build latest.txt names.
# This runs once a launcher newer than the first one is published. Before the
# first launcher release the host answers 403 or 404, and this check is
# skipped. Once a launcher is published, the build users download verifies its
# updates, so a 403 or 404 already fails the current launcher's update check
# above (it warns that the launcher was not updated). Any other answer that
# does not name a version fails here.
signed_from=1.0.0
latest_status=$(curl -sS --retry 3 -o "$work/latest.txt" -w '%{http_code}' "$host/installer-builds/latest.txt" 2> /dev/null) || latest_status=000
# Trim only surrounding whitespace, as the launcher does. Bash drops NUL bytes
# when it reads a file into a variable, so an answer holding one is refused.
if [ -f "$work/latest.txt" ] && ! tr -d '\000' < "$work/latest.txt" | cmp -s - "$work/latest.txt"; then
  latest="(an answer holding a NUL byte)"
else
  latest=$(cat "$work/latest.txt" 2> /dev/null) || latest=
fi
latest=${latest#"${latest%%[![:space:]]*}"}
latest=${latest%"${latest##*[![:space:]]}"}
if [ "$latest_status" = 403 ] || [ "$latest_status" = 404 ]; then
  echo "skipped: $host/installer-builds/latest.txt returned HTTP $latest_status, so an update between launchers that verify updates is not checked (expected only before the first launcher release; afterwards the current launcher's update check fails on it)"
elif [ "$latest_status" != 200 ] || ! [[ "$latest" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "$host/installer-builds/latest.txt returned HTTP $latest_status and does not name a launcher version: ${latest:0:80}"
elif [ "$latest" != "$signed_from" ]; then
  mkdir -p "$work/signed" "$work/signed-update" "$work/home-signed-update"
  if curl -fsSL --retry 3 -o "$work/signed/$exe" "$host/installer-builds/serverless-$signed_from-$os-$arch" &&
    curl -fsSL --retry 3 -o "$work/signed-target" "$host/installer-builds/serverless-$latest-$os-$arch"; then
    chmod +x "$work/signed/$exe"
    cp "$work/signed/$exe" "$work/signed-before"
    if ! out=$(run_launcher "$work/signed/$exe" "$work/signed-update" update 2>&1); then
      fail "serverless update failed on launcher $signed_from:"$'\n'"$out"
    elif cmp -s "$work/signed/$exe" "$work/signed-before" || ! cmp -s "$work/signed/$exe" "$work/signed-target"; then
      fail "serverless update did not replace launcher $signed_from with $latest:"$'\n'"$out"
    else
      echo "ok: serverless update replaced launcher $signed_from with $latest"
      check_installs signed-updated "$work/signed/$exe"
    fi
  else
    fail "could not download launchers $signed_from and $latest from $host/installer-builds/"
  fi
else
  echo "skipped: latest.txt names $signed_from, so no launcher newer than $signed_from is published and an update between launchers that verify updates is not checked yet"
fi

# The oldest launcher in this repository.
mkdir -p "$work/older-src" "$work/older"
if git archive "$older_commit" binary-installer | tar -x -C "$work/older-src" &&
  ( cd "$work/older-src/binary-installer" && go build -o "$work/older/$exe" . ); then
  check_installs older "$work/older/$exe"
  # Existing users move off this launcher with serverless update, which
  # replaces it with the build the host serves today.
  mkdir -p "$work/older-update" "$work/home-older-update"
  if ! out=$(run_launcher "$work/older/$exe" "$work/older-update" update 2>&1); then
    fail "serverless update failed on the older launcher:"$'\n'"$out"
  elif [ -f "$work/current/$exe" ] && ! cmp -s "$work/older/$exe" "$work/current/$exe"; then
    fail "serverless update did not replace the older launcher with the build the host serves:"$'\n'"$out"
  else
    echo "ok: serverless update replaced the older launcher with the build the host serves"
    check_installs older-updated "$work/older/$exe"
  fi
else
  fail "could not build the launcher at $older_commit"
fi

# The curl installer new users run. It installs into ~/.serverless/bin, adds
# that to the shell's PATH file and ends by starting a shell, which exits at
# once here because its input is empty.
if [ "$os" != windows ]; then
  home="$work/home-install"
  mkdir -p "$home" "$work/install"
  if out=$( ( cd "$work/install" && curl -fsSL "$host/" | HOME="$home" SHELL=/bin/bash bash ) < /dev/null 2>&1 ) &&
    [ -x "$home/.serverless/bin/serverless" ] &&
    grep -q '.serverless/bin' "$home/.bashrc" 2> /dev/null; then
    echo "ok: install.sh installed the launcher and added it to PATH"
    check_installs installed "$home/.serverless/bin/serverless"
  else
    fail "install.sh did not install the launcher:"$'\n'"$out"
  fi
fi

# Published npm packages: the latest, and older ones people still pin. Every
# version downloads the current build from installer-builds/.
for spec in latest:scripts latest:no-scripts 4.30.0:scripts 4.4.0:scripts 4.0.35:scripts; do
  version=${spec%%:*}
  dir="$work/npm-$version-${spec#*:}"
  mkdir -p "$dir" "$work/home-npm-$version-${spec#*:}"
  flags=(--no-audit --no-fund)
  [ "${spec#*:}" = no-scripts ] && flags+=(--ignore-scripts)
  if ! ( cd "$dir" && HOME="$work/home-$(basename "$dir")" USERPROFILE="$work/home-$(basename "$dir")" \
    npm install "${flags[@]}" "serverless@$version" > /dev/null 2>&1 ); then
    fail "npm could not install serverless@$version"
    continue
  fi
  if out=$(run_launcher "$dir/node_modules/.bin/serverless" "$dir" --version 2>&1) &&
    grep -q 'Framework' <<< "$out"; then
    echo "ok: npm serverless@$version (${spec#*:}) installs the latest release ($(grep -o -m1 'Framework v[0-9.]*' <<< "$out"))"
  else
    fail "npm serverless@$version (${spec#*:}) could not install the latest release:"$'\n'"$out"
  fi
done

rm -rf "$work"
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed." >&2
  exit 1
fi
echo "All launcher checks passed on $os-$arch."
