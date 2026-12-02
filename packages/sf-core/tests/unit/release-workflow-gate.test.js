import { readdir, readFile } from 'fs/promises'
import path from 'path'
import url from 'url'
import yaml from 'js-yaml'

// The release publishes to users within minutes of a push to main, so these
// tests keep two promises: nothing releases unless every test passed, and the
// shared test workflow can never publish anything itself.
const repoRoot = path.resolve(
  path.dirname(url.fileURLToPath(import.meta.url)),
  '../../../..',
)
const workflowPath = (name) => path.join(repoRoot, '.github/workflows', name)
const load = async (name) =>
  yaml.load(await readFile(workflowPath(name), 'utf8'))

const RELEASE_PLATFORMS = [
  'ubuntu-latest',
  'ubuntu-24.04-arm',
  'windows-latest',
]

const needsOf = (job) => [job.needs ?? []].flat()
// Text that belongs only to the release jobs in release-framework.yml.
const RELEASE_ONLY =
  /prepareReleaseTars|npm publish|RELEASES_MONGO_URI|NPM_TOKEN|PublicServerlessRepoAccessRole|contents: write|write-all/

const TEST_SECRETS = ['SERVERLESS_ACCESS_KEY_DEV', 'SERVERLESS_LICENSE_KEY_DEV']
const SHARED_PERMISSIONS = { 'id-token': 'write', contents: 'read' }
// The only status-free conditions release jobs may carry. A condition with no
// status function implies success(), so these still require every job they
// need to have passed.
const ALLOWED_RELEASE_IFS = {
  'release-stable': 'needs.publish-canary.outputs.new_version',
}

const ancestorsOf = (jobs, id, seen = new Set()) => {
  for (const dependency of needsOf(jobs[id])) {
    if (!seen.has(dependency)) {
      seen.add(dependency)
      ancestorsOf(jobs, dependency, seen)
    }
  }
  return seen
}

describe('release workflow gate', () => {
  test('runs only on a push to main or a manual dispatch', async () => {
    const workflow = await load('release-framework.yml')
    expect(Object.keys(workflow.on).sort()).toEqual([
      'push',
      'workflow_dispatch',
    ])
    expect(workflow.on.workflow_dispatch).toBeNull()
    expect(Object.keys(workflow.on.push).sort()).toEqual(['branches', 'paths'])
    expect(workflow.on.push.branches).toEqual(['main'])
  })

  test('every job that is not a test job depends on all test jobs', async () => {
    const { jobs } = await load('release-framework.yml')
    const testJobs = Object.keys(jobs).filter((id) => id.startsWith('test'))
    const otherJobs = Object.keys(jobs).filter((id) => !id.startsWith('test'))
    expect(testJobs.sort()).toEqual(['test-engine', 'tests'])
    expect(otherJobs.length).toBeGreaterThan(0)
    for (const id of otherJobs) {
      expect({ id, needs: [...ancestorsOf(jobs, id)] }).toEqual({
        id,
        needs: expect.arrayContaining(testJobs),
      })
    }
  })

  // Checked per job, not per step: a job's steps run only once the job starts,
  // and a release job starts only after every job it needs passed. Steps may
  // tolerate their own failures (tagging does), which can't skip a test.
  test('no job can run past a failed or cancelled test, and tests always run', async () => {
    const { jobs } = await load('release-framework.yml')
    for (const [id, job] of Object.entries(jobs)) {
      expect({ id, if: job.if }).toEqual({ id, if: ALLOWED_RELEASE_IFS[id] })
      expect({ id, continueOnError: job['continue-on-error'] }).toEqual({
        id,
        continueOnError: undefined,
      })
    }
  })

  test('the release tests every platform, on the default AWS SDK path, through the shared workflow', async () => {
    const { jobs } = await load('release-framework.yml')
    expect(jobs.tests.uses).toBe('./.github/workflows/test-framework.yml')
    expect(JSON.parse(jobs.tests.with.platforms)).toEqual(RELEASE_PLATFORMS)
    expect(jobs.tests.with['aws-sdk'] ?? '').toBe('')
    expect(jobs.tests.permissions).toEqual(SHARED_PERMISSIONS)
    expect(Object.keys(jobs.tests.secrets).sort()).toEqual(TEST_SECRETS)
  })
})

describe('pull request CI', () => {
  test('contains no release steps and can only read the repository', async () => {
    const workflow = await load('ci-framework.yml')
    const text = await readFile(workflowPath('ci-framework.yml'), 'utf8')
    expect(text).not.toMatch(RELEASE_ONLY)
    expect(workflow.permissions).toEqual(SHARED_PERMISSIONS)
    expect(workflow.jobs.tests.uses).toBe(
      './.github/workflows/test-framework.yml',
    )
    expect(Object.keys(workflow.jobs.tests.secrets).sort()).toEqual(
      TEST_SECRETS,
    )
  })
})

describe('shared test workflow', () => {
  test('runs only when another workflow calls it, and takes only the test secrets', async () => {
    const workflow = await load('test-framework.yml')
    expect(Object.keys(workflow.on)).toEqual(['workflow_call'])
    expect(Object.keys(workflow.on.workflow_call.secrets).sort()).toEqual(
      TEST_SECRETS,
    )
  })

  test('contains no release steps, roles or secrets, and can only read the repository', async () => {
    const workflow = await load('test-framework.yml')
    const text = await readFile(workflowPath('test-framework.yml'), 'utf8')
    expect(text).not.toMatch(RELEASE_ONLY)
    expect(workflow.permissions).toEqual(SHARED_PERMISSIONS)
    for (const [id, job] of Object.entries(workflow.jobs)) {
      expect({ id, permissions: job.permissions }).toEqual({
        id,
        permissions: undefined,
      })
    }
  })

  test('every job runs on every platform it is given', async () => {
    const { jobs } = await load('test-framework.yml')
    for (const [id, job] of Object.entries(jobs)) {
      expect({
        id,
        platform: job.strategy.matrix.platform,
        runsOn: job['runs-on'],
        exclude: job.strategy.matrix.exclude,
      }).toEqual({
        id,
        platform: '${{ fromJSON(inputs.platforms) }}',
        runsOn: '${{ matrix.platform }}',
        exclude: undefined,
      })
    }
  })

  // A step condition can quietly stop a test from running, so only these
  // steps may have one: they skip setup that a platform or leg doesn't need,
  // or tests the old release never ran on that platform.
  const ALLOWED_STEP_IFS = {
    'Test: Unit (mcp)': "${{ runner.os == 'Linux' }}",
    'Setup: ECR Public Login': "${{ runner.os == 'Linux' }}",
    'Install: Serverless v3': '${{ matrix.needs-serverless-v3 }}',
  }

  test('no test job or step can be skipped or soft-fail', async () => {
    const { jobs } = await load('test-framework.yml')
    for (const [id, job] of Object.entries(jobs)) {
      expect({
        id,
        if: job.if,
        continueOnError: job['continue-on-error'],
      }).toEqual({ id, if: undefined, continueOnError: undefined })
      for (const step of job.steps) {
        expect({
          id,
          step: step.name,
          if: step.if,
          continueOnError: step['continue-on-error'],
        }).toEqual({
          id,
          step: step.name,
          if: ALLOWED_STEP_IFS[step.name],
          continueOnError: undefined,
        })
      }
    }
  })

  // PowerShell, the Windows default, drops the `--` that passes --shard to
  // Jest; without bash, every Windows leg would run every suite.
  test('the integration command runs with bash on every platform', async () => {
    const { jobs } = await load('test-framework.yml')
    const step = jobs.integration.steps.find(
      ({ name }) => name === 'Test: Integration',
    )
    expect(step.shell).toBe('bash')
  })
})

// Release archives are signed by a job of their own, between the job that
// builds and uploads the archive and the job that lists it for users. That job
// alone holds the signing role and key, and it installs and builds nothing, so
// no dependency or build script ever runs with them.
describe('release signing', () => {
  const SIGNING_JOBS = {
    'sign-canary': { after: 'release-canary', before: 'publish-canary' },
    'sign-stable': { after: 'release-stable', before: 'publish-stable' },
  }
  const SIGNING_JOB_ACTIONS = [
    'actions/checkout',
    'actions/download-artifact',
    'aws-actions/configure-aws-credentials',
  ]
  const SECRET = /^\$\{\{ secrets\.[A-Z_]+ \}\}$/

  test('each channel signs between building the archive and publishing it', async () => {
    const { jobs } = await load('release-framework.yml')
    for (const [id, { after, before }] of Object.entries(SIGNING_JOBS)) {
      expect({ id, needs: needsOf(jobs[id]) }).toEqual({ id, needs: [after] })
      expect({ id: before, needs: needsOf(jobs[before]) }).toEqual({
        id: before,
        needs: [id],
      })
    }
  })

  test('signing jobs install and build nothing', async () => {
    const { jobs } = await load('release-framework.yml')
    for (const id of Object.keys(SIGNING_JOBS)) {
      for (const step of jobs[id].steps) {
        if (step.uses) {
          const action = step.uses.split('@')[0]
          expect({
            id,
            action,
            allowed: SIGNING_JOB_ACTIONS.includes(action),
          }).toEqual({ id, action, allowed: true })
        }
        expect({ id, step: step.name, run: step.run ?? '' }).not.toEqual({
          id,
          step: step.name,
          run: expect.stringMatching(/\b(npm|npx|node|yarn|pnpm|make|go)\b/),
        })
      }
    }
  })

  test('signing credentials come from secrets and reach only the signing jobs', async () => {
    const { jobs } = await load('release-framework.yml')
    for (const id of Object.keys(SIGNING_JOBS)) {
      const credentials = jobs[id].steps.find((step) =>
        step.uses?.startsWith('aws-actions/configure-aws-credentials'),
      )
      expect(credentials.with['role-to-assume']).toMatch(SECRET)
      // Every step that runs a signing script gets the key from a secret.
      const signing = jobs[id].steps.filter((s) =>
        /scripts\/sign-(release-file|versions-index)\.sh/.test(s.run ?? ''),
      )
      expect(signing.length).toBeGreaterThan(0)
      for (const step of signing) {
        expect(step.env?.SIGNING_KEY).toMatch(SECRET)
      }
    }
    for (const [id, job] of Object.entries(jobs)) {
      if (SIGNING_JOBS[id]) continue
      expect({ id, signing: /SIGNING_/.test(JSON.stringify(job)) }).toEqual({
        id,
        signing: false,
      })
    }
  })

  // The signing roles trust these environments, not a branch, so no other job
  // on main can assume them.
  test('each signing job runs in its protected environment', async () => {
    const { jobs } = await load('release-framework.yml')
    expect(jobs['sign-canary'].environment).toBe('canary-signing')
    expect(jobs['sign-stable'].environment).toBe('stable-signing')
  })

  // A signing job signs only the one archive its own release built: canary
  // the archive named after this run's commit, stable the one named after the
  // version being released. The check runs before any credentials are set up.
  test('each signing job checks the archive name before it signs', async () => {
    const { jobs } = await load('release-framework.yml')
    const expectations = {
      'sign-canary': /GITHUB_SHA" == "\$commit"\*/,
      'sign-stable':
        /expected="serverless-\$\(jq -r \.version package\.json\)\.tgz"/,
    }
    for (const [id, pattern] of Object.entries(expectations)) {
      const steps = jobs[id].steps
      const check = steps.findIndex((s) => s.name === 'Check: Archive To Sign')
      const credentials = steps.findIndex((s) =>
        s.uses?.startsWith('aws-actions/configure-aws-credentials'),
      )
      expect({
        id,
        check: check >= 0,
        beforeCredentials: check < credentials,
      }).toEqual({
        id,
        check: true,
        beforeCredentials: true,
      })
      expect(steps[check].run).toMatch(pattern)
    }
  })

  // A job in stable-signing waits for a maintainer's approval, which GitHub
  // holds for up to 30 days, so what it signs must still be there by then.
  // The artifact is the one uploaded by a job the signing job waits for.
  test('artifacts that stable signing jobs sign are kept as long as an approval can take', async () => {
    const files = (await readdir(workflowPath(''))).filter((name) =>
      /\.ya?ml$/.test(name),
    )
    let checked = 0
    for (const file of files) {
      const { jobs = {} } = (await load(file)) ?? {}
      for (const [id, job] of Object.entries(jobs)) {
        if ((job?.environment?.name ?? job?.environment) !== 'stable-signing')
          continue
        const uploads = [...ancestorsOf(jobs, id)].flatMap((ancestor) =>
          (jobs[ancestor]?.steps ?? []).filter((step) =>
            step.uses?.startsWith('actions/upload-artifact'),
          ),
        )
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith('actions/download-artifact')) continue
          const producers = uploads.filter(
            (u) => u.with?.name === step.with?.name,
          )
          expect({ file, id, producers: producers.length }).toEqual({
            file,
            id,
            producers: 1,
          })
          expect(Number(producers[0].with['retention-days'])).toBeGreaterThan(
            30,
          )
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  // Any job that names a signing environment can sign once it runs on main,
  // so only the jobs below may name one. A new one is a reviewed line here.
  test('only the signing jobs name a signing environment', async () => {
    const allowed = {
      'canary-signing': ['release-framework.yml#sign-canary'],
      'stable-signing': ['release-framework.yml#sign-stable'],
    }
    const found = {}
    const files = (await readdir(workflowPath(''))).filter((name) =>
      /\.ya?ml$/.test(name),
    )
    for (const file of files) {
      const { jobs = {} } = (await load(file)) ?? {}
      for (const [id, job] of Object.entries(jobs)) {
        const env = job?.environment?.name ?? job?.environment
        if (typeof env === 'string' && /signing/.test(env)) {
          ;(found[env] ??= []).push(`${file}#${id}`)
        }
      }
    }
    for (const list of Object.values(found)) list.sort()
    expect(found).toEqual(allowed)
  })
})

// A new launcher reads the versions index to find releases, so the index
// lists a version only after its published archive verifies.
describe('stable release listing', () => {
  test('verifies the published archive before signing the versions index', async () => {
    const { jobs } = await load('release-framework.yml')
    const steps = jobs['sign-stable'].steps.map(({ name }) => name)
    expect(steps.indexOf('Release: Verify Published Archive')).toBeGreaterThan(
      -1,
    )
    expect(steps.indexOf('Release: Verify Published Archive')).toBeLessThan(
      steps.indexOf('Release: Sign Versions Index'),
    )
  })
})
