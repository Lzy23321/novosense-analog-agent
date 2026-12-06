import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { CatalogError, type ClvCatalog } from './catalog-service.ts'
import { FilesystemTimeout, isMissing } from './fs-boundary.ts'

export const apiPrefix = '/novosense-design-library/api'
const bodyLimit = 64 * 1024

export interface WebServer {
  register(route: {
    auth: 'anonymous'; kind: 'prefix'; path: string
    handler(req: IncomingMessage, res: ServerResponse): Promise<void>
  }): () => void
}

const workspace = z.object({ sessionId: z.string().min(1).max(200), cwd: z.string().max(4096).optional() })
const prefs = {
  envOverrides: z.record(z.string().max(128).regex(/^[A-Za-z_]\w*$/), z.string().max(4096))
    .refine(entries => Object.keys(entries).length <= 128).optional(),
  pinnedLibraries: z.array(z.string().min(1).max(255)).max(500).optional(),
  showInvisible: z.boolean().optional(),
}
const paging = { offset: z.int().nonnegative().optional(), limit: z.int().positive().max(100).optional() }
const libraryName = z.string().min(1).max(255)
const query = z.string().max(512).optional()
const includeInvisible = z.boolean().optional()

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers['content-length']) > bodyLimit) {
    req.resume()
    throw new CatalogError('body-too-large', 'Catalog request exceeds 64 KiB', 413)
  }
  const buffers: Buffer[] = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    length += buffer.length
    if (length > bodyLimit) {
      req.resume()
      throw new CatalogError('body-too-large', 'Catalog request exceeds 64 KiB', 413)
    }
    buffers.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(buffers).toString('utf8'))
  } catch {
    throw new CatalogError('bad-request', 'Expected a JSON object', 400)
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(body))
}

export function registerRoutes(
  server: WebServer,
  catalog: ClvCatalog,
  admit: (request: IncomingMessage) => boolean,
  onError?: (error: unknown) => void,
): () => void {
  const call = <T>(schema: z.ZodType<T>, handler: (input: T & { signal: AbortSignal }) => Promise<unknown>) =>
    (body: unknown, signal: AbortSignal) => {
      const parsed = schema.safeParse(body)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new CatalogError('bad-request', 'Invalid catalog request' +
          (issue?.path.length ? ' field: ' + issue.path.join('.') : ''), 400)
      }
      return handler({ ...parsed.data, signal })
    }

  const methods = {
    'workspace.status': call(workspace, input => catalog.getWorkspaceStatus(input)),
    'workspace.scan': call(workspace, input => catalog.scanWorkspace(input)),
    'workspace.bind': call(workspace.extend({ cdsLibPath: z.string().min(1).max(4096), ...prefs }), input => catalog.bindCdsLib(input)),
    'workspace.unbind': call(workspace, input => catalog.unbindCdsLib(input)),
    'workspace.updatePrefs': call(workspace.extend(prefs), input => catalog.updatePrefs(input)),
    'catalog.refresh': call(workspace, input => catalog.refreshCatalog(input)),
    'catalog.cells': call(workspace.extend({ library: libraryName, query, includeInvisible, ...paging }), input => catalog.listCells(input)),
    'catalog.views': call(workspace.extend({ library: libraryName, cell: libraryName, includeInvisible }), input => catalog.listViews(input)),
    'catalog.search': call(workspace.extend({
      query, includeInvisible, ...paging, scopeLibrary: libraryName.optional(),
      kind: z.enum(['library', 'cell', 'view']).optional(), group: z.enum(['design', 'reference']).optional(),
    }), input => catalog.searchCatalog(input)),
  }

  return server.register({
    auth: 'anonymous', kind: 'prefix', path: apiPrefix,
    async handler(req, res) {
      const controller = new AbortController()
      const abort = () => controller.abort()
      res.once('close', abort)
      try {
        if (!admit(req)) throw new CatalogError('forbidden', 'Forbidden', 403)
        if (req.method !== 'POST') throw new CatalogError('method-error', 'Method not allowed', 405)
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        const method = pathname.startsWith(apiPrefix + '/') ? pathname.slice(apiPrefix.length + 1) : ''
        if (!Object.hasOwn(methods, method)) throw new CatalogError('not-found', 'Unknown design library API method', 404)
        const payload = await readBody(req)
        const value = await methods[method as keyof typeof methods](payload, controller.signal)
        if (!controller.signal.aborted) send(res, 200, { ok: true, data: value })
      } catch (error) {
        if (controller.signal.aborted) return
        let failure: CatalogError
        if (error instanceof CatalogError) failure = error
        else if (error instanceof FilesystemTimeout) failure = new CatalogError('timeout', error.message, 504)
        else if (isMissing(error)) failure = new CatalogError('not-found', 'Workspace, library, or cell directory was not found', 404)
        else {
          onError?.(error)
          failure = new CatalogError('failed', 'Design library operation failed', 500)
        }
        send(res, failure.status, { ok: false, error: { code: failure.code, message: failure.message } })
      } finally {
        res.off('close', abort)
      }
    },
  })
}
