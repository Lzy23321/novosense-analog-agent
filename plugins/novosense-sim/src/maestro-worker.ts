import { randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnManaged } from './process.ts'
import {
  readCurrentBootId,
  readProcStartTicks,
  applyManagedXAuthority,
  listRegisteredVirtuosoInstances,
  selectVirtuosoInstance,
} from './virtuoso-registry.ts'
import type { Binding } from './maestro-store.ts'

export function registered(instanceId: string) {
  const selected = selectVirtuosoInstance(listRegisteredVirtuosoInstances({ pruneStale: false }), { instanceId })
  if (!selected.instance) throw Error('原 Virtuoso 实例已退出或身份无法确认')
  return selected.instance
}
export class InstanceGone extends Error {}
export type Operation =
  | 'progress'
  | 'offline'
  | 'snapshot'
  | 'apply'
  | 'restore'
  | 'submit'
  | 'status'
  | 'reconcile'
  | 'logs'
  | 'cancel'
  | 'result'
const worker = fileURLToPath(new URL('../templates/maestro_bridge.py', import.meta.url))
export async function callWorker(
  action: Operation,
  root: string,
  binding: Binding,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  const env = { ...process.env }
  delete env.LD_LIBRARY_PATH
  delete env.LD_PRELOAD
  if (action !== 'logs' && action !== 'status' && action !== 'offline') {
    if (binding.boot_id !== readCurrentBootId() || binding.start_ticks !== readProcStartTicks(binding.pid))
      throw new InstanceGone('原 Virtuoso 实例已退出或身份已改变，无法恢复设置')
    const instance = registered(binding.instance_id)
    if (
      instance.pid !== binding.pid ||
      instance.port !== binding.port ||
      instance.boot_id !== binding.boot_id ||
      instance.start_ticks !== binding.start_ticks ||
      instance.kind !== binding.kind
    )
      throw Error('Virtuoso 进程身份已变化')
    env.DISPLAY = instance.display
    env.RB_IDENTITY_PATH = instance.identity_path
    env.RB_VIRTUOSO_PID = String(instance.pid)
    env.VB_REMOTE_HOST = env.VB_DAEMON_HOST = instance.host
    env.RB_PORT_OVERRIDE =
      env.RB_PORT =
      env.VB_REMOTE_PORT =
      env.VB_LOCAL_PORT =
      env.NOVOSENSE_BRIDGE_PORT =
        String(instance.port)
    applyManagedXAuthority(env, instance)
  }
  const path = join(root, '.request-' + randomUUID() + '.json')
  const python = env.NOVOSENSE_BASE_DIR ? join(env.NOVOSENSE_BASE_DIR, 'runtime/python/bin/python3') : 'python3.11'
  await writeFile(path, JSON.stringify({ ...binding, ...params, root, action }), { flag: 'wx', mode: 0o600 })
  try {
    const result = await spawnManaged(python, ['-I', '-B', worker, path], {
      env,
      cwd: root,
      signal,
      stdoutLimit: 1024 * 1024,
      maxWallTimeoutMs: action === 'submit' ? 205000 : action === 'result' || action === 'offline' ? 120000 : 60000,
      graceMs: 500,
    }).promise
    if (result.exitCode !== 0 || result.stopReason)
      throw Error('Maestro ' + action + ' ' + (result.stopReason || result.stderrTail.trim().slice(-512) || '执行失败'))
    return JSON.parse(result.stdoutTail.trim().split('\n').at(-1)!)
  } finally {
    await unlink(path)
  }
}
