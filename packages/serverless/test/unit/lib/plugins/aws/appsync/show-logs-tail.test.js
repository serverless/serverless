import { expect, jest, test } from '@jest/globals'
import ServerlessAppsyncPlugin from '../../../../../../lib/plugins/aws/appsync/index.js'

test('appsync logs --tail stops once the reader of stdout has gone', async () => {
  const request = jest.fn(async () => ({
    events: [{ timestamp: 1, message: 'resolver ran' }],
  }))
  const plugin = {
    options: { tail: true, interval: '1' },
    provider: { request },
    utils: { writeText: jest.fn() },
  }
  process.stdout.closedByReader = true
  try {
    await ServerlessAppsyncPlugin.prototype.showLogs.call(plugin, 'group')
  } finally {
    delete process.stdout.closedByReader
  }
  expect(request).toHaveBeenCalledTimes(1)
  expect(plugin.utils.writeText).toHaveBeenCalledTimes(1)
})
