import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { isAbsolute, join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { CanvasError, codeOf } from './errors.ts'

export interface Relay {
  fetch(input: string, init?: RequestInit): Promise<Response>
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>
  close(): Promise<void>
  stats(): { sessions: number; sockets: number; timers: number; pending: number }
}
export interface BootstrapSnapshot {
  project: {
    id: string
    name: string
    structureRevision: number
    topDocumentId: string
    documents: readonly {
      id: string
      name: string
      revision: number
      instanceCount: number
      netCount: number
    }[]
  }
  document: {
    id: string
    name: string
    revision: number
    instanceCount: number
    netCount: number
  }
}
export interface AgentClient {
  redeem(code: string): Promise<void>
  status(options: { refresh: true }): Promise<{
    sessionId: string | null; projectId: string | null; documentIds: string[]
    observation: { editor: string; projectId: string } | null
  }>
  bindWorkspace(workspaceId: string, projectId: string): Promise<{ workspaceId: string; projectId: string; name: string | null }>
  bootstrapSnapshot(documentId?: string): Promise<BootstrapSnapshot>
  fileResource(request: Record<string, unknown>): Promise<unknown>
}
export interface Library {
  allocate(creation?: { key?: string; bytes?: Buffer; name?: string }): Promise<string>
  historyDirectory(path: string): Promise<string>
  list(): Promise<{ root: string; projects: { id: string; path: string; name: string; recycled: boolean }[] }>
  resolve(id: string): Promise<string>
  favorite(id: string, favorite: boolean): Promise<void>
}
export type Project = { id: string; name: string; topDocumentId: string; documents: { id: string; instances: unknown[] }[] }
export interface CanvasRuntime {
  createNodeAgentRelay(options: { origin: string; onError(error: unknown): void; onSessionEvent(event: { type: string; sessionId: string }): void }): Relay
  AgentHttpClient: new(options: { baseUrl: string; fetch: Relay['fetch']; rateLimitRetryAttempts: number }) => object
  AgentSessionClient: new(options: { http: object; networkRetryAttempts: number; offlineRetryDelaysMs: number[]; resumeInMemory: boolean }) => AgentClient
  agentAdapter: { AGENT_API_VERSION: string }
  executeOperation(name: string, args: unknown, session: { client: AgentClient }): Promise<unknown>
  describeToolContract(query: { tool: string; field?: string; operations?: string[] }): unknown
  editContract(kind: string): unknown
  readLimited(path: string, maximum?: number): Promise<Buffer>
  writeDurable(path: string, bytes: Buffer | string): Promise<void>
  createProjectLibrary(options: { stateDirectory: string; defaultRoot: string }): Library
  projectHistory(directory: string, path: string): { list(): Promise<{ id: string; savedAt: number; text: string }[]> }
  commitProjectFile(path: string, expected: Buffer | null, bytes: Buffer, library: Library): Promise<string | undefined>
  FileConflict: new(message: string) => Error
  parseProject(text: string): Project
  serializeProject(project: Project): string
  createIndependentProject(project: Project, id: string, name: string): Project
}

export async function locateArtifacts(env = process.env) {
  const candidates = [
    env.NOVOSENSE_ANALOG_CANVAS_DIST,
    env.NOVOSENSE_BASE_DIR && join(env.NOVOSENSE_BASE_DIR, 'runtime/analog-canvas'),
    ...['../../..', '../../../..'].map(relative => resolve(import.meta.dirname, relative, '.runtime/cache/analog-canvas-build/dist')),
  ]
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue
    try {
      const assets = await realpath(join(candidate, 'dist-novosense'))
      const entry = await realpath(join(candidate, 'runtime/index.mjs'))
      if (!(await stat(join(assets, 'index.html'))).isFile() || !(await stat(entry)).isFile()) continue
      const runtime: CanvasRuntime = await import(pathToFileURL(entry).href)
      return { assets, runtime }
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error
    }
  }
  throw new CanvasError('CANVAS_NOT_INSTALLED', '未找到离线画布，请检查运行时目录', 503)
}
