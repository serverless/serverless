import path from 'path'
import url from 'url'
import { stripVTControlCharacters } from 'util'
import { setGlobalRendererSettings } from '@serverless/util'
import {
  LambdaClient,
  GetFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda'
import { jest } from '@jest/globals'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const SERVICE = 'sfc-change-detection'

/**
 * Runs fn while copying everything written to stdout and stderr, and returns
 * that text without colour codes. The output still reaches the test log.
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

describe('Serverless Framework Service - change detection ignoreEnvironment', () => {
  const configFilePath = path.join(__dirname, 'fixture', 'serverless.yml')
  const stage = getTestStageName()
  const functionName = `${SERVICE}-${stage}-function1`
  const lambdaClient = new LambdaClient({ region: TEST_REGION })
  const originalEnv = process.env

  const deploy = (releaseId, options = {}) => {
    process.env.CHANGE_DETECTION_RELEASE_ID = releaseId
    return captureOutput(() =>
      runSfCore({
        coreParams: {
          options: { stage, c: configFilePath, ...options },
          command: ['deploy'],
          customConfigFilePath: configFilePath,
        },
        jest,
      }),
    )
  }

  const deployedReleaseId = async () => {
    const { Environment } = await lambdaClient.send(
      new GetFunctionConfigurationCommand({ FunctionName: functionName }),
    )
    return Environment.Variables.RELEASE_ID
  }

  beforeAll(() => {
    setGlobalRendererSettings({ isInteractive: false, logLevel: 'error' })
    process.env = {
      ...originalEnv,
      SERVERLESS_PLATFORM_STAGE: 'dev',
      SERVERLESS_LICENSE_KEY: process.env.SERVERLESS_LICENSE_KEY_DEV,
      SERVERLESS_ACCESS_KEY: undefined,
    }
  })

  afterAll(async () => {
    try {
      await runSfCore({
        coreParams: {
          options: { stage, c: configFilePath },
          command: ['remove'],
          customConfigFilePath: configFilePath,
        },
        jest,
      })
    } finally {
      process.env = originalEnv
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('Deploy with release r1', async () => {
    await deploy('r1')
    expect(await deployedReleaseId()).toBe('r1')
  })

  test('A new value of a listed variable alone skips the deployment and names it', async () => {
    const output = await deploy('r2')
    expect(output).toMatch(
      /Deployment skipped: only RELEASE_ID changed \(listed in provider\.changeDetection\.ignoreEnvironment\)/,
    )
    expect(output).not.toMatch(/No changes to deploy/)
    expect(await deployedReleaseId()).toBe('r1')
  })

  test('The deployed value skips without naming a pending variable', async () => {
    const output = await deploy('r1')
    expect(output).toMatch(/No changes to deploy\. Deployment skipped\./)
    expect(output).not.toMatch(/Deployment skipped: only/)
  })

  test('--force deploys the new value', async () => {
    const output = await deploy('r2', { force: true })
    expect(output).not.toMatch(/No changes to deploy/)
    expect(await deployedReleaseId()).toBe('r2')
  })
})
