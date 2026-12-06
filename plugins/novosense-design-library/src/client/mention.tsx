import type { ReactNode } from 'react'
import { formatClvLabel, formatClvMention, nextClvMention, parseClvMention } from '../shared/clv-mention.ts'
import type { ClvRef, SearchHit } from '../shared/types.ts'
import { designLibraryApi, resolveSessionScope } from './api.ts'
import type {
  ClientContextLike,
  InputTriggerCandidateLike,
  InputTriggerSourceLike,
  UserTextRuleLike,
} from './client-context.ts'
import { CLV_TRIGGER_SOURCE } from './composer-insert.ts'
import { IconCell, IconLibrary, IconView } from './icons.tsx'
import { t, useLocale } from './locales.ts'
import { requestRevealClv } from './navigation-bus.ts'

export { CLV_TRIGGER_SOURCE }

/** Key registered in `uiConversation.userText` and `conversation.user.text.node`. */
export const CLV_USER_TEXT_ID = 'clv'

export interface ClvUserTextData {
  readonly raw: string
  readonly label: string
  readonly library: string
  readonly cell?: string
  readonly view?: string
}

/** Fold canonical `@clv[lib/cell/view]` mentions in sent user messages into interactive chips. */
export const clvReferenceRule: UserTextRuleLike<ClvUserTextData> = {
  id: CLV_USER_TEXT_ID,
  order: 20,
  match(text: string, from: number) {
    const match = nextClvMention(text, from)
    if (!match) return undefined
    const label = formatClvLabel(match.ref)
    return {
      id: CLV_USER_TEXT_ID,
      start: match.start,
      end: match.end,
      data: {
        raw: match.raw,
        label,
        library: match.ref.library,
        ...(match.ref.cell !== undefined ? { cell: match.ref.cell } : {}),
        ...(match.ref.view !== undefined ? { view: match.ref.view } : {}),
      },
    }
  },
}

function ClvLibraryIcon({ size = 14 }: { readonly size?: number }) {
  return <IconLibrary size={size} />
}

function ClvCellIcon({ size = 14 }: { readonly size?: number }) {
  return <IconCell size={size} />
}

function ClvViewIcon({ size = 14 }: { readonly size?: number }) {
  return <IconView size={size} />
}

function iconForKind(kind: SearchHit['kind']) {
  if (kind === 'library') return ClvLibraryIcon
  if (kind === 'cell') return ClvCellIcon
  return ClvViewIcon
}

function descriptionForHit(hit: SearchHit): string {
  if (hit.kind === 'library') {
    return hit.group === 'design' ? t('groupDesign') : t('groupReference')
  }
  return hit.kind === 'cell' ? t('kindCell') : t('kindView')
}

export interface ClvTriggerSourceDeps {
  readonly search?: (
    sessionId: string,
    query: string,
    signal: AbortSignal,
  ) => Promise<readonly SearchHit[]>
  readonly onReveal?: (sessionId: string, ref: ClvRef) => boolean
}

/**
 * Create the `@` composer trigger source for Virtuoso design library objects.
 * Unbound workspaces or network failures degrade silently to an empty candidate list.
 */
export function createClvTriggerSource(
  ctx: ClientContextLike,
  deps: ClvTriggerSourceDeps = {},
): InputTriggerSourceLike {
  const search = deps.search ?? (async (sessionId: string, query: string, signal: AbortSignal) => {
    const scope = resolveSessionScope(ctx, sessionId)
    const result = await designLibraryApi.catalogSearch(scope, { query, limit: 12 }, signal)
    return result.items
  })

  const onReveal = deps.onReveal ?? ((sessionId: string, ref: ClvRef) => requestRevealClv(ctx, sessionId, ref))

  return {
    trigger: '@',
    name: CLV_TRIGGER_SOURCE,
    order: 2,
    showGroupTitle: false,
    async candidates(session, { query, signal }) {
      let hits: readonly SearchHit[]
      try {
        hits = await search(session.sessionId, query.trim(), signal)
      } catch {
        return []
      }
      if (signal.aborted) return []
      const section = t('triggerSection')
      const out: InputTriggerCandidateLike[] = []
      for (const hit of hits) {
        const ref: ClvRef = {
          library: hit.library,
          ...(hit.cell !== undefined ? { cell: hit.cell } : {}),
          ...(hit.view !== undefined ? { view: hit.view } : {}),
        }
        let mention: string
        try {
          mention = formatClvMention(ref)
        } catch {
          continue
        }
        const label = formatClvLabel(ref)
        out.push({
          name: label,
          label,
          description: descriptionForHit(hit),
          icon: iconForKind(hit.kind),
          section,
          value: mention,
        })
      }
      return out
    },
    onPick({ candidate }) {
      if (candidate.value === undefined) return undefined
      return {
        insert: {
          source: CLV_TRIGGER_SOURCE,
          ref: candidate.value,
          label: candidate.label ?? candidate.name,
          clipboardText: candidate.value,
        },
      }
    },
    openReference(session, { ref }) {
      const parsed = parseClvMention(ref)
      if (!parsed) return false
      return onReveal(session.sessionId, parsed)
    },
    codec: {
      clipboardText: ref => ref,
      serialize: ref => Promise.resolve(ref),
    },
  }
}

export interface ClvReferenceChipProps {
  readonly node: { readonly data: ClvUserTextData }
  readonly raw: string
  readonly interactive: boolean
  readonly sessionId?: string
  readonly onReveal?: (sessionId: string, ref: ClvRef) => void
}

function GlyphForRef({ refData }: { readonly refData: ClvRef }) {
  if (refData.view !== undefined) return <IconView size={13} />
  if (refData.cell !== undefined) return <IconCell size={13} />
  return <IconLibrary size={13} />
}

/** Inline blue reference chip rendered in sent user messages for `@clv[...]` mentions. */
export function ClvReferenceChip({
  node,
  raw,
  interactive,
  sessionId,
  onReveal,
}: ClvReferenceChipProps): ReactNode {
  const { t: translate } = useLocale()
  const refData: ClvRef = {
    library: node.data.library,
    ...(node.data.cell !== undefined ? { cell: node.data.cell } : {}),
    ...(node.data.view !== undefined ? { view: node.data.view } : {}),
  }
  const label = node.data.label || formatClvLabel(refData)

  if (interactive && sessionId && onReveal) {
    const title = `${raw} · ${translate('chipRevealHint', { label })}`
    return (
      <button
        type="button"
        className="ndl-msg-chip ndl-msg-chip--interactive"
        title={title}
        aria-label={translate('chipRevealHint', { label })}
        onClick={() => onReveal(sessionId, refData)}
      >
        <GlyphForRef refData={refData} />
        <span className="ndl-msg-chip__label">{label}</span>
      </button>
    )
  }

  return (
    <span className="ndl-msg-chip" title={raw}>
      <GlyphForRef refData={refData} />
      <span className="ndl-msg-chip__label">{label}</span>
    </span>
  )
}

/** Create the slot component bound to this plugin's Cordis context for `conversation.user.text.node`. */
export function createClvReferenceChip(ctx: ClientContextLike) {
  return function ClvReferenceChipSlot(props: {
    readonly node: { readonly data: ClvUserTextData }
    readonly raw: string
    readonly interactive: boolean
    readonly sessionId?: string
  }): ReactNode {
    return (
      <ClvReferenceChip
        node={props.node}
        raw={props.raw}
        interactive={props.interactive}
        sessionId={props.sessionId}
        onReveal={(sid, ref) => {
          requestRevealClv(ctx, sid, ref)
        }}
      />
    )
  }
}
