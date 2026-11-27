#!/bin/bash

# Stop at the first failed step. The archive is uploaded before the files that
# point launchers at it, so a failure part-way never lists a release that is not
# on the host; and every step can run again, so a failed run can be repeated.
set -euo pipefail

# Phases, so the release workflow can sign the archive between them:
#   archive  build, verify and upload the archive; copy it, under its name on
#            the install host, to ../framework-dist/release/ for signing
#   publish  update releases.json, record the release, update versions.json
#            and tag it
# With no argument both run, in that order.
phase=${1:-all}
case "$phase" in archive|publish|all) ;; *) echo "Unknown phase: $phase" >&2; exit 2 ;; esac

version=$(cat ./package.json | jq -r .version)
is_canary=${IS_CANARY:-false}
s3_bucket="install.serverless.com"

if [ "$is_canary" = true ]; then
    s3_bucket="install.serverless-dev.com"
    # For canary builds, append the git SHA
    version="$(git rev-parse --short HEAD)"
fi

echo "Preparing release for version ${version}"
echo "Using S3 bucket: ${s3_bucket}"

if [ "$is_canary" = true ]; then
    archive_name="canary-${version}.tgz"
else
    archive_name="serverless-${version}.tgz"
fi

if [ "$phase" != publish ]; then
cd ./scripts
node prepareDistributionTarballs.js
cd ../../framework-dist
bash ../sf-core/scripts/pack-framework-dist.sh

# Verify the packed tarball before anything is uploaded: a packaging drift
# (a missing MCP Lambda entry, Dev Mode layer zip, Dev Mode runtime client or
# TypeScript loader, bundled skill or config-validator runtime file)
# would ship a CLI that fails only in the release, and no PR CI runs this
# workflow. PR CI runs the same checks on its own build of the package.
verify_dir=$(mktemp -d)
trap 'rm -rf "${verify_dir}"' EXIT
tar -xzf ./serverlessinc-framework-alpha-${version}.tgz -C "${verify_dir}"
bash ../sf-core/scripts/verify-release-package.sh "${verify_dir}/package"

aws s3 cp ./serverlessinc-framework-alpha-${version}.tgz s3://${s3_bucket}/archives/${archive_name}
if [ "$is_canary" = true ]; then
    aws s3 cp ./serverlessinc-framework-alpha-${version}.tgz s3://${s3_bucket}/archives/canary.tgz
fi
mkdir -p ./release
cp ./serverlessinc-framework-alpha-${version}.tgz "./release/${archive_name}"
cd ../sf-core
fi

[ "$phase" = archive ] && exit 0

cd ./scripts
aws s3 cp s3://${s3_bucket}/releases.json ./
node updateReleasesJson.cjs
aws s3 cp ./releases.json s3://${s3_bucket}/releases.json

if [ "$is_canary" = false ]; then
    npm run -w=@serverlessinc/release-scripts publish:release ${version}
    npm run -w=@serverlessinc/release-scripts publish:release-metadata ${version}
    tag="sf-core-installer@${version}"
    if ! git rev-parse -q --verify "refs/tags/${tag}" >/dev/null; then
        git tag "${tag}"
    fi
    git push origin "${tag}"
fi
