/**
 * Post-command auto-update: silently converge already-installed managed
 * skills to the bundled set — user-scope skills in the home dirs, project
 * skills in the service dir and in every folder above it, up to the
 * repository root, that already holds them (a copy shared by several
 * services), each only where our skills already live.
 * Guards: never in CI, never for the `agent` command itself, no service
 * config skips the project half, and NEVER throws — a skills problem must
 * not break the user's actual command.
 */
import os from 'os'
import path from 'path'
import { log, isCICDEnvironment } from '@serverless/util'
import { getBundledSkills } from './manifest.js'
import { resolveUserTargetDirs } from './resolve-targets.js'
import { hasManagedSkills } from './engine.js'
import { resolveProjectSite, syncProjectSite } from './project-site.js'
import { syncUserSkillsWithin } from './user-skills.js'

/**
 * The changes as one list, each skill change named once however many folders it happened in:
 * `serverless-framework v1→v2, +serverless-dev-mode`.
 */
export const summarizeChanges = (changes) =>
  [
    ...new Set(
      changes.map((c) =>
        c.action === 'added'
          ? `+${c.skill}`
          : `${c.skill} v${c.fromVersion}→v${c.toVersion}`,
      ),
    ),
  ].join(', ')

export const autoUpdateAgentSkills = async ({
  command,
  configFilePath,
  // Resolved inside the try below, not as a default param: os.homedir() can
  // throw (e.g. a minimal container with no resolvable home), and a default
  // param is evaluated before the try is entered -- which would defeat the
  // "never throws" guarantee this hook depends on.
  homeDir,
  getBundled = getBundledSkills, // test seam
}) => {
  const logger = log.get('core:agent-skills:auto-update')
  try {
    if (command?.[0] === 'agent') return
    if (isCICDEnvironment()) return

    const bundledSkills = await getBundled()
    if (!bundledSkills.length) return
    // A falsy home (HOME='' in a minimal container) must disable every
    // home-rooted path: path.join('', '.claude/skills') is RELATIVE, which
    // would write skills into the current working directory.
    const home = homeDir ?? os.homedir()
    const changes = []

    // User half: converge only where our managed skills already live — never
    // bootstraps a home dir, and never runs on project skills.
    const userSkills = bundledSkills.filter((s) => s.scope === 'user')
    if (home && userSkills.length) {
      const candidates = await resolveUserTargetDirs({ homeDir: home })
      const targets = []
      for (const dir of candidates) {
        if (await hasManagedSkills(dir)) targets.push(dir)
      }
      if (targets.length) {
        // A skill a Claude Code plugin provides is not added to
        // ~/.claude/skills; a copy already there is updated.
        const { report: userReport } = await syncUserSkillsWithin({
          userSkills,
          homeDir: home,
          targetDirs: targets,
        })
        changes.push(...userReport.changes)
      }
    }

    // Project half: the same opt-in gate, applied to the service dir and to
    // each folder above it up to the repository root. Only folders that
    // already hold project skills count, so it never creates a first copy.
    if (configFilePath) {
      const site = await resolveProjectSite({
        startDir: path.dirname(configFilePath),
        hasConfig: true,
        homeDir: home,
      })
      if (site.kind === 'existing') {
        const projectSkills = bundledSkills.filter((s) => s.scope !== 'user')
        // A skill a Claude Code plugin provides is not added to a
        // .claude/skills dir; a copy already there is updated.
        const { report: projectReport } = await syncProjectSite({
          site,
          projectSkills,
          mode: 'auto',
          homeDir: home,
        })
        changes.push(...projectReport.changes)
      }
    }

    if (changes.length) {
      logger.notice(
        `Serverless agent skills updated: ${summarizeChanges(changes)}`,
      )
    }
  } catch (error) {
    logger.debug('Agent skills auto-update failed:', error?.message || error)
  }
}
