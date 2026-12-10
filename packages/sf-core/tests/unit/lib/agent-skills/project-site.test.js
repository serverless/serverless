import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import {
  findRepoRoot,
  resolveProjectSite,
  syncProjectSite,
} from '../../../../src/lib/agent-skills/project-site.js'

// Real paths, so the expectations match what the look-up returns on macOS,
// where the temporary folder is reached through a symlink.
let base, home
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'site-')))
  home = await realpath(await mkdtemp(path.join(tmpdir(), 'home-')))
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

const skillMd = (name, scope) => `---
name: ${name}
description: d
metadata:
  managed-by: serverless-framework
  version: "1"${scope ? `\n  scope: ${scope}` : ''}
---
body
`
const putSkill = async (dir, agentDir, name, scope) => {
  const skillDir = path.join(dir, agentDir, 'skills', name)
  await mkdir(skillDir, { recursive: true })
  await writeFile(path.join(skillDir, 'SKILL.md'), skillMd(name, scope))
}
const projectSkills = [
  {
    name: 'sls-project',
    version: 1,
    files: { 'SKILL.md': skillMd('sls-project') },
  },
]

// repo/            (.git)
//   services/a/    (serverless.yml)
//   docs/
const makeRepo = async () => {
  const repo = path.join(base, 'repo')
  const svc = path.join(repo, 'services', 'a')
  await mkdir(path.join(repo, '.git'), { recursive: true })
  await mkdir(svc, { recursive: true })
  await mkdir(path.join(repo, 'docs'))
  await writeFile(path.join(svc, 'serverless.yml'), 'service: a\n')
  return { repo, svc, docs: path.join(repo, 'docs') }
}

describe('findRepoRoot', () => {
  it('returns the nearest folder with a .git folder', async () => {
    const { repo, svc } = await makeRepo()
    expect(findRepoRoot(svc)).toBe(repo)
    expect(findRepoRoot(repo)).toBe(repo)
  })

  it('counts the .git file of a worktree or submodule', async () => {
    const { repo, svc } = await makeRepo()
    await writeFile(path.join(svc, '.git'), 'gitdir: ../../.git/worktrees/a\n')
    expect(findRepoRoot(svc)).toBe(svc)
    expect(findRepoRoot(path.join(repo, 'docs'))).toBe(repo)
  })

  it('has no level limit', async () => {
    const { repo } = await makeRepo()
    const deep = path.join(repo, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i')
    await mkdir(deep, { recursive: true })
    expect(findRepoRoot(deep)).toBe(repo)
  })

  it('is undefined outside a repository', () => {
    expect(findRepoRoot(base)).toBeUndefined()
  })

  it('stops at the home folder, even when the home folder is a repository', async () => {
    await mkdir(path.join(home, '.git'))
    const svc = path.join(home, 'projects', 'svc')
    await mkdir(svc, { recursive: true })
    expect(findRepoRoot(svc, { homeDir: home })).toBeUndefined()
    expect(findRepoRoot(home, { homeDir: home })).toBeUndefined()
    // Without a home folder to stop at, the walk reaches it.
    expect(findRepoRoot(svc)).toBe(home)
  })
})

describe('resolveProjectSite', () => {
  it('a service below the root with no copy anywhere: the root', async () => {
    const { repo, svc } = await makeRepo()
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({
      kind: 'root-from-service',
      homes: [repo],
      root: repo,
      startDir: svc,
      atRoot: false,
    })
    expect(site.relative(repo)).toBe(path.join('..', '..'))
  })

  it('a service at the root: the service, as before', async () => {
    const { repo } = await makeRepo()
    await writeFile(path.join(repo, 'serverless.yml'), 'service: r\n')
    const site = await resolveProjectSite({
      startDir: repo,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'service', homes: [repo], atRoot: true })
  })

  it('a service outside any repository: the service, as before', async () => {
    const site = await resolveProjectSite({
      startDir: base,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'service', homes: [base] })
    expect(site.root).toBeUndefined()
  })

  it('the repository root with no config: the root', async () => {
    const { repo } = await makeRepo()
    const site = await resolveProjectSite({
      startDir: repo,
      hasConfig: false,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'root', homes: [repo], atRoot: true })
  })

  it('a folder below the root with no config: nowhere, and names the root', async () => {
    const { repo, docs } = await makeRepo()
    const site = await resolveProjectSite({
      startDir: docs,
      hasConfig: false,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'none', homes: [], root: repo })
    expect(site.relative(repo)).toBe('..')
  })

  it('no config outside a repository: nowhere', async () => {
    const site = await resolveProjectSite({
      startDir: base,
      hasConfig: false,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'none', homes: [] })
  })

  it('finds a copy at the root from a service, and adds none in the service', async () => {
    const { repo, svc } = await makeRepo()
    await putSkill(repo, '.agents', 'sls-project')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'existing', homes: [repo] })
  })

  it('finds a copy with no config below the root', async () => {
    const { repo, docs } = await makeRepo()
    await putSkill(repo, '.claude', 'sls-project')
    const site = await resolveProjectSite({
      startDir: docs,
      hasConfig: false,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'existing', homes: [repo] })
  })

  it('lists every level that holds a copy, nearest first', async () => {
    const { repo, svc } = await makeRepo()
    await putSkill(repo, '.claude', 'sls-project')
    await putSkill(svc, '.claude', 'sls-project')
    await putSkill(path.join(repo, 'services'), '.agents', 'sls-project')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site.homes).toEqual([svc, path.join(repo, 'services'), repo])
  })

  it('does not look above the repository root', async () => {
    const { svc } = await makeRepo()
    await putSkill(base, '.claude', 'sls-project')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site.kind).toBe('root-from-service')
  })

  it('does not count the user-level skill as a copy', async () => {
    const { repo, svc } = await makeRepo()
    await putSkill(repo, '.claude', 'sls-gateway', 'user')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'root-from-service', homes: [repo] })
  })

  it('never makes the home folder a home, even when it is a repository', async () => {
    await mkdir(path.join(home, '.git'))
    await putSkill(home, '.claude', 'sls-gateway', 'user')
    await putSkill(home, '.agents', 'sls-project')
    const svc = path.join(home, 'projects', 'svc')
    await mkdir(svc, { recursive: true })
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    expect(site).toMatchObject({ kind: 'service', homes: [svc] })
    expect(site.root).toBeUndefined()
  })
  ;(process.platform === 'win32' ? it.skip : it)(
    'walks up from the real path of a symlinked service folder',
    async () => {
      const { repo, svc } = await makeRepo()
      await putSkill(repo, '.claude', 'sls-project')
      const link = path.join(base, 'link-to-a')
      await symlink(svc, link)
      const site = await resolveProjectSite({
        startDir: link,
        hasConfig: true,
        homeDir: home,
      })
      expect(site).toMatchObject({
        kind: 'existing',
        homes: [repo],
        root: repo,
      })
      // The start folder keeps the path it was given.
      expect(site.startDir).toBe(link)
      expect(site.relative(path.join(repo, '.claude', 'skills'))).toBe(
        path.join('..', '..', '.claude', 'skills'),
      )
    },
  )
})

describe('syncProjectSite', () => {
  it('installs at the root from a service', async () => {
    const { repo, svc } = await makeRepo()
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    const result = await syncProjectSite({
      site,
      projectSkills,
      homeDir: home,
    })
    expect(result.fellBack).toEqual([])
    expect(
      existsSync(path.join(repo, '.claude', 'skills', 'sls-project')),
    ).toBe(true)
    expect(existsSync(path.join(svc, '.claude'))).toBe(false)
    expect(existsSync(path.join(svc, '.agents'))).toBe(false)
  })

  it('installs in the service, and says so, when the root is not writable', async () => {
    const { repo, svc } = await makeRepo()
    // A file where the skills folders would go makes every write there fail,
    // whoever runs the test.
    await writeFile(path.join(repo, '.claude'), '')
    await writeFile(path.join(repo, '.agents'), '')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    const result = await syncProjectSite({
      site,
      projectSkills,
      homeDir: home,
    })
    expect(result.fellBack).toEqual(['.claude/skills', '.agents/skills'])
    expect(existsSync(path.join(svc, '.claude', 'skills', 'sls-project'))).toBe(
      true,
    )
    expect(result.report.skipped).toEqual([])
    expect(result.dirs.every((dir) => dir.startsWith(svc))).toBe(true)
  })

  it('reports no fallback when the service keeps a customized copy in the folder the root could not take', async () => {
    const { repo, svc } = await makeRepo()
    await writeFile(path.join(repo, '.agents'), '')
    const custom = path.join(svc, '.agents', 'skills', 'sls-project')
    await mkdir(custom, { recursive: true })
    await writeFile(
      path.join(custom, 'SKILL.md'),
      '---\nname: sls-project\ndescription: mine\n---\nmine\n',
    )
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    const result = await syncProjectSite({
      site,
      projectSkills,
      dirFlags: ['claude', 'agents'],
      homeDir: home,
    })
    expect(result.fellBack).toEqual([])
    expect(result.unwritable).toEqual([])
    expect(result.report.changes.map((c) => c.dir)).toEqual([
      path.join(repo, '.claude', 'skills'),
    ])
    expect(result.report.skipped).toEqual([
      {
        skill: 'sls-project',
        dir: path.join(svc, '.agents', 'skills'),
        reason: 'ejected',
      },
    ])
  })

  it('updates every level that holds a copy and creates none', async () => {
    const { repo, svc } = await makeRepo()
    await putSkill(repo, '.agents', 'sls-project')
    await putSkill(svc, '.claude', 'sls-project')
    const site = await resolveProjectSite({
      startDir: svc,
      hasConfig: true,
      homeDir: home,
    })
    const result = await syncProjectSite({
      site,
      projectSkills: [{ ...projectSkills[0], version: 2 }],
      mode: 'auto',
      homeDir: home,
    })
    expect(result.report.changes.map((c) => c.dir)).toEqual([
      path.join(svc, '.claude', 'skills'),
      path.join(repo, '.agents', 'skills'),
    ])
    expect(existsSync(path.join(repo, '.claude'))).toBe(false)
    expect(existsSync(path.join(svc, '.agents'))).toBe(false)
  })
})
