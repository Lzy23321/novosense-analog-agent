export const apiPrefix = '/novosense-analog-canvas/api'
export const STANDALONE_SESSION_ID = '__novosense_standalone__'
export const standaloneRoute = 'standalone/'
export type Theme = 'light' | 'dark'
export type BridgeSurface = 'sidebar' | 'standalone'
export type Surface = 'sidebar' | 'main' | 'tab'
export type Pairing = 'unpaired' | 'pending' | 'paired' | 'denied' | 'failed'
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
}
export interface EditorInfo extends Omit<InstanceInfo, 'surface'> {
  surface: Surface
  fileName: string | null
  projectTitle: string | null
  partCount: number | null
}
export type CanvasEvent = Pick<InstanceInfo, 'editorInstanceId' | 'sessionId' | 'title'> & { type: 'open' | 'focus' }
export interface OpenResult extends InstanceInfo { url?: string; expiresAt?: number }
export interface Root { path: string; kind: 'current' | 'registered' | 'home' | 'custom' }
export interface BrowseResult {
  path: string
  entries: { name: string; path: string; directory: boolean }[]
  truncated: boolean
}
type Session = { sessionId: string }
type Target = Session & { editorInstanceId: string }
export interface CanvasApi {
  open: [Session & { editorInstanceId?: string; newInstance?: boolean; theme?: Theme; requestPairing?: boolean }, OpenResult]
  status: [Session, { workspaceRoot: string; instances: InstanceInfo[]; editors: EditorInfo[] }]
  theme: [Target & { theme: Theme }, InstanceInfo]
  'handoff.start': [Target, OpenResult & { requestId: string }]
  'handoff.cancel': [Target & { requestId: string; reason?: 'open-failed' }, InstanceInfo]
  'handoff.return': [Target, OpenResult & { requestId?: string }]
  'roots.list': [Session, { roots: Root[] }]
  'roots.browse': [Session & { path: string; remember?: boolean }, BrowseResult]
  'project.openExternal': [Session & { path: string; theme?: Theme }, OpenResult]
}
export type CanvasRequest<Method extends keyof CanvasApi> = CanvasApi[Method][0]
export type CanvasResponse<Method extends keyof CanvasApi> =
  | { ok: true; data: CanvasApi[Method][1] }
  | { ok: false; error: { code: string; message: string } }
