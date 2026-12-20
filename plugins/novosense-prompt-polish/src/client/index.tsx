import { useLayoutEffect, useMemo, useReducer, useState, type ComponentType } from 'react'
import zh from '../../locale/zh.json'
import en from '../../locale/en.json'
import { intact, pluginId, protect, restore } from '../shared'
import { available, canApply, hint, type Actions, type Input } from './composer'
import { Preview } from './preview'
import { registerKeys, type Shortcuts } from './shortcuts'
import css from './styles.css'

type Key = Exclude<keyof typeof zh, 'meta'>
type Translate = (key: Key) => string
interface Props {
  t: Translate
  sessionId: string
  inputActions: Actions
  input: Input
  useInput<T>(select: (input: Input) => T): T
}
interface Client {
  effect(start: () => () => void): void
  locale: {
    register(id: string, dicts: Record<string, Record<Key, string>>): () => void
    bind(id: string): Translate
  }
  shortcuts: Shortcuts
  slots: {
    inject(key: string, factory: () => () => void): () => void
    register(config: { name: string; id: string; order: number; locale: string }, component: ComponentType<Props>): () => void
  }
}

function Card({ preview: p, t }: { preview: Preview; t: Translate }) {
  const [notice, setNotice] = useState<Key>()
  const { state, input } = p
  const result = state.kind === 'result' ? state.result : undefined
  const refs = protect(input.draft).refs
  const text = result && restore(result.enhanced_prompt, refs)
  const protectedDraft = result && !canApply(input, result)
  const dismiss = <button type="button" onClick={() => p.close()}>{t('dismiss')}</button>
  const toggle = <label title={t('billing')} className="npp-switch">
    <input type="checkbox" role="switch" checked={p.auto} onChange={e => p.setAuto(e.target.checked)} />
    {t('auto')}
    {p.storageFailed && <span role="alert">{t('storage')}</span>}
  </label>
  const message = notice && <span role="status">{t(notice)}</span>
  if (state.kind === 'idle') return null
  if (state.kind === 'undo') return <div className="npp-card npp-row">
    <span role="status">{t('applied')}</span>
    <button type="button" disabled={p.composing} onClick={() => { if (!p.undo()) setNotice('stale') }}>{t('undo')}</button>
    {message}{dismiss}
  </div>
  if (state.kind === 'paused') return <div className="npp-card npp-row">{toggle}<span>{t('paused')}</span>{dismiss}</div>

  const copy = async () => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setNotice('copied')
    } catch {
      setNotice('copyFailed')
    }
  }
  const warnings = result ? [...result.validation.warnings] : []
  if (result && !intact(result.enhanced_prompt, refs) && !warnings.includes('references')) warnings.push('references')
  return <section className="npp-card" aria-label={t('title')}>
    <header className="npp-row">
      <strong>{t('title')}</strong>
      <div className="npp-segment">
        {(['concise', 'engineering'] as const).map(style =>
          <button type="button" key={style} aria-pressed={p.style === style} disabled={p.composing}
            onClick={() => void p.start(style)}>{t(style)}</button>)}
      </div>
      {toggle}
      {result && <span className="npp-meta">{result.model} · {(result.elapsedMs / 1000).toFixed(1)} s</span>}
    </header>
    {state.kind === 'loading' && <div className="npp-row" role="status">{t('loading')}<progress /></div>}
    {state.kind !== 'loading' && state.kind !== 'result' && <div role="alert">{t(state.kind)}</div>}
    {result && <>
      {!result.changed && result.validation.ok && <div role="status">{t('same')}</div>}
      <div className="npp-text" dir="auto">{text}</div>
      <details><summary>{t('original')}</summary><div className="npp-text" dir="auto">{input.draft}</div></details>
      {!result.validation.ok || warnings.length ? <div role="alert">
        <strong>{t('risk')}</strong>{warnings.map(key => <div key={key}>{t(key)}</div>)}
      </div> : protectedDraft && result.changed && <div>{t('protected')}</div>}
      {result.missing_specs.length > 0 && <div className="npp-specs">
        <strong>{t('missingTitle')}</strong>
        {result.missing_specs.slice(0, 3).map(({ field, question }, i) =>
          <div key={i}>{field} · {question}</div>)}
      </div>}
    </>}
    <footer className="npp-row">
      {result && <>
        <button className="npp-apply" type="button" disabled={protectedDraft || p.composing}
          onClick={() => { if (!p.apply()) setNotice('stale') }}>{t('apply')}</button>
        <button type="button" onClick={() => void copy()}>{t('copy')}</button>
      </>}
      {state.kind !== 'loading' && <button type="button" disabled={p.composing} onClick={() => void p.start(p.style, true)}>{t('retry')}</button>}
      {dismiss}{message}
    </footer>
  </section>
}

export const name = pluginId + '-client'
export const inject = ['slots', 'locale', 'shortcuts']
export function apply(ctx: Client) {
  const previews = new Set<Preview>()
  const { meta: zhMeta, ...chinese } = zh
  const { meta: enMeta, ...english } = en
  ctx.effect(() => ctx.locale.register(pluginId, { zh: chinese, en: english }))
  const t = ctx.locale.bind(pluginId)
  ctx.effect(() => registerKeys(ctx.shortcuts, () => t('polish'), previews))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = pluginId
    style.textContent = css
    document.head.append(style)
    const composition = (event: Event) => {
      for (const p of previews) p.composition(event.type === 'compositionstart')
    }
    document.addEventListener('compositionstart', composition, true)
    document.addEventListener('compositionend', composition, true)
    return () => {
      document.removeEventListener('compositionstart', composition, true)
      document.removeEventListener('compositionend', composition, true)
      style.remove()
      for (const p of previews) p.cancel()
      previews.clear()
    }
  })
  function Button({ t, useInput, inputActions }: Props) {
    const input = useInput(s => s)
    const lit = hint(input.draft) && available(input, false)
    return <button type="button" className="npp-trigger" data-lit={lit} aria-label={t('polish')}
      title={t(lit ? 'hint' : 'shortcut')} aria-keyshortcuts="Alt+P" disabled={!available(input, false)}
      onMouseDown={e => e.preventDefault()}
      onClick={() => void [...previews].find(p => p.actions === inputActions)?.start()}>
      <svg aria-hidden="true" width="16" height="16" fill="currentColor" viewBox="0 0 20 20">
        <path d="M8 3Q9 10 15 11Q9 12 8 19Q7 12 1 11Q7 10 8 3M15 0Q15.5 4 19 5Q15.5 6 15 10Q14.5 6 11 5Q14.5 4 15 0"/>
      </svg><span>{t('polish')}</span>
    </button>
  }
  function Dock({ t, sessionId, inputActions, input }: Props) {
    const [, notify] = useReducer(n => n + 1, 0)
    const p = useMemo(() => new Preview(sessionId, inputActions, input, notify), [sessionId, inputActions])
    useLayoutEffect(() => {
      previews.add(p)
      return () => { previews.delete(p); p.cancel() }
    }, [p])
    useLayoutEffect(() => p.update(input), [p, input])
    return <Card key={p.state.kind + p.style} preview={p} t={t} />
  }
  for (const [slot, component] of [['conversation.input.right', Button], ['conversation.input.dock', Dock]] as const) {
    ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({
      name: slot, id: pluginId, order: 90, locale: pluginId,
    }, component)))
  }
}
