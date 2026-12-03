# Binary Installer & Install.sh Script

This project is responible for creating the built binaries that auto-update framework builds, as well as `install.sh` script that is used in the curl command we provide for installation.

## Installing With Curl

To use the install script that is currently deployed, you would run the following curl command from your command prompt,

```bash
curl -o- -L https://install.serverless.com | bash
```

This installs the most recent launcher binary. The framework itself is downloaded the first time you run `serverless`, so expect that initial invocation to fetch the latest release.
By default the `serverless` command will check for a new update every 24 hours.
If however you want to force a download of a new version you can set the environment variable `SERVERLESS_FRAMEWORK_FORCE_UPDATE=true` and then anytime you run `serverless` it will check if a new version is available and download it.

## Custom CA Certificates

For environments that use private CAs or TLS-intercepting proxies, the installer and framework downloads can trust additional certificate authorities via the following environment variables:

- `NODE_EXTRA_CA_CERTS`: Path to a PEM file containing one or more root CAs.
- `SSL_CERT_FILE`: Path to a PEM file containing one or more root CAs.
- `SSL_CERT_DIR`: Path list (separated by your OS path list separator, e.g. `:` on Unix or `;` on Windows) of directories containing PEM-encoded CA files.

These certificates are added to the system trust store used by the installer’s HTTP client.

## Code Signing

The Windows binary (`serverless-windows-amd64`) is Authenticode-signed with a `Serverless Inc` certificate issued through Azure Artifact Signing, with an RFC 3161 timestamp. In managed environments, the signature allows allow-listing by publisher rule (WDAC/AppLocker) instead of by file hash.

To verify a downloaded binary, in PowerShell:

```powershell
Get-AuthenticodeSignature .\serverless-windows-amd64 | Format-List Status, SignerCertificate
# Expected: Status: Valid, Signer: CN=Serverless Inc, ...
```

or with the Windows SDK:

```text
signtool verify /pa serverless-windows-amd64
```

Each launcher release also publishes every build under a name with its version, `installer-builds/serverless-<version>-<os>-<arch>`, with a `.sha256` checksum file and a signature next to it; those files never change. The unversioned names (`installer-builds/serverless-<os>-<arch>`) are replaced on each release, so a hash pinned to them stops matching after a release. If your antivirus software flags a binary, check its Authenticode signature and report the false positive to your vendor (for Microsoft Defender: https://www.microsoft.com/en-us/wdsi/filesubmission).

The release workflow (`.github/workflows/release-binary-installer.yml`) signs via GitHub OIDC (no stored credentials): its Windows signing job, which runs in the `windows-signing` environment that only `main` may use, obtains an OIDC token, which Azure exchanges for signing access via a federated identity credential that trusts only that environment. The Azure identity holds only the `Artifact Signing Certificate Profile Signer` role. The workflow requires the repository secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_SUBSCRIPTION_ID`, and the repository variables `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT`, and `AZURE_TRUSTED_SIGNING_CERT_PROFILE`.

## Releasing the launcher

The launcher has its own version in `binary-installer/VERSION` (semver). It is raised by hand in a reviewed pull request, like the Framework's version, and every launcher release needs a higher one: the versioned files it publishes are written once and can never be replaced, and launchers never update to a lower version. The release stops before building when `VERSION` is not higher than the launcher `installer-builds/latest.txt` names, or when that file cannot be read. While `latest.txt` was never published (the first launcher, or after a release that stopped before it published), start the release with **No launcher is published yet** selected; it then goes ahead without `latest.txt`. Releases run one at a time, so a second one checks against the launcher the first published.

The release runs when someone starts the "Release: Binary Installer" workflow from `main`. It runs five jobs:

1. **Build**: with no cloud credentials, checks that `VERSION` is higher than the launcher `installer-builds/latest.txt` names now (`scripts/check-launcher-version.sh`; without `latest.txt`, only when the release was started with **No launcher is published yet**), verifies the latest signed versions list on the install host with the launcher's keys and checks that every release it lists is signed and matches its checksum (`scripts/check-signed-releases.sh`), then builds that list's number in as the launcher's floor, runs the unit tests and builds every platform. The release stops if no signed list is published yet or any listed release could not be verified by this launcher.
2. **Sign Windows build**: in the `windows-signing` environment, Authenticode-signs the Windows build and hands back only that build. This job holds only the Windows signing credential and builds nothing.
3. **Upload**: checks that the Windows build came back signed, then uploads each build as `installer-builds/serverless-<version>-<os>-<arch>`. An upload never replaces a file: when `VERSION` was not raised, the release stops here and nothing is published.
4. **Sign**: in the `stable-signing` environment, which only `main` may use and which waits for a maintainer's approval, signs each build's checksum and reads every file back from the install host to verify it. This job installs and builds nothing.
5. **Publish**: checks `installer-builds/latest.txt` again, and stops if it names a launcher newer than `VERSION` (published since this release was built); it may name this one, when a re-run completes a publication that stopped partway. It then uploads the unversioned copies and `install.sh`, filled in with this release's version and the SHA-256 of each Linux and macOS build, then `installer-builds/latest.txt` last, with `Cache-Control: no-cache`, so the CDN checks the bucket on every read and the next release's check reads it. From then on `serverless update`, the npm package and `install.sh` install this version.

### Before approving the signing job

While the sign job waits for approval, the five versioned builds are already on the install host, the Windows one already Authenticode-signed, and nothing points to them yet: `latest.txt`, `install.sh` and the unversioned builds still serve the previous launcher. These are the exact files users will get (signing only adds the `.sha256` and signature files next to them), so test them before approving. Start each check from the root of a `main` checkout (it reads `binary-installer/VERSION`), with Node.js installed. Each run uses an empty home directory, so nothing cached from an earlier launcher is used.

- [ ] **macOS and Linux**, on each OS and architecture you can (`darwin-arm64`, `darwin-amd64`, `linux-amd64`, `linux-arm64`); the commands pick the build for the machine they run on:

  ```bash
  v=$(cat binary-installer/VERSION)
  os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')
  build=serverless-$v-$os-$arch
  cd "$(mktemp -d)"
  curl -fsSLo serverless "https://install.serverless.com/installer-builds/$build" && chmod +x serverless
  export HOME=$(mktemp -d)
  ./serverless --version
  printf 'service: launcher-check\nframeworkVersion: 4.4.0\nprovider:\n  name: aws\n' > serverless.yml
  ./serverless --version
  ```

  The first `--version` installs the latest release and the second the pinned 4.4.0, a release signed by the backfill. Both must print their version with no warning about verification.

- [ ] **Windows** (PowerShell):

  ```powershell
  $v = Get-Content binary-installer\VERSION
  Set-Location (New-Item -ItemType Directory "$env:TEMP\launcher-check-$(Get-Random)").FullName
  Invoke-WebRequest "https://install.serverless.com/installer-builds/serverless-$v-windows-amd64" -OutFile serverless.exe
  Get-AuthenticodeSignature .\serverless.exe | Format-List Status, SignerCertificate
  $env:USERPROFILE = (New-Item -ItemType Directory "$env:TEMP\launcher-check-$(Get-Random)").FullName
  .\serverless.exe --version
  ```

  `Status` must be `Valid` with a `Serverless Inc` signer, and `--version` must install and print the latest release.

- [ ] **The signed list on this machine**: after the first run, `~/.serverless/binaries/versions-verified.json` exists and its `sequence` equals `https://install.serverless.com/versions-latest.txt`.

If any check fails, reject the deployment: nothing was published, and the release is fixed and run again with a new `VERSION`.

### Launchers already installed

Users keep the launcher they have until they run `serverless update` or reinstall, so every step of a rollout that changes the install host (signing the first releases, publishing the signed versions list, a launcher release) is also checked with the launchers already in use, on Linux, macOS and Windows:

- [ ] Before the step, and again right after it: run the "CI: Binary Installer" workflow by hand (Actions, Run workflow, `main`). Its "Test: Launchers In Use" jobs run, on each platform, the build users download today, the oldest launcher in this repository and the hosted `install.sh` (Linux and macOS), published versions of the `serverless` npm package (the latest, with and without install scripts, and older versions people still pin) against the live host (`scripts/check-launchers-in-use.sh`): each installs the latest release with an empty home directory, the launchers also pinned 4.4.0, and the current build and the oldest launcher also run `serverless update`: the oldest must be replaced by the build the host serves, the current one is replaced or reported as already the latest, launcher 1.0.0 must be replaced by the versioned build `latest.txt` names (once a newer launcher is published; skipped before), and a replaced launcher is checked again. Compare with the run before the step: any check that passed before must still pass.
- [ ] Right after a launcher release is published, by hand on each platform, with a launcher installed before the release: `serverless update`, then `serverless --version` in a project and in an empty directory. The update must install the new version and both commands must work.
- [ ] Right after a launcher release is published: run the "CI: Binary Installer" workflow again. Its check also installs with the hosted `install.sh` (Linux and macOS), which goes live only with the publish.

If the build or Windows signing job fails, re-run the release: nothing was uploaded yet. If the sign or publish job fails, re-run the failed jobs: they use the builds the upload job kept, for 35 days (longer than GitHub waits for the signing approval). If the upload job fails after it uploaded any versioned build, or the kept builds have expired, a re-run is refused, because the versioned files already exist or a rebuild differs (the Windows signature carries a timestamp): raise `VERSION` and release again. The builds already uploaded under the old version stay on the host unsigned and are never listed in `latest.txt`.

## How the Binary Installer Works

### High-level flow

1. Startup and environment prep (`main.go`):
   - Optionally configures extra CA certificates when `SLS_DISABLE_EXTRA_CA_CERTS` is set to a non-"false" value (see Custom CA Certificates section).
   - Ensures `~/.serverless/binaries` exists.
   - If invoked as `serverless update`, reads `installer-builds/latest.txt`, refuses a version older than its own, downloads that versioned build only after its signed checksum verifies with the launcher's built-in keys, and swaps it in place.
   - If a local v3 `node_modules/serverless` is present, defers execution to it for backwards compatibility.
2. Config resolution:
   - Determines the service config path from `--config/-c` flags or scans the CWD for supported filenames (`serverless.*`, `serverless-compose.*`, `serverless.containers.*`, `serverless.ai.*`).
3. Version resolution and download (`src/version.go`):
   - Reads `frameworkVersion` from the service config (supports YAML, JSON, and generic JS/TS via regex).
   - Resolves the framework release to use:
     - Canary channel (`frameworkVersion: canary` or `canary-<commit-short-sha>`): fetches the latest/specified canary release metadata from the install host.
     - Stable channel: fetches the versions index and picks the best matching supported version (exact or semver range). When nothing matches, it exits 1 with a message built from the pin and the index: for a pin older than every supported release, how to keep it (a project-local `devDependencies` install, which step 1 runs) or upgrade; otherwise, the available range and the newest release.
   - Installs the selected framework release under `~/.serverless/releases/<version>`: downloads the archive, extracts it into a temporary directory inside `releases/`, installs npm dependencies in its `package/` folder when the archive declares any (`npm install` for releases up to 4.35.1 and canary builds; `npm ci` for later releases, which must pin every package with an integrity hash in `npm-shrinkwrap.json` or are refused), and then moves the finished release into place with a single rename.
   - Concurrent launchers (for example parallel CI jobs on a fresh machine) take turns through a per-version lock file: one installs, the others print a waiting message after a couple of seconds and then use its release, so the archive is downloaded once. If the filesystem does not support locking, or a wait exceeds 10 minutes, a launcher installs without the lock; the rename still ensures no launcher runs, overwrites, or deletes a release another one is building, and the first release published is kept. An existing release directory is never moved, replaced, or deleted.
4. Node checks and execution:
   - Verifies `node` and `npm` exist and Node.js is >= 18.
   - Launches `node <releasePath>/package/dist/sf-core.js` with the original CLI arguments.

### Files saved locally

- `~/.serverless/binaries/metadata.json`
  - Fields: `{ "version": string, "updateLastChecked": ISO8601 }`
  - Purpose: `updateLastChecked` throttles how often launchers released before verification re-fetch `versions.json`; this launcher keeps updating it for them. `version` is informational (printed on install) and not used for logic.
- `~/.serverless/binaries/versions-verified.checked`
  - Empty file whose modification time is when this launcher last asked for the signed versions list, or fell back after asking. Throttles that request to once per 24 hours.
- `~/.serverless/binaries/versions-verified.json`
  - The last signed versions list this launcher verified (`sequence`, `supportedVersions`, `blockedVersions`), and `keyId`, the key that verified it, in one file. A list whose key this launcher does not trust is ignored.
  - Used to resolve the latest supported version or a best match for ranges when fresh (see throttling below), and when the install host cannot be reached. Its `sequence` is the newest list this machine has verified; an older list is refused, and is never written over this one, even by a launcher that verified it while another launcher was writing a newer one.
- `~/.serverless/binaries/versions-verified.json.lock`
  - Lock file that lets one launcher at a time replace `versions-verified.json`. A launcher that cannot get it within 5 seconds uses the list it verified without caching it, and the next command checks the host again. Never deleted.
- `~/.serverless/binaries/versions.json`
  - The unsigned versions index that launchers released before verification cache. This launcher reads it only when it has no verified list yet and the install host cannot be reached, does not serve the signed list (any status other than 200), or serves one that does not verify (with a warning).
- `~/.serverless/releases/<version>/`
  - Extracted framework release contents with `package/` and installed dependencies.
  - The CLI entry executed is `package/dist/sf-core.js`.
- `~/.serverless/releases/<version>/.launcher-verification`
  - `verified` or `skipped` (the archive's check failed and `SLS_DISABLE_DOWNLOAD_VERIFICATION` was set), written when the release is installed. Releases installed by launchers released before verification have none.
- `~/.serverless/releases/.<version>.lock`
  - Empty lock file that serializes installs of `<version>`. Never deleted.
- `~/.serverless/releases/.<version>.tmp-*/`
  - A release being built, removed when the install finishes or fails. A directory left behind by a launcher that was killed outright is removed once it is 24 hours old, by a later install or by the daily versions-index refresh. Building inside `releases/` keeps the final rename on one filesystem, including when `releases/` is a mount point or a symlink to another volume. The local-release fallback ignores these dot-prefixed entries.

### HTTP calls and throttling

- Signed versions index (stable channel):
  - URLs: `https://install.serverless.com/versions-latest.txt` (the number of the latest list), then `versions-<n>.json`, its `.sha256` and its signature.
  - Accepted only when the signature verifies with a built-in key, the number inside equals the pointer, and it is not lower than the floor built into the launcher or the newest list this machine has verified.
  - Throttling: at most once per 24 hours, keyed by the time of `~/.serverless/binaries/versions-verified.checked`, which only this launcher writes: an older launcher on the same machine refreshing `versions.json` does not delay it.
  - Cache: a verified list is written to `~/.serverless/binaries/versions-verified.json`. When the host cannot be reached or answers a list request with a status other than 200, that list is used, as launchers always did. When the latest list does not verify, the launcher warns and uses that list; on a machine without one, it warns and uses the unsigned `versions.json` an older launcher cached, and stops with `RELEASE_INDEX_INVALID` when it has neither. A cached list numbered below this launcher's floor counts as no list: it is not reused, and the host is asked for the current one. With `SLS_DISABLE_DOWNLOAD_VERIFICATION=true`, a latest list that does not verify (even when a verified list is cached), or a host that serves no list to a machine that has none, makes the launcher download the unsigned `versions.json` from the host instead, with a warning. That list is used for that command only and never cached; the local `versions.json` is not read for it.
- Canary release metadata (canary channel):
  - URL: `https://install.serverless-dev.com/releases.json` (for latest canary). For pinned canary, the version is taken from config directly.
  - Throttling: not throttled; only requested when using the canary channel.
- Release archives:
  - Stable: `https://install.serverless.com/archives/serverless-<version>.tgz`
  - Canary: `https://install.serverless-dev.com/archives/<canary-version>.tgz` (or `canary-<x>.tgz` for latest)
  - Downloaded when the target release directory is missing (see below). On success, `metadata.json` is updated.
- Launcher update:
  - URLs: `https://install.serverless.com/installer-builds/latest.txt` (the current launcher version), then `installer-builds/serverless-<version>-<os>-<arch>`, its `.sha256` and its signature.
  - Only when running `serverless update`. A version older than the running launcher is refused, and the build replaces the launcher only after its signature verifies with a built-in key.

### Update policy (when downloads happen)

- A framework release is downloaded when the resolved `~/.serverless/releases/<version>` directory is missing. An existing directory counts as installed: this launcher only creates it by renaming a complete build into place.
- An existing release is never downloaded again, including on `serverless update` or with `SERVERLESS_FRAMEWORK_FORCE_UPDATE=true`: releases do not change once published, and another command may be running from it. A forced update refreshes the versions index, so it installs a newer matching release when there is one.
- To reinstall a release, for example one an older launcher left incomplete (commands then fail with `Cannot find module …/sf-core.js` or `Cannot find package …`), delete its directory and run any command.
- The 24h throttle only applies to refreshing the versions index, not installing releases.

### Environment variables

- `SERVERLESS_FRAMEWORK_FORCE_UPDATE`
  - When set, forces a fresh version resolution (see the update policy for which releases are then downloaded).
- `SLS_DISABLE_DOWNLOAD_VERIFICATION`
  - Only `true` or `1`: a release archive or versions list that fails its signature check is used with a warning that names the reason code. Never applies to `serverless update` replacing the launcher. See the public "Verifying downloads" docs page.
- `SLS_DISABLE_EXTRA_CA_CERTS`
  - When set to any value other than "false", augments the HTTP client trust store with additional CAs from the variables below.
- `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`
  - Standard Node/OpenSSL variables used to provide additional root CAs (see Custom CA Certificates).
- `CI`
  - When present, sets a flag that influences whether an auto-update suggestion is printed when no `frameworkVersion` is specified.

The launcher sets two variables for the Framework process it starts. They are informative only: the Framework copies them into its analytics event as `launcher.version` and `launcher.verification`, and nothing reads them to change behaviour.

- `SLS_LAUNCHER_VERSION`
  - This launcher's version from `binary-installer/VERSION`, for example `1.0.0`. Not set by a development build.
- `SLS_LAUNCHER_VERIFICATION`
  - How the running release's archive was checked when it was installed: `verified`, `skipped`, or `unknown` for a release installed by a launcher released before verification.

### Requirements

- Node.js >= 18 and `npm` must be available on PATH.
- Network access to the installer hosts:
  - `https://install.serverless.com` (stable releases and versions index)
  - `https://install.serverless-dev.com` (canary channel)

### Error handling and fallbacks

- If fetching the versions index fails, the installer will attempt to use the cached `versions.json` if present.
- If parsing the versions index fails, a cached copy is used if available.
- If a requested canary metadata fetch fails or returns malformed JSON, the command fails with a clear error message.
- If `npm install` fails during release installation, combined output and exit code are surfaced to stderr and the process exits non-zero.

### Supported configs and resolution rules

- `frameworkVersion` can be specified in YAML (`serverless.yml`), JSON (`serverless.json`), or inferred from JS/TS (`serverless.js`, `serverless.ts`, `serverless.cjs`). For JS/TS, a simple regex extracts `frameworkVersion: 'x.y.z'`.
- Constraints (e.g., `^4.0.0`) are matched against the supported list from `versions.json`. Exact blocked versions are warned about but still honored if requested.
- `frameworkVersion: canary` opts into the canary channel; `canary-<commit-short-sha>` pins a canary build directly.
