import { useSyncExternalStore } from 'react'
import type {
  AiDiagnosis,
  BugCategory,
  DiagnosticsSnapshot,
  ExportResponse,
  PendingDraft,
  RootCauseQuadrant,
  StatusResponse,
  TicketType,
} from '../shared/types.ts'
import type { CopyKey } from './locales.ts'

export interface ConfirmDraftState {
  draftId?: string
  type: TicketType
  category: BugCategory
  quadrant: RootCauseQuadrant
  title: string
  body: string
  sessionId?: string
  aiDiagnosis?: AiDiagnosis
  snapshot?: DiagnosticsSnapshot
  excerptText: string
  includeExcerpt: boolean
}

export type ActiveModal =
  | null
  | { kind: 'general' }
  | { kind: 'my-reports' }
  | { kind: 'bug-entry'; sessionId?: string }
  | { kind: 'confirm-submit'; draft: ConfirmDraftState }
  | { kind: 'export-preview'; pack: ExportResponse }

export interface ToastMessage {
  id: number
  text: string
  tone: 'success' | 'error'
}

export interface FeedbackUiState {
  status: StatusResponse | null
  modal: ActiveModal
  pendingDraft: PendingDraft | null
  toast: ToastMessage | null
  revision: number
}

export function createFeedbackStore() {
  let state: FeedbackUiState = {
    status: null,
    modal: null,
    pendingDraft: null,
    toast: null,
    revision: 0,
  }
  const listeners = new Set<() => void>()
  let toastSeq = 0
  let toastTimer: ReturnType<typeof setTimeout> | undefined

  const emit = () => {
    for (const listener of listeners) listener()
  }

  const update = (patch: Partial<FeedbackUiState>) => {
    state = { ...state, ...patch }
    emit()
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot() {
      return state
    },
    setStatus(status: StatusResponse) {
      update({ status })
    },
    openGeneral() {
      update({ modal: { kind: 'general' } })
    },
    openMyReports() {
      update({ modal: { kind: 'my-reports' } })
    },
    openBugEntry(sessionId?: string) {
      update({ modal: { kind: 'bug-entry', sessionId } })
    },
    openConfirmSubmit(draft: ConfirmDraftState) {
      update({ modal: { kind: 'confirm-submit', draft } })
    },
    openExportPreview(pack: ExportResponse) {
      update({ modal: { kind: 'export-preview', pack } })
    },
    setPendingDraft(draft: PendingDraft | null, autoOpen = false) {
      if (draft && autoOpen) {
        update({
          pendingDraft: draft,
          modal: {
            kind: 'confirm-submit',
            draft: {
              draftId: draft.draftId,
              type: 'bug_ai',
              category: draft.category,
              quadrant: draft.quadrant,
              title: draft.title,
              body: draft.body,
              sessionId: draft.sessionId,
              aiDiagnosis: draft.aiDiagnosis,
              snapshot: draft.snapshot,
              excerptText: draft.excerptText,
              includeExcerpt: false,
            },
          },
        })
      } else {
        update({ pendingDraft: draft })
      }
    },
    closeModal() {
      update({ modal: null })
    },
    bumpRevision() {
      update({ revision: state.revision + 1 })
    },
    showToast(text: string, tone: 'success' | 'error' = 'success') {
      toastSeq += 1
      clearTimeout(toastTimer)
      update({ toast: { id: toastSeq, text, tone } })
      toastTimer = setTimeout(() => {
        update({ toast: null })
      }, 3200)
    },
    dismissToast() {
      clearTimeout(toastTimer)
      update({ toast: null })
    },
    dispose() {
      clearTimeout(toastTimer)
      listeners.clear()
    },
  }
}

export type FeedbackStore = ReturnType<typeof createFeedbackStore>

export function useFeedbackStore(store: FeedbackStore): FeedbackUiState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export function categoryCopyKey(category: string): CopyKey {
  switch (category) {
    case 'suggestion': return 'catSuggestion'
    case 'feature': return 'catFeature'
    case 'ux': return 'catUx'
    case 'tool_error': return 'bugCatTool'
    case 'eda_sim': return 'bugCatEda'
    case 'ai_reasoning': return 'bugCatReasoning'
    case 'skill_prompt': return 'bugCatSkill'
    case 'ui_ux': return 'bugCatUi'
    case 'performance': return 'bugCatPerf'
    default: return 'catOther'
  }
}

export function quadrantCopyKey(quadrant: string): CopyKey {
  switch (quadrant) {
    case 'base_bug': return 'quadBaseBug'
    case 'skill_prompt': return 'quadSkillPrompt'
    case 'env_config': return 'quadEnvConfig'
    case 'external_eda': return 'quadExternalEda'
    default: return 'quadNone'
  }
}

export function statusCopyKey(status: string): CopyKey {
  switch (status) {
    case 'confirmed': return 'statusConfirmed'
    case 'in_progress': return 'statusInProgress'
    case 'resolved': return 'statusResolved'
    case 'closed': return 'statusClosed'
    default: return 'statusPending'
  }
}

export function typeCopyKey(type: string): CopyKey {
  switch (type) {
    case 'bug_ai': return 'typeBugAi'
    case 'bug_direct': return 'typeBugDirect'
    default: return 'typeGeneral'
  }
}
