/**
 * CI lint for /skills: enforces the frontmatter contract (via strict
 * readSkillsFromDir) and the version rules.
 *
 * With the last release's manifest (read from the newest sf-core@* tag), a
 * skill whose content differs from that release ships as exactly one version
 * past it, however many edits and base merges a branch takes; unchanged
 * content keeps the released version, and a skill the release didn't have
 * ships as 1. Without it (no tag reachable), content that no longer matches
 * skills/manifest.json fails unless metadata.version changed.
 *
 * Either way skills/manifest.json must match the skills (--update writes it).
 * Usage: node packages/sf-core/scripts/lint-skills.js [--update]
 */
import { readFile, writeFile } from 'fs/promises'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { fileURLToPath } from 'url'
import { readSkillsFromDir } from '../src/lib/agent-skills/read-skills.js'

const contentHash = (skill) =>
  createHash('sha256')
    .update(
      Object.keys(skill.files)
        .sort()
        .map((f) => `${f}\n${skill.files[f]}`)
        .join('\n\x00'),
    )
    .digest('hex')

const UPDATE_HINT =
  'run `node packages/sf-core/scripts/lint-skills.js --update` and commit skills/manifest.json'

/** A skill's manifest entry, or undefined: only the manifest's own keys count. */
const entryFor = (manifest, name) =>
  Object.hasOwn(manifest, name) ? manifest[name] : undefined

/** Problems with a skill's version against the last release's manifest. */
const releaseErrors = (skill, hash, { tag, manifest }) => {
  const released = entryFor(manifest, skill.name)
  const name = `Skill "${skill.name}"`
  if (!released) {
    return skill.version === 1
      ? []
      : [
          `${name}: not in ${tag}, so it ships as version 1 — set metadata.version to 1 and rerun with --update`,
        ]
  }
  const shipped = released.version
  if (skill.version < shipped) {
    return [
      `${name}: metadata.version went backwards (${tag} shipped ${shipped}, now ${skill.version})`,
    ]
  }
  // The hash covers SKILL.md's frontmatter too, so the released content
  // hashes the same only at the released version.
  if (released.hash === hash) return []
  if (skill.version === shipped) {
    return [
      `${name}: content changed since ${tag}, which shipped version ${shipped} — set metadata.version to ${shipped + 1} and rerun with --update`,
    ]
  }
  if (skill.version > shipped + 1) {
    return [
      `${name}: metadata.version is ${skill.version}, but ${tag} shipped version ${shipped} — a change ships as ${shipped + 1}, however many edits it takes; set metadata.version to ${shipped + 1} and rerun with --update`,
    ]
  }
  return []
}

/** Problems with a skill's version against skills/manifest.json alone. */
const manifestOnlyErrors = (skill, hash, prev, update) => {
  const errors = []
  if (prev && prev.hash !== hash && prev.version === skill.version) {
    errors.push(
      `Skill "${skill.name}": content changed but metadata.version is still "${skill.version}" — bump metadata.version to one past the version the last release shipped (git show <newest sf-core@* tag>:skills/manifest.json); if this branch already went past that, keep that number, delete the skill's entry from skills/manifest.json and rerun with --update`,
    )
  }
  // A mismatch under a bumped version means the committed baseline was never
  // regenerated. Left passing it would also disarm the check above for the
  // next editor, whose unbumped edit would compare against the older version.
  // Only outside --update, which is the remedy for this state.
  if (prev && prev.hash !== hash && prev.version !== skill.version && !update) {
    errors.push(
      `Skill "${skill.name}": manifest baseline is stale for version ${skill.version} — ${UPDATE_HINT}`,
    )
  }
  if (prev && skill.version < prev.version) {
    errors.push(
      `Skill "${skill.name}": metadata.version went backwards (${prev.version} → ${skill.version})`,
    )
  }
  return errors
}

/**
 * @param {object} params
 * @param {string|URL} params.skillsDir
 * @param {string} params.manifestPath - skills/manifest.json
 * @param {boolean} [params.update] - write the manifest when there are no errors
 * @param {{ tag: string, manifest: object } | null} [params.release] - the
 *   last release's tag and manifest; absent or null: check against
 *   skills/manifest.json alone
 */
export const lintSkills = async ({
  skillsDir,
  manifestPath,
  update = false,
  release = null,
}) => {
  const errors = []
  let skills
  try {
    skills = await readSkillsFromDir(skillsDir, { strict: true })
  } catch (error) {
    return { ok: false, errors: [error.message] }
  }
  let manifest = {}
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch {
    /* first run */
  }
  const next = {}
  for (const skill of skills) {
    const hash = contentHash(skill)
    const prev = entryFor(manifest, skill.name)
    if (release) {
      errors.push(...releaseErrors(skill, hash, release))
      if (
        prev &&
        (prev.hash !== hash || prev.version !== skill.version) &&
        !update
      ) {
        errors.push(
          `Skill "${skill.name}": manifest baseline is stale for version ${skill.version} — ${UPDATE_HINT}`,
        )
      }
    } else {
      errors.push(...manifestOnlyErrors(skill, hash, prev, update))
    }
    next[skill.name] = { version: skill.version, hash }
  }
  if (update && errors.length === 0) {
    await writeFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`)
  } else if (!update) {
    for (const skill of skills) {
      if (!entryFor(manifest, skill.name)) {
        errors.push(
          `Skill "${skill.name}" not in manifest — run with --update and commit skills/manifest.json`,
        )
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

const RELEASE_TAG = /^sf-core@(\d+)\.(\d+)\.(\d+)$/

/** The newest release tag among `names`, by version; undefined if none. */
export const newestReleaseTag = (names) =>
  names
    .map((name) => ({
      name,
      parts: RELEASE_TAG.exec(name)?.slice(1).map(Number),
    }))
    .filter(({ parts }) => parts)
    .sort(
      (a, b) =>
        b.parts[0] - a.parts[0] ||
        b.parts[1] - a.parts[1] ||
        b.parts[2] - a.parts[2],
    )[0]?.name

/**
 * The last release's tag and skills manifest. The newest sf-core@* tag on
 * origin or here (origin first, so stale local tags don't hide a newer
 * release; local alone when origin can't be reached), fetched when only
 * origin has it (CI checks out one commit, without tags; a shallow clone
 * fetches only that commit, a full one stays full). Null, with the
 * reason, when no tag is reachable.
 */
export const readReleaseBaseline = (cwd) => {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  const tryGit = (...args) => {
    try {
      return git(...args)
    } catch {
      return ''
    }
  }
  const local = tryGit('tag', '-l', 'sf-core@*').split('\n')
  const remote = tryGit(
    'ls-remote',
    '--tags',
    '--refs',
    'origin',
    'refs/tags/sf-core@*',
  )
    .split('\n')
    .map((line) => line.split('refs/tags/')[1] ?? '')
  const tag = newestReleaseTag([...local, ...remote])
  if (!tag) return { reason: 'no sf-core@* tag here or on origin' }
  try {
    if (!local.includes(tag)) {
      // --depth would make a full clone shallow; only a shallow one (CI)
      // takes it, to fetch one commit
      const shallow =
        tryGit('rev-parse', '--is-shallow-repository').trim() === 'true'
      git(
        'fetch',
        '--quiet',
        ...(shallow ? ['--depth=1'] : []),
        '--no-tags',
        'origin',
        `refs/tags/${tag}:refs/tags/${tag}`,
      )
    }
    const text = git('show', `${tag}:skills/manifest.json`)
    return { release: { tag, manifest: JSON.parse(text) } }
  } catch (error) {
    return {
      reason: `could not read skills/manifest.json at ${tag} (${error.message.split('\n')[0]})`,
    }
  }
}

// CLI entry
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const update = process.argv.includes('--update')
  const root = new URL('../../../', import.meta.url)
  const { release = null, reason } = readReleaseBaseline(fileURLToPath(root))
  if (!release) {
    console.log(
      `Skill versions checked against skills/manifest.json only: ${reason}`,
    )
  }
  const { ok, errors } = await lintSkills({
    skillsDir: new URL('skills/', root),
    manifestPath: fileURLToPath(new URL('skills/manifest.json', root)),
    update,
    release,
  })
  for (const e of errors) console.error(`✗ ${e}`)
  if (!ok) process.exit(1)
  console.log(
    `${update ? 'skills/manifest.json updated' : 'skills lint OK'}${release ? ` (versions checked against ${release.tag})` : ''}`,
  )
}
