import React, { useState } from 'react'
import { Camera, Check, ImageDown, Loader2 } from 'lucide-react'
import { copyElementPng, saveElementPng } from '../utils/capturePng'

export function CaptureToolbar({
  targetRef,
  title,
  subtitle,
  fileBaseName,
  compact = false,
  notify,
}: {
  targetRef: React.RefObject<HTMLElement | null>
  title: string
  subtitle?: string
  fileBaseName?: string
  compact?: boolean
  notify?: (msg: string, isError?: boolean) => void
}) {
  const [busy, setBusy] = useState<'copy' | 'save' | null>(null)
  const [copiedTick, setCopiedTick] = useState(false)

  const handleCopy = async () => {
    const el = targetRef.current
    if (!el || busy) return
    setBusy('copy')
    try {
      const res = await copyElementPng(el, { title, subtitle, fileBaseName })
      if (res.ok) {
        setCopiedTick(true)
        setTimeout(() => setCopiedTick(false), 1800)
        notify?.(res.message, false)
      } else {
        notify?.(res.message, false)
      }
    } catch (err) {
      notify?.(`截图失败：${(err as Error)?.message || '未知错误'}`, true)
    } finally {
      setBusy(null)
    }
  }

  const handleSave = async () => {
    const el = targetRef.current
    if (!el || busy) return
    setBusy('save')
    try {
      const res = await saveElementPng(el, { title, subtitle, fileBaseName })
      if (res.cancelled) return
      notify?.(res.message, !res.ok)
    } catch (err) {
      notify?.(`保存 PNG 失败：${(err as Error)?.message || '未知错误'}`, true)
    } finally {
      setBusy(null)
    }
  }

  const btnCls = compact ? 'btn btn-xs' : 'btn btn-sm'

  return (
    <div className="row" style={{ gap: 4 }} data-capture-ignore="true">
      <button
        type="button"
        className={btnCls}
        disabled={busy !== null}
        onClick={handleCopy}
        title="生成高清长图并直接复制到系统剪贴板（可直接 Ctrl+V 粘贴）"
      >
        {busy === 'copy'
          ? <Loader2 size={compact ? 11 : 12} className="spin" />
          : copiedTick
            ? <Check size={compact ? 11 : 12} color="var(--pass-text)" />
            : <Camera size={compact ? 11 : 12} />}
        {compact ? (copiedTick ? '已复制' : '复制图') : (copiedTick ? '已复制长图' : '复制长图')}
      </button>
      <button
        type="button"
        className={btnCls}
        disabled={busy !== null}
        onClick={handleSave}
        title="保存高清 PNG 长图（Chrome/Edge 支持自选本地目录，Firefox 自动下载）"
      >
        {busy === 'save' ? <Loader2 size={compact ? 11 : 12} className="spin" /> : <ImageDown size={compact ? 11 : 12} />}
        {compact ? 'PNG' : '保存 PNG'}
      </button>
    </div>
  )
}
