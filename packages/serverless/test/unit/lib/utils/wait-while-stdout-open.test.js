import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import waitWhileStdoutOpen from '../../../../lib/utils/wait-while-stdout-open.js'

describe('waitWhileStdoutOpen', () => {
  afterEach(() => jest.useRealTimers())

  test('waits the whole delay while stdout stays open', async () => {
    jest.useFakeTimers()
    const stdout = new EventEmitter()
    let ended = false
    const waiting = waitWhileStdoutOpen(1000, stdout).then(() => (ended = true))
    await jest.advanceTimersByTimeAsync(999)
    expect(ended).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await waiting
    expect(ended).toBe(true)
  })

  test('ends early when the reader of stdout goes away', async () => {
    jest.useFakeTimers()
    const stdout = new EventEmitter()
    const waiting = waitWhileStdoutOpen(60_000, stdout)
    stdout.closedByReader = true
    stdout.emit('closedByReader')
    await waiting
    expect(stdout.listenerCount('closedByReader')).toBe(0)
  })

  test('a delay longer than one timer allows is waited in full', async () => {
    jest.useFakeTimers()
    const stdout = new EventEmitter()
    let ended = false
    const max = 2 ** 31 - 1
    const waiting = waitWhileStdoutOpen(max + 1000, stdout).then(
      () => (ended = true),
    )
    await jest.advanceTimersByTimeAsync(max)
    expect(ended).toBe(false)
    await jest.advanceTimersByTimeAsync(1000)
    await waiting
    expect(ended).toBe(true)
  })
})
