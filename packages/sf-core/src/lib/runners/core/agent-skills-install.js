/**
 * `serverless agent skills install` — install/refresh bundled Agent Skills.
 * Project-scope skills go where project-site.js decides: the copy that
 * already serves the service (in it, or above it up to the repository root),
 * else the service directory, or the repository root when the service sits
 * below it, so services in one repository share one copy. User-scope skills
 * (the gateway) go into the home-rooted agent dirs. Outside a service and
 * outside the repository root only the user-scope skills install.
 * Idempotent: re-running = update.
 */
import os from 'os'
import path from 'path'
import { log } from '@serverless/util'
import { getBundledSkills } from '../../agent-skills/manifest.js'
import { assertValidDirFlags } from '../../agent-skills/resolve-targets.js'
import {
  resolveProjectSite,
  syncProjectSite,
} from '../../agent-skills/project-site.js'
import {
  pluginCopyNote,
  syncUserSkills,
} from '../../agent-skills/user-skills.js'

/**
 * Render a path for display. path.relative/path.join hand back backslashes on
 * Windows, and every line that prints one of these also appends a literal "/"
 * (or sits beside one), so an un-normalized value renders mixed separators.
 * Display paths are slash-separated on every platform.
 */
export const toDisplayPath = (relativePath) =>
  relativePath.split(path.sep).join('/')

/**
 * The lines that explain where the project skills went, shared with `agent
 * setup`. `result` is syncProjectSite's; `site` is resolveProjectSite's.
 *  - `rootInstall`: a first install wrote at the repository root.
 *  - `fallback`: a skills folder at the repository root could not be written,
 *    so the service got it instead.
 *  - `unwritable`: neither the repository root nor the service could be
 *    written.
 *  - `pluginOff`: skills installed in this service because its Claude Code
 *    settings turn off the plugin that provides them, which the shared copy
 *    leaves out.
 *  - `duplicate`: this service holds its own managed copy of skills that a
 *    shared copy above it also holds, which some agents then list twice.
 */
export const describeProjectSite = ({ site, result, projectSkills }) => {
  const rel = (dir) => toDisplayPath(site.relative(dir))
  // The folder that holds a skills folder (`<home>/.claude/skills`).
  const homeOf = (dir) => path.dirname(path.dirname(dir))
  const lines = {}
  const rootHome = site.homes[0]
  const wroteAtRoot =
    (site.kind === 'root' || site.kind === 'root-from-service') &&
    result.report.changes.some((change) => homeOf(change.dir) === rootHome)
  // Some skills folder at the root took the skills (or already had them).
  const someAtRoot = result.dirs.some(
    (dir) =>
      homeOf(dir) === rootHome &&
      (result.report.changes.some((change) => change.dir === dir) ||
        result.report.skipped.some(
          (skip) => skip.dir === dir && skip.reason !== 'unwritable',
        )),
  )
  const fellBack = result.fellBack ?? []
  const unwritable = result.unwritable ?? []
  if (wroteAtRoot) {
    lines.rootInstall = `project skills: installed at the repository root${
      site.kind === 'root' ? '' : ` (${rel(site.root)})`
    }, shared by every service in this repository`
  }
  if (fellBack.length) {
    lines.fallback = someAtRoot
      ? `project skills: ${fellBack.join(' and ')} at the repository root (${rel(site.root)}) is not writable here, so that copy was installed for this service only; run this command at the repository root to share one copy`
      : `project skills: the repository root (${rel(site.root)}) is not writable here, so they were installed for this service only; run this command at the repository root to share one copy`
  }
  if (unwritable.length) {
    lines.unwritable = `project skills: neither the repository root (${rel(site.root)}) nor this service is writable here, so ${
      someAtRoot || fellBack.length
        ? `the ${unwritable.join(' and ')} copy was`
        : 'they were'
    } not installed`
  }
  if (result.pluginOff?.length) {
    lines.pluginOff = `${result.pluginOff.join(', ')}: this service's Claude Code settings turn off the plugin that provides ${
      result.pluginOff.length > 1 ? 'them' : 'it'
    }, so ${result.pluginOff.length > 1 ? 'they are' : 'it is'} installed in .claude/skills here rather than in the shared copy`
  }
  if (
    site.kind === 'existing' &&
    site.homes.length > 1 &&
    site.homes[0] === site.startDir
  ) {
    const shared = site.homes[1]
    const where =
      shared === site.root
        ? `at the repository root (${rel(shared)})`
        : `in ${rel(shared)}`
    const { changes, skipped } = result.report
    // A copy is current when this run wrote it or found it up to date.
    const current = (skill, dir) =>
      changes.some((c) => c.skill === skill && c.dir === dir) ||
      skipped.some(
        (s) => s.skill === skill && s.dir === dir && s.reason === 'up-to-date',
      )
    const folderIn = (dir) => path.relative(homeOf(dir), dir)
    const sharedDirs = result.dirs.filter(
      (dir) => homeOf(dir) !== site.startDir,
    )
    // Advise deleting only managed copies here whose shared counterpart is
    // current: never a skill the user customized, and never one the shared
    // copy failed to take.
    const advice = result.dirs
      .filter((dir) => homeOf(dir) === site.startDir)
      .map((dir) => ({
        dir,
        names: projectSkills
          .map((skill) => skill.name)
          .filter(
            (name) =>
              current(name, dir) &&
              // The same agent folder: Claude Code reads only .claude/skills,
              // the other agents only .agents/skills.
              sharedDirs.some(
                (sharedDir) =>
                  folderIn(sharedDir) === folderIn(dir) &&
                  current(name, sharedDir),
              ),
          ),
      }))
      .filter(({ names }) => names.length)
    if (advice.length) {
      // Folders that hold the same skills share one clause.
      const byNames = new Map()
      for (const { dir, names } of advice) {
        const key = names.join(', ')
        byNames.set(key, [...(byNames.get(key) ?? []), rel(dir)])
      }
      const what = [...byNames]
        .map(([names, dirs]) => `${names} from ${dirs.join(' and ')}`)
        .join('; and ')
      lines.duplicate = `this service also holds its own copy of the project skills, below the shared one ${where}, so some agents list each skill twice; delete ${what} here to keep one`
    }
  }
  return lines
}

/**
 * Normalize the repeatable `--dir` flag.
 * It may arrive as an array, a single string, or (when the CLI re-serializes
 * argv internally) a comma-joined string like "claude,agents". Valid values
 * never contain commas, so a comma is unambiguously a delimiter.
 * Shared with `agent setup`, which honors the same flag.
 * @returns {string[]|undefined} undefined when the flag was not given
 */
export const normalizeDirFlags = (dir) =>
  dir === undefined
    ? undefined
    : (Array.isArray(dir) ? dir : [dir])
        .flatMap((value) => String(value).split(','))
        .map((value) => value.trim())
        .filter(Boolean)

export default async function agentSkillsInstall({
  configFilePath,
  options,
  // Resolved below, not as a default param: os.homedir() can throw (e.g. a
  // minimal container with no resolvable home), and a default param is
  // evaluated before any try -- which would fail the whole command instead of
  // degrading to "user-level install skipped".
  homeDir,
  // The working folder, where a run with no service config starts.
  cwd,
  getBundled = getBundledSkills, // test seam
}) {
  const logger = log.get('core:agent-skills')
  const startDir = configFilePath
    ? path.dirname(configFilePath)
    : (cwd ?? process.cwd())
  const dirFlags = normalizeDirFlags(options.dir)
  // Validated here too, so a bad --dir fails even when neither half runs.
  assertValidDirFlags(dirFlags)

  // A falsy home (throw, or HOME='' in a minimal container) must disable every
  // home-rooted path: path.join('', '.claude/skills') is RELATIVE, which would
  // write the gateway into the current working directory.
  let home
  try {
    home = homeDir ?? os.homedir()
  } catch {
    home = undefined
  }

  const bundledSkills = await getBundled()

  // Nothing bundled → nothing to write; skip the Target/target-dir noise
  // (it would announce dirs we never touched) and just say so.
  if (!bundledSkills.length) {
    logger.notice('No skills are bundled with this CLI version.')
    return { changes: [], skipped: [] }
  }

  // The gateway must never land in a repo's skills dir, and project skills
  // must never land in the user's home dirs.
  const userSkills = bundledSkills.filter((s) => s.scope === 'user')
  const projectSkills = bundledSkills.filter((s) => s.scope !== 'user')

  const site = await resolveProjectSite({
    startDir,
    hasConfig: Boolean(configFilePath),
    homeDir: home,
  })
  let report = { changes: [], skipped: [] }
  // Where the project skills went, printed after the user half beside the
  // other `project skills:` line.
  let siteLines = []
  if (site.homes.length) {
    // --dir narrows both halves: these project dirs and the user dirs below.
    const project = await syncProjectSite({
      site,
      projectSkills,
      dirFlags,
      homeDir: home,
    })
    report = project.report
    const relativize = (dir) => toDisplayPath(site.relative(dir))
    const lines = describeProjectSite({ site, result: project, projectSkills })

    // The dirs the skills went to: one a plugin took every skill from isn't one.
    for (const dir of project.dirs) {
      logger.notice(`Target: ${relativize(dir)}`)
    }
    for (const c of report.changes) {
      const rel = relativize(c.dir)
      logger.notice(
        c.action === 'added'
          ? `  + ${c.skill} v${c.toVersion} (${rel})`
          : `  ↑ ${c.skill} v${c.fromVersion} → v${c.toVersion} (${rel})`,
      )
    }
    for (const s of report.skipped.filter((s) => s.reason === 'ejected')) {
      logger.notice(
        `  · ${s.skill}: customized by you (no managed-by) — skipped`,
      )
    }
    for (const s of report.skipped.filter((s) => s.reason === 'unwritable')) {
      logger.notice(
        `  · ${s.skill}: target not writable — skipped (${relativize(s.dir)})`,
      )
    }
    for (const copy of project.pluginCopies) {
      logger.notice(`  · ${pluginCopyNote(copy)}`)
    }
    if (lines.pluginOff) logger.notice(`  · ${lines.pluginOff}`)
    if (lines.duplicate) logger.notice(`  · ${lines.duplicate}`)
    siteLines = [lines.rootInstall, lines.fallback, lines.unwritable].filter(
      Boolean,
    )
  }

  if (userSkills.length) {
    if (!home) {
      logger.notice(
        'skills: user-level install skipped (no home directory available in this environment)',
      )
    } else {
      const { report: userReport, pluginCopies } = await syncUserSkills({
        userSkills,
        homeDir: home,
        dirFlags,
      })
      for (const c of userReport.changes) {
        const rel = `~/${toDisplayPath(path.relative(home, c.dir))}`
        logger.notice(
          c.action === 'added'
            ? `  + ${c.skill} v${c.toVersion} (user: ${rel})`
            : `  ↑ ${c.skill} v${c.fromVersion} → v${c.toVersion} (user: ${rel})`,
        )
      }
      for (const s of userReport.skipped.filter(
        (s) => s.reason === 'ejected',
      )) {
        logger.notice(
          `  · ${s.skill}: customized by you (no managed-by) — skipped`,
        )
      }
      for (const copy of pluginCopies) {
        logger.notice(`  · ${pluginCopyNote(copy)}`)
      }
    }
  }

  for (const line of siteLines) logger.notice(line)
  if (site.kind === 'none' && projectSkills.length) {
    logger.notice(
      site.root
        ? `project skills: no serverless.yml in this directory; run this command in a service directory, or at the repository root (${toDisplayPath(site.relative(site.root))}) to share one copy with every service`
        : 'project skills: no serverless.yml in this directory; run this command in a service directory to install them there',
    )
  }

  logger.notice(
    'Skills auto-update when you use a newer CLI. To customize a skill, remove its metadata.managed-by line. To uninstall, delete the skill folders.',
  )
  // The returned report describes the project-dir sync (the command's contract
  // since it shipped); user-scope changes are reported on the console above.
  return report
}
