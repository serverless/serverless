import { jest } from '@jest/globals'

const mockLog = { info: jest.fn() }

jest.unstable_mockModule('@serverless/util', () => ({
  log: mockLog,
  progress: { get: jest.fn().mockReturnValue({ notice: jest.fn() }) },
  style: { aside: jest.fn((text) => text), link: jest.fn((url) => url) },
  ServerlessError: class ServerlessError extends Error {},
}))

jest.unstable_mockModule('timers-ext/promise/sleep.js', () => ({
  default: jest.fn().mockResolvedValue(undefined),
}))

const monitorStack = (
  await import('../../../../../../lib/plugins/aws/lib/monitor-stack.js')
).default

const stack = (id, status, reason) => ({
  EventId: id,
  StackName: 'shop-dev',
  LogicalResourceId: 'shop-dev',
  ResourceType: 'AWS::CloudFormation::Stack',
  ResourceStatus: status,
  ResourceStatusReason: reason,
})
const resource = (id, logicalId, status) => ({
  EventId: id,
  StackName: 'shop-dev',
  LogicalResourceId: logicalId,
  ResourceType: 'AWS::Lambda::Function',
  ResourceStatus: status,
})

// Newest first, as DescribeStackEvents returns them
const expressCreateEvents = [
  stack(
    'e7',
    'CREATE_COMPLETE',
    'Stack operation completed using Express Mode.',
  ),
  stack('e6', 'CREATE_IN_PROGRESS', 'Eventual consistency check initiated'),
  resource('e5', 'HelloLambdaFunction', 'CREATE_COMPLETE'),
  resource('e4', 'HelloLambdaFunction', 'CREATE_IN_PROGRESS'),
  resource('e3', 'IamRoleLambdaExecution', 'CREATE_COMPLETE'),
  resource('e2', 'IamRoleLambdaExecution', 'CREATE_IN_PROGRESS'),
  stack('e1', 'CREATE_IN_PROGRESS', 'User Initiated'),
]

const loggedEvents = () =>
  mockLog.info.mock.calls.map(([line]) => line.trim()).filter(Boolean)

describe('monitorStack on an Express mode create', () => {
  beforeEach(() => mockLog.info.mockClear())

  it('reads the operation from its first event when the first look comes after the consistency check', async () => {
    const plugin = {
      ...monitorStack,
      options: { verbose: true },
      provider: {
        getRegion: () => 'us-east-1',
        request: jest.fn(async () => ({ StackEvents: expressCreateEvents })),
      },
    }

    await plugin.monitorStack('create', { StackId: 'shop-dev' })

    expect(loggedEvents()).toEqual([
      'CREATE_IN_PROGRESS - AWS::CloudFormation::Stack - shop-dev',
      'CREATE_IN_PROGRESS - AWS::Lambda::Function - IamRoleLambdaExecution',
      'CREATE_COMPLETE - AWS::Lambda::Function - IamRoleLambdaExecution',
      'CREATE_IN_PROGRESS - AWS::Lambda::Function - HelloLambdaFunction',
      'CREATE_COMPLETE - AWS::Lambda::Function - HelloLambdaFunction',
      'CREATE_IN_PROGRESS - AWS::CloudFormation::Stack - shop-dev',
      'CREATE_COMPLETE - AWS::CloudFormation::Stack - shop-dev',
    ])
  })

  it('stops at the end of the previous operation', async () => {
    const plugin = {
      ...monitorStack,
      options: { verbose: true },
      provider: {
        getRegion: () => 'us-east-1',
        request: jest.fn(async () => ({
          StackEvents: [
            stack('u3', 'UPDATE_COMPLETE'),
            resource('u2', 'HelloLambdaFunction', 'UPDATE_COMPLETE'),
            stack('u1', 'UPDATE_IN_PROGRESS', 'User Initiated'),
            stack('p2', 'UPDATE_COMPLETE'),
            stack('p1', 'UPDATE_IN_PROGRESS', 'User Initiated'),
          ],
        })),
      },
    }

    await plugin.monitorStack('update', { StackId: 'shop-dev' })

    expect(loggedEvents()).toEqual([
      'UPDATE_IN_PROGRESS - AWS::CloudFormation::Stack - shop-dev',
      'UPDATE_COMPLETE - AWS::Lambda::Function - HelloLambdaFunction',
      'UPDATE_COMPLETE - AWS::CloudFormation::Stack - shop-dev',
    ])
  })
})
