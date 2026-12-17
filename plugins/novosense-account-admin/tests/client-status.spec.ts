import { afterEach, describe, expect, it, vi } from 'vitest'
import { RequestError } from '../src/client/api.ts'
import { createStatusController } from '../src/client/status-store.ts'
import type { Status } from '../src/types.ts'

const unboundStatus: Status = {
  userId: 'colleague1',
  displayName: 'colleague1',
  uid: 1001,
  bound: false,
  keyTail: '',
  isAdmin: false,
  fastHubUrl: 'http://127.0.0.1:18080',
  balancePortalUrl: 'http://127.0.0.1:18080/balance',
  onboardingEnabled: true,
}

afterEach(() => {
  vi.useRealTimers()
})

describe('account status controller startup auth retries', () => {
  it('retries transient forbidden errors on cold start without settling into error prematurely', async () => {
    vi.useFakeTimers()
    const fetchStatus = vi.fn<(_signal: AbortSignal) => Promise<Status>>()
      .mockRejectedValueOnce(new RequestError('forbidden'))
      .mockRejectedValueOnce(new RequestError('network'))
      .mockResolvedValueOnce(unboundStatus)
    const onAdminChange = vi.fn()
    const changes = vi.fn()
    const ctrl = createStatusController({ fetchStatus, onAdminChange, retryDelays: [100, 200] })
    ctrl.subscribe(changes)

    ctrl.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(ctrl.getSnapshot()).toEqual({})
    expect(changes).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    expect(ctrl.getSnapshot()).toEqual({})
    expect(changes).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)
    expect(ctrl.getSnapshot()).toEqual({ status: unboundStatus })
    expect(changes).toHaveBeenCalledTimes(1)
    expect(onAdminChange).toHaveBeenLastCalledWith(false)
    ctrl.dispose()
  })

  it('cancels pending retry when connection/reset triggers an immediate refresh', async () => {
    vi.useFakeTimers()
    const fetchStatus = vi.fn<(_signal: AbortSignal) => Promise<Status>>()
      .mockRejectedValueOnce(new RequestError('forbidden'))
      .mockResolvedValueOnce({ ...unboundStatus, isAdmin: true })
    const onAdminChange = vi.fn()
    const ctrl = createStatusController({ fetchStatus, onAdminChange, retryDelays: [500] })

    ctrl.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(ctrl.getSnapshot()).toEqual({})

    ctrl.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(ctrl.getSnapshot().status?.isAdmin).toBe(true)
    expect(onAdminChange).toHaveBeenLastCalledWith(true)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchStatus).toHaveBeenCalledTimes(2)
    ctrl.dispose()
  })

  it('settles into error once startup retries are exhausted', async () => {
    vi.useFakeTimers()
    const fetchStatus = vi.fn<(_signal: AbortSignal) => Promise<Status>>()
      .mockRejectedValue(new RequestError('forbidden'))
    const onAdminChange = vi.fn()
    const ctrl = createStatusController({ fetchStatus, onAdminChange, retryDelays: [50, 100] })

    ctrl.refresh()
    await vi.advanceTimersByTimeAsync(50)
    expect(ctrl.getSnapshot()).toEqual({})
    await vi.advanceTimersByTimeAsync(100)
    expect(ctrl.getSnapshot()).toEqual({ error: 'forbidden' })
    expect(fetchStatus).toHaveBeenCalledTimes(3)
    ctrl.dispose()
  })
})
