import { service, type ClientContext, type Draft } from './client-context'
import { AUTHOR_SKILL_NAME } from '../shared/constants'
import type { Translate } from './locales'

// Host editor offsets count each reference and an active command claim as one character.
function endOffset(snapshot: Draft) {
  const token = snapshot.phase === 'claimed' ? snapshot.claim?.token.trimEnd() : undefined
  const prefix = token && snapshot.draft.startsWith(token) ? token.length : 0
  let offset = snapshot.draft.length - (prefix ? prefix - 1 : 0)
  for (const chip of snapshot.occurrences ?? []) {
    if (chip.offset >= prefix) offset -= chip.length - 1
  }
  return offset
}

export function insertText(ctx: ClientContext, sessionId: string, text: string): boolean {
  try {
    const scoped = service(ctx, 'sessions')?.scope(sessionId)
    if (!scoped) return false
    const input = service(ctx, 'conversation')?.input.for(scoped)
    if (!input) return false
    const snap = input.state.getSnapshot()
    if (snap.phase === 'submitting' || snap.phase === 'adjudicating') return false
    const suffix = (snap.draft && !/\s$/.test(snap.draft) ? ' ' : '') + text
    if (snap.occurrences?.length || snap.phase === 'claimed') {
      const revision = snap.draftRev
      if (revision === undefined) return false
      const end = endOffset(snap)
      const request = { text: suffix, span: { draftRev: revision, start: end, end } }
      if (scoped.bail) {
        if (scoped.bail(scoped, 'slash/input-insert-text', request) !== true) return false
      } else {
        scoped.emit?.('slash/input-insert-text', request)
        if (input.state.getSnapshot().draftRev === revision) return false
      }
    } else {
      if (!input.setDraft) return false
      input.setDraft(snap.draft + suffix)
    }
    input.focus?.()
    return true
  } catch { return false }
}

export function citeSkill(ctx: ClientContext, sessionId: string, name: string) {
  return insertText(ctx, sessionId, '/' + name + ' ')
}
export function createSkill(ctx: ClientContext, sessionId: string, t: Translate) {
  return insertText(ctx, sessionId, '/' + AUTHOR_SKILL_NAME + ' ' + t('authorPrompt'))
}
