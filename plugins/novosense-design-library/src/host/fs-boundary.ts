import { isAbsolute, relative, sep } from 'node:path'

export function containsPath(root: string, path: string): boolean {
  const inside = relative(root, path)
  return inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside)
}

export function fsErrorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
}

export function isMissing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(fsErrorCode(error) ?? '')
}

export class FilesystemTimeout extends Error {
  constructor() {
    super('File access exceeded its time limit')
  }
}

/** Race a whole operation, so large scans do not create a timer per filesystem call. */
export async function withDeadline<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  onTimeout?: () => T,
): Promise<T> {
  signal?.throwIfAborted()
  const deadline = new AbortController()
  const stop = () => deadline.abort(signal?.reason)
  signal?.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(() => deadline.abort(new FilesystemTimeout()), timeoutMs)
  let rejectAbort: () => void = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(deadline.signal.reason)
    deadline.signal.addEventListener('abort', rejectAbort, { once: true })
  })
  try {
    return await Promise.race([aborted, operation(deadline.signal)])
  } catch (error) {
    if (error instanceof FilesystemTimeout && onTimeout) return onTimeout()
    throw error
  } finally {
    clearTimeout(timer)
    deadline.signal.removeEventListener('abort', rejectAbort)
    signal?.removeEventListener('abort', stop)
  }
}
