import { FEEDBACK_COMMAND_NAME, PLUGIN_ID } from '../shared/constants.ts'
import { AdminPanel } from './AdminPanel.tsx'
import { callApi, subscribeEvents } from './api.ts'
import { BugButton } from './BugButton.tsx'
import {
  getService,
  type ClientContext,
  type CommandUiService,
  type Dispose,
} from './client-context.ts'
import { IconAdminShield } from './icons.tsx'
import { mountLocale, t } from './locales.ts'
import { FeedbackOverlayHost } from './Modals.tsx'
import { MoreLauncher } from './MoreLauncher.tsx'
import { createFeedbackStore } from './store.ts'
import css from './style.css'

export const name = PLUGIN_ID + '-client'
export const inject = ['slots', 'locale'] as const

export function apply(ctx: ClientContext): void {
  const slots = ctx.slots
  const locale = ctx.locale
  const store = createFeedbackStore()

  ctx.effect(() => () => store.dispose())
  ctx.effect(() => mountLocale(locale))

  ctx.effect(() => {
    const key = PLUGIN_ID + '/style.css'
    const existing = document.head.querySelector('style[data-plugin-css="' + key + '"]')
    const style = document.createElement('style')
    style.dataset.plugin = PLUGIN_ID
    style.dataset.pluginCss = key
    style.textContent = css
    if (existing) existing.replaceWith(style)
    else document.head.append(style)
    return () => style.remove()
  })

  // Provide feedbackUi compatibility for host plugins such as session-log-export.
  ctx.provide?.('feedbackUi', {
    openSession: (sessionId: string) => store.openBugEntry(sessionId),
  })

  // 1. Replace bottom-left More launcher (settings.launcher, lower priority wins).
  ctx.effect(() =>
    slots.inject('settings.launcher', () =>
      slots.register(
        { name: 'settings.launcher', id: PLUGIN_ID + '-launcher', priority: -10, locale: PLUGIN_ID },
        props => (
          <MoreLauncher
            wide={typeof props.wide === 'boolean' ? props.wide : true}
            settingsShortcut={
              props.settingsShortcut && typeof props.settingsShortcut === 'object'
                ? (props.settingsShortcut as { readonly keys?: readonly string[] })
                : undefined
            }
            openSettings={
              typeof props.openSettings === 'function'
                ? (props.openSettings as (sectionId?: string) => void)
                : undefined
            }
            store={store}
          />
        ),
      ),
    ),
  )

  // 2. Compact bottom-right bug button in composer (conversation.input.right).
  ctx.effect(() =>
    slots.inject('conversation.input.right', () =>
      slots.register(
        { name: 'conversation.input.right', id: PLUGIN_ID + '-bug', order: 20, label: () => t('bugButton') },
        props => (
          <BugButton
            sessionId={typeof props.sessionId === 'string' ? props.sessionId : undefined}
            store={store}
          />
        ),
      ),
    ),
  )

  // 3. Global modals & toast host (shell.overlay).
  ctx.effect(() =>
    slots.inject('shell.overlay', () =>
      slots.register(
        { name: 'shell.overlay', id: PLUGIN_ID + '-overlay', locale: PLUGIN_ID },
        () => <FeedbackOverlayHost ctx={ctx} store={store} />,
      ),
    ),
  )

  // 4. Register client-owned /feedback slash command.
  ctx.inject?.(['commandUi'], scope => {
    const commandUi = getService<CommandUiService>(scope, 'commandUi')
    if (!commandUi) return
    scope.effect(() =>
      commandUi.register({
        name: FEEDBACK_COMMAND_NAME,
        label: () => t('cmdFeedback'),
        description: () => t('cmdFeedbackDesc'),
        available: () => true,
        ui: {
          kind: 'action',
          run: session => store.openBugEntry(session.sessionId),
        },
      }),
    )
  })

  // 5. Dynamic admin panel (sidebar.panellist + main) & SSE pending-draft push.
  ctx.effect(() => {
    let adminDisposers: Dispose[] = []
    let disposed = false
    let controller: AbortController | undefined

    const syncAdmin = (allowed: boolean) => {
      if (!allowed) {
        adminDisposers.splice(0).reverse().forEach(off => off())
        return
      }
      if (adminDisposers.length) return
      adminDisposers.push(
        slots.inject('main', () =>
          slots.register(
            { name: 'main', key: PLUGIN_ID, locale: PLUGIN_ID },
            () => <AdminPanel store={store} />,
          ),
        ),
      )
      adminDisposers.push(
        slots.inject('sidebar.panellist', () =>
          slots.register(
            { name: 'sidebar.panellist', id: PLUGIN_ID, order: 48, label: () => t('adminEntry'), locale: PLUGIN_ID },
            props => <IconAdminShield size={typeof props.size === 'number' ? props.size : 20} />,
          ),
        ),
      )
    }

    const loadDraft = async (draftId: string | undefined, autoOpen: boolean) => {
      try {
        const res = await callApi('getPendingDraft', draftId ? { draftId } : {})
        if (!disposed) store.setPendingDraft(res.draft, autoOpen)
      } catch (error) {
        console.warn('novosense-feedback: failed to load pending draft', error)
      }
    }

    const refreshStatus = () => {
      controller?.abort()
      const current = new AbortController()
      controller = current
      void callApi('getStatus', {}, current.signal)
        .then(status => {
          if (disposed || current.signal.aborted) return
          store.setStatus(status)
          syncAdmin(status.isAdmin)
          if (status.pendingDraftId) {
            void loadDraft(status.pendingDraftId, false)
          }
        })
        .catch(error => {
          if (!disposed && !current.signal.aborted) {
            console.warn('novosense-feedback: status fetch failed', error)
          }
        })
    }

    const offEvents = subscribeEvents(event => {
      if (disposed) return
      if (event.type === 'draft') {
        void loadDraft(event.draftId, true)
      } else if (event.type === 'changed') {
        store.bumpRevision()
      }
    })
    const offReset = ctx.on('connection/reset', refreshStatus)
    refreshStatus()

    return () => {
      disposed = true
      controller?.abort()
      offReset()
      offEvents()
      syncAdmin(false)
    }
  })
}
