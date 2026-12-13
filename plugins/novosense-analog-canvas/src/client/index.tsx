import { useEffect, useRef, useState } from 'react'
import { ApiError, post } from './api.ts'
import { CanvasClient } from './canvas-client.ts'
import { CanvasPanel } from './CanvasPanel.tsx'
import type { ClientContext, ViewerProps } from './client-context.ts'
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
    <button className="ns-canvas-button" disabled={busy} onClick={open}>{busy ? text.loading : error ? text.retry : text.openInCanvas}</button>
  </div>
}

export function apply(ctx: ClientContext): void {
  ctx.effect(mountStyles, `${pluginId}: styles`)
  ctx.effect(() => registerLocale(ctx.locale), `${pluginId}: locale`)
  const workspace = new StandaloneWorkspace(ctx)
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: pluginId, order: 22, label: () => messages(ctx.locale).title, locale: pluginId,
  }, SidebarNavIcon))
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: pluginId, locale: pluginId,
  }, () => <StandaloneCanvasPage workspace={workspace} />))
  ctx.inject(['betterSidebar'], scope => {
    const sidebar = scope.betterSidebar
    const client = new CanvasClient(ctx, sidebar)
    const title = () => messages(ctx.locale).title
    const label = () => messages(ctx.locale).openInCanvas
    scope.effect(() => sidebar.registerTab({
      id: pluginId, title, icon, order: 58, multiple: true,
      description: () => messages(ctx.locale).description,
      dedupeKey: tab => tab.meta?.editorInstanceId,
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
        when: row => !row.isDir && !!row.sessionId && isProject(row.path),
        async run({ sessionId, path, fail }) {
          try {
            if (!sessionId) throw new ApiError('SESSION_NOT_FOUND')
            await client.openExternal(sessionId, path)
          } catch (error) {
            fail(messages(ctx.locale)[errorKey(error, 'openFailed')])
          }
        },
      }), `${pluginId}: file action`)
    }
    scope.effect(() => client.listen(), `${pluginId}: events`)
  })
}
