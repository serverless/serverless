import path from 'path'
import url from 'url'
import { stripVTControlCharacters } from 'util'
import { setGlobalRendererSettings } from '@serverless/util'
import {
  CloudFormationClient,
  DescribeStacksCommand,
  GetTemplateCommand,
} from '@aws-sdk/client-cloudformation'
import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
} from '@aws-sdk/client-cloudwatch-logs'
import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { jest } from '@jest/globals'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const SERVICE = 'sfc-web-apps-python'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

/**
 * GET a web app URL, retrying network errors and 5xx answers, which a fresh
 * endpoint can give while its first environment starts. Any other status is
 * returned as is.
 */
const get = async (target, { attempts = 6 } = {}) => {
  let last
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(target)
      if (response.status < 500) return response
      last = new Error(`HTTP ${response.status} from ${target}`)
    } catch (error) {
      last = error
    }
    await sleep(5000)
  }
  throw last
}

/**
 * Python web apps (python3.15, AWS preview): a FastAPI app at the service
 * root and a Flask app with `module`, both importing numpy (a manylinux_2_28
 * wheel), next to a Python function. The first deploy has no
 * custom.pythonRequirements block: the web apps install their dependencies
 * anyway and the function ships without them. The second adds the block, so
 * the function installs them too. The site then switches to a Node.js entry
 * and `rollback` brings the Python app back.
 *
 * Packaging needs a local Python 3 with pip (the web apps' wheels are
 * downloaded for Linux arm64 by any Python 3); with the block the function's
 * install runs the machine's `python3` (`python` on Windows), which the suite
 * passes to the fixture's `pythonBin`.
 */
describe('Serverless Framework Service - Python Web Apps', () => {
  const fixtureDir = path.join(__dirname, 'fixture')
  const configFilePath = path.join(fixtureDir, 'serverless.yml')
  const stage = getTestStageName()
  const stackName = `${SERVICE}-${stage}`
  const originalEnv = process.env

  const cfnClient = new CloudFormationClient({ region: TEST_REGION })
  const logsClient = new CloudWatchLogsClient({ region: TEST_REGION })
  const s3Client = new S3Client({ region: TEST_REGION })
  const ssmClient = new SSMClient({ region: TEST_REGION })

  let urls
  let pythonTimestamp

  // `phase` selects the fixture's phase (see serverless.yml); none is the
  // first one.
  const run = (command, options = {}, { phase, ...params } = {}) =>
    runSfCore({
      coreParams: {
        options: {
          stage,
          c: configFilePath,
          ...(phase ? { param: [`phase=${phase}`] } : {}),
          ...options,
        },
        command,
        customConfigFilePath: configFilePath,
      },
      jest,
      ...params,
    })

  const stackOutputs = async () => {
    const { Stacks } = await cfnClient.send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    return Object.fromEntries(
      (Stacks[0].Outputs || []).map((o) => [o.OutputKey, o.OutputValue]),
    )
  }

  const webAppUrls = async () => {
    const outputs = await stackOutputs()
    return {
      api: outputs.ApiWebFunctionUrl,
      site: outputs.SiteWebFunctionUrl,
    }
  }

  // The deployed template's revision for a web app: its runtime and
  // environment variables.
  const revisionConfig = async (logicalId) => {
    const { TemplateBody } = await cfnClient.send(
      new GetTemplateCommand({ StackName: stackName }),
    )
    const template =
      typeof TemplateBody === 'string' ? JSON.parse(TemplateBody) : TemplateBody
    const { BuildConfig, ServiceConfig } =
      template.Resources[logicalId].Properties
    return {
      runtime: BuildConfig.RuntimeConfig.Runtime,
      environment: ServiceConfig.EnvironmentVariables,
    }
  }

  const invokeWorker = async (phase) => {
    const output = await captureOutput(() =>
      run(['invoke'], { function: 'worker', data: '{}' }, { phase }),
    )
    const match = /\{[^{}]*"fastapi"[^{}]*\}/.exec(output)
    expect(match).not.toBeNull()
    return JSON.parse(match[0])
  }

  const stackExists = async () => {
    try {
      const { Stacks } = await cfnClient.send(
        new DescribeStacksCommand({ StackName: stackName }),
      )
      return Stacks?.[0]?.StackStatus !== 'DELETE_COMPLETE'
    } catch (error) {
      if (/does not exist/.test(error?.message ?? '')) return false
      throw error
    }
  }

  // The Framework-managed deployment bucket of this Region, and the service's
  // directory in it.
  const deploymentLocation = async () => {
    const { Parameter } = await ssmClient.send(
      new GetParameterCommand({
        Name: '/serverless-framework/deployment/s3-bucket',
      }),
    )
    return {
      bucket: JSON.parse(Parameter.Value).bucketName,
      prefix: `serverless/${SERVICE}/${stage}/`,
    }
  }

  // The timestamps of the deployment directories `rollback` can return to.
  const deploymentTimestamps = async () => {
    const { bucket, prefix } = await deploymentLocation()
    const { CommonPrefixes = [] } = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        Delimiter: '/',
      }),
    )
    return CommonPrefixes.map(
      ({ Prefix }) => /\/(\d+)-[^/]+\/$/.exec(Prefix)?.[1],
    )
      .filter(Boolean)
      .sort()
  }

  const expectPythonApp = (body, app) => {
    expect(body.app).toBe(app)
    // numpy imported and ran its compiled code on Lambda
    expect(body.numpy).toMatch(/^\d+\.\d+/)
    expect(body.sum).toBe(45)
    expect(body.python).toMatch(/^3\.15\./)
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
      // The fixture's pythonBin: Windows runners have `python`, not `python3`
      WEB_APPS_PYTHON_BIN: process.platform === 'win32' ? 'python' : 'python3',
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    // Safety net: remove the stack when a failed step left it standing, and
    // fail the run when it cannot be removed, so a leak never passes as green.
    jest.restoreAllMocks()
    let failure
    try {
      if (await stackExists()) {
        await run(['remove'], {}, { expectError: true })
        if (await stackExists()) throw new Error('the stack still exists')
      }
    } catch (error) {
      failure = new Error(`Teardown of ${stackName} failed: ${error.message}`)
    }
    process.env = originalEnv
    if (failure) throw failure
  }, 900000)

  test('Deploy without the block: both web apps import numpy on python3.15', async () => {
    await run(['deploy'])

    urls = await webAppUrls()
    expect(urls.api).toMatch(/^https:\/\//)
    expect(urls.site).toMatch(/^https:\/\//)

    const api = await get(`${urls.api}/hello`)
    expect(api.status).toBe(200)
    const apiBody = await api.json()
    expectPythonApp(apiBody, 'api')
    expect(apiBody.path).toBe('/hello')
    expect(apiBody.machine).toBe('aarch64')

    const site = await get(`${urls.site}/hello`)
    expect(site.status).toBe(200)
    const siteBody = await site.json()
    expectPythonApp(siteBody, 'site')
    expect(siteBody.greeting).toBe('hello from a flat import')

    const apiRevision = await revisionConfig('ApiWebFunctionRevision')
    expect(apiRevision.runtime).toBe('python3.15')
    expect(apiRevision.environment).toEqual({
      AWS_LAMBDA_PYTHON_ENTRYPOINT: 'src.main:app',
    })
    const siteRevision = await revisionConfig('SiteWebFunctionRevision')
    expect(siteRevision.runtime).toBe('python3.15')
    expect(siteRevision.environment).toEqual({
      AWS_LAMBDA_PYTHON_ENTRYPOINT: 'app:app',
    })

    // Without the block, Python functions install nothing, as before.
    expect(await invokeWorker()).toEqual({ fastapi: null })
  })

  test('Deploy with the block: the function installs its dependencies too', async () => {
    await run(['deploy'], {}, { phase: 'block' })

    expect(await invokeWorker('block')).toEqual({
      fastapi: expect.stringMatching(/^\d+\.\d+/),
    })
    const api = await get(urls.api)
    expect(api.status).toBe(200)
    expectPythonApp(await api.json(), 'api')

    const timestamps = await deploymentTimestamps()
    expect(timestamps).toHaveLength(2)
    pythonTimestamp = timestamps[1]
  })

  let loggedPath
  test('invoke --web-app --log prints the request log line', async () => {
    // Lines usually arrive in a few seconds; `--log` stops after 30 s without
    // failing, so a slow delivery gets two more requests.
    let output
    for (let attempt = 1; attempt <= 3; attempt++) {
      loggedPath = `/log-${stage}-${attempt}`
      output = await captureOutput(() =>
        run(
          ['invoke'],
          { 'web-app': 'api', path: loggedPath, log: true },
          { phase: 'block' },
        ),
      )
      expect(output).toMatch(/HTTP 200/)
      if (output.includes(`api served ${loggedPath}`)) break
    }
    expect(output).toMatch(/"numpy":"\d+\.\d+/)
    expect(output).toContain(`api served ${loggedPath}`)
  }, 300000)

  test('logs --web-app shows the request log line', async () => {
    let output
    for (let attempt = 1; attempt <= 6; attempt++) {
      output = await captureOutput(() =>
        run(['logs'], { 'web-app': 'api' }, { phase: 'block' }),
      )
      if (output.includes(`api served ${loggedPath}`)) break
      await sleep(10000)
    }
    expect(output).toContain(`api served ${loggedPath}`)
  }, 300000)

  test('Switch the site to a Node.js entry: the same URL serves Node', async () => {
    await run(['deploy'], {}, { phase: 'node' })

    expect(await webAppUrls()).toEqual(urls)
    const siteRevision = await revisionConfig('SiteWebFunctionRevision')
    expect(siteRevision.runtime).toMatch(/^nodejs/)

    const site = await get(urls.site)
    expect(site.status).toBe(200)
    expect(await site.json()).toMatchObject({ app: 'site', runtime: 'node' })
  })

  test('rollback --timestamp serves the Python site again', async () => {
    await run(['rollback'], { timestamp: pythonTimestamp }, { phase: 'block' })

    expect(await webAppUrls()).toEqual(urls)
    const site = await get(urls.site)
    expect(site.status).toBe(200)
    const body = await site.json()
    expectPythonApp(body, 'site')
    expect(body.runtime).toBe('python')
  })

  test('Remove: no stack, log groups or web app artifacts remain', async () => {
    const { bucket, prefix } = await deploymentLocation()
    await run(['remove'], {}, { phase: 'block' })

    expect(await stackExists()).toBe(false)

    const { logGroups } = await logsClient.send(
      new DescribeLogGroupsCommand({
        logGroupNamePrefix: `/aws/lambda/web/${SERVICE}-${stage}-`,
      }),
    )
    expect(logGroups.map((group) => group.logGroupName)).toEqual([])

    const { Contents = [] } = await s3Client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }),
    )
    expect(Contents.map((object) => object.Key)).toEqual([])
  })
})
