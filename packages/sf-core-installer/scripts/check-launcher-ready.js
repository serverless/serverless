#!/usr/bin/env node
// Run by the release before `npm publish` (not published itself): downloads
// and verifies the current launcher build for every platform, exactly as a new
// install will, with the keys this package ships. A package that could not
// install a launcher on some platform is never published.
const { download } = require('../download')
const { fetchVerifiedLauncher } = require('../verify')

const PLATFORMS = [
  'linux-amd64',
  'linux-arm64',
  'darwin-amd64',
  'darwin-arm64',
  'windows-amd64',
]
const BASE_URL = 'https://install.serverless.com/installer-builds'

const main = async () => {
  for (const platform of PLATFORMS) {
    const { version, body } = await fetchVerifiedLauncher({
      baseUrl: BASE_URL,
      platform,
      fetchFile: (url, maxBytes) => download(url, null, undefined, maxBytes),
    })
    console.log(
      `launcher ${version} ${platform}: verified (${body.length} bytes)`,
    )
  }
}

main().catch((e) => {
  console.error(`The npm package was not published: ${e.message}`)
  process.exit(1)
})
