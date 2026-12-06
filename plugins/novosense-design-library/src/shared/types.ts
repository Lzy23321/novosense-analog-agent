export interface WorkspaceCandidate {
  path: string
  relativePath: string
}

export interface BindingRecord {
  workspaceId: string
  workspaceRoot: string
  cdsLibPath: string
  envOverrides: Record<string, string>
  pinnedLibraries: string[]
  showInvisible: boolean
  updatedAt: number
}

export interface ParseWarning {
  code: 'missing_include' | 'missing_env' | 'cycle' | 'syntax' | 'unreadable'
  message: string
  file?: string
  line?: number
  variable?: string
}

export interface LibraryEntry {
  name: string
  path: string
  rawPath: string
  group: 'design' | 'reference'
  invisible: boolean
  pinned: boolean
  available: boolean
  unavailableReason?: string
  sourceFile: string
  definedVia: 'DEFINE' | 'SOFTDEFINE'
  cellCount?: number
}

export interface CellEntry {
  library: string
  cell: string
  path: string
  views?: string[]
  viewCount?: number
}

export interface ViewEntry {
  library: string
  cell: string
  view: string
  path: string
  viewType?: string
}

export interface SearchHit {
  kind: 'library' | 'cell' | 'view'
  library: string
  cell?: string
  view?: string
  path: string
  group: 'design' | 'reference'
  invisible: boolean
  cdsLibPath: string
}

export interface ClvRef { library: string; cell?: string; view?: string }

export interface IndexStatus {
  ready: boolean
  indexing: boolean
  totalCells: number
  totalViews: number
  truncated: boolean
  updatedAt?: number
}

export interface WorkspaceStatusResult {
  workspaceId: string
  workspaceRoot: string
  state: 'unbound' | 'bound'
  candidates: WorkspaceCandidate[]
  scanTruncated: boolean
  binding?: BindingRecord
  libraries: LibraryEntry[]
  warnings: ParseWarning[]
  unresolvedEnvVars: string[]
  indexStatus: IndexStatus
}

export interface CellsPageResult {
  library: string
  libraryPath: string
  cells: CellEntry[]
  total: number
  hasMore: boolean
}

export interface ViewsResult {
  library: string
  cell: string
  cellPath: string
  views: ViewEntry[]
}

export interface SearchResult {
  items: SearchHit[]
  total: number
  truncated: boolean
  indexing: boolean
}
