import React, { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { parse, rasterize, sanitized, save, svgBlob, type Drawing } from './svg'
import { css } from './styles'

export const name = 'novosense-svg-preview'
export const inject = ['slots', 'locale']
const slot = 'conversation.chat.markdown.fence'
type Key = Exclude<keyof typeof en, 'meta'>
type Translate = (key: Key) => string
type Props = { code: string, streaming?: boolean, children?: ReactNode, t: Translate }
type Dispose = () => void
interface Client {
  effect: (factory: () => Dispose) => void
  slots: {
    inject: (owner: string, mount: () => Dispose) => Dispose
    register: (options: Record<string, string>, component: typeof Fence) => Dispose
  }
  locale: { register: (id: string, messages: Record<string, Record<Key, string>>) => Dispose }
}
export function apply(ctx: Client) {
  const { meta: _zh, ...cn } = zh
  const { meta: _en, ...us } = en
  ctx.effect(() => ctx.locale.register(name, { zh: cn, en: us }))
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.pluginCss = name
    style.textContent = css
    document.head.appendChild(style)
    return () => style.remove()
  })
  ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: name, key: 'svg', locale: name }, Fence)))
}

function Paper({ drawing, dark, t, fail }: {drawing: Drawing, dark: boolean, t: Translate, fail: () => void}) {
  const img = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const element = img.current!
    let url: string
    try { url = URL.createObjectURL(svgBlob(drawing.svg)) }
    catch { fail(); return }
    element.src = url
    return () => {
      element.removeAttribute('src')
      URL.revokeObjectURL(url)
    }
  }, [drawing, fail])
  return <div className="nsvp-paper" data-dark={dark}><img ref={img} alt={t('alt')} onError={fail}/></div>
}

function Preview({ drawing, children, t, code }: Props & {drawing: Drawing}) {
  const [dark, setDark] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [source, setSource] = useState(false)
  const [error, setError] = useState(false)
  const [message, setMessage] = useState<Key>()
  const dialog = useRef<HTMLDialogElement>(null)
  const fail = React.useCallback(() => setError(true), [])
  useEffect(() => {
    if (!zoom || !dialog.current) return
    const modal = dialog.current
    modal.showModal()
    return () => modal.close()
  }, [zoom])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(undefined), 3000)
    return () => clearTimeout(timer)
  }, [message])
  async function action(kind: 'copy' | 'svg' | 'png') {
    try {
      if (kind === 'copy') {
        await navigator.clipboard.writeText(code)
        setMessage('copied')
      } else if (kind === 'svg') save(svgBlob(sanitized(drawing)), 'drawing.svg')
      else save(await rasterize(drawing, dark), 'drawing.png')
    } catch { setMessage('failed') }
  }
  if (error) return <>{children}<div className="nsvp-message" role="status">{t('invalid')}</div></>
  const toggle = <button type="button" onClick={() => setDark(!dark)}>{t(dark ? 'light' : 'dark')}</button>
  const paper = <Paper drawing={drawing} dark={dark} t={t} fail={fail}/>
  return <div className="nsvp-frame">
    <div className="nsvp-tools">
      <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{t('preview')}</button>
      <button type="button" aria-pressed={source} onClick={() => setSource(true)}>{t('source')}</button>
      {toggle}
      <button type="button" onClick={() => setZoom(true)}>{t('zoom')}</button>
      {(['copy','png','svg'] as const).map(key => <button type="button" key={key} onClick={() => void action(key)}>{t(key)}</button>)}
    </div>
    {message && <div className="nsvp-message" role="status">{t(message)}</div>}
    {source ? children : paper}
    {zoom && <dialog ref={dialog} aria-label={t('zoom')} className="nsvp-modal"
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}
      onClose={() => setZoom(false)}>
      <div className="nsvp-tools">{toggle}<button type="button" onClick={() => dialog.current?.close()}>{t('close')}</button></div>
      {paper}
    </dialog>}
  </div>
}

export function Fence(props: Props) {
  const { code, streaming, children, t } = props
  const drawing = useMemo(() => streaming ? null : parse(code), [streaming, code])
  if (!drawing) return children
  if (typeof drawing === 'string') return <>{children}<div className="nsvp-message" role="status">{t(drawing)}</div></>
  return <Preview key={code} {...props} drawing={drawing}/>
}
