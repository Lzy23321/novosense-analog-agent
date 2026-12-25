import { DIAGNOSE_SKILL_NAME } from '../shared/constants.ts'
import type { BugCategory } from '../shared/types.ts'
import {
  getService,
  type ClientContext,
  type ConversationService,
  type DraftSnapshot,
  type SessionsService,
  type UiWorkspaceService,
} from './client-context.ts'

function endOffset(snapshot: DraftSnapshot): number {
  const token = snapshot.phase === 'claimed' ? snapshot.claim?.token.trimEnd() : undefined
  const prefix = token && snapshot.draft.startsWith(token) ? token.length : 0
  let offset = snapshot.draft.length - (prefix ? prefix - 1 : 0)
  for (const chip of snapshot.occurrences ?? []) {
    if (chip.offset >= prefix) offset -= chip.length - 1
  }
  return offset
}

export function buildDiagnosePrompt(categoryLabel: string, description: string): string {
  const cleanDesc = description.trim()
  const base = `/${DIAGNOSE_SKILL_NAME} [${categoryLabel}]`
  return cleanDesc ? `${base} ${cleanDesc}` : `${base} 请排查当前会话中遇到的异常并按第一性原理定位根因。`
}

export function insertTextIntoSession(ctx: ClientContext, sessionId: string, text: string): boolean {
  try {
    const sessions = getService<SessionsService>(ctx, 'sessions')
    const conversation = getService<ConversationService>(ctx, 'conversation')
    const scoped = sessions?.scope(sessionId)
    const input = scoped ? conversation?.input.for(scoped) : undefined
    if (!scoped || !input) return false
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
  } catch (error) {
    console.warn('novosense-feedback: failed to insert diagnose prompt', error)
    return false
  }
}

export function startIsolatedDiagnosis(
  ctx: ClientContext,
  categoryLabel: string,
  description: string,
  _category: BugCategory,
): boolean {
  try {
    const workspace = getService<UiWorkspaceService>(ctx, 'uiWorkspace')
    if (!workspace?.startSession) return false
    const prompt = buildDiagnosePrompt(categoryLabel, description)
    workspace.startSession(undefined, { prompt, whenDraftExists: 'replace' })
    return true
  } catch (error) {
    console.warn('novosense-feedback: failed to open isolated diagnostic session', error)
    return false
  }
}
