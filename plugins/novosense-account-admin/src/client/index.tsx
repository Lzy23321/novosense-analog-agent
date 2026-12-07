import { useSyncExternalStore, type ComponentType } from 'react'
import zh from '../../locale/zh.json'
import en from '../../locale/en.json'
import type { Status } from '../types'
import { call, errorKey, type Key, type Translate } from './api'
import { Binding, Onboarding } from './Binding'
import { Company } from './Overview'
import css from './style.css'

const id = 'novosense-account-admin'
export const name = id + '-client'
export const inject = ['slots','locale']
type Dispose = () => void
interface Client {
  effect(f: () => Dispose): void
  on(event: 'connection/reset', fn: () => void): Dispose
  slots: {
    inject(name: string, register: () => Dispose): Dispose
    register<P extends object>(metadata: { name: string; id?: string; key?: string; locale?: string; label?: () => string; order?: number },
      component: ComponentType<P>): Dispose
  }
  locale: { register(ns: string, lang: string, dict: Record<string,string>): Dispose
    bind(ns: string): Translate; subscribe(fn: () => void): Dispose; getSnapshot(): { active: string } }
}
export function apply(ctx: Client) {
  const { meta: _zh, ...chinese } = zh, { meta: _en, ...english } = en
  ctx.effect(() => ctx.locale.register(id,'en',english))
  ctx.effect(() => ctx.locale.register(id,'zh',chinese))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = css
    document.head.append(style)
    return () => style.remove()
  })
  ctx.effect(() => {
    const t = ctx.locale.bind(id)
    const listeners = new Set<() => void>()
    const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
    let state: { status?: Status; error?: Key } = {}
    let request: AbortController | undefined
    let admin: Dispose[] = []
    function syncAdmin(allowed: boolean) {
      if (!allowed) { admin.splice(0).reverse().forEach(off => off()); return }
      if (admin.length) return
      admin.push(ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id, locale: id }, () =>
        <Company t={t} locale={ctx.locale.getSnapshot().active}/>)))
      admin.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id,
        order: 45, label: () => t('entry'), locale: id }, ({ size = 20 }: { size?: number }) =>
        <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
          <path d="M4 4v16h16M8 16v-4m5 4V6m5 10V9"/></svg>)))
    }
    function refresh() {
      request?.abort()
      const ctrl = request = new AbortController()
      void call('getStatus', {}, ctrl.signal).then(status => {
        if (ctrl.signal.aborted) return
        state = { status }; syncAdmin(status.isAdmin)
      }).catch(e => {
        if (ctrl.signal.aborted) return
        state = { error: errorKey(e) }; syncAdmin(false)
      }).finally(() => { if (!ctrl.signal.aborted) listeners.forEach(fn => fn()) })
    }
    const onboarding = ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
      name: 'settings.onboarding', id, order: -110, locale: id,
    }, ({ complete }: { complete(): void }) => {
      const snapshot = useSyncExternalStore(subscribe, () => state)
      return <Onboarding {...snapshot} refresh={refresh} t={t} complete={complete}/>
    }))
    const overlay = ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id, locale: id }, () => {
      const snapshot = useSyncExternalStore(subscribe, () => state)
      return <Binding {...snapshot} refresh={refresh} t={t}/>
    }))
    const reset = ctx.on('connection/reset', refresh)
    refresh()
    return () => { request?.abort(); reset(); onboarding(); overlay(); syncAdmin(false); listeners.clear() }
  })
}
