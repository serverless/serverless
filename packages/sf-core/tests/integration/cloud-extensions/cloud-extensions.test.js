import path from 'path'
import url from 'url'
import { stripVTControlCharacters } from 'util'
import spawnExt from 'child-process-ext/spawn.js'
import { setGlobalRendererSettings } from '@serverless/util'
import {
  CloudExtensionsClient,
  ListProfilesCommand,
} from '@aws-sdk/client-cloudextensions'
import {
  CloudFormationClient,
  DescribeStackResourceCommand,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation'
import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
} from '@aws-sdk/client-cloudwatch-logs'
import {
  DeleteRepositoryCommand,
  DescribeRepositoriesCommand,
  ECRClient,
} from '@aws-sdk/client-ecr'
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam'
import {
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
} from '@aws-sdk/client-lambda'
import { jest } from '@jest/globals'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const PROFILE_VARIABLE = 'AWS_CLOUDEXTENSIONS_PROFILE'
// The logical ID of the Parameter Store extension's role on the provider's
// profile
const PROVIDER_ROLE_LOGICAL_ID = 'CloudExtensionsAwsParameterstoreRole'
// A version as `serverless info` prints it, with the newest release when it
// differs
const VERSION = String.raw`\d+\.\d+\.\d+( \(latest [^)]+\))?`

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Runs fn while copying everything written to stdout and stderr, where the
 * CLI prints command output, notices and log lines, and returns that text
 * without colour codes. The output still reaches the test log.
 */
const captureOutput = async (fn) => {
  const chunks = []
  const spies = [process.stdout, process.stderr].map((stream) => {
    const write = stream.write.bind(stream)
    return jest.spyOn(stream, 'write').mockImplementation((chunk, ...rest) => {
      chunks.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(),
      )
      return write(chunk, ...rest)
    })
  })
  try {
    await fn()
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
  return stripVTControlCharacters(chunks.join(''))
}

/** The lines of the `cloud extensions:` section of deploy or info output. */
const cloudExtensionsSection = (output) => {
  const lines = output.split('\n')
  const start = lines.findIndex((line) => line.trim() === 'cloud extensions:')
  if (start === -1) return []
  const section = []
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+\S/.test(line)) break
    section.push(line.trim())
  }
  return section
}

// The fixture builds a Linux container image, which Docker on Windows
// runners, set to Windows containers, can't build.
const describeWithLinuxContainers =
  process.platform === 'win32' ? describe.skip : describe

describeWithLinuxContainers(
  'Serverless Framework Service - Cloud Extensions',
  () => {
    const stage = getTestStageName()
    const originalEnv = process.env

    // `main` uses the default function role; `roles` gives each function its
    // own role. Each attaches the other's provider profile on one function.
    const services = {
      main: {
        name: 'sfc-cx-main',
        configFilePath: path.join(
          __dirname,
          'fixture',
          'main',
          'serverless.yml',
        ),
      },
      roles: {
        name: 'sfc-cx-roles',
        configFilePath: path.join(
          __dirname,
          'fixture',
          'roles',
          'serverless.yml',
        ),
      },
    }
    const stackName = (service) => `${services[service].name}-${stage}`
    const functionName = (service, name) => `${stackName(service)}-${name}`
    // The provider profiles, named <service>-<stage> as the docs say
    const mainProfile = `sfc-cx-main-${stage}`
    const rolesProfile = `sfc-cx-roles-${stage}`
    const ecrRepository = `serverless-sfc-cx-main-${stage}`

    const cfnClient = new CloudFormationClient({ region: TEST_REGION })
    const cloudExtensionsClient = new CloudExtensionsClient({
      region: TEST_REGION,
    })
    const ecrClient = new ECRClient({ region: TEST_REGION })
    const iamClient = new IAMClient({ region: TEST_REGION })
    const lambdaClient = new LambdaClient({ region: TEST_REGION })
    const logsClient = new CloudWatchLogsClient({ region: TEST_REGION })

    // Profile names read from the deployed functions, for the remove check
    const profileNames = new Set([mainProfile, rolesProfile])

    const run = (service, command, options = {}, params = {}) =>
      runSfCore({
        coreParams: {
          options: { stage, c: services[service].configFilePath, ...options },
          command,
        },
        jest,
        ...params,
      })

    const stackExists = async (service) => {
      try {
        const { Stacks } = await cfnClient.send(
          new DescribeStacksCommand({ StackName: stackName(service) }),
        )
        return Stacks?.[0]?.StackStatus !== 'DELETE_COMPLETE'
      } catch (error) {
        if (/does not exist/.test(error?.message ?? '')) return false
        throw error
      }
    }

    const ecrRepositoryExists = async () => {
      try {
        await ecrClient.send(
          new DescribeRepositoriesCommand({ repositoryNames: [ecrRepository] }),
        )
        return true
      } catch (error) {
        if (error?.name === 'RepositoryNotFoundException') return false
        throw error
      }
    }

    const configuration = (service, name) =>
      lambdaClient.send(
        new GetFunctionConfigurationCommand({
          FunctionName: functionName(service, name),
        }),
      )

    const profileOf = async (service, name) => {
      const { Environment } = await configuration(service, name)
      const profile = Environment?.Variables?.[PROFILE_VARIABLE]
      if (profile) profileNames.add(profile)
      return profile
    }

    /** Invokes a function and returns its parsed result; a function error throws. */
    const invoke = async (service, name, payload = {}) => {
      const { FunctionError, Payload } = await lambdaClient.send(
        new InvokeCommand({
          FunctionName: functionName(service, name),
          Payload: JSON.stringify(payload),
        }),
      )
      const result = JSON.parse(Buffer.from(Payload).toString() || 'null')
      if (FunctionError) {
        throw new Error(
          `${functionName(service, name)} failed: ${JSON.stringify(result)}`,
        )
      }
      return result
    }

    /** The trust policy condition of the provider profile's extension role. */
    const providerRoleTrust = async (service) => {
      const { StackResourceDetail } = await cfnClient.send(
        new DescribeStackResourceCommand({
          StackName: stackName(service),
          LogicalResourceId: PROVIDER_ROLE_LOGICAL_ID,
        }),
      )
      const { Role } = await iamClient.send(
        new GetRoleCommand({
          RoleName: StackResourceDetail.PhysicalResourceId,
        }),
      )
      const document = JSON.parse(
        decodeURIComponent(Role.AssumeRolePolicyDocument),
      )
      expect(document.Statement).toHaveLength(1)
      const { ArnLike } = document.Statement[0].Condition
      return {
        functions: [].concat(ArnLike['lambda:SourceFunctionArn'] ?? []),
        roles: [].concat(ArnLike['aws:PrincipalArn'] ?? []),
      }
    }

    beforeAll(async () => {
      setGlobalRendererSettings({
        isInteractive: false,
        logLevel: 'error',
      })
      process.env = {
        ...originalEnv,
        SERVERLESS_PLATFORM_STAGE: 'dev',
        SERVERLESS_LICENSE_KEY: process.env.SERVERLESS_LICENSE_KEY_DEV,
        SERVERLESS_ACCESS_KEY: undefined,
      }

      // The AppConfig handler signs with @smithy/signature-v4, which the
      // Lambda runtime doesn't bundle. `npm ci` installs exactly the
      // fixture's lockfile. The promise rejects on a non-zero exit, so a
      // failed install stops the suite before anything deploys.
      await spawnExt('npm', ['ci'], {
        cwd: path.dirname(services.main.configFilePath),
        stdio: 'inherit',
      })
    }, 600000)

    afterEach(() => {
      jest.restoreAllMocks()
    })

    afterAll(async () => {
      // Safety net: remove each stack a failed step left standing, and the
      // image repository when no stack removed it, then fail the run when
      // anything remains, so a leak never passes as green.
      jest.restoreAllMocks()
      const failures = []
      for (const service of ['roles', 'main']) {
        try {
          if (await stackExists(service)) {
            const { errors = [] } = await run(
              service,
              ['remove'],
              {},
              { expectError: true },
            )
            if (await stackExists(service)) {
              const reported = errors
                .map((error) => error?.message ?? String(error))
                .join('; ')
              throw new Error(
                `the stack still exists${reported ? ` (remove reported: ${reported})` : ''}`,
              )
            }
          }
        } catch (error) {
          failures.push(
            `Teardown of ${stackName(service)} (${services[service].configFilePath}) failed: ${error.message}`,
          )
        }
      }
      try {
        if (await ecrRepositoryExists()) {
          await ecrClient.send(
            new DeleteRepositoryCommand({
              repositoryName: ecrRepository,
              force: true,
            }),
          )
        }
      } catch (error) {
        failures.push(
          `Teardown of the image repository ${ecrRepository} (${services.main.configFilePath}) failed: ${error.message}`,
        )
      }
      process.env = originalEnv
      for (const failure of failures) process.stderr.write(`${failure}\n`)
      if (failures.length) throw new Error(failures.join('\n'))
    }, 1800000)

    test('Deploy: the main service prints its profiles, and the attached profile that does not exist yet', async () => {
      const output = await captureOutput(() => run('main', ['deploy']))

      // The per-function roles service deploys next, so its profile doesn't
      // exist yet
      expect(cloudExtensionsSection(output)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            new RegExp(
              `^${escapeRegExp(mainProfile)}: aws:parameterstore ${VERSION}$`,
            ),
          ),
          `${rolesProfile}: not readable (ResourceNotFoundException)`,
        ]),
      )
    }, 1800000)

    test('Deploy: the per-function roles service', async () => {
      await run('roles', ['deploy'])
      expect(await stackExists('roles')).toBe(true)
    }, 1800000)

    test('Parameter Store with iam: serverless invoke reads through the extension role', async () => {
      const output = await captureOutput(() =>
        run('main', ['invoke'], { function: 'reader', data: '{}' }),
      )
      expect(output).toContain('"value": "hello-from-parameter-store"')

      // The function's own role has no Parameter Store permission: the read
      // above used the extension's role
      const direct = await invoke('main', 'reader', { direct: true })
      expect(direct).toMatchObject({
        ok: false,
        error: { name: 'AccessDeniedException' },
      })

      const { Layers, Environment } = await configuration('main', 'reader')
      expect(Layers.map(({ Arn }) => Arn)).toEqual([
        expect.stringMatching(/:layer:CloudExtensions-x86_64:\d+$/),
      ])
      expect(Environment.Variables[PROFILE_VARIABLE]).toBe(mainProfile)
    }, 300000)

    test('arm64: the function runs the arm64 runtime layer and reads', async () => {
      const { Architectures, Layers } = await configuration('main', 'arm')
      expect(Architectures).toEqual(['arm64'])
      expect(Layers.map(({ Arn }) => Arn)).toEqual([
        expect.stringMatching(/:layer:CloudExtensions-arm64:\d+$/),
      ])
      expect(await profileOf('main', 'arm')).toBe(mainProfile)

      expect(await invoke('main', 'arm')).toEqual({
        ok: true,
        value: 'hello-from-parameter-store',
      })
    }, 300000)

    test('Container image: the runtime copied in by the Dockerfile serves reads', async () => {
      const { PackageType, Layers } = await configuration('main', 'image')
      expect(PackageType).toBe('Image')
      expect(Layers ?? []).toEqual([])
      expect(await profileOf('main', 'image')).toBe(mainProfile)

      expect(await invoke('main', 'image')).toEqual({
        ok: true,
        value: 'hello-from-parameter-store',
      })
    }, 300000)

    test('Secrets Manager merged on a function: reads the parameter and the secret through the SDK endpoints', async () => {
      const profile = await profileOf('main', 'secrets')
      expect(profile).not.toBe(mainProfile)

      expect(await invoke('main', 'secrets')).toEqual({
        parameter: 'hello-from-parameter-store',
        secret: 'hello-from-secrets-manager',
      })
    }, 300000)

    test('AppConfig with an existing role: a signed request reads the configuration', async () => {
      // Same merged set as `secrets`, so the same profile
      expect(await profileOf('main', 'config')).toBe(
        await profileOf('main', 'secrets'),
      )

      expect(await invoke('main', 'config')).toEqual({
        greeting: 'hello-from-appconfig',
      })
    }, 300000)

    test('Pinned version: the function reads on a profile of its own', async () => {
      const profile = await profileOf('main', 'legacy')
      expect([mainProfile, await profileOf('main', 'secrets')]).not.toContain(
        profile,
      )

      expect(await invoke('main', 'legacy')).toEqual({
        ok: true,
        value: 'hello-from-parameter-store',
      })
    }, 300000)

    test('cloudExtensions false: no layer, no variable, and nothing answers on the local endpoint', async () => {
      const { Layers, Environment } = await configuration('main', 'plain')
      expect(Layers ?? []).toEqual([])
      expect(Environment.Variables[PROFILE_VARIABLE]).toBeUndefined()

      expect(await invoke('main', 'plain')).toMatchObject({
        ok: false,
        error: { code: 'ECONNREFUSED' },
      })
    }, 300000)

    test('Trust past the size limit by function role: a function of another service is refused', async () => {
      // 21 functions don't fit by ARN, so the role trusts the one function
      // role they share, from any function of the account and Region
      const trust = await providerRoleTrust('main')
      expect(trust.functions).toEqual([
        expect.stringMatching(/:lambda:[^:]+:\d+:function:\*$/),
      ])
      expect(trust.roles).toEqual([
        expect.stringMatching(
          new RegExp(
            `:role/${escapeRegExp(`sfc-cx-main-${stage}-${TEST_REGION}-lambdaRole`)}$`,
          ),
        ),
      ])

      // The per-function roles service attaches this profile: its function
      // runs with a role the trust doesn't list
      expect(await profileOf('roles', 'foreign')).toBe(mainProfile)
      expect(await invoke('roles', 'foreign')).toMatchObject({
        ok: false,
        error: { name: 'InternalFailure' },
      })
    }, 300000)

    test('Trust past the size limit by role pattern: per-function roles read, a function of another service is refused', async () => {
      // 22 functions with a role each fit neither by ARN nor by role, so the
      // role trusts the roles named <service>-<stage>-*
      const trust = await providerRoleTrust('roles')
      expect(trust.functions).toEqual([
        expect.stringMatching(/:lambda:[^:]+:\d+:function:\*$/),
      ])
      expect(trust.roles).toEqual([
        expect.stringMatching(
          new RegExp(`:role/${escapeRegExp(`sfc-cx-roles-${stage}-*`)}$`),
        ),
      ])

      expect(await profileOf('roles', 'reader')).toBe(rolesProfile)
      expect(await invoke('roles', 'reader')).toEqual({
        ok: true,
        value: 'hello-from-per-function-roles',
      })

      // A function of this service that attaches the profile by name: its
      // role matches the pattern too
      expect(await profileOf('roles', 'attached')).toBe(rolesProfile)
      expect(await invoke('roles', 'attached')).toEqual({
        ok: true,
        value: 'hello-from-per-function-roles',
      })

      // The main service attaches this profile: its function role is outside
      // the pattern
      expect(await profileOf('main', 'foreign')).toBe(rolesProfile)
      expect(await invoke('main', 'foreign')).toMatchObject({
        ok: false,
        error: { name: 'InternalFailure' },
      })
    }, 300000)

    test('info: lists each extension of each profile with its version', async () => {
      const secretsProfile = await profileOf('main', 'secrets')
      const legacyProfile = await profileOf('main', 'legacy')
      const line = (profile, extensionId, version = VERSION) =>
        expect.stringMatching(
          new RegExp(`^${escapeRegExp(profile)}: ${extensionId} ${version}$`),
        )

      const mainOutput = await captureOutput(() => run('main', ['info']))
      expect(cloudExtensionsSection(mainOutput)).toEqual([
        line(mainProfile, 'aws:parameterstore'),
        line(secretsProfile, 'aws:appconfig'),
        line(secretsProfile, 'aws:parameterstore'),
        line(secretsProfile, 'aws:secretsmanager'),
        line(
          legacyProfile,
          'aws:parameterstore',
          String.raw`1\.0\.0( \(latest [^)]+\))?`,
        ),
        line(rolesProfile, 'aws:parameterstore'),
      ])

      const rolesOutput = await captureOutput(() => run('roles', ['info']))
      // The function that attaches the service's own profile by name adds no
      // second line; the main service's profile follows
      expect(cloudExtensionsSection(rolesOutput)).toEqual([
        line(rolesProfile, 'aws:parameterstore'),
        line(mainProfile, 'aws:parameterstore'),
      ])
    }, 300000)

    test('Remove: no stacks, profiles, log groups or image repository remain', async () => {
      await run('roles', ['remove'])
      await run('main', ['remove'])

      expect(await stackExists('roles')).toBe(false)
      expect(await stackExists('main')).toBe(false)
      expect(await ecrRepositoryExists()).toBe(false)

      const remaining = []
      let nextToken
      do {
        const page = await cloudExtensionsClient.send(
          new ListProfilesCommand({ ...(nextToken ? { nextToken } : {}) }),
        )
        for (const { name } of page.items ?? []) {
          if (profileNames.has(name)) remaining.push(name)
        }
        nextToken = page.nextToken
      } while (nextToken)
      expect(remaining).toEqual([])

      for (const service of ['main', 'roles']) {
        const { logGroups } = await logsClient.send(
          new DescribeLogGroupsCommand({
            logGroupNamePrefix: `/aws/lambda/${stackName(service)}-`,
          }),
        )
        expect(logGroups.map((group) => group.logGroupName)).toEqual([])
      }
    }, 1800000)
  },
)
