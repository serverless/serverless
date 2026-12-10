import { describe, it, expect, afterEach } from '@jest/globals'
import fs from 'fs'
import os from 'os'
import path from 'path'

const { pyprojectTomlToRequirements } =
  await import('../../../../../../lib/plugins/python/lib/poetry.js')

const PYPROJECT =
  '[tool.poetry]\nname = "web"\nversion = "0.1.0"\n\n[build-system]\nrequires = ["poetry-core"]\n'

const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true })
})

const service = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sls-poetry-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  return dir
}

const plugin = (servicePath) => ({
  servicePath,
  serverless: { cli: { log: () => {} } },
  options: {
    usePoetry: true,
    requirePoetryLockFile: true,
    poetryWithGroups: [],
    poetryWithoutGroups: [],
    poetryOnlyGroups: [],
  },
})

describe('pyprojectTomlToRequirements with requirePoetryLockFile', () => {
  it('reads poetry.lock beside the module pyproject.toml, not in the working directory', async () => {
    const dir = service({
      'web/pyproject.toml': PYPROJECT,
      'web/poetry.lock': '',
    })
    const error = await pyprojectTomlToRequirements('web', plugin(dir)).then(
      () => null,
      (e) => e,
    )
    // It goes on to `poetry export` (which may fail here), past the lock check.
    expect(error?.code).not.toBe('MISSING_REQUIRED_POETRY_LOCK')
  })

  it('stops when the module has no poetry.lock, even with one in the service directory', async () => {
    const dir = service({ 'web/pyproject.toml': PYPROJECT, 'poetry.lock': '' })
    await expect(
      pyprojectTomlToRequirements('web', plugin(dir)),
    ).rejects.toMatchObject({ code: 'MISSING_REQUIRED_POETRY_LOCK' })
  })
})
