import { describe, it, expect } from '@jest/globals'
import os from 'os'
import path from 'path'
import JSZip from 'jszip'

const { writeZip } =
  await import('../../../../../../lib/plugins/python/lib/zipTree.js')

describe('writeZip', () => {
  it('rejects when the zip file cannot be written', async () => {
    const zip = new JSZip()
    zip.file('a.txt', 'a')
    const target = path.join(os.tmpdir(), 'sls-no-such-dir', 'nested', 'x.zip')
    await expect(writeZip(zip, target)).rejects.toThrow(/ENOENT/)
  })
})
