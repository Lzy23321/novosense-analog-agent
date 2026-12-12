import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { Status } from '../types'
import { call, errorKey, type Key, type Translate } from './api'

function BindingDialog({ status, t, close, success }: { status: Status; t: Translate; close(): void; success(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [key, setKey] = useState('')
  const [shown, setShown] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Key>()
  const pending = useRef(false)
  useEffect(() => { const node = dialog.current!; node.showModal(); return () => node.close() }, [])
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (pending.current || !key.trim()) return
    pending.current = true
    setBusy(true); setError(undefined)
    try {
      await call('verifyAndBind', { apiKey: key })
      setKey('')
      success()
    } catch (e) { setError(errorKey(e)) }
    finally { pending.current = false; setBusy(false) }
  }
  return <dialog className="naa-dialog" ref={dialog} aria-labelledby="naa-bind-title"
    onCancel={e => { e.preventDefault(); if (!busy) close() }}
    onClick={e => { if (!busy && e.target === dialog.current) {
      const box = dialog.current.getBoundingClientRect()
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) close()
    } }}>
    <form onSubmit={submit} className="naa-form">
      <div className="naa-brand">{t('brand')}</div>
      <h2 id="naa-bind-title">{t(status.bound ? 'rebind' : 'title')}</h2>
      <p className="naa-account">{t('account')} <strong>{status.userId}</strong></p>
      <label htmlFor="naa-key">{t('key')}</label>
      <div className="naa-keyrow"><input id="naa-key" type={shown ? 'text' : 'password'} value={key}
        onChange={e => setKey(e.target.value)} autoFocus autoComplete="off" spellCheck={false} maxLength={4096} disabled={busy}/>
        <button type="button" className="naa-button" aria-pressed={shown} onClick={() => setShown(!shown)}>{t(shown ? 'hide' : 'show')}</button></div>
      {busy && <div role="status">{t('verifying')}<progress className="naa-progress" /></div>}
      {error && <p className="naa-error" role="alert">{t(error)}</p>}
      <div className="naa-actions"><button className="naa-button" type="button" onClick={close} disabled={busy}>{t('later')}</button>
        <button className="naa-button naa-primary" type="submit" disabled={busy || !key.trim()}>{t('submit')}</button></div>
    </form>
  </dialog>
}
type BindingProps = { status?: Status; error?: Key; refresh(): void; t: Translate }

export function Onboarding({ status, error, refresh, t, complete }: BindingProps & { complete(): void }) {
  const storageKey = 'novosense-account-admin:later:' + (status?.uid ?? '')
  let deferred = false
  try {
    deferred = sessionStorage.getItem(storageKey) === '1'
  } catch {
    // allow-silent-catch: If the tab cannot read storage, show onboarding using its default preference.
  }
  const skip = !!error || (status && (status.bound || !status.onboardingEnabled || deferred))
  useEffect(() => { if (skip) complete() }, [skip, complete])
  if (!status || skip) return null
  return <BindingDialog status={status} t={t} close={() => {
    try {
      sessionStorage.setItem(storageKey, '1')
    } catch {
      // allow-silent-catch: If the tab cannot save the preference, dismissal still completes for this visit.
    }
    complete()
  }} success={() => {
    refresh()
    window.dispatchEvent(new Event('novosense:key-updated'))
    complete()
  }}/>
}

export function Binding({ status, error, refresh, t }: BindingProps) {
  const [manual, setManual] = useState(false)
  const [notice, setNotice] = useState(false)
  useEffect(() => {
    const open = () => { setManual(true); refresh() }
    const updated = () => setNotice(true)
    window.addEventListener('novosense:open-rebind', open)
    window.addEventListener('novosense:key-updated', updated)
    return () => {
      window.removeEventListener('novosense:open-rebind', open)
      window.removeEventListener('novosense:key-updated', updated)
    }
  }, [refresh])
  useEffect(() => { if (notice) { const timer = setTimeout(() => setNotice(false), 2500); return () => clearTimeout(timer) } }, [notice])
  if (status && manual) {
    return <BindingDialog status={status} t={t} close={() => setManual(false)} success={() => {
      setManual(false); refresh()
      window.dispatchEvent(new Event('novosense:key-updated'))
    }}/>
  }
  if (error) return <div className="naa-toast" role="alert">{t(error)} <button className="naa-button" onClick={refresh}>{t('retry')}</button></div>
  return notice ? <div className="naa-toast" role="status">{t('success')}</div> : null
}
