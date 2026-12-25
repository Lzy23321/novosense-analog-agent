import { useSyncExternalStore } from 'react'
import enRaw from '../../locale/en.json'
import zhRaw from '../../locale/zh.json'
import { PLUGIN_ID } from '../shared/constants.ts'
import type { Dispose, LocaleService } from './client-context.ts'

export type CopyKey = Exclude<keyof typeof zhRaw, 'meta'>
export type Translate = (key: CopyKey) => string

const { meta: _zhMeta, ...zh } = zhRaw
const { meta: _enMeta, ...en } = enRaw
const dicts: Record<string, Record<string, string>> = { zh, en }

let activeLocale = 'zh'
const listeners = new Set<() => void>()

function notify() {
  for (const fn of listeners) fn()
}

export function mountLocale(service: LocaleService): Dispose {
  const offEn = service.register(PLUGIN_ID, 'en', en)
  const offZh = service.register(PLUGIN_ID, 'zh', zh)
  const sync = () => {
    const next = service.getSnapshot().active?.toLowerCase().startsWith('en') ? 'en' : 'zh'
    if (next !== activeLocale) {
      activeLocale = next
      notify()
    }
  }
  sync()
  const offSub = service.subscribe(sync)
  return () => {
    offSub()
    offZh()
    offEn()
  }
}

export function t(key: CopyKey): string {
  const dict = dicts[activeLocale] ?? zh
  return dict[key] ?? zh[key] ?? key
}

export function useLocale(): { locale: string; t: Translate } {
  const locale = useSyncExternalStore(
    cb => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    () => activeLocale,
    () => activeLocale,
  )
  return {
    locale,
    t: (key: CopyKey) => (dicts[locale] ?? zh)[key] ?? zh[key] ?? key,
  }
}
