import { useSyncExternalStore } from 'react'
import { useLocale, type Key } from './locales'

export function createToasts() {
  let current: { key: Key; failure: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(fn => fn())
  function show(key: Key, failure = false) {
    if (disposed) return
    clearTimeout(timer)
    current = { key, failure }
    notify()
    timer = setTimeout(() => { current = undefined; notify() }, 3500)
  }
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  function Host() {
    const { t } = useLocale()
    const item = useSyncExternalStore(subscribe, () => current)
    return <div role="status" aria-live="polite" aria-atomic="true">{item && <div className={'nsh-toast' + (item.failure ? ' nsh-bad' : '')}>{t(item.key)}</div>}</div>
  }
  return { Host, show, dispose: () => { disposed = true; clearTimeout(timer); current = undefined; listeners.clear() } }
}
export type Toast = ReturnType<typeof createToasts>['show']
