import { PLUGIN_ID, SKILL_HUB_TAB_ID } from '../shared/constants'
import { subscribeEvents } from './api'
import { service, type ClientContext } from './client-context'
import { createSkill } from './composer-insert'
import { mountLocale, t, useLocale } from './locales'
import { SkillHubPanel } from './SkillHubPanel'
import { createToasts } from './toast'
import { Icon } from './ui'
import css from './styles.css'

export const name = PLUGIN_ID + '-client'
export const inject = ['slots', 'locale'] as const

export function apply(ctx: ClientContext) {
  const slots = service(ctx, 'slots')
  const locale = service(ctx, 'locale')
  if (!slots || !locale) return
  ctx.effect(() => mountLocale(locale))
  ctx.effect(() => {
    const key = PLUGIN_ID + '/styles.css'
    const old = document.head.querySelector('style[data-plugin-css="' + key + '"]')
    const style = document.createElement('style')
    style.dataset.pluginCss = key
    style.dataset.plugin = PLUGIN_ID
    style.textContent = css
    if (old) old.replaceWith(style)
    else document.head.append(style)
    return () => style.remove()
  })
  const toasts = createToasts()
  ctx.effect(() => toasts.dispose)
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  ctx.effect(() => {
    const stop = subscribeEvents(() => listeners.forEach(fn => fn()))
    return () => { stop(); listeners.clear() }
  })
  ctx.effect(() => slots.inject('shell.overlay', () =>
    slots.register({ name: 'shell.overlay', id: PLUGIN_ID + '-toast' }, toasts.Host)))
  function CreateButton({ sessionId }: { sessionId?: string }) {
    const { t } = useLocale()
    if (!sessionId) return null
    return <button type="button" className="nsh-composer" title={t('create')} aria-label={t('create')} onClick={() => {
      if (!createSkill(ctx, sessionId, t)) toasts.show('insertError', true)
    }}><Icon name="cite" size={14}/><span>{t('create')}</span></button>
  }
  ctx.effect(() => slots.inject('conversation.input.left', () =>
    slots.register({ name: 'conversation.input.left', id: PLUGIN_ID + '-create', order: 45, label: () => t('create') }, CreateButton)))
  ctx.inject?.(['betterSidebar'], scoped => {
    const sidebar = service(scoped, 'betterSidebar')
    if (sidebar) scoped.effect(() => sidebar.registerTab({
      id: SKILL_HUB_TAB_ID, title: () => t('hub'), description: () => t('hubDescription'), icon: size => <Icon name="hub" size={size}/>,
      order: 56, single: true, component: props => <SkillHubPanel {...props} ctx={ctx} subscribe={subscribe} toast={toasts.show}/>,
    }))
  })
}
