import { intact, protect, restore, sensitive, type Result } from '../shared'

export interface Input {
  draft: string
  draftRev: number
  phase: string
  occurrences: readonly unknown[]
  claim?: unknown
}
export interface Actions {
  captureInsertion(): { draftRev: number }
  insertText(text: string, span: { start: number; end: number; draftRev: number }): boolean
}
export function available(input: Input, composing: boolean) {
  return !composing && input.phase === 'plain' && !input.claim && !!input.draft.trim()
}
export function hint(text: string) {
  return text.length <= 56 && /帮我看看|调一下|优化一下|分析一下|看看这个|帮忙看看|改一下/.test(text) &&
    !/\d|只读|不要|禁止|目标|限制|要求|保持|不改|仅|必须|约束/.test(text)
}
export function pauseAuto(text: string) {
  return text.length > 1600 || sensitive(text) || /\x60{3}|~~~|(?:^|\n)\s*(?:#include|def |function |import |const |\.subckt|\.model|Traceback|Error:|FATAL|ERROR\b)/i.test(text) ||
    text.split('\n').length > 12 || (text.match(/(?:^|\n)\s*(?:at |\[?\d{2}:\d{2}|INFO|WARN|ERROR|[+*.]\w+)/gi)?.length ?? 0) >= 3
}
export function plain(input: Input) {
  return input.phase === 'plain' && !input.claim && input.occurrences?.length === 0 &&
    !/(?:^|\n)\s*>|> |\ufffc|^\s*\//.test(input.draft)
}
export function canApply(input: Input, result: Result) {
  const { refs, draft } = protect(input.draft)
  return plain(input) && result.changed && result.validation.ok && !result.validation.warnings.length &&
    intact(result.enhanced_prompt, refs) && intact(draft, refs) && !/^\s*\//.test(result.enhanced_prompt)
}

export interface Undo { original: string; applied: string; revision: number }
function replace(input: Input, actions: Actions, text: string) {
  if (!plain(input) || actions.captureInsertion().draftRev !== input.draftRev) return false
  return actions.insertText(text, { start: 0, end: input.draft.length, draftRev: input.draftRev })
}
export function accept(input: Input, actions: Actions, result: Result): Undo | undefined {
  if (!canApply(input, result)) return
  const applied = restore(result.enhanced_prompt, protect(input.draft).refs)
  if (!replace(input, actions, applied)) return
  return { original: input.draft, applied, revision: actions.captureInsertion().draftRev }
}
export function matchesUndo(input: Input, undo: Undo) {
  return input.draftRev === undo.revision && input.draft === undo.applied && plain(input)
}
export function revert(input: Input, actions: Actions, undo: Undo) {
  return matchesUndo(input, undo) && replace(input, actions, undo.original)
}
