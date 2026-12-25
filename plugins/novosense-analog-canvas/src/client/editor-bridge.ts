import type { EditorLiveState } from '../shared/types.ts'

export const BRIDGE_CHANNEL = 'novosense-analog-canvas'
export const BRIDGE_VERSION = 1

export type WorkbenchBridgeMessage =
  | { type: 'open-project'; editorInstanceId: string }
  | { type: 'new-canvas'; editorInstanceId: string }
  | { type: 'export-file'; editorInstanceId: string; requestId: string; suggestedName: string; mediaType: string; bytesBase64: string }
  | { type: 'import-file'; editorInstanceId: string; requestId: string; accept: string[]; multiple: boolean; label: string }
  | { type: 'state'; editorInstanceId: string; state: EditorLiveState; ownerGeneration?: number }
  | { type: 'return-to-sidebar' }

function isValidState(value: unknown): value is EditorLiveState {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.projectTitle === 'string' &&
    (record.filePath === null || typeof record.filePath === 'string') &&
    typeof record.dirty === 'boolean' &&
    typeof record.unsafe === 'boolean' &&
    typeof record.busy === 'boolean' &&
    typeof record.pendingEdits === 'boolean' &&
    typeof record.bound === 'boolean' &&
    typeof record.sequence === 'number' &&
    Number.isFinite(record.sequence)
}

export function parseBridgeMessage(data: unknown, expectedInstanceId: string): WorkbenchBridgeMessage | null {
  if (data === 'novosense-analog-canvas:return-to-sidebar') return { type: 'return-to-sidebar' }
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  if (record.channel !== BRIDGE_CHANNEL || record.version !== BRIDGE_VERSION) return null
  if (record.editorInstanceId !== expectedInstanceId) return null
  if (record.type === 'open-project' || record.type === 'new-canvas') {
    return { type: record.type, editorInstanceId: expectedInstanceId }
  }
  if (record.type === 'export-file' &&
      typeof record.requestId === 'string' && record.requestId &&
      typeof record.suggestedName === 'string' && record.suggestedName &&
      typeof record.mediaType === 'string' &&
      typeof record.bytesBase64 === 'string') {
    return {
      type: 'export-file',
      editorInstanceId: expectedInstanceId,
      requestId: record.requestId,
      suggestedName: record.suggestedName,
      mediaType: record.mediaType,
      bytesBase64: record.bytesBase64,
    }
  }
  if (record.type === 'import-file' &&
      typeof record.requestId === 'string' && record.requestId &&
      Array.isArray(record.accept) && record.accept.every(item => typeof item === 'string') &&
      typeof record.multiple === 'boolean' &&
      typeof record.label === 'string') {
    return {
      type: 'import-file',
      editorInstanceId: expectedInstanceId,
      requestId: record.requestId,
      accept: record.accept,
      multiple: record.multiple,
      label: record.label,
    }
  }
  if (record.type === 'state' && isValidState(record.state)) {
    const ownerGeneration = typeof record.ownerGeneration === 'number' && Number.isSafeInteger(record.ownerGeneration) && record.ownerGeneration >= 0
      ? record.ownerGeneration
      : undefined
    return { type: 'state', editorInstanceId: expectedInstanceId, state: record.state, ...(ownerGeneration !== undefined ? { ownerGeneration } : {}) }
  }
  return null
}

export function listenEditorBridge(
  sourceWindow: Window,
  url: string,
  editorInstanceId: string,
  onMessage: (message: WorkbenchBridgeMessage) => void,
) {
  const origin = new URL(url).origin
  const receive = (event: MessageEvent) => {
    if (event.source !== sourceWindow || event.origin !== origin) return
    const parsed = parseBridgeMessage(event.data, editorInstanceId)
    if (parsed) onMessage(parsed)
  }
  window.addEventListener('message', receive)
  return () => window.removeEventListener('message', receive)
}

export function postBridgeReply(targetWindow: Window, url: string, editorInstanceId: string, payload: Record<string, unknown>) {
  try {
    const origin = new URL(url).origin
    targetWindow.postMessage({ channel: BRIDGE_CHANNEL, version: BRIDGE_VERSION, editorInstanceId, ...payload }, origin)
  } catch (error) {
    console.warn('novosense-analog-canvas bridge reply:', error)
  }
}
