import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import path from 'path'
import os from 'os'
import fs from 'fs'

const { cleanupCache } =
  await import('../../../../../../lib/plugins/python/lib/clean.js')
const { checkForAndDeleteMaxCacheVersions } =
  await import('../../../../../../lib/plugins/python/lib/shared.js')

describe('static cache cleanup', () => {
  const log = { info: () => {} }
  let cacheLocation

  beforeEach(() => {
    cacheLocation = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-py-cache-'))
    const folders = [
      'a_x86_64_slspyc',
      'b_x86_64_slspyc',
      'c_x86_64_slspyc',
      'downloadCacheslspyc',
      'personal',
    ]
    folders.forEach((folder, i) => {
      const folderPath = path.join(cacheLocation, folder)
      fs.mkdirSync(folderPath)
      fs.writeFileSync(path.join(folderPath, 'file.txt'), folder)
      fs.utimesSync(folderPath, 1000 + i, 1000 + i)
    })
  })

  afterEach(() => {
    fs.rmSync(cacheLocation, { recursive: true, force: true })
  })

  it('cleanupCache removes the folders of the plugin and nothing else', async () => {
    await cleanupCache.call({
      options: { cacheLocation },
      serverless: {},
      log,
      progress: { get: () => ({ notice: () => {}, remove: () => {} }) },
    })

    expect(fs.readdirSync(cacheLocation)).toEqual(['personal'])
  })

  it('staticCacheMaxVersions removes the oldest installs', () => {
    checkForAndDeleteMaxCacheVersions({
      options: {
        cacheLocation,
        useStaticCache: true,
        staticCacheMaxVersions: 2,
      },
      serverless: {},
      log,
    })

    // Makes room for the install that follows
    expect(fs.readdirSync(cacheLocation).sort()).toEqual([
      'c_x86_64_slspyc',
      'downloadCacheslspyc',
      'personal',
    ])
  })
})
