import { mkdtemp, mkdir, writeFile, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { pathToFileURL } from 'url'
import {
  lintSkills,
  newestReleaseTag,
  readReleaseBaseline,
} from '../../../../scripts/lint-skills.js'

const md = (v, body = 'body') => `---
name: sls-test
description: d
metadata:
  managed-by: serverless-framework
  version: "${v}"
---
${body}
`
let dir, manifestPath
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'skills-'))
  manifestPath = path.join(dir, 'manifest.json')
  await writeFile(manifestPath, '{}')
  await mkdir(path.join(dir, 'sls-test'))
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(1))
})
afterEach(async () => rm(dir, { recursive: true, force: true }))

const readManifest = async () =>
  JSON.parse(await readFile(manifestPath, 'utf8'))

// Seeds the baseline through the real hashing path, so no digest is hardcoded.
const seed = async () => {
  expect(
    (await lintSkills({ skillsDir: dir, manifestPath, update: true })).ok,
  ).toBe(true)
  return readManifest()
}

it('--update records version+hash; then passes clean', async () => {
  expect(
    (await lintSkills({ skillsDir: dir, manifestPath, update: true })).ok,
  ).toBe(true)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  expect(manifest['sls-test'].version).toBe(1)
  expect((await lintSkills({ skillsDir: dir, manifestPath })).ok).toBe(true)
})

it('fails when content changes without version bump', async () => {
  await lintSkills({ skillsDir: dir, manifestPath, update: true })
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(1, 'CHANGED body'))
  const res = await lintSkills({ skillsDir: dir, manifestPath })
  expect(res.ok).toBe(false)
  expect(res.errors[0]).toMatch(/bump metadata\.version/i)
})

it('passes when content change comes with version bump (after --update)', async () => {
  const seeded = await seed()
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(2, 'CHANGED body'))
  const res = await lintSkills({ skillsDir: dir, manifestPath, update: true })
  expect(res.ok).toBe(true)
  // --update has to actually rewrite the bumped-version baseline: it is the
  // documented remedy for the stale-baseline failure below, so an ok result
  // that wrote nothing would leave that state unfixable.
  const manifest = await readManifest()
  expect(manifest['sls-test'].version).toBe(2)
  expect(manifest['sls-test'].hash).not.toBe(seeded['sls-test'].hash)
  expect((await lintSkills({ skillsDir: dir, manifestPath })).ok).toBe(true)
})

it('fails when the manifest baseline is stale for a bumped version', async () => {
  await seed()
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(2, 'CHANGED body'))
  const res = await lintSkills({ skillsDir: dir, manifestPath })
  expect(res.ok).toBe(false)
  expect(res.errors).toEqual([
    'Skill "sls-test": manifest baseline is stale for version 2 — run `node packages/sf-core/scripts/lint-skills.js --update` and commit skills/manifest.json',
  ])
})

it('fails when metadata.version goes backwards', async () => {
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(3))
  await seed()
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(2))
  const res = await lintSkills({ skillsDir: dir, manifestPath })
  expect(res.ok).toBe(false)
  expect(res.errors).toContain(
    'Skill "sls-test": metadata.version went backwards (3 → 2)',
  )
})

it('fails when a skill is absent from the manifest', async () => {
  const res = await lintSkills({ skillsDir: dir, manifestPath })
  expect(res.ok).toBe(false)
  expect(res.errors[0]).toMatch(/not in manifest/)
})

it('--update leaves the manifest untouched when there are errors', async () => {
  const seeded = await seed()
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(1, 'CHANGED body'))
  const res = await lintSkills({ skillsDir: dir, manifestPath, update: true })
  expect(res.ok).toBe(false)
  expect(await readManifest()).toEqual(seeded)
})

it('fails on contract violation (missing managed-by)', async () => {
  await writeFile(
    path.join(dir, 'sls-test', 'SKILL.md'),
    '---\nname: sls-test\ndescription: d\n---\nbody',
  )
  const res = await lintSkills({ skillsDir: dir, manifestPath })
  expect(res.ok).toBe(false)
  expect(res.errors[0]).toMatch(/managed-by/)
})

describe('against the last release', () => {
  // The release baseline as the CLI reads it from the newest sf-core@* tag:
  // the manifest of that release, with the skill's content at version `v`.
  const releaseAt = async (v, body = 'body') => {
    await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(v, body))
    const manifest = await seed()
    return { tag: 'sf-core@4.48.0', manifest }
  }
  const write = (v, body) =>
    writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(v, body))

  it('passes when the content and version match the release', async () => {
    const release = await releaseAt(6)
    const res = await lintSkills({ skillsDir: dir, manifestPath, release })
    expect(res).toEqual({ ok: true, errors: [] })
  })

  it('names the next version when changed content keeps the released one', async () => {
    const release = await releaseAt(6)
    await write(6, 'CHANGED body')
    const res = await lintSkills({
      skillsDir: dir,
      manifestPath,
      release,
      update: true,
    })
    expect(res.ok).toBe(false)
    expect(res.errors).toEqual([
      'Skill "sls-test": content changed since sf-core@4.48.0, which shipped version 6 — set metadata.version to 7 and rerun with --update',
    ])
  })

  it('passes changed content at one past the release, after --update', async () => {
    const release = await releaseAt(6)
    await write(7, 'CHANGED body')
    expect(
      (
        await lintSkills({
          skillsDir: dir,
          manifestPath,
          release,
          update: true,
        })
      ).ok,
    ).toBe(true)
    expect(
      (await lintSkills({ skillsDir: dir, manifestPath, release })).ok,
    ).toBe(true)
  })

  it('takes more edits under the same unreleased version with --update alone', async () => {
    const release = await releaseAt(6)
    await write(7, 'first change')
    await lintSkills({ skillsDir: dir, manifestPath, release, update: true })
    await write(7, 'second change')
    const stale = await lintSkills({ skillsDir: dir, manifestPath, release })
    expect(stale.errors).toEqual([
      'Skill "sls-test": manifest baseline is stale for version 7 — run `node packages/sf-core/scripts/lint-skills.js --update` and commit skills/manifest.json',
    ])
    expect(
      (
        await lintSkills({
          skillsDir: dir,
          manifestPath,
          release,
          update: true,
        })
      ).ok,
    ).toBe(true)
    expect((await readManifest())['sls-test'].version).toBe(7)
  })

  it('rejects a version more than one past the release', async () => {
    const release = await releaseAt(6)
    await write(9, 'CHANGED body')
    const res = await lintSkills({
      skillsDir: dir,
      manifestPath,
      release,
      update: true,
    })
    expect(res.errors).toEqual([
      'Skill "sls-test": metadata.version is 9, but sf-core@4.48.0 shipped version 6 — a change ships as 7, however many edits it takes; set metadata.version to 7 and rerun with --update',
    ])
  })

  it('lets a branch come back down to one past the release', async () => {
    const release = await releaseAt(6)
    await write(9, 'CHANGED body')
    // a manifest an older linter accepted at 9
    const branch = await readManifest()
    await writeFile(
      manifestPath,
      JSON.stringify({ 'sls-test': { ...branch['sls-test'], version: 9 } }),
    )
    await write(7, 'CHANGED body')
    expect(
      (
        await lintSkills({
          skillsDir: dir,
          manifestPath,
          release,
          update: true,
        })
      ).ok,
    ).toBe(true)
    expect((await readManifest())['sls-test'].version).toBe(7)
  })

  it('rejects a version below the release', async () => {
    const release = await releaseAt(6)
    await write(5, 'CHANGED body')
    const res = await lintSkills({
      skillsDir: dir,
      manifestPath,
      release,
      update: true,
    })
    expect(res.errors).toContain(
      'Skill "sls-test": metadata.version went backwards (sf-core@4.48.0 shipped 6, now 5)',
    )
  })

  it('keeps a never-released skill at version 1', async () => {
    const release = { tag: 'sf-core@4.48.0', manifest: {} }
    await write(2, 'CHANGED body')
    const res = await lintSkills({
      skillsDir: dir,
      manifestPath,
      release,
      update: true,
    })
    expect(res.errors).toEqual([
      'Skill "sls-test": not in sf-core@4.48.0, so it ships as version 1 — set metadata.version to 1 and rerun with --update',
    ])
    await write(1, 'CHANGED again')
    expect(
      (
        await lintSkills({
          skillsDir: dir,
          manifestPath,
          release,
          update: true,
        })
      ).ok,
    ).toBe(true)
  })
})

it('without a release baseline, the bump message states the release rule', async () => {
  await seed()
  await writeFile(path.join(dir, 'sls-test', 'SKILL.md'), md(1, 'CHANGED body'))
  const res = await lintSkills({ skillsDir: dir, manifestPath, release: null })
  expect(res.errors).toEqual([
    'Skill "sls-test": content changed but metadata.version is still "1" — bump metadata.version to one past the version the last release shipped (git show <newest sf-core@* tag>:skills/manifest.json); if this branch already went past that, keep that number, delete the skill\'s entry from skills/manifest.json and rerun with --update',
  ])
})

it('picks the newest sf-core release tag by version, ignoring others', () => {
  expect(
    newestReleaseTag([
      'sf-core@4.9.0',
      'sf-core@4.48.0',
      'sf-core@4.48.0-canary.1',
      'binary-installer@9.0.0',
      '',
      'sf-core@4.47.3',
    ]),
  ).toBe('sf-core@4.48.0')
  expect(newestReleaseTag(['v1.0.0'])).toBeUndefined()
})

it('treats a skill named after an Object property as absent from a manifest', async () => {
  // `manifest.constructor` is Object.prototype.constructor unless the manifest
  // has its own entry, which must not count as a released skill.
  await rm(path.join(dir, 'sls-test'), { recursive: true })
  await mkdir(path.join(dir, 'constructor'))
  await writeFile(
    path.join(dir, 'constructor', 'SKILL.md'),
    md(2).replace('name: sls-test', 'name: constructor'),
  )
  const release = { tag: 'sf-core@4.48.0', manifest: {} }
  const res = await lintSkills({ skillsDir: dir, manifestPath, release })
  expect(res.errors).toEqual([
    'Skill "constructor": not in sf-core@4.48.0, so it ships as version 1 — set metadata.version to 1 and rerun with --update',
    'Skill "constructor" not in manifest — run with --update and commit skills/manifest.json',
  ])
  const fallback = await lintSkills({ skillsDir: dir, manifestPath })
  expect(fallback.errors).toEqual([
    'Skill "constructor" not in manifest — run with --update and commit skills/manifest.json',
  ])
})

describe('reading the last release from git', () => {
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  let origin
  beforeEach(async () => {
    // origin: a release tag on an older commit, newer commits after it
    origin = path.join(dir, 'origin')
    await mkdir(path.join(origin, 'skills'), { recursive: true })
    git(origin, 'init', '-q', '-b', 'main')
    git(origin, 'config', 'user.email', 't@example.com')
    git(origin, 'config', 'user.name', 't')
    for (const [i, version] of [6, 7, 7].entries()) {
      await writeFile(
        path.join(origin, 'skills', 'manifest.json'),
        JSON.stringify({ 'sls-test': { version, hash: `h${i}` } }),
      )
      git(origin, 'add', '-A')
      git(origin, 'commit', '-q', '-m', `c${i}`)
      if (i === 0) git(origin, 'tag', 'sf-core@4.48.0')
    }
  })
  const clone = (name, ...args) => {
    const target = path.join(dir, name)
    // a file:// URL, as --depth is ignored for a plain local path
    git(
      dir,
      'clone',
      '-q',
      '--no-tags',
      ...args,
      pathToFileURL(origin).href,
      target,
    )
    return target
  }

  it('fetches the tag into a full clone without making it shallow', () => {
    const repo = clone('full')
    expect(readReleaseBaseline(repo)).toEqual({
      release: {
        tag: 'sf-core@4.48.0',
        manifest: { 'sls-test': { version: 6, hash: 'h0' } },
      },
    })
    expect(git(repo, 'rev-parse', '--is-shallow-repository')).toBe('false')
  })

  it('fetches only the tagged commit into a shallow clone', () => {
    const repo = clone('shallow', '--depth=1')
    expect(readReleaseBaseline(repo).release.manifest).toEqual({
      'sls-test': { version: 6, hash: 'h0' },
    })
  })

  it('gives the reason when no tag is reachable', () => {
    const repo = clone('notag')
    git(origin, 'tag', '-d', 'sf-core@4.48.0')
    expect(readReleaseBaseline(repo)).toEqual({
      reason: 'no sf-core@* tag here or on origin',
    })
  })
})
