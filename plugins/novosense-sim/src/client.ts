import { createElement, useState, type ReactNode } from 'react'

export const VIRTUOSO_GUARD_TURN_KEY = 'novosense-virtuoso-guard'
export const VIRTUOSO_CHECK_META_KIND = 'novosense-virtuoso-check'

const STYLE_TAG_KEY = 'novosense-sim/virtuoso-guard'

export type VirtuosoCheckStatus =
  | 'connected'
  | 'not_running'
  | 'ciw_busy'
  | 'auth_error'
  | 'runtime_error'

export interface VirtuosoCheckMeta {
  readonly kind: typeof VIRTUOSO_CHECK_META_KIND
  readonly connected: boolean
  readonly status: VirtuosoCheckStatus
  readonly host: string
  readonly port: number
  readonly setupPath: string
  readonly setupExists: boolean
  readonly launchDir?: string
  readonly actionSummary: string
  readonly detail: string
}

interface TurnDataMapLike {
  get(key: string): unknown
}

export interface TurnTailPropsLike {
  readonly turn?: {
    readonly data?: TurnDataMapLike
  }
}

interface SessionEventLike {
  readonly type: string
  readonly surfaceOp?: string
  readonly data?: Record<string, unknown>
}

interface MatchLike {
  readonly event: SessionEventLike
}

interface NodeContextLike<S> {
  readonly state: S | undefined
}

interface LocationDataLike<V> {
  readonly kind: 'turn'
  readonly turn: number
  readonly key: string
  readonly value: V
}

interface ConversationNodeDefinitionLike<S> {
  readonly kind: string
  match(event: SessionEventLike): { id: string; role: 'start' | 'update' } | null
  start(context: NodeContextLike<S>, match: MatchLike): S
  update(context: NodeContextLike<S>, match: MatchLike): S
  buildLocationData(
    context: NodeContextLike<S>,
    scope: string,
    previous?: LocationDataLike<VirtuosoCheckMeta | null>,
  ): LocationDataLike<VirtuosoCheckMeta | null> | null
}

type Dispose = () => void

interface ClientContextLike {
  uiConversation: {
    events: {
      register(definition: ConversationNodeDefinitionLike<VirtuosoGuardTurnState>): Dispose | void
    }
  }
  slots: {
    inject(name: string, factory: () => Dispose): Dispose
    register(
      options: { name: string; id: string },
      render: (props: TurnTailPropsLike) => ReactNode,
    ): Dispose
  }
  effect(factory: () => Dispose | void): void
}

interface VirtuosoGuardTurnState {
  readonly turn: number
  readonly check: VirtuosoCheckMeta | null
}

const CARD_CSS = `
.nsvg-card {
  margin-top: 8px;
  border: 1px solid var(--border-subtle, rgba(217, 119, 6, 0.35));
  border-left: 3px solid #d97706;
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--surface-secondary, rgba(254, 243, 199, 0.35));
  color: var(--text-primary, #1f2937);
  font-size: 13px;
  line-height: 1.55;
}
.nsvg-card[data-status="ciw_busy"] {
  border-left-color: #2563eb;
}
.nsvg-card[data-status="auth_error"],
.nsvg-card[data-status="runtime_error"] {
  border-left-color: #dc2626;
}
.nsvg-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.nsvg-title {
  font-weight: 600;
  font-size: 13.5px;
  color: var(--text-primary, #111827);
}
.nsvg-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--surface-tertiary, rgba(0, 0, 0, 0.06));
  color: var(--text-secondary, #4b5563);
  white-space: nowrap;
}
.nsvg-desc {
  margin: 0 0 8px 0;
  color: var(--text-secondary, #374151);
}
.nsvg-steps {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 8px 0;
}
.nsvg-step-label {
  font-size: 12.5px;
  font-weight: 500;
  margin-bottom: 4px;
  color: var(--text-primary, #1f2937);
}
.nsvg-cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.1));
  background: var(--surface-primary, rgba(255, 255, 255, 0.85));
}
.nsvg-cmd {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-x: auto;
  white-space: pre;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--text-primary, #111827);
}
.nsvg-copy {
  flex-shrink: 0;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.14));
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  background: transparent;
  color: var(--text-secondary, #374151);
  cursor: pointer;
}
.nsvg-copy:hover {
  background: var(--surface-tertiary, rgba(0, 0, 0, 0.06));
  color: var(--text-primary, #111827);
}
.nsvg-detail {
  margin: 6px 0;
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--surface-primary, rgba(255, 255, 255, 0.7));
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  color: var(--text-secondary, #4b5563);
  word-break: break-all;
}
.nsvg-footer {
  margin: 8px 0 0 0;
  font-size: 12px;
  color: var(--text-secondary, #4b5563);
}
`

export function isVirtuosoCheckMeta(raw: unknown): raw is VirtuosoCheckMeta {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  return obj.kind === VIRTUOSO_CHECK_META_KIND
    && typeof obj.connected === 'boolean'
    && typeof obj.status === 'string'
    && typeof obj.host === 'string'
    && typeof obj.port === 'number'
    && typeof obj.setupPath === 'string'
    && typeof obj.setupExists === 'boolean'
}

export const virtuosoGuardTurnDefinition: ConversationNodeDefinitionLike<VirtuosoGuardTurnState> = {
  kind: VIRTUOSO_GUARD_TURN_KEY,
  match(event) {
    const turn = event.data?.turn
    if (typeof turn !== 'number') return null
    if (event.type === 'turn/start') return { id: String(turn), role: 'start' }
    if (event.type === 'tool/result' && event.surfaceOp !== 'replace' && isVirtuosoCheckMeta(event.data?.meta)) {
      return { id: String(turn), role: 'update' }
    }
    return null
  },
  start(_context, match) {
    return { turn: Number(match.event.data?.turn ?? 0), check: null }
  },
  update(context, match) {
    const current = context.state ?? { turn: Number(match.event.data?.turn ?? 0), check: null }
    if (match.event.type !== 'tool/result') return current
    const meta = match.event.data?.meta
    if (!isVirtuosoCheckMeta(meta)) return current
    return {
      turn: current.turn,
      check: meta.connected ? null : meta,
    }
  },
  buildLocationData(context, scope, previous) {
    if (scope !== 'turn' || context.state === undefined) return null
    if (
      previous?.kind === 'turn'
      && previous.turn === context.state.turn
      && previous.key === VIRTUOSO_GUARD_TURN_KEY
      && previous.value === context.state.check
    ) {
      return previous
    }
    return {
      kind: 'turn',
      turn: context.state.turn,
      key: VIRTUOSO_GUARD_TURN_KEY,
      value: context.state.check,
    }
  },
}

function copyText(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {})
    return
  }
  if (typeof document !== 'undefined') {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    try {
      document.execCommand('copy')
    } catch {
      // Ignore copy errors in restricted environments.
    }
    area.remove()
  }
}

export interface CommandStep {
  readonly label: string
  readonly command: string
}

export function buildCardModel(meta: VirtuosoCheckMeta): {
  readonly title: string
  readonly description: string
  readonly steps: readonly CommandStep[]
  readonly footer: string
} {
  const actionNote = meta.actionSummary.trim() ? `（计划执行：${meta.actionSummary.trim()}）` : ''
  const loadCmd = `load("${meta.setupPath}")`
  const startBridgeCmd = `VB_REMOTE_HOST=localhost VB_REMOTE_PORT=${meta.port} virtuoso-bridge start`
  const trimmedDir = typeof meta.launchDir === 'string' ? meta.launchDir.trim() : ''
  const quotedDir = trimmedDir
    ? (/^[A-Za-z0-9_./-]+$/.test(trimmedDir) ? trimmedDir : `'${trimmedDir.replace(/'/g, `'\\''`)}'`)
    : ''
  const launchVirtuosoCmd = quotedDir
    ? `cd ${quotedDir} && RB_PORT=${meta.port} virtuoso &`
    : `RB_PORT=${meta.port} virtuoso &`

  if (meta.status === 'not_running') {
    const steps: CommandStep[] = meta.setupExists
      ? [
        { label: '1. 进入 cds.lib 所在目录，用专属隔离端口启动 Virtuoso：', command: launchVirtuosoCmd },
        { label: '2. 若 ~/.cdsinit 未自动加载，请在 Virtuoso CIW 命令行执行：', command: loadCmd },
      ]
      : [
        { label: '1. 首次使用先在终端生成个人桥接脚本（含端口与认证令牌）：', command: startBridgeCmd },
        { label: '2. 进入 cds.lib 所在目录，用专属隔离端口启动 Virtuoso：', command: launchVirtuosoCmd },
        { label: '3. 在 Virtuoso CIW 命令行加载桥接脚本：', command: loadCmd },
      ]
    return {
      title: `Virtuoso Bridge 未连接（端口 ${meta.port}）`,
      description: `当前未检测到本机运行中的 Virtuoso Bridge${actionNote}，已安全结束本轮，不会私自启动无头 Virtuoso。`,
      steps,
      footer: '提示：把 load(...) 加入 ~/.cdsinit 后以后会自动挂载。启动并加载完成后，直接在本对话回复“好了”或“继续”。',
    }
  }

  if (meta.status === 'ciw_busy') {
    return {
      title: `Virtuoso CIW 阻塞或繁忙（端口 ${meta.port}）`,
      description: `Virtuoso Bridge 端口已连通，但 CIW 在限定时间内未响应${actionNote}，已暂停本轮避免盲目重试。请切回已打开的 Virtuoso 窗口（不要再新开一个 Virtuoso），检查是否有未关闭的弹窗（如 Next License 确认框、PDK 首次使用表单）或正在执行的任务。`,
      steps: [],
      footer: '处理完弹窗或待任务空闲后，直接在本对话回复“继续”。',
    }
  }

  if (meta.status === 'auth_error') {
    return {
      title: `Virtuoso 端口认证冲突（端口 ${meta.port}）`,
      description: `端口 ${meta.host}:${meta.port} 握手认证失败${actionNote}，可能是旧 Virtuoso 残留 daemon 或其他进程占用了该端口。`,
      steps: [
        { label: '若为旧 daemon 残留，请在 Virtuoso CIW 中重置并重新加载：', command: `RBStop()\n${loadCmd}` },
      ],
      footer: '处理完成后直接在本对话回复“继续”。',
    }
  }

  return {
    title: `Virtuoso 连接检查异常（端口 ${meta.port}）`,
    description: `探测本机 Virtuoso Bridge 时遇到异常${actionNote}，已安全停止本轮操作。`,
    steps: [],
    footer: '排查完成后直接在本对话回复“继续”。',
  }
}

function CommandBlock(props: { step: CommandStep }): ReactNode {
  const [copied, setCopied] = useState(false)
  return createElement(
    'div',
    null,
    createElement('div', { className: 'nsvg-step-label' }, props.step.label),
    createElement(
      'div',
      { className: 'nsvg-cmd-row' },
      createElement('pre', { className: 'nsvg-cmd' }, props.step.command),
      createElement(
        'button',
        {
          type: 'button',
          className: 'nsvg-copy',
          onClick: () => {
            copyText(props.step.command)
            setCopied(true)
            setTimeout(() => setCopied(false), 1600)
          },
        },
        copied ? '已复制 ✓' : '复制',
      ),
    ),
  )
}

export function VirtuosoStatusTail(props: TurnTailPropsLike): ReactNode {
  const raw = props.turn?.data?.get(VIRTUOSO_GUARD_TURN_KEY)
  if (!isVirtuosoCheckMeta(raw) || raw.connected) return null

  const model = buildCardModel(raw)
  const children: ReactNode[] = [
    createElement(
      'div',
      { className: 'nsvg-header' },
      createElement('div', { className: 'nsvg-title' }, model.title),
      createElement('span', { className: 'nsvg-badge' }, `${raw.host}:${raw.port}`),
    ),
    createElement('p', { className: 'nsvg-desc' }, model.description),
  ]

  if (model.steps.length > 0) {
    children.push(
      createElement(
        'div',
        { className: 'nsvg-steps' },
        ...model.steps.map((step, idx) => createElement(CommandBlock, { key: String(idx), step })),
      ),
    )
  }

  if (raw.status !== 'not_running' && raw.detail) {
    children.push(createElement('div', { className: 'nsvg-detail' }, raw.detail))
  }

  children.push(createElement('p', { className: 'nsvg-footer' }, model.footer))

  return createElement(
    'div',
    { className: 'nsvg-card', 'data-status': raw.status, 'data-novosense-virtuoso-guard': 'true' },
    ...children,
  )
}

function mountStyles(): Dispose {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = Array.from(document.head.querySelectorAll('style[data-plugin-css]'))
    .find(el => el.getAttribute('data-plugin-css') === STYLE_TAG_KEY)
  if (existing) return () => {}
  const style = document.createElement('style')
  style.setAttribute('data-plugin', 'novosense-sim')
  style.setAttribute('data-plugin-css', STYLE_TAG_KEY)
  style.textContent = CARD_CSS
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

export const inject = ['slots', 'uiConversation']

export function apply(ctx: ClientContextLike): void {
  ctx.effect(mountStyles)
  const offEvents = ctx.uiConversation.events.register(virtuosoGuardTurnDefinition)
  if (typeof offEvents === 'function') ctx.effect(() => offEvents)
  ctx.slots.inject(
    'conversation.chat.turnTail',
    () => ctx.slots.register(
      { name: 'conversation.chat.turnTail', id: 'novosense-sim:virtuoso-guard' },
      VirtuosoStatusTail,
    ),
  )
}
