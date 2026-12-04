import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import crypto from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import JSZip from 'jszip'
import createZipFile from '../../../../../lib/utils/fs/create-zip-file.js'

const writeTree = async (dir, files) => {
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(dir, name)
    await fsp.mkdir(path.dirname(filePath), { recursive: true })
    await fsp.writeFile(filePath, content)
  }
}

const sha256 = async (filePath) =>
  crypto
    .createHash('sha256')
    .update(await fsp.readFile(filePath))
    .digest('base64')

describe('createZipFile', () => {
  let dir

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-zip-file-'))
  })

  afterEach(() => {
    jest.useRealTimers()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('builds a byte-identical zip from the same files on another machine', async () => {
    const files = {
      'handler.js': 'exports.handler = () => {}',
      'lib/utils.js': 'module.exports = {}',
      'lib/nested/a.js': 'a',
      'b.js': 'b',
    }
    await writeTree(path.join(dir, 'first'), files)
    // Same contents, written in another order and with other timestamps, as a
    // fresh CI runner would have them
    await writeTree(
      path.join(dir, 'second'),
      Object.fromEntries(Object.entries(files).reverse()),
    )
    const later = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
    for (const name of Object.keys(files)) {
      await fsp.utimes(path.join(dir, 'second', name), later, later)
    }

    const firstZip = await createZipFile(
      path.join(dir, 'first'),
      path.join(dir, 'first.zip'),
    )
    // ...and builds it days later. Only the clock is faked: archiver's
    // streams still need real timers.
    jest.useFakeTimers({
      now: later,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    })
    const secondZip = await createZipFile(
      path.join(dir, 'second'),
      path.join(dir, 'second.zip'),
    )

    expect(await sha256(secondZip)).toBe(await sha256(firstZip))
  })

  it('stamps every entry with the same fixed date, in name order', async () => {
    await writeTree(path.join(dir, 'src'), {
      'z.js': 'z',
      'a/b.js': 'b',
      'm.js': 'm',
    })

    const zipPath = await createZipFile(
      path.join(dir, 'src'),
      path.join(dir, 'out.zip'),
    )
    const zip = await JSZip.loadAsync(await fsp.readFile(zipPath))
    const entries = Object.values(zip.files)

    expect(entries.map(({ name }) => name)).toEqual(['a/b.js', 'm.js', 'z.js'])
    // The zip format starts at 1980; archiver clamps an earlier date to it
    for (const entry of entries) {
      expect(entry.date.getUTCFullYear()).toBeLessThanOrEqual(1980)
    }
  })
})
