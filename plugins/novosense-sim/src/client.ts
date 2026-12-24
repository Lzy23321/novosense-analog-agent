import { createElement, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'

import en from 'novosense-sim/locale/en.json'
import zh from 'novosense-sim/locale/zh.json'

const namespace = 'novosense-sim'
type MessageKey = keyof typeof en.card
type Translate = (key: MessageKey, params?: Record<string, string | number>) => string

function fallbackTranslate(key: MessageKey, params: Record<string, string | number> = {}): string {
  const messages = globalThis.navigator?.language?.toLowerCase().startsWith('zh') ? zh.card : en.card
  return messages[key].replace(/\{(\w+)\}/g, (template, name: string) => String(params[name] ?? template))
}

export const VIRTUOSO_GUARD_TURN_KEY = 'novosense-virtuoso-guard'
export const VIRTUOSO_CHECK_META_KIND = 'novosense-virtuoso-check'

const STYLE_TAG_KEY = 'novosense-sim/virtuoso-guard'

export type VirtuosoCheckStatus =
  | 'connected'
  | 'ambiguous'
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
  readonly hookInstalled?: boolean
  readonly autoloadPath?: string
  readonly hookCommand?: string
  readonly instances?: readonly {
    instance_id: string
    kind: string
    port: number
    cds_lib_path: string
    cwd?: string
  }[]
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
  locale: {
    register(namespace: string, language: string, messages: Record<string, string>): Dispose
    bind(namespace: string): Translate
    subscribe(listener: () => void): Dispose
    getSnapshot(): { active: string }
  }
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
  --nsvg-accent: var(--dsw-alias-state-warn-primary);
  margin-top: 8px;
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-left: 3px solid var(--nsvg-accent);
  border-radius: 10px;
  padding: 12px 14px;
  background: light-dark(color-mix(in srgb, var(--nsvg-accent) 6%, var(--dsw-alias-bg-layer-1)), color-mix(in srgb, var(--nsvg-accent) 10%, var(--dsw-alias-bg-layer-1)));
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.55;
}
.nsvg-card[data-status="ciw_busy"] {
  --nsvg-accent: var(--dsw-alias-brand-primary);
}
.nsvg-card[data-status="auth_error"],
.nsvg-card[data-status="runtime_error"] {
  --nsvg-accent: var(--dsw-alias-state-error-primary);
}
.nsvg-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.nsvg-title {
  font-weight: 600;
  font-size: 13.5px;
  color: var(--dsw-alias-label-primary);
}
.nsvg-badge {
  font-family: var(--dsw-font-mono, monospace);
  font-size: 11.5px;
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  max-width: 100%;
  overflow-wrap: anywhere;
}
.nsvg-desc {
  margin: 0 0 8px 0;
  color: var(--dsw-alias-label-secondary);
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
  color: var(--dsw-alias-label-primary);
}
.nsvg-cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.nsvg-cmd {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-x: auto;
  white-space: pre;
  font-family: var(--dsw-font-mono, monospace);
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.nsvg-copy {
  flex-shrink: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
@media (hover: hover) {
  .nsvg-copy:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.nsvg-copy:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.nsvg-detail {
  margin: 6px 0;
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  font-family: var(--dsw-font-mono, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.nsvg-footer {
  margin: 8px 0 0 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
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
    && (obj.hookInstalled === undefined || typeof obj.hookInstalled === 'boolean')
    && (obj.autoloadPath === undefined || typeof obj.autoloadPath === 'string')
    && (obj.hookCommand === undefined || typeof obj.hookCommand === 'string')
    && (obj.instances === undefined || (Array.isArray(obj.instances) && obj.instances.every(item =>
      item && typeof item.instance_id === 'string' && typeof item.kind === 'string'
      && typeof item.port === 'number' && typeof item.cds_lib_path === 'string'
      && (item.cwd === undefined || typeof item.cwd === 'string'))))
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

export async function copyText(text: string, promptLabel: string): Promise<boolean> {
  try {
    if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // allow-silent-catch: If clipboard permission is denied, try copying a textarea selection below.
  }
  if (typeof document !== 'undefined' && document.body) {
    const area = document.createElement('textarea')
    const previousFocus = document.activeElement
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    try {
      document.body.appendChild(area)
      area.select()
      if (document.execCommand('copy')) return true
    } catch {
      // allow-silent-catch: A blocked selection copy leaves the command available through the manual-copy prompt.
    } finally {
      area.remove()
      if (typeof HTMLElement !== 'undefined' && previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true })
    }
  }
  try {
    if (typeof window !== 'undefined') window.prompt(promptLabel, text)
  } catch {
    // allow-silent-catch: A sandboxed frame can disable prompts. Return false so the UI reports that copying failed.
  }
  return false
}

export interface CommandStep {
  readonly label: string
  readonly command: string
}

export function buildCardModel(meta: VirtuosoCheckMeta, t: Translate = fallbackTranslate): {
  readonly title: string
  readonly description: string
  readonly steps: readonly CommandStep[]
  readonly footer: string
} {
  const actionNote = meta.actionSummary.trim() ? t('plannedAction', { action: meta.actionSummary.trim() }) : ''
  if (meta.status === 'ambiguous') {
    return {
      title: t('ambiguousTitle'),
      description: t('ambiguousDescription', { actionNote }),
      steps: (meta.instances ?? []).map(item => ({
        label: t('instanceLabel', { kind: item.kind, port: item.port, path: item.cds_lib_path || item.cwd || '—' }),
        command: item.instance_id,
      })),
      footer: t('ambiguousFooter'),
    }
  }
  const loadCmd = `load(${JSON.stringify(meta.setupPath)})`
  const startBridgeCmd = `VB_REMOTE_HOST=localhost VB_REMOTE_PORT=${meta.port} virtuoso-bridge start`
  const rawDir = typeof meta.launchDir === 'string' && meta.launchDir.trim() ? meta.launchDir : ''
  const quotedDir = rawDir
    ? (/^[A-Za-z0-9_./-]+$/.test(rawDir) ? rawDir : `'${rawDir.replace(/'/g, `'\\''`)}'`)
    : ''
  const launchVirtuosoCmd = quotedDir
    ? `cd ${quotedDir} && RB_PORT=${meta.port} virtuoso &`
    : `RB_PORT=${meta.port} virtuoso &`

  if (meta.status === 'not_running') {
    if (meta.hookInstalled === true && meta.autoloadPath) {
      const plainLaunchCmd = quotedDir ? `cd ${quotedDir} && virtuoso &` : 'virtuoso &'
      const autoloadCmd = `load(${JSON.stringify(meta.autoloadPath)})`
      return {
        title: t('offlineTitle', { port: meta.port }),
        description: t('offlineAutoHookDescription', { actionNote }),
        steps: [
          { label: t('launchAutoHook'), command: plainLaunchCmd },
          { label: t('loadAutoloadInCiw'), command: autoloadCmd },
        ],
        footer: t('setupFooter'),
      }
    }
    const steps: CommandStep[] = meta.setupExists
      ? [
        { label: t('launchFirst'), command: launchVirtuosoCmd },
        { label: t('loadIfNeeded'), command: loadCmd },
      ]
      : [
        { label: t('createBridge'), command: startBridgeCmd },
        { label: t('launchSecond'), command: launchVirtuosoCmd },
        { label: t('loadBridge'), command: loadCmd },
      ]
    if (meta.hookCommand) steps.unshift({ label: t('installHook'), command: meta.hookCommand })
    return {
      title: t('offlineTitle', { port: meta.port }),
      description: t('offlineDescription', { actionNote }),
      steps,
      footer: t('setupFooter'),
    }
  }

  if (meta.status === 'ciw_busy') {
    return {
      title: t('busyTitle', { port: meta.port }),
      description: t('busyDescription', { actionNote }),
      steps: [],
      footer: t('busyFooter'),
    }
  }

  if (meta.status === 'auth_error') {
    return {
      title: t('authTitle', { port: meta.port }),
      description: t('authDescription', { port: meta.port, host: meta.host, actionNote }),
      steps: [
        { label: t('resetBridge'), command: `RBStop()\n${loadCmd}` },
      ],
      footer: t('resumeFooter'),
    }
  }

  return {
    title: t('errorTitle', { port: meta.port }),
    description: t('errorDescription', { actionNote }),
    steps: [],
    footer: t('errorFooter'),
  }
}

function CommandBlock(props: { step: CommandStep; t: Translate }): ReactNode {
  const [label, setLabel] = useState<MessageKey>('copy')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const attempt = useRef(0)
  useEffect(() => () => {
    ++attempt.current
    clearTimeout(timer.current)
  }, [])
  const onCopy = async () => {
    const current = ++attempt.current
    clearTimeout(timer.current)
    setLabel('copy')
    const copied = await copyText(props.step.command, props.t('manualCopy'))
    if (current !== attempt.current) return
    setLabel(copied ? 'copied' : 'copyFailed')
    timer.current = setTimeout(() => setLabel('copy'), 2000)
  }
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
          onClick: onCopy,
          'aria-live': 'polite',
        },
        props.t(label),
      ),
    ),
  )
}

export function VirtuosoStatusTail(props: TurnTailPropsLike & { t?: Translate }): ReactNode {
  const raw = props.turn?.data?.get(VIRTUOSO_GUARD_TURN_KEY)
  if (!isVirtuosoCheckMeta(raw) || raw.connected) return null

  const t = props.t ?? fallbackTranslate
  const model = buildCardModel(raw, t)
  const children: ReactNode[] = [
    createElement(
      'div',
      { className: 'nsvg-header' },
      createElement('div', { className: 'nsvg-title' }, model.title),
      raw.status !== 'ambiguous' ? createElement('span', { className: 'nsvg-badge' }, `${raw.host}:${raw.port}`) : null,
    ),
    createElement('p', { className: 'nsvg-desc' }, model.description),
  ]

  if (model.steps.length > 0) {
    children.push(
      createElement(
        'div',
        { className: 'nsvg-steps' },
        ...model.steps.map(step => createElement(CommandBlock, { key: step.command, step, t })),
      ),
    )
  }

  if (raw.status !== 'not_running' && raw.status !== 'ambiguous' && raw.detail) {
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

export const inject = ['slots', 'uiConversation', 'locale']

export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => ctx.locale.register(namespace, 'zh', zh.card))
  ctx.effect(() => ctx.locale.register(namespace, 'en', en.card))
  const t = ctx.locale.bind(namespace)
  const subscribe = (listener: () => void) => ctx.locale.subscribe(listener)
  const language = () => ctx.locale.getSnapshot().active
  ctx.effect(mountStyles)
  const offEvents = ctx.uiConversation.events.register(virtuosoGuardTurnDefinition)
  if (typeof offEvents === 'function') ctx.effect(() => offEvents)
  ctx.slots.inject(
    'conversation.chat.turnTail',
    () => ctx.slots.register(
      { name: 'conversation.chat.turnTail', id: 'novosense-sim:virtuoso-guard' },
      props => {
        useSyncExternalStore(subscribe, language, language)
        return createElement(VirtuosoStatusTail, { ...props, t })
      },
    ),
  )
}
