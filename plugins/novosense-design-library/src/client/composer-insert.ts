/**
 * Programmatic composer draft insertion for `@clv[lib/cell/view]` native inline
 * reference chips, modeled on `DSH-better-sidebar/src/client/conversation-draft.ts`.
 *
 * Uses `conversation.input.for(actx).insertReference(...)` with folded detect-projection
 * coordinates so multiple chips and active `/command` claims stay intact. Falls back
 * gracefully to span/plain text insertion when the host omits `insertReference`.
 */
import { formatClvLabel, formatClvMention } from '../shared/clv-mention.ts'
import type { ClvRef } from '../shared/types.ts'
import {
  getService,
  type ClientContextLike,
  type ClientConversationServiceLike,
  type ClientSessionsServiceLike,
  type DraftOccurrenceLike,
  type InputSnapshotLike,
  type ReferenceInsertLike,
} from './client-context.ts'

/** Input-trigger source name shared by `@` picker chips and programmatic CLV chips. */
export const CLV_TRIGGER_SOURCE = 'clv'

/** One separating space before an append unless the draft is empty or ends with whitespace. */
export function leadFor(draft: string): string {
  if (draft.trim() === '') return ''
  return /\s$/.test(draft) ? '' : ' '
}

/** Append `text` onto `draft` with a single separating space when needed. */
export function appendText(draft: string, text: string): string {
  return `${draft}${leadFor(draft)}${text}`
}

/**
 * Fold a clipboard-projection offset (`InputState.draft`) into the host's
 * detect-projection offset (where each chip occupies one placeholder character).
 */
export function foldClipboardOffset(
  draft: string,
  occurrences: readonly DraftOccurrenceLike[],
  offset: number,
): number {
  const target = Math.max(0, Math.min(offset, draft.length))
  let shrink = 0
  for (const occurrence of occurrences) {
    const end = occurrence.offset + occurrence.length
    if (target >= end) {
      shrink += occurrence.length - 1
      continue
    }
    if (target > occurrence.offset) {
      return occurrence.offset - shrink + 1
    }
    break
  }
  return target - shrink
}

/** Detect-projection offset at the end of the current composer document. */
export function appendOffset(snapshot: InputSnapshotLike): number | undefined {
  const { draft, claim } = snapshot
  const occurrences = snapshot.occurrences ?? []
  const token = snapshot.phase === 'claimed' && claim !== undefined && draft.startsWith(claim.token.trimEnd())
    ? claim.token.trimEnd()
    : ''
  if (token === '') return foldClipboardOffset(draft, occurrences, draft.length)
  const rest = draft.slice(token.length)
  const offsetInRest = occurrences
    .filter(occurrence => occurrence.offset >= token.length)
    .map(occurrence => ({ offset: occurrence.offset - token.length, length: occurrence.length }))
  return 1 + foldClipboardOffset(rest, offsetInRest, rest.length)
}

function resolveSessionInput(ctx: ClientContextLike, sessionId: string) {
  const sessions = getService<ClientSessionsServiceLike>(ctx, 'sessions')
  const actx = sessions?.scope?.(sessionId)
  if (!actx) return undefined
  const conversation = getService<ClientConversationServiceLike>(ctx, 'conversation')
  if (!conversation) return undefined
  return { actx, input: conversation.input.for(actx) }
}

function revisionChanged(ctx: ClientContextLike, sessionId: string, revision: number | undefined): boolean {
  if (revision === undefined) return false
  try {
    const resolved = resolveSessionInput(ctx, sessionId)
    const now = resolved?.input.state.getSnapshot().draftRev
    return now !== undefined && now !== revision
  } catch {
    return false
  }
}

/** Best-effort focus on the session's composer editor. */
export function focusComposer(ctx: ClientContextLike, sessionId: string): void {
  try {
    resolveSessionInput(ctx, sessionId)?.input.focus?.()
  } catch {
    // allow-silent-catch: The composer may have unmounted. Focus is optional and does not change the draft.
  }
}

/** Insert a structured reference chip at the end of the composer draft. */
export function insertDraftReference(
  ctx: ClientContextLike,
  sessionId: string,
  reference: ReferenceInsertLike,
): boolean {
  let before: number | undefined
  try {
    const resolved = resolveSessionInput(ctx, sessionId)
    if (!resolved) return false
    const { actx, input } = resolved
    const snapshot = input.state.getSnapshot()
    if (typeof input.insertReference !== 'function' || snapshot.draftRev === undefined) return false
    if (snapshot.phase === 'adjudicating' || snapshot.phase === 'submitting') return false

    const at = appendOffset(snapshot)
    if (at === undefined) return false

    let rev = snapshot.draftRev
    let start = at
    if (leadFor(snapshot.draft) !== '') {
      actx.emit?.('slash/input-insert-text', {
        text: ' ',
        span: { draftRev: rev, start: at, end: at },
      })
      const afterSpace = input.state.getSnapshot()
      if (afterSpace.draftRev === rev) return false
      rev = afterSpace.draftRev ?? rev
      start = at + 1
    }

    before = rev
    return input.insertReference(reference, { draftRev: rev, start, end: start })
  } catch (error) {
    console.warn('[novosense-design-library] reference chip insert failed:', error)
    return revisionChanged(ctx, sessionId, before)
  }
}

/** Append plain text to the composer draft while preserving existing chips when present. */
export function appendToDraft(ctx: ClientContextLike, sessionId: string, text: string): boolean {
  let before: number | undefined
  try {
    const resolved = resolveSessionInput(ctx, sessionId)
    if (!resolved) return false
    const { actx, input } = resolved
    const snapshot = input.state.getSnapshot()
    if (snapshot.phase === 'adjudicating' || snapshot.phase === 'submitting') return false

    before = snapshot.draftRev
    const occurrences = snapshot.occurrences ?? []
    const hasChips = occurrences.length > 0 || snapshot.phase === 'claimed'

    if (hasChips) {
      const at = appendOffset(snapshot)
      if (snapshot.draftRev === undefined || at === undefined || typeof actx.emit !== 'function') {
        return false
      }
      actx.emit('slash/input-insert-text', {
        text: `${leadFor(snapshot.draft)}${text}`,
        span: { draftRev: snapshot.draftRev, start: at, end: at },
      })
      return true
    }

    if (typeof input.setDraft !== 'function') return false
    input.setDraft(appendText(snapshot.draft, text))
    return true
  } catch (error) {
    console.warn('[novosense-design-library] fallback draft append failed:', error)
    return revisionChanged(ctx, sessionId, before)
  }
}

/**
 * Insert a canonical `@clv[lib/cell/view]` inline reference chip into the active
 * session's composer, falling back cleanly to text insertion if the host lacks chip APIs.
 */
export function insertClvReference(ctx: ClientContextLike, sessionId: string, ref: ClvRef): boolean {
  const mention = formatClvMention(ref)
  const label = formatClvLabel(ref)
  const inserted =
    insertDraftReference(ctx, sessionId, {
      source: CLV_TRIGGER_SOURCE,
      ref: mention,
      label,
      clipboardText: mention,
    }) || appendToDraft(ctx, sessionId, `${mention} `)
  if (inserted) focusComposer(ctx, sessionId)
  return inserted
}
