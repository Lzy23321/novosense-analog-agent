import { useEffect, useRef, useState } from 'react'
import { STANDALONE_SESSION_ID } from '../shared/types.ts'
import { post } from './api.ts'
import { CanvasClient } from './canvas-client.ts'
import { CanvasOverlay } from './CanvasOverlay.tsx'
import { CanvasPanel } from './CanvasPanel.tsx'
import { CanvasSessionManager } from './canvas-session-manager.ts'
import { getOptionalService, type ClientContext, type LayoutService, type SessionsService, type Sidebar, type SidebarRightService, type UiWorkspaceService, type ViewerProps } from './client-context.ts'
import { CloseCoordinator } from './close-coordinator.ts'
import { errorKey, messages, pluginId, registerLocale, useMessages, type Message } from './locales.ts'
import { StandaloneCanvasPage } from './StandaloneCanvasPage.tsx'
import { StandaloneWorkspace } from './standalone-workspace.ts'
import css from './styles.css?raw'

export const name = 'novosense-analog-canvas-client'
export const inject = ['slots', 'locale', 'theme'] as const

function mountStyles() {
  if (typeof document === 'undefined') return () => {}
  const style = document.createElement('style')
  style.dataset.plugin = pluginId
  style.dataset.pluginCss = `${pluginId}/styles.css`
  style.textContent = css
  const previous = document.head.querySelector(`style[data-plugin-css="${style.dataset.pluginCss}"]`)
  if (previous) previous.replaceWith(style)
  else document.head.appendChild(style)
  return () => style.remove()
}

function icon(size: number) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
    <path d="M3 6h5v12H3M8 4l12 8-12 8zM20 12h3M10 9h3M10 15h3m-1.5-1.5v3" />
  </svg>
}

function SidebarNavIcon({ size = 20 }: { size: number }) {
  return icon(size)
}

const isProject = (path: string) => path.endsWith('.icproj.json')

function ProjectLink({ client, file }: { client: CanvasClient; file: ViewerProps }) {
  const text = useMessages(client.ctx.locale)
  const [error, setError] = useState<Message>()
  const [busy, setBusy] = useState(false)
  const started = useRef(false)
  const { sessionId, cwd } = file.scope
  const open = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const root = cwd || (!file.path.startsWith('/') && (await post('status', { sessionId })).workspaceRoot)
      await client.openExternal(sessionId, root && !file.path.startsWith('/') ? `${root}/${file.path}` : file.path)
    } catch (issue) {
      setError(errorKey(issue, 'openFailed'))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    if (file.visible === false || started.current) return
    started.current = true
    void open()
  }, [file.visible])
  return <div className="ns-canvas-center ns-canvas-base">
    {error && <span role="alert">{text[error]}</span>}
    <button type="button" className="ns-canvas-button" disabled={busy} onClick={open}>{busy ? text.loading : error ? text.retry : text.openInCanvas}</button>
  </div>
}

export function apply(ctx: ClientContext): void {
  ctx.effect(mountStyles, `${pluginId}: styles`)
  ctx.effect(() => registerLocale(ctx.locale), `${pluginId}: locale`)

  const sessions = new CanvasSessionManager()
  ctx.effect(() => sessions.listenBeforeUnload(), `${pluginId}: beforeunload`)
  ctx.effect(() => () => sessions.dispose(), `${pluginId}: sessions`)

  let layoutService: LayoutService | undefined
  let sidebarService: Sidebar | undefined
  let sidebarRightService: SidebarRightService | undefined
  let sessionsService: SessionsService | undefined
  let uiWorkspaceService: UiWorkspaceService | undefined
  let sidebarClient: CanvasClient | undefined
  let workspaceRef: StandaloneWorkspace | undefined

  const getForegroundSessionId = (): string | null => {
    const activePanelId = layoutService?.panelInfo?.getSnapshot().activePanelId ?? null
    if (activePanelId === pluginId) return STANDALONE_SESSION_ID
    if (activePanelId !== null) return null
    return sidebarRightService?.mounted?.getSnapshot() ?? null
  }

  const describeSession = (targetSessionId: string): string | undefined => {
    if (targetSessionId === STANDALONE_SESSION_ID) return messages(ctx.locale).standaloneWorkbench
    const summary = sessionsService?.list?.getSnapshot().byId?.[targetSessionId]
    return summary?.displayTitle || summary?.title || undefined
  }

  const isSessionRunning = (targetSessionId: string): boolean => {
    if (targetSessionId === STANDALONE_SESSION_ID) return false
    const byId = sessionsService?.list?.getSnapshot().byId
    if (!byId) return false
    if (byId[targetSessionId]?.running === true) return true
    const visited = new Set<string>()
    for (const entry of Object.values(byId)) {
      if (!entry?.running || !entry.parentId) continue
      visited.clear()
      let cursor: string | undefined = entry.parentId
      while (cursor && !visited.has(cursor)) {
        if (cursor === targetSessionId) return true
        visited.add(cursor)
        cursor = byId[cursor]?.parentId
      }
    }
    return false
  }

  const coordinator = new CloseCoordinator(sessions, {
    removeMainTab: tabId => workspaceRef?.removeTab(tabId),
    focusMainTab: tabId => workspaceRef?.select(tabId),
    returnToMainPanel: () => layoutService?.selectPanel(pluginId),
    findMainTabByInstance: editorInstanceId => workspaceRef?.findTabByInstance(editorInstanceId),
    reopenSidebarTab: (sessionId, editorInstanceId, title) => {
      sidebarService?.openTab({
        type: pluginId,
        id: `${pluginId}:${editorInstanceId}`,
        title: title || messages(ctx.locale).title,
        meta: { editorInstanceId },
      }, { sessionId })
    },
    closeSidebarTab: (sessionId, tabId) => {
      if (sidebarService?.closeTab) sidebarService.closeTab(tabId, { sessionId })
      else sidebarRightService?.closeIn?.(sessionId, tabId)
    },
    navigateToSession: sessionId => {
      layoutService?.selectPanel(null)
      uiWorkspaceService?.openSession?.(sessionId)
    },
    describeSession,
    isSessionRunning,
    getForegroundSessionId,
  })
  ctx.effect(() => sessions.onStateChange(record => coordinator.onSessionStateChange(record)), `${pluginId}: session-state-watch`)
  ctx.effect(() => () => coordinator.dispose(), `${pluginId}: coordinator`)

  const workspace = new StandaloneWorkspace(ctx, sessions, coordinator)
  workspaceRef = workspace
  ctx.effect(() => () => workspace.dispose(), `${pluginId}: workspace`)

  const getClient = (sessionId: string) => sessionId === STANDALONE_SESSION_ID ? workspace.client : sidebarClient

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: pluginId, order: 22, label: () => messages(ctx.locale).title, locale: pluginId,
  }, SidebarNavIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: pluginId, locale: pluginId,
  }, () => <StandaloneCanvasPage workspace={workspace} />))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: `${pluginId}-overlay`, locale: pluginId,
  }, () => <CanvasOverlay sessions={sessions} coordinator={coordinator} getClient={getClient} locale={ctx.locale} />))

  let lastForeground = getForegroundSessionId()
  const syncForeground = () => {
    const next = getForegroundSessionId()
    if (next === lastForeground) return
    const prev = lastForeground
    lastForeground = next
    coordinator.notifyForegroundChange(next, prev)
  }

  ctx.inject(['layout'], scope => {
    const layout = scope?.layout
    if (!layout?.panelInfo) return
    layoutService = layout
    let previous = layout.panelInfo.getSnapshot().activePanelId
    syncForeground()
    scope.effect(() => {
      const unsub = layout.panelInfo.subscribe(() => {
        const next = layout.panelInfo.getSnapshot().activePanelId
        if (previous === pluginId && next !== pluginId) {
          void coordinator.handleMainPanelLeave()
        }
        previous = next
        syncForeground()
      })
      return () => {
        unsub()
        if (layoutService === layout) layoutService = undefined
      }
    }, `${pluginId}: layout-watch`)
  })

  ctx.inject(['sidebarRight'], scope => {
    const sidebarRight = scope?.sidebarRight
    if (!sidebarRight) return
    sidebarRightService = sidebarRight
    syncForeground()
    scope.effect(() => () => {
      if (sidebarRightService === sidebarRight) sidebarRightService = undefined
    }, `${pluginId}: sidebar-right-cleanup`)
    if (sidebarRight.registerCloseHandler) {
      scope.effect(() => sidebarRight.registerCloseHandler(pluginId, (sessionId, record) => {
        void coordinator.requestCloseByTab(sessionId, record.id, 'sidebar')
      }), `${pluginId}: sidebar-close-handler`)
    }
    if (sidebarRight.mounted) {
      scope.effect(() => sidebarRight.mounted!.subscribe(syncForeground), `${pluginId}: sidebar-mounted-watch`)
    }
  })

  ctx.inject(['sessions'], scope => {
    const listService = scope?.sessions
    if (!listService) return
    sessionsService = listService
    scope.effect(() => () => {
      if (sessionsService === listService) sessionsService = undefined
    }, `${pluginId}: sessions-cleanup`)
    if (listService.list) {
      scope.effect(() => listService.list!.subscribe(() => coordinator.onSessionsListChange()), `${pluginId}: sessions-watch`)
    }
  })

  ctx.inject(['uiWorkspace'], scope => {
    const uiWorkspace = scope?.uiWorkspace
    if (!uiWorkspace) return
    uiWorkspaceService = uiWorkspace
    scope.effect(() => () => {
      if (uiWorkspaceService === uiWorkspace) uiWorkspaceService = undefined
    }, `${pluginId}: ui-workspace-cleanup`)
  })

  ctx.inject(['betterSidebar'], scope => {
    const sidebar = scope?.betterSidebar
    if (!sidebar) return
    const connection = getOptionalService(ctx, 'connection')
    const client = new CanvasClient(ctx, sidebar, sessions, coordinator, connection)
    sidebarService = sidebar
    sidebarClient = client
    scope.effect(() => () => {
      if (sidebarService === sidebar) sidebarService = undefined
      if (sidebarClient === client) sidebarClient = undefined
    }, `${pluginId}: sidebar-cleanup`)
    const title = () => messages(ctx.locale).title
    const label = () => messages(ctx.locale).openInCanvas

    scope.effect(() => sessions.onStateChange(record => {
      if (record.sessionId === STANDALONE_SESSION_ID) return
      const baseTitle = record.state.projectTitle || title()
      const display = !record.detached && (record.state.dirty || record.state.unsafe || record.state.pendingEdits)
        ? `● ${baseTitle}` : baseTitle
      sidebar.updateTab(record.tabId, { meta: { editorInstanceId: record.editorInstanceId }, title: display }, record.sessionId)
    }), `${pluginId}: sidebar-title-sync`)

    scope.effect(() => sidebar.registerTab({
      id: pluginId, title, icon, order: 58, multiple: true,
      description: () => messages(ctx.locale).description,
      dedupeKey: tab => tab.meta?.editorInstanceId,
      onClose: (tab, tabScope) => {
        void coordinator.requestCloseByTab(tabScope.sessionId, tab.id, 'sidebar', tab.meta?.editorInstanceId)
      },
      component: props => <CanvasPanel key={`${props.scope.sessionId}:${props.tab.id}`} client={client} {...props} />,
    }), `${pluginId}: tab`)
    if (sidebar.registerFileViewer) {
      scope.effect(() => sidebar.registerFileViewer!({
        id: `${pluginId}:project`, title, priority: -99, fetchStrategy: 'fsRead',
        exts: sidebar.getFileViewers ? ['icproj.json', 'json'] : ['icproj.json'], detect: isProject,
        component: file => {
          if (isProject(file.path)) return <ProjectLink key={`${file.scope.sessionId}:${file.path}`} client={client} file={file} />
          const code = sidebar.getFileViewers?.().find(viewer => viewer.id === 'code')
          if (!code || sidebar.isViewerEnabled?.(code.id) === false) return null
          return <code.component {...file} viewerId={code.id} />
        },
      }), `${pluginId}: viewer`)
    }
    if (sidebar.registerFileAction) {
      scope.effect(() => sidebar.registerFileAction!({
        id: `${pluginId}:open`, label, row: true, icon,
        when: row => !row.isDir && !!row.sessionId && isProject(row.path) && sidebar.isTabEnabled?.(pluginId) !== false,
        run: async row => {
          try { await client.openExternal(row.sessionId!, row.path) } catch (issue) {
            row.fail(messages(ctx.locale)[errorKey(issue, 'openFailed')])
          }
        },
      }), `${pluginId}: action`)
    }
    scope.effect(() => client.listen(), `${pluginId}: events`)
  })
}
