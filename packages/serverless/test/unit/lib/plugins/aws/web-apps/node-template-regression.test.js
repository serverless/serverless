/**
 * Node web apps compile to the same template as before Python web apps were
 * added: the snapshot was recorded with the Node-only code. Each service runs
 * the plugin's whole compile step (artifact collection and every compiler),
 * including a Python `provider.runtime`, which must not switch a Node web app.
 */

import { describe, expect, it } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ServerlessWebApps from '../../../../../../lib/plugins/aws/web-apps/index.js'
import ServerlessError from '../../../../../../lib/serverless-error.js'
import { givenProvider, givenZip } from './given.js'

const WEB_APPS = {
  api: { entry: 'src/server.js' },
  site: {
    entry: 'src/site.ts',
    runtime: 'nodejs26.x',
    timeout: 60,
    maxConcurrency: 16,
    environment: { TABLE: 'orders' },
    logs: { applicationLogLevel: 'debug' },
  },
  prebuilt: {
    entry: './server/index.mjs',
    package: { artifact: 'dist/app.zip' },
  },
}

const compileService = async (providerConfig) => {
  const serviceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-apps-node-'))
  try {
    const webAppsDir = path.join(serviceDir, '.serverless', 'webapps')
    fs.mkdirSync(webAppsDir, { recursive: true })
    fs.mkdirSync(path.join(serviceDir, 'dist'))
    for (const name of ['api', 'site']) {
      await givenZip(path.join(webAppsDir, `${name}.zip`), {
        '__sls_web_bootstrap.mjs': 'bootstrap',
        [`src/${name}.js`]: 'listen()',
      })
    }
    await givenZip(path.join(serviceDir, 'dist', 'app.zip'), {
      'server/index.mjs': 'listen()',
    })
    const template = { Resources: {}, Outputs: {} }
    const provider = givenProvider({
      ...providerConfig,
      compiledCloudFormationTemplate: template,
    })
    const serverless = {
      ...provider.serverless,
      serviceDir,
      configurationInput: { webApps: structuredClone(WEB_APPS) },
      getProvider: () => provider,
      classes: { Error: ServerlessError },
    }
    serverless.service.package = {}
    await new ServerlessWebApps(serverless, {}, { log: {} }).compile()
    return template
  } finally {
    fs.rmSync(serviceDir, { recursive: true, force: true })
  }
}

describe('Node web app templates', () => {
  it.each([
    ['no provider.runtime', {}],
    [
      'a Python provider.runtime and provider.environment',
      {
        runtime: 'python3.15',
        environment: { SHARED: 'yes' },
      },
    ],
    ['a Node.js 26 provider.runtime', { runtime: 'nodejs26.x' }],
  ])('are unchanged with %s', async (_title, providerConfig) => {
    expect(await compileService(providerConfig)).toMatchSnapshot()
  })
})
