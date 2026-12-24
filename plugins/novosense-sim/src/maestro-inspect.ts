import { z } from 'zod'
import { probeVirtuosoConnection, type VirtuosoVersion } from './virtuoso-guard.ts'

interface MaestroInspection extends VirtuosoVersion {
  session: string | null
  editing: boolean
  mode: string | null
  policies: Array<{
    test: string | null
    jobType: 'simulation' | 'netlisting'
    name: string
    queue: string
    method: string
    maxJobs: number
    cpuPerJob: number
  }>
  complete: boolean
}

const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .refine((s) => s.trim() === s)
const jobTypes = ['simulation', 'netlisting'] as const
const resource = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number),
  ])
  .pipe(z.number().int().positive())
const policy = z.tuple([name.nullable(), z.enum(jobTypes), name, name, name, resource, resource])
const observation = z.tuple([
  name,
  z.unknown(),
  z.unknown(),
  z.array(name).max(128).nullable(),
  z.array(z.unknown()).max(258).nullable(),
])

/** Only reads an existing, PID-verified CIW. No acquisition, launch or job submission. */
export async function inspectMaestro(options: {
  instanceId: string
  session?: string
  allowedManagedIds: Set<string>
  signal?: AbortSignal
}): Promise<MaestroInspection> {
  const { instanceId, session, allowedManagedIds, signal } = options
  const probe = await probeVirtuosoConnection({ instanceId, allowedManagedIds, signal, maestro: { session } })
  if (!probe.connected || probe.instance_id !== instanceId || !probe.observed) {
    throw new Error(probe.connected ? '无法核验 Virtuoso 版本与实例身份' : probe.detail || '无法连接已选 Virtuoso 实例')
  }
  const result: MaestroInspection = {
    ...probe.observed,
    session: null,
    editing: false,
    mode: null,
    policies: [],
    complete: false,
  }
  const parsed = observation.safeParse(probe.maestro)
  if (!parsed.success) return result
  const [selected, access, mode, tests, rows] = parsed.data
  if (session !== undefined && selected !== session) throw new Error('Maestro 返回的会话与指定会话不符')
  result.session = selected
  // errset returns (nil) for a successful negative read-only check and nil on error.
  result.editing = Array.isArray(access) && access.length === 1 && access[0] === null
  if (mode === 'LSCS' || mode === 'ICRP') result.mode = mode
  const expected = new Set<string>()
  for (const test of [null, ...(tests ?? [])]) {
    for (const kind of jobTypes) expected.add(JSON.stringify([test, kind]))
  }
  let valid = Boolean(tests?.length) && new Set(tests).size === tests?.length
  for (const raw of rows ?? []) {
    const row = policy.safeParse(raw)
    if (!row.success) {
      valid = false
      continue
    }
    const [test, jobType, name, queue, method, maxJobs, cpuPerJob] = row.data
    if (!expected.delete(JSON.stringify([test, jobType]))) valid = false
    result.policies.push({ test, jobType, name, queue, method, maxJobs, cpuPerJob })
  }
  result.complete = valid && expected.size === 0 && result.editing && result.mode !== null
  return result
}
