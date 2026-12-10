/**
 * Where the project skills of a service live. In a repository with several
 * services they are shared: one copy, found the way Claude Code, Codex and
 * Copilot CLI find skills, by walking up from the folder they start in to the
 * repository root (the nearest folder with a `.git` entry). Used by
 * `agent skills install`, `agent setup` and the automatic update.
 */
import { existsSync, realpathSync } from 'fs'
import path from 'path'
import { hasManagedSkills, syncSkills } from './engine.js'
import { findClaudePluginSkill } from './plugin-skills.js'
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
    hasConfig: Boolean(hasConfig),
    relative: (dir) =>
      path.relative(isInside(dir, start) ? start : realStart, dir),
  }
}

const emptyResult = () => ({
  report: { changes: [], skipped: [] },
  dirs: [],
  pluginCopies: [],
})

/**
 * The skills folders in `report` where nothing was written because every
 * write failed.
 */
const unwritableDirs = ({ report }) => {
  const dirs = [...new Set(report.skipped.map((skip) => skip.dir))]
  return dirs.filter(
    (dir) =>
      !report.changes.some((change) => change.dir === dir) &&
      report.skipped
        .filter((skip) => skip.dir === dir)
        .every((skip) => skip.reason === 'unwritable'),
  )
}

/**
 * Converge the project skills into every folder of `site.homes`, each through
 * the usual ladder (resolveTargetDirs) and plugin rules (syncProjectSkills).
 * `mode: 'auto'` (the automatic update) only updates skills folders that
 * already hold managed skills. When a first install at the repository root
 * from a service can't write a skills folder there (an agent sandbox that
 * limits writes to the working folder), it installs that folder in the
 * service instead and names it in `fellBack`; when the service can't be
 * written either, it names it in `unwritable` and reports both failures.
 *
 * @returns {Promise<{report: {changes: Array, skipped: Array}, dirs: string[], pluginCopies: Array, fellBack: string[], unwritable: string[], pluginOff: string[]}>}
 *   `fellBack` and `unwritable` hold skills folders relative to their home
 *   (`.claude/skills`); `fellBack` is empty when nothing fell back.
 *   `pluginOff` names the skills installed in the service's .claude/skills
 *   because its settings turn off the plugin that provides them.
 */
export const syncProjectSite = async ({
  site,
  projectSkills,
  mode = 'install',
  dirFlags,
  homeDir,
  findPluginSkill = findClaudePluginSkill, // test seam
}) => {
  const syncAt = async (serviceDir, only) => {
    let targetDirs = await resolveTargetDirs({
      mode,
      dirFlags,
      serviceDir,
      homeDir,
    })
    // A fallback writes exactly the folders that failed at the root.
    if (only)
      targetDirs = only.map((folder) =>
        path.join(serviceDir, ...folder.split('/')),
      )
    if (!targetDirs.length) return emptyResult()
    const result = await syncProjectSkills({
      projectSkills,
      targetDirs,
      serviceDir,
      homeDir,
      dirFlags,
      findPluginSkill,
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

  // The skills folder of `dir`, relative to `home`, slash-separated.
  const folderOf = (home, dir) =>
    path.relative(home, dir).split(path.sep).join('/')

  const merged = {
    ...emptyResult(),
    fellBack: [],
    unwritable: [],
    pluginOff: [],
  }
  const add = (result, { except = [], pluginCopies = true } = {}) => {
    const keep = (entry) => !except.includes(entry.dir)
    merged.report.changes.push(...result.report.changes.filter(keep))
    merged.report.skipped.push(...result.report.skipped.filter(keep))
    for (const dir of result.dirs)
      if (!except.includes(dir) && !merged.dirs.includes(dir))
        merged.dirs.push(dir)
    if (pluginCopies) merged.pluginCopies.push(...result.pluginCopies)
  }
  /**
   * A shared copy follows the Claude Code settings of the folder it lives in,
   * so it leaves out a skill a plugin provides there. When this service's own
   * settings turn that plugin off, Claude Code started here would find the
   * skill nowhere: it goes into the service's .claude/skills instead, which
   * no session with the plugin on reads. When the plugin left on here is
   * older than the bundled skill, it goes there too, with the note that
   * Claude Code lists it twice (as for a service's own copy). Only a service
   * gets such a copy: a folder with no config never gets a new one.
   */
  const addWithPluginOff = async (home, result) => {
    const leftOut =
      mode === 'install' &&
      site.hasConfig &&
      !dirFlags?.length &&
      homeDir &&
      home !== site.startDir
        ? result.pluginCopies.filter((copy) => !copy.alsoInstalled)
        : []
    const here = new Map()
    for (const copy of leftOut) {
      const skill = projectSkills.find((s) => s.name === copy.skill)
      if (!skill) continue
      const plugin = await findPluginSkill({
        homeDir,
        skillName: copy.skill,
        projectDir: site.startDir,
      })
      if (!plugin || plugin.version < skill.version) here.set(skill, plugin)
    }
    const claudeDir = path.join(site.startDir, ...DIR_MAP.claude.split('/'))
    const local = here.size
      ? await syncSkills({
          bundledSkills: [...here.keys()],
          targetDirs: [claudeDir],
        })
      : { changes: [], skipped: [] }
    // Only a copy that is now in place here counts; an unwritable or
    // customized one is reported as such and keeps the shared copy's note.
    const inPlace = [...here.keys()]
      .map((skill) => skill.name)
      .filter(
        (name) =>
          local.changes.some((c) => c.skill === name) ||
          local.skipped.some(
            (s) => s.skill === name && s.reason === 'up-to-date',
          ),
      )
    add({
      ...result,
      pluginCopies: result.pluginCopies.filter(
        (copy) => !inPlace.includes(copy.skill),
      ),
    })
    if (!here.size) return
    const label = site.relative(claudeDir).split(path.sep).join('/')
    add({
      report: local,
      dirs: [claudeDir],
      pluginCopies: [...here]
        .filter(([skill, plugin]) => plugin && inPlace.includes(skill.name))
        .map(([skill, plugin]) => ({
          skill: skill.name,
          version: plugin.version,
          alsoInstalled: true,
          older: true,
          ...(plugin.id && { id: plugin.id }),
          dir: label,
          shared: true,
        })),
    })
    merged.pluginOff.push(
      ...[...here]
        .filter(([skill, plugin]) => !plugin && inPlace.includes(skill.name))
        .map(([skill]) => skill.name),
    )
  }
  for (const home of site.homes) {
    const result = await syncAt(home)
    const failed =
      site.kind === 'root-from-service' ? unwritableDirs(result) : []
    if (!failed.length) {
      await addWithPluginOff(home, result)
      continue
    }
    const retried = failed.map((dir) => folderOf(home, dir))
    const fallback = await syncAt(site.startDir, retried)
    // Each retried folder in the service: took a write (it fell back), holds
    // only copies it keeps (customized or current, reported as such), or
    // could not be written either.
    const inService = (dir, entries) =>
      entries.some((entry) => folderOf(site.startDir, entry.dir) === dir)
    const tookOver = retried.filter((folder) =>
      inService(folder, fallback.report.changes),
    )
    const stillFailed = retried.filter(
      (folder) =>
        !tookOver.includes(folder) &&
        inService(
          folder,
          fallback.report.skipped.filter(
            (skip) => skip.reason === 'unwritable',
          ),
        ),
    )
    // A root folder the service serves leaves the report; one that failed in
    // both places stays, beside the service's failure.
    const served = failed.filter(
      (dir) => !stillFailed.includes(folderOf(home, dir)),
    )
    add(result, {
      except: served,
      // The service's check of its own .claude/skills replaces the root's.
      pluginCopies: !retried.includes(DIR_MAP.claude),
    })
    add(fallback)
    merged.fellBack.push(...tookOver)
    merged.unwritable.push(...stillFailed)
  }
  return merged
}
