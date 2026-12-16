import path from 'path'
import url from 'url'
import { setGlobalRendererSettings } from '@serverless/util'
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from '@aws-sdk/client-cloudformation'
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda'
import { jest } from '@jest/globals'
import { getTestStageName, runSfCore } from '../../utils/runSfCore.js'
import { TEST_REGION } from '../../utils/testRegion.js'

const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const SERVICE = 'sfc-express-mode'

describe('Serverless Framework Service - CloudFormation express mode', () => {
  const configFilePath = path.join(__dirname, 'fixture', 'serverless.yml')
  const stage = getTestStageName()
  const stackName = `${SERVICE}-${stage}`
  const cloudFormationClient = new CloudFormationClient({ region: TEST_REGION })
  const lambdaClient = new LambdaClient({ region: TEST_REGION })
  const originalEnv = process.env
  let removed = false

  const run = (command) =>
    runSfCore({
      coreParams: {
        options: { stage, c: configFilePath },
        command: [command],
        customConfigFilePath: configFilePath,
      },
      jest,
    })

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
      if (!removed) await run('remove')
    } finally {
      process.env = originalEnv
    }
  })

  test('Deploy creates the stack in express mode with rollback off', async () => {
    await run('deploy')
    const { Stacks } = await cloudFormationClient.send(
      new DescribeStacksCommand({ StackName: stackName }),
    )
    expect(Stacks[0].StackStatus).toBe('CREATE_COMPLETE')
    expect(Stacks[0].DeploymentConfig).toEqual(
      expect.objectContaining({ Mode: 'EXPRESS', DisableRollback: true }),
    )
  })

  test('The deployed function runs', async () => {
    const { Payload, FunctionError } = await lambdaClient.send(
      new InvokeCommand({ FunctionName: `${stackName}-function1` }),
    )
    expect(FunctionError).toBeUndefined()
    expect(JSON.parse(Buffer.from(Payload).toString())).toEqual({
      message: 'ok',
    })
  })

  test('Remove deletes the stack', async () => {
    await run('remove')
    removed = true
    await expect(
      cloudFormationClient.send(
        new DescribeStacksCommand({ StackName: stackName }),
      ),
    ).rejects.toThrow(/does not exist/)
  })
})
