import { batchSource } from './sim-job-input.ts'
import { dirname, relative } from 'node:path'
import { checkClusterDeck, checkClusterSource, ClusterInputError, type ClusterTarget } from './cluster-submit.ts'
import {
  discardSnapshot,
  type RunContext,
  type RunRecord,
  type SpectreRunInput,
  type SpectreService,
} from './spectre.ts'

export async function discardSnapshots(records: RunRecord[]) {
  for (const record of records) await discardSnapshot(record.paths.heavy_dir)
}

type Issue = {
  reason: string
  path?: string
  resolved_path?: string
  source_netlist?: string
  source_directory?: string
  items: number[]
}

export async function stageClusterBatch(
  service: SpectreService,
  inputs: SpectreRunInput[],
  ctx: RunContext & { signal: AbortSignal },
  target: ClusterTarget,
) {
  const roots = target.inputRoots ?? []
  const records: RunRecord[] = []
  const staged: Array<{ record: RunRecord } | { error: unknown }> = []
  const issues = new Map<string, Issue>()
  const affected: number[] = []
  let ready = false
  try {
    for (const input of inputs) {
      ctx.signal.throwIfAborted()
      try {
        if (input.netlist_path) {
          input.netlist_path = await batchSource(input.netlist_path, ctx.batchRoots ?? [])
          await checkClusterSource(input.netlist_path, roots)
        }
        const record = await service.stage(input, ctx)
        records.push(record)
        staged.push({ record })
      } catch (error) {
        ctx.signal.throwIfAborted()
        staged.push({ error })
      }
    }
    // Recheck the frozen set together. A shared include may have changed while preparing later rows.
    for (const [index, item] of staged.entries()) {
      ctx.signal.throwIfAborted()
      const source = inputs[index].netlist_path
      const record = 'record' in item ? item.record : undefined
      try {
        if ('error' in item) throw item.error
        await checkClusterDeck(item.record, target, ctx.signal)
      } catch (error) {
        ctx.signal.throwIfAborted()
        const detail = error instanceof ClusterInputError ? error : undefined
        const reason = detail?.description ?? String(error instanceof Error ? error.message : error).slice(0, 512)
        let path = detail?.path ?? source
        // Give a stable reference for inline includes instead of an ephemeral run ID.
        if (record && path?.startsWith(record.paths.heavy_dir + '/'))
          path =
            path === record.paths.input_scs ? (source ?? 'netlist_content') : relative(record.paths.heavy_dir, path)
        // Separate files in one unverified source directory have the same cause.
        const directory = source && detail?.path === source && detail.description === '未验证的共享路径' ? dirname(source) : undefined
        const key = JSON.stringify([reason, directory, directory ? undefined : path, detail?.actual])
        const issue = issues.get(key) ?? {
          reason,
          path,
          resolved_path: detail?.actual,
          source_netlist: source,
          source_directory: directory,
          items: [],
        }
        issue.items.push(index + 1)
        affected.push(index + 1)
        issues.set(key, issue)
      }
    }
    ctx.signal.throwIfAborted()
    if (issues.size) {
      return {
        blocked: {
          engine: 'spectre',
          execution: 'cluster',
          status: 'blocked',
          ok: false,
          submitted: false,
          queue: target.queue,
          spectre: target.spectre,
          total: inputs.length,
          dispatched: 0,
          affected: affected.length,
          affected_items: affected,
          item_numbering: '1-based',
          reason: '批次输入预检未通过，整批未登记、未派发。仅列出受影响的清单项。',
          shared_roots: roots.slice(0, 20),
          shared_root_count: roots.length,
          issues: [...issues.values()].slice(0, 12).map((issue) => ({ ...issue, affected: issue.items.length })),
          issue_count: issues.size,
          truncated: issues.size > 12 || roots.length > 20,
          hint: 'netlist_path 依赖源文件和源目录（-I），须在工作区或个人热盘内且已验证共享。netlist_content 不使用源目录，所有 include 仍须能从快照解析并已验证共享。',
        },
      }
    }
    ready = true
    return { records }
  } finally {
    if (!ready) await discardSnapshots(records)
  }
}
