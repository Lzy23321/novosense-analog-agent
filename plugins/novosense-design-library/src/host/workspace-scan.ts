import { lstat, opendir, realpath, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { WorkspaceCandidate } from '../shared/types.ts'
import { containsPath, fsErrorCode, isMissing, withDeadline } from './fs-boundary.ts'

const oaMarkers = ['.oalib', 'cdsinfo.tag', 'data.dm', 'prop.xx']
const pruned = new Set(['node_modules', ...oaMarkers])

export interface ScanOptions {
  maxDepth?: number
  maxDirectories?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export async function isPathInsideWorkspace(workspaceRoot: string, candidatePath: string): Promise<boolean> {
  return withDeadline(3_000, undefined, async () => {
    try {
      const [root, candidate] = await Promise.all([realpath(workspaceRoot), realpath(candidatePath)])
      return containsPath(root, candidate)
    } catch (error) {
      if (isMissing(error) || ['EACCES', 'EPERM', 'ELOOP'].includes(fsErrorCode(error) ?? '')) return false
      throw error
    }
  })
}

export async function scanWorkspace(
  workspaceRoot: string,
  options: ScanOptions = {},
): Promise<{ candidates: WorkspaceCandidate[]; scanTruncated: boolean }> {
  const candidates = new Map<string, WorkspaceCandidate>()
  let truncated = false
  const finish = (scanTruncated: boolean) => ({
    candidates: [...candidates.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    scanTruncated,
  })
  return withDeadline(options.timeoutMs ?? 3_000, options.signal, async signal => {
    const root = await realpath(workspaceRoot)
    const maxDirectories = options.maxDirectories ?? 2_000
    const maxDepth = options.maxDepth ?? 5
    const pending = [{ path: root, depth: 0 }]
    const queued = new Set([root])

    for (const { path, depth } of pending) {
      signal.throwIfAborted()
      try {
        if (depth !== 0) {
          const markers = await Promise.all(oaMarkers.map(marker => lstat(join(path, marker)).then(
            () => true, error => { if (isMissing(error)) return false; throw error },
          )))
          if (markers.some(Boolean)) continue
        }
        const dir = await opendir(path)
        for await (const child of dir) {
          signal.throwIfAborted()
          if (child.name.startsWith('.') || pruned.has(child.name)) continue
          const childPath = join(path, child.name)
          if (child.name === 'cds.lib' && (child.isFile() || child.isSymbolicLink())) {
            try {
              const canonical = await realpath(childPath)
              if (containsPath(root, canonical) && (await stat(canonical)).isFile() && !candidates.has(canonical)) {
                candidates.set(canonical, { path: childPath, relativePath: relative(root, childPath) })
              }
            } catch (error) {
              if (!isMissing(error) && fsErrorCode(error) !== 'ELOOP') throw error
            }
            continue
          }
          if (!child.isDirectory() && !child.isSymbolicLink()) continue
          try {
            const canonical = await realpath(childPath)
            if (!containsPath(root, canonical) || queued.has(canonical) ||
              (child.isSymbolicLink() && !(await stat(canonical)).isDirectory())) continue
            // Resolve symlink aliases before pruning, including links into hidden directories.
            if (relative(root, canonical).split('/').some(part => part.startsWith('.') || pruned.has(part))) continue
            if (depth >= maxDepth || queued.size >= maxDirectories) {
              truncated = true
              continue
            }
            queued.add(canonical)
            pending.push({ path: canonical, depth: depth + 1 })
          } catch (error) {
            if (!isMissing(error) && fsErrorCode(error) !== 'ELOOP') throw error
          }
        }
      } catch (error) {
        if (depth === 0 || !(isMissing(error) || ['EACCES', 'EPERM'].includes(fsErrorCode(error) ?? ''))) throw error
        truncated = true
      }
    }
    return finish(truncated)
  }, () => finish(true))
}
