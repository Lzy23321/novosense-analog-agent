import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export interface Action { label: string; disabled?: boolean; run(): void }

export function OverflowMenu({ label, actions }: { label: string; actions: Action[] }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const [open, setOpen] = useState(false)

  function dismiss() {
    setOpen(false)
    trigger.current?.focus()
  }

  useLayoutEffect(() => {
    const anchor = trigger.current
    const popup = menu.current
    if (!open || !anchor || !popup) return
    const bounds = anchor.getBoundingClientRect()
    const space = 8
    const left = Math.min(bounds.right, window.innerWidth - space) - popup.offsetWidth
    const top = bounds.bottom + popup.offsetHeight + space > window.innerHeight
      ? bounds.top - popup.offsetHeight - space : bounds.bottom + space
    popup.style.left = `${Math.max(space, left)}px`
    popup.style.top = `max(${Math.max(space, top)}px, var(--dsh-frame-top-clearance, 0px))`
    popup.querySelector('button:enabled')?.scrollIntoView({ block: 'nearest' })
    popup.querySelector<HTMLButtonElement>('button:enabled')?.focus()
    const controller = new AbortController()
    const { signal } = controller
    const close = () => setOpen(false)
    const outside = (event: Event) => {
      if (!event.composedPath().includes(popup) && !event.composedPath().includes(anchor)) close()
    }
    window.addEventListener('pointerdown', outside, { capture: true, signal })
    window.addEventListener('focusin', outside, { signal })
    window.addEventListener('resize', close, { signal })
    window.addEventListener('blur', close, { signal })
    const observer = new ResizeObserver(() => { if (!anchor.offsetWidth) close() })
    observer.observe(anchor)
    return () => { observer.disconnect(); controller.abort() }
  }, [open])

  return <>
    <button className="ns-canvas-button ns-canvas-more" ref={trigger} title={label} aria-label={label}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(!open)} onKeyDown={event => {
        if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) }
      }}>⋯</button>
    {open && createPortal(<div className="ns-canvas-base ns-canvas-menu" ref={menu} role="menu" id={id} aria-label={label}
      onKeyDown={event => {
        if (!['Escape', 'Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.stopPropagation()
        if (event.key === 'Tab') { dismiss(); return }
        event.preventDefault()
        if (event.key === 'Escape') { dismiss(); return }
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const index = items.findIndex(item => item === document.activeElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
        items[(next + items.length) % items.length]?.focus()
      }}>
      {actions.map(action => <button key={action.label} className="ns-canvas-button" role="menuitem" tabIndex={-1}
        disabled={action.disabled} onClick={() => { dismiss(); action.run() }}>{action.label}</button>)}
    </div>, document.body)}
  </>
}
