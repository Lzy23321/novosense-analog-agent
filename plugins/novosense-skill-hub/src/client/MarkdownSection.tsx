import { useCallback, useId, useRef, useState, type ReactNode } from 'react'
import type { SkillFileEntry } from '../shared/types'
import { useResource } from './hooks'
import { useLocale } from './locales'
import { MarkdownView } from './markdown'
import type { Toast } from './toast'
import { Code, IconButton, Notice, Skeleton } from './ui'

async function copyText(text: string, container: HTMLElement) {
  try {
    if (navigator.clipboard) { await navigator.clipboard.writeText(text); return true }
  } catch {
    // allow-silent-catch: Browser permissions can deny clipboard access while allowing a local selection copy.
  }
  const active = document.activeElement
  const field = document.createElement('textarea')
  field.className = 'nsh-copy-field'
  field.readOnly = true
  field.value = text
  container.append(field)
  try { field.select(); return document.execCommand('copy') }
  finally { field.remove(); if (active instanceof HTMLElement) active.focus({ preventScroll: true }) }
}

export function MarkdownSection({ heading, body, source = body, toast, id, open = true, children }: {
  heading: ReactNode; body?: string; source?: string; toast: Toast; id?: string; open?: boolean; children?: ReactNode
}) {
  const { t } = useLocale()
  const [raw, setRaw] = useState(false)
  const section = useRef<HTMLElement>(null)
  async function copy() {
    if (source === undefined || !section.current) return
    let copied = false
    try {
      copied = await copyText(source, section.current)
    } catch {
      // allow-silent-catch: If selection copying also fails, the toast below tells the user to copy manually.
    }
    toast(copied ? 'copied' : 'copyError', !copied)
  }
  return <section ref={section} className="nsh-reader">
    <div className="nsh-section-head">{heading}
      {open && body !== undefined && <div className="nsh-reader-tools">
        <div className="nsh-mode"><button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>{t('rendered')}</button>
          <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>{t('source')}</button></div>
        <IconButton icon="copy" label={t('copy')} onClick={copy}/>
      </div>}
    </div>
    <div id={id} hidden={!open}>{open && <>
      {body !== undefined && (raw ? <Code>{source ?? body}</Code> : <MarkdownView text={body}/>)}
      {children}
    </>}</div>
  </section>
}

type ReferenceText = { content: string; truncated?: boolean }
export function ReferenceFile({ entry, read, revision, toast }: {
  entry: SkillFileEntry; read?(path: string, signal: AbortSignal): Promise<ReferenceText>; revision: number; toast: Toast
}) {
  const { t } = useLocale()
  const id = useId()
  const [open, setOpen] = useState(false)
  const load = useCallback(async (signal: AbortSignal) => {
    if (open && entry.content === undefined && read) return read(entry.relPath, signal)
  }, [open, entry.content, entry.relPath, read])
  const file = useResource(load, revision)
  const body = entry.content ?? file.data?.content
  const heading = <button type="button" className="nsh-file-toggle" aria-expanded={open} aria-controls={id}
    onClick={() => setOpen(!open)}><code>{entry.relPath}</code></button>
  return <MarkdownSection {...{ heading, id, open, body, toast }}>
    {file.loading && body === undefined && <Skeleton/>}
    {file.error && <Notice error={file.error} retry={file.retry}/>}
    {file.data?.truncated && <p className="nsh-muted">{t('truncated')}</p>}
  </MarkdownSection>
}
