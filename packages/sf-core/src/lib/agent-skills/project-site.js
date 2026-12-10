/**
 * Where the project skills of a service live. In a repository with several
 * services they are shared: one copy, found the way Claude Code, Codex and
 * Copilot CLI find skills, by walking up from the folder they start in to the
 * repository root (the nearest folder with a `.git` entry). Used by
 * `agent skills install`, `agent setup` and the automatic update.
 */
import { existsSync, realpathSync } from 'fs'
import path from 'path'
import { hasManagedSkills } from './engine.js'
import { DIR_MAP, resolveTargetDirs } from './resolve-targets.js'
import { syncProjectSkills } from './user-skills.js'

/**
 * The physical path, as the agents use it (and as the plugin check resolves
 * it, through the native call); the given one when it can't be resolved.
 */
const realOrResolved = (dir) => {
  try {
    return realpathSync.native(dir)
  } catch {
    return path.resolve(dir)
  }
}

const isInside = (dir, parent) =>
  dir === parent || dir.startsWith(parent + path.sep)

/**
 * The repository root of `dir`: the nearest folder, `dir` included, with a
 * `.git` entry (a worktree or submodule has a `.git` file, which counts). The
 * walk has no level limit, like the agents'. It stops at the home folder,
 * which is never a repository root here: its `.claude/skills` holds the
 * user-level skill. Returns the real path, or undefined.
 */
export const findRepoRoot = (dir, { homeDir } = {}) => {
  const home = homeDir ? realOrResolved(homeDir) : undefined
  let current = realOrResolved(dir)
  for (;;) {
    if (current === home) return undefined
    if (existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/** True when `dir` holds managed project skills in either skills folder. */
const holdsProjectSkills = async (dir) => {
  for (const key of Object.keys(DIR_MAP)) {
    if (
      await hasManagedSkills(path.join(dir, ...DIR_MAP[key].split('/')), {
        projectOnly: true,
      })
    )
      return true
  }
  return false
}

/**
 * Decide where the project skills go for a run started in `startDir` (the
 * config's folder, else the working folder).
 *
 * `homes` are the folders whose skills folders are written, nearest first;
 * `kind` says why:
 *  - `existing`: every folder from `startDir` up to the repository root that
 *    already holds project skills (never the home folder). Nothing new is
 *    created anywhere else.
 *  - `service`: a config at the repository root, or outside any repository:
 *    the config's folder.
 *  - `root-from-service`: a config below the repository root with no copy on
 *    the way up: the repository root, so every service shares one copy.
 *  - `root`: no config, and `startDir` is the repository root.
 *  - `none`: no config anywhere else: no project skills.
 *
 * `relative(dir)` renders a path relative to `startDir`. Folders above it are
 * real paths, so they are measured from the real `startDir`.
 */
export const resolveProjectSite = async ({ startDir, hasConfig, homeDir }) => {
  const start = path.resolve(startDir)
  const realStart = realOrResolved(start)
  const home = homeDir ? realOrResolved(homeDir) : undefined
  const realRoot = findRepoRoot(realStart, { homeDir: home })
  const asGiven = (dir) => (dir === realStart ? start : dir)

  const levels = [realStart]
  if (realRoot) {
    for (let dir = realStart; dir !== realRoot;) {
      dir = path.dirname(dir)
      levels.push(dir)
    }
  }
  let homes = []
  for (const level of levels) {
    if (level === home) continue
    if (await holdsProjectSkills(level)) homes.push(asGiven(level))
  }

  const root = realRoot && asGiven(realRoot)
  const atRoot = realRoot !== undefined && realRoot === realStart
  let kind
  if (homes.length) kind = 'existing'
  else if (hasConfig && (!realRoot || atRoot)) {
    kind = 'service'
    homes = [start]
  } else if (hasConfig) {
    kind = 'root-from-service'
    homes = [root]
  } else if (atRoot) {
    kind = 'root'
    homes = [start]
  } else kind = 'none'

  return {
    kind,
    homes,
    root,
    startDir: start,
    atRoot,
    relative: (dir) =>
      path.relative(isInside(dir, start) ? start : realStart, dir),
  }
}

const emptyResult = () => ({
  report: { changes: [], skipped: [] },
  dirs: [],
  pluginCopies: [],
})

/** Nothing was written because every write failed. */
const notWritable = ({ report }) =>
  !report.changes.length &&
  report.skipped.length > 0 &&
  report.skipped.every((skip) => skip.reason === 'unwritable')

/**
 * Converge the project skills into every folder of `site.homes`, each through
 * the usual ladder (resolveTargetDirs) and plugin rules (syncProjectSkills).
 * `mode: 'auto'` (the automatic update) only updates skills folders that
 * already hold managed skills. When a first install at the repository root
 * from a service can't write there (an agent sandbox that limits writes to the
 * working folder), it installs in the service instead and sets `fellBack`.
 *
 * @returns {Promise<{report: {changes: Array, skipped: Array}, dirs: string[], pluginCopies: Array, fellBack: boolean}>}
 */
export const syncProjectSite = async ({
  site,
  projectSkills,
  mode = 'install',
  dirFlags,
  homeDir,
}) => {
  const syncAt = async (serviceDir) => {
    const targetDirs = await resolveTargetDirs({
      mode,
      dirFlags,
      serviceDir,
      homeDir,
    })
    if (!targetDirs.length) return emptyResult()
    const result = await syncProjectSkills({
      projectSkills,
      targetDirs,
      serviceDir,
      homeDir,
      dirFlags,
    })
    // Name the .claude/skills folder of this home in the plugin note.
    const claudeDir = site
      .relative(path.join(serviceDir, ...DIR_MAP.claude.split('/')))
      .split(path.sep)
      .join('/')
    return {
      ...result,
      pluginCopies: result.pluginCopies.map((copy) => ({
        ...copy,
        dir: claudeDir,
      })),
    }
  }

  const merged = { ...emptyResult(), fellBack: false }
  for (const home of site.homes) {
    let result = await syncAt(home)
    if (site.kind === 'root-from-service' && notWritable(result)) {
      result = await syncAt(site.startDir)
      merged.fellBack = true
    }
    merged.report.changes.push(...result.report.changes)
    merged.report.skipped.push(...result.report.skipped)
    for (const dir of result.dirs)
      if (!merged.dirs.includes(dir)) merged.dirs.push(dir)
    merged.pluginCopies.push(...result.pluginCopies)
  }
  return merged
}
