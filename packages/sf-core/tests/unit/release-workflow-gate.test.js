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
      expect({
        id,
        signing: /(STABLE|CANARY)_SIGNING_/.test(JSON.stringify(job)),
      }).toEqual({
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
      'stable-signing': [
        'release-binary-installer.yml#sign-installer-binary',
        'release-framework.yml#sign-stable',
      ],
      'windows-signing': ['release-binary-installer.yml#sign-windows-binary'],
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

// The npm package installs only a verified launcher from 1.0.0 on, so it is
// published only once it has trusted keys and that launcher is out.
describe('npm package release', () => {
  test('checks the trusted keys and the published launcher before publishing', async () => {
    const { jobs } = await load('release-framework.yml')
    const steps = jobs['release-npm'].steps.map(({ name }) => name)
    const check = steps.indexOf('Check: Launcher Verification Ready')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(steps.indexOf('Release: NPM Publish'))
    const { run } = jobs['release-npm'].steps[check]
    expect(run).toMatch(/node scripts\/check-launcher-ready\.js/)
    const parity = steps.indexOf('Check: Trusted Keys Match the Launcher')
    expect(parity).toBeGreaterThan(-1)
    expect(parity).toBeLessThan(steps.indexOf('Release: NPM Publish'))
    expect(jobs['release-npm'].steps[parity].run).toMatch(
      /node --test tests\/trusted-keys\.test\.js/,
    )
  })
})

// The launcher release follows the same rules: the build job uploads the
// versioned builds write-once, a signing job that holds only the signing role
// and installs nothing signs them, and only then are the unversioned copies
// and the pointer published, the pointer last.
describe('launcher release signing', () => {
  test('signs between building and publishing, in the stable environment, installing nothing', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    expect(needsOf(jobs['sign-installer-binary'])).toEqual([
      'release-installer-binary',
    ])
    expect(needsOf(jobs['publish-installer-binary'])).toEqual(
      expect.arrayContaining(['sign-installer-binary']),
    )
    expect(jobs['sign-installer-binary'].environment).toBe('stable-signing')
    for (const step of jobs['sign-installer-binary'].steps) {
      if (step.uses) {
        expect(
          [
            'actions/checkout',
            'actions/download-artifact',
            'aws-actions/configure-aws-credentials',
          ].includes(step.uses.split('@')[0]),
        ).toBe(true)
      }
      expect(step.run ?? '').not.toMatch(/\b(npm|npx|node|yarn|pnpm|make|go)\b/)
    }
    const credentials = jobs['sign-installer-binary'].steps.find((step) =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials'),
    )
    expect(credentials.with['role-to-assume']).toMatch(
      /^\$\{\{ secrets\.[A-Z_]+ \}\}$/,
    )
    for (const id of [
      'build-installer-binary',
      'sign-windows-binary',
      'release-installer-binary',
      'publish-installer-binary',
    ]) {
      expect(JSON.stringify(jobs[id])).not.toMatch(/(STABLE|CANARY)_SIGNING_/)
    }
  })

  test('checks the trusted keys before building or uploading', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const steps = jobs['build-installer-binary'].steps.map(({ name }) => name)
    const check = steps.indexOf('Check: Trusted Keys')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(steps.indexOf('Build: Production'))
    // Every upload runs in a job after the build job.
    expect(
      ancestorsOf(jobs, 'release-installer-binary').has(
        'build-installer-binary',
      ),
    ).toBe(true)
    // Launchers trust only the keys they were built with: the stable standby
    // key must be in the first launcher already.
    const { run } = jobs['build-installer-binary'].steps[check]
    for (const key of [
      'stable/main.pem',
      'stable/standby.pem',
      'canary/main.pem',
    ]) {
      expect(run).toContain(`src/verify/keys/${key}`)
    }
  })

  // A launcher refuses any release it cannot verify and any list older than
  // the one it is built with, so it is built only once the current signed
  // list verifies and every release that list names is signed.
  test('checks every listed release is signed before building', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const steps = jobs['build-installer-binary'].steps
    const names = steps.map(({ name }) => name)
    const check = names.indexOf('Check: Signed Releases')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(names.indexOf('Build: Production'))
    expect(steps[check].run).toContain('scripts/check-signed-releases.sh')
    expect(steps[check].run).toContain('src/verify/keys/stable')
    expect(steps[check].run).toContain('INDEX_FLOOR=')
  })

  // Versioned launcher builds are written once and existing launchers never
  // update to a lower version, so the build stops unless VERSION is higher
  // than the launcher published now.
  test('checks the launcher version is higher than the published one before building', async () => {
    const workflow = await load('release-binary-installer.yml')
    const { jobs } = workflow
    const steps = jobs['build-installer-binary'].steps
    const names = steps.map(({ name }) => name)
    const check = names.indexOf('Check: Launcher Version')
    expect(check).toBeGreaterThan(names.indexOf('Setup: Version'))
    expect(check).toBeLessThan(names.indexOf('Build: Production'))
    expect(steps[check].run).toContain('scripts/check-launcher-version.sh')
    expect(steps[check].run).toContain('steps.version.outputs.version')
    // A missing latest.txt passes only when the release was started as the
    // first one, and that choice defaults to off.
    expect(steps[check].env).toEqual({
      FIRST_LAUNCHER: '${{ inputs.first_launcher }}',
    })
    expect(steps[check].run).toContain('"$FIRST_LAUNCHER"')
    expect(workflow.on.workflow_dispatch.inputs.first_launcher).toMatchObject({
      type: 'boolean',
      default: false,
    })
  })

  // A second release waits for the first to publish, so its version check
  // runs against the launcher the first one released.
  // A re-run of an older release's publish job, after a newer launcher was
  // published, must not move latest.txt or the current files back.
  test('checks the launcher version again before publishing anything', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const steps = jobs['publish-installer-binary'].steps
    const check = steps.findIndex(
      ({ name }) => name === 'Check: Launcher Version',
    )
    const firstCredentials = steps.findIndex(({ uses }) =>
      uses?.startsWith('aws-actions/configure-aws-credentials'),
    )
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(firstCredentials)
    expect(steps[check].run).toBe(
      'bash scripts/check-launcher-version.sh "$VERSION" https://install.serverless.com "$FIRST_LAUNCHER" true',
    )
    expect(steps[check].env).toEqual({
      VERSION: '${{ needs.release-installer-binary.outputs.version }}',
      FIRST_LAUNCHER: '${{ inputs.first_launcher }}',
    })
  })

  // The version check reads latest.txt through the CDN, so the CDN must not
  // serve an earlier copy of it.
  test('publishes latest.txt so the CDN checks it on every read', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const pointer = jobs['publish-installer-binary'].steps.find(
      ({ name }) => name === 'Release: Latest Version Pointer',
    )
    expect(pointer.run).toContain(
      's3://install.serverless.com/installer-builds/latest.txt --content-type text/plain --cache-control no-cache',
    )
  })

  test('runs one launcher release at a time without cancelling one', async () => {
    const workflow = await load('release-binary-installer.yml')
    expect(workflow.concurrency).toEqual({
      group: 'release-binary-installer',
      'cancel-in-progress': false,
    })
  })

  // The Windows signing credential trusts the windows-signing environment,
  // and the upload role trusts main outside any environment, so each
  // credential is reachable from one job only.
  test('signs the Windows build alone in its environment, apart from every other credential', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const usesIn = (id) =>
      jobs[id].steps
        .filter((step) => step.uses)
        .map((step) => step.uses.split('@')[0])
    const azureJobs = Object.keys(jobs).filter((id) =>
      usesIn(id).includes('azure/login'),
    )
    expect(azureJobs).toEqual(['sign-windows-binary'])
    const sign = jobs['sign-windows-binary']
    expect(sign.environment).toBe('windows-signing')
    expect(needsOf(sign)).toEqual(['build-installer-binary'])
    expect(sign.permissions).toEqual({ 'id-token': 'write' })
    expect(usesIn('sign-windows-binary')).not.toContain(
      'aws-actions/configure-aws-credentials',
    )
    // It hands back only the Windows build.
    const kept = sign.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact'),
    )
    expect(kept.map((step) => step.with.path)).toEqual([
      'binary-installer/dist/prod/serverless-windows-amd64',
    ])
    // The build runs tests and dependencies with no cloud credentials.
    expect(jobs['build-installer-binary'].permissions).toEqual({
      contents: 'read',
    })
    expect(usesIn('build-installer-binary')).not.toEqual(
      expect.arrayContaining(['aws-actions/configure-aws-credentials']),
    )
    // The upload uses the signed Windows build and checks that it changed.
    const release = jobs['release-installer-binary']
    expect(release.environment).toBeUndefined()
    expect(needsOf(release)).toEqual(
      expect.arrayContaining(['build-installer-binary', 'sign-windows-binary']),
    )
    const names = release.steps.map(({ name }) => name)
    expect(names.indexOf('Check: Windows Build Signed')).toBeLessThan(
      names.indexOf('Release: Versioned Binaries'),
    )
    expect(names.indexOf('Check: Windows Build Signed')).toBeGreaterThan(-1)
  })

  test('uploads versioned builds write-once and the pointer last', async () => {
    const { jobs } = await load('release-binary-installer.yml')
    const versioned = jobs['release-installer-binary'].steps.find(
      ({ name }) => name === 'Release: Versioned Binaries',
    )
    expect(versioned.run).toMatch(/--if-none-match '\*'/)
    const installScript = jobs['publish-installer-binary'].steps.find(
      ({ name }) => name === 'Release: Install Script',
    )
    expect(installScript.run).toMatch(/fill-install-script\.sh/)
    const publish = jobs['publish-installer-binary'].steps.map(
      ({ name }) => name,
    )
    expect(publish.indexOf('Release: Latest Version Pointer')).toBeGreaterThan(
      publish.indexOf('Release: Binaries'),
    )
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
