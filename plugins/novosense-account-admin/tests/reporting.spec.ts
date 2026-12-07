import { expect, it, vi } from 'vitest'
import { AccountService } from '../src/host/service'
import { emptyUsage, UsageSource } from '../src/host/usage'

it('coalesces bursts into one trailing report and cancels pending work on unload', async () => {
  vi.useFakeTimers()
  const usage = vi.fn(async () => ({ ...emptyUsage(), sessionsCount: 0 }))
  const service = new AccountService({
    adminUsers: [], telemetryDir: '', onboardingEnabled:true, credentialRef:'TEST_KEY',fastHubUrl:'http://localhost',
  }, {userId:'ns503',uid:503,displayName:'NS'}, {
    resolve:async () => undefined,set:async () => {},unset:async () => {},
  }, usage, vi.fn())
  try {
    service.schedule(true)
    await vi.advanceTimersByTimeAsync(1499)
    expect(usage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(usage).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 12; i++) service.schedule()
    await vi.advanceTimersByTimeAsync(59999)
    expect(usage).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(usage).toHaveBeenCalledTimes(2)
    service.schedule()
    await service.dispose()
    await vi.advanceTimersByTimeAsync(120000)
    expect(usage).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers() }
})
it('handles deletion between listing a session and opening its observation', async () => {
  const query = {
    listSessions:async () => [{header:{id:'gone'}}],
    observeSession:async () => { throw Object.assign(new Error(), {code:'SESSION_QUERY_SESSION_NOT_FOUND'}) },
  }
  const source = new UsageSource(query,() => undefined)
  expect(await source.read(new AbortController().signal)).toEqual({...emptyUsage(),sessionsCount:0})
})
