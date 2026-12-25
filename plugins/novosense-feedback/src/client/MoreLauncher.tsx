import { useEffect, useRef, useState } from 'react'
import { IconEllipsis, IconFeedback, IconReports, IconSettings } from './icons.tsx'
import { useLocale } from './locales.ts'
import type { FeedbackStore } from './store.ts'

export interface MoreLauncherProps {
  wide?: boolean
  settingsShortcut?: { readonly keys?: readonly string[] }
  openSettings?: (sectionId?: string) => void
  store: FeedbackStore
}

export function MoreLauncher({ wide = true, settingsShortcut, openSettings, store }: MoreLauncherProps) {
  const { t } = useLocale()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const shortcutText = settingsShortcut?.keys?.length ? settingsShortcut.keys.join('+') : ''

  return (
    <div ref={rootRef} className="nfb-launcher">
      {open && (
        <div className="nfb-menu" role="menu" aria-label={t('more')}>
          <button
            type="button"
            className="nfb-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              triggerRef.current?.focus()
              openSettings?.()
            }}
          >
            <IconSettings size={14} />
            <span className="nfb-menu-label">{t('settings')}</span>
            {shortcutText && <span className="nfb-menu-meta">{shortcutText}</span>}
          </button>
          <button
            type="button"
            className="nfb-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              store.openGeneral()
            }}
          >
            <IconFeedback size={14} />
            <span className="nfb-menu-label">{t('generalFeedback')}</span>
          </button>
          <button
            type="button"
            className="nfb-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              store.openMyReports()
            }}
          >
            <IconReports size={14} />
            <span className="nfb-menu-label">{t('myReports')}</span>
          </button>
        </div>
      )}
      <button
        ref={triggerRef}
        type="button"
        className="nfb-launcher-trigger"
        data-collapsed={!wide}
        aria-label={t('more')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={wide ? undefined : t('more')}
        onClick={() => setOpen(v => !v)}
      >
        <IconEllipsis size={14} />
        {wide && <span className="nfb-launcher-label">{t('more')}</span>}
      </button>
    </div>
  )
}
