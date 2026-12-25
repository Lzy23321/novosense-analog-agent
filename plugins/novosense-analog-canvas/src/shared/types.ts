export const apiPrefix = '/novosense-analog-canvas/api'
export const STANDALONE_SESSION_ID = '__novosense_standalone__'
export const standaloneRoute = 'standalone/'
export type Theme = 'light' | 'dark'
export type LocaleCode = 'zh' | 'en'
export type BridgeSurface = 'sidebar' | 'standalone'
export type Surface = 'sidebar' | 'main' | 'tab'
export type Pairing = 'unpaired' | 'pending' | 'paired' | 'denied' | 'failed'

export interface EditorLiveState {
  projectTitle: string
  filePath: string | null
  dirty: boolean
  unsafe: boolean
  busy: boolean
  pendingEdits: boolean
  bound: boolean
  sequence: number
}

export interface EditorSaveResult {
  status: 'saved' | 'conflict' | 'failed' | 'pending-edits' | 'busy' | 'cancelled'
  message?: string
  warning?: string
  filePath?: string | null
  projectTitle?: string | null
  dirty: boolean
}

export interface InstanceInfo {
  editorInstanceId: string
  sessionId: string
  title: string
  surface: BridgeSurface
  connected: boolean
  pairing: Pairing
  projectId?: string
  workspaceId?: string
  handoff?: 'preparing' | 'ready' | 'committing' | 'released'
  ownerGeneration?: number
  filePath?: string | null
  projectTitle?: string | null
  dirty?: boolean
  unsafe?: boolean
  pendingEdits?: boolean
  busy?: boolean
  bound?: boolean
}

export interface EditorInfo extends Omit<InstanceInfo, 'surface'> {
  surface: Surface
  fileName: string | null
  filePath?: string | null
  projectTitle: string | null
  partCount: number | null
}

export interface FileConflictOwner {
  editorInstanceId: string
  sessionId: string
  surface: BridgeSurface
  ownerGeneration: number
  projectTitle?: string | null
  filePath?: string | null
  dirty?: boolean
  unsafe?: boolean
  pendingEdits?: boolean
  busy?: boolean
  pairing?: Pairing
  agentBusy?: boolean
}

export type CanvasEvent = Pick<InstanceInfo, 'editorInstanceId' | 'sessionId' | 'title'> & { type: 'open' | 'focus' | 'closed' }
export type CanvasNotice = CanvasEvent & { sequence: number }
export interface OpenResult extends InstanceInfo { url?: string; expiresAt?: number; defaultLibraryPath?: string }
export interface Root { path: string; kind: 'current' | 'registered' | 'home' | 'custom' }
export interface DefaultLibraryInfo { path: string; exists: boolean }
export interface BrowseEntry {
  name: string
  path: string
  directory: boolean
  projectPath?: string
  projectName?: string
}
export interface BrowseResult {
  path: string
  entries: BrowseEntry[]
  truncated: boolean
  favorited?: boolean
  canFavorite?: boolean
}

type Session = { sessionId: string }
type Target = Session & { editorInstanceId: string }

export interface CanvasApi {
  open: [Session & { editorInstanceId?: string; newInstance?: boolean; theme?: Theme; locale?: LocaleCode; requestPairing?: boolean }, OpenResult]
  status: [Session & { claim?: { editorInstanceId: string; sequence: number; mounted: boolean } }, { claimed?: boolean; workspaceRoot: string; defaultLibraryPath: string; instances: InstanceInfo[]; editors: EditorInfo[] }]
  theme: [Target & { theme: Theme; locale?: LocaleCode }, InstanceInfo]
  'handoff.start': [Target, OpenResult & { requestId: string }]
  'handoff.cancel': [Target & { requestId: string; reason?: 'open-failed' }, InstanceInfo]
  'handoff.return': [Target, OpenResult & { requestId?: string }]
  'editor.inspect': [Target, { sessionId: string; editorInstanceId: string; ownerGeneration: number; state: EditorLiveState }]
  'editor.save': [Target & { projectName?: string; expectedGeneration?: number; expectedFilePath?: string | null }, { sessionId: string; editorInstanceId: string; result: EditorSaveResult }]
  'editor.close': [Target & { force?: boolean; expectedGeneration?: number; expectedFilePath?: string | null; reason?: 'evict' | 'move'; allowPaired?: boolean }, { sessionId: string; editorInstanceId: string; closed: boolean }]
  'roots.list': [Session, { roots: Root[]; defaultLibrary: DefaultLibraryInfo }]
  'roots.browse': [Session & { path: string; remember?: boolean; extensions?: string[] }, BrowseResult]
  'roots.favorite': [Session & { path: string }, { roots: Root[] }]
  'roots.unfavorite': [Session & { path: string }, { roots: Root[] }]
  'project.openExternal': [Session & { path: string; theme?: Theme; locale?: LocaleCode }, OpenResult]
  'project.export': [Session & { directory: string; fileName: string; bytesBase64: string; overwrite?: boolean }, { path: string; bytes: number }]
  'project.readImport': [Session & { paths: string[] }, { files: Array<{ name: string; path: string; bytesBase64: string }> }]
}

export type CanvasRequest<Method extends keyof CanvasApi> = CanvasApi[Method][0]
export type CanvasResponse<Method extends keyof CanvasApi> =
  | { ok: true; data: CanvasApi[Method][1] }
  | { ok: false; error: { code: string; message: string; owner?: FileConflictOwner } }
