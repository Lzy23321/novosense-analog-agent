import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { RequestError } from './api'
import type { Key } from './locales'

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, change: number, enabled = true) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<Key>()
  const [loading, setLoading] = useState(true)
  const [attempt, retry] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!enabled) return
    const ctrl = new AbortController()
    setLoading(true)
    setError(undefined)
    void load(ctrl.signal).then(value => {
      if (!ctrl.signal.aborted) setData(value)
    }).catch(e => {
      if (!ctrl.signal.aborted) setError(e instanceof RequestError ? e.key : 'loadError')
    }).finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => ctrl.abort()
  }, [load, change, attempt, enabled])
  return { data, error, loading, retry }
}

export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Key>()
  const last = useRef<() => Promise<void>>()
  const locked = useRef(false)
  const run = useCallback(async (action: () => Promise<void>) => {
    if (locked.current) return
    last.current = action
    locked.current = true
    setBusy(true)
    setError(undefined)
    try { await action(); last.current = undefined }
    catch (e) { setError(e instanceof RequestError ? e.key : 'saveError') }
    finally { locked.current = false; setBusy(false) }
  }, [])
  const clear = () => { if (!locked.current) { last.current = undefined; setError(undefined) } }
  return { busy, error, run, clear, retry: () => { if (last.current) void run(last.current) } }
}
