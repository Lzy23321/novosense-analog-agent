import type { IncomingMessage, ServerResponse } from 'node:http'

export class CanvasError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409, readonly details?: Record<string, unknown>) { super(message) }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function codeOf(error: unknown) {
  return isRecord(error) && typeof error.code === 'string' ? error.code : 'CANVAS_FAILED'
}

export function requireThat(condition: unknown, code = 'INVALID_REQUEST', message = '请求参数无效', status = 400): asserts condition {
  if (!condition) throw new CanvasError(code, message, status)
}

export async function readBody(req: IncomingMessage, limit = 65536) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    requireThat(length <= limit, 'TOO_LARGE', '请求过大', 413)
    chunks.push(chunk)
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    requireThat(isRecord(data))
    return data
  } catch (error) {
    if (error instanceof SyntaxError) throw new CanvasError('INVALID_JSON', '请检查请求格式', 400)
    throw error
  }
}

export function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

export function failure(res: ServerResponse, error: unknown, report: (error: unknown) => void) {
  if (!(error instanceof CanvasError)) report(error)
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) return res.destroy()
  const issue = error instanceof CanvasError ? error : new CanvasError('CANVAS_FAILED', '画布操作失败，请重试', 500)
  const publicDetails = issue.details && 'owner' in issue.details ? { owner: issue.details.owner } : {}
  send(res, issue.status, { ok: false, error: { code: issue.code, message: issue.message, ...publicDetails } })
}

export function abortable<Result>(work: Promise<Result>, signal: AbortSignal): Promise<Result> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
