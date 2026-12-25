import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath, rename, unlink } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { lookupUid, siteAdminGroup, siteAdmins } from './cluster-admin-group.ts'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const identifier = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/)
const absolute = z
  .string()
  .regex(/^\/[^\x00-\x1f]+$/)
  .refine((s) => resolve(s) === s)
const positive = z.number().int().positive()
const header = { schema_version: z.literal(1), cluster_id: identifier }
const site = z.object({
  ...header,
  slurm_bin: absolute,
  fsquota: absolute,
  sge_bin: absolute.optional(),
  spectre_bins: z.record(z.string().regex(/^SPECTRE\d{3}$/), absolute).optional(),
  shared_roots: z.array(absolute).optional(),
})
export type Site = z.infer<typeof site>
const node = z.object({
  name: identifier,
  cpus: positive,
  memory_mb: positive,
  features: z.string().regex(/^[^|\r\n]*$/),
})
export type ClusterNode = z.infer<typeof node>
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const unique = (entries: { name: string }[]) => new Set(entries.map((e) => e.name)).size === entries.length
export function fingerprint(nodes: ClusterNode[]) {
  return digest(
    [...nodes]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((n) => [n.name, n.cpus, n.memory_mb, n.features].join('|'))
      .join('\n'),
  )
}
const partition = z
  .object({ name: identifier, nodes: z.array(node).nonempty().refine(unique), fingerprint: hash })
  .refine((p) => p.fingerprint === fingerprint(p.nodes))
const topology = z.object({
  ...header,
  updated_at: z.iso.datetime(),
  source_host: identifier,
  revision: positive,
  partitions: z.array(partition).nonempty().refine(unique),
})
const evidence = { verified_at: z.iso.datetime(), valid_until: z.iso.datetime() }
const records = <T extends z.ZodType>(row: T) => z.object({ ...header, records: z.array(row) })
const compatibility = records(
  z.object({
    ...evidence,
    partition: identifier,
    fingerprint: hash,
    shared_root: absolute,
    spectre: identifier,
    ic: identifier.optional(),
    isr: identifier.optional(),
  }),
)
const mode = z.enum(['LSCS', 'ICRP'])
const capabilities = records(
  z.object({ ...evidence, ic: identifier, isr: identifier, version: z.string().min(1).optional(), install_root: absolute.optional(), mode, functions: z.array(identifier).nonempty() }),
)
const policies = records(
  z.object({
    ...evidence,
    partition: identifier,
    mode,
    method: z.enum(['LBS', 'Command']),
    name: z.string().min(1).max(128),
    max_jobs: positive,
    cpu_per_job: positive,
  }),
)
export const quotaRow = z.object({ name: identifier, allowed: z.boolean().nullable(), cpu_limit: positive.nullable(), unlimited: z.boolean().optional() })
const personal = z.object({
  ...header,
  uid: z.number().int(),
  host: identifier,
  account: identifier,
  revision: positive,
  updated_at: z.iso.datetime(),
  partitions: z.array(quotaRow).refine(unique),
})
export type Personal = z.infer<typeof personal>
const prefs = z.object({ ...header, preferred_queue: identifier.optional(), account: identifier.optional() })

async function read<T>(path: string, schema: z.ZodType<T>, trusted: (st: Stats) => boolean) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await file.stat()
    if (!st.isFile() || st.nlink !== 1 || st.size > 8_388_608 || !trusted(st)) throw Error('文件权限或大小异常 ' + path)
    const result = schema.safeParse(JSON.parse(await file.readFile('utf8')))
    if (!result.success) throw Error('不支持的版本或数据格式 ' + path)
    return result.data
  } finally {
    await file.close()
  }
}
function missing(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  return undefined
}

export async function loadSite() {
  const dir = process.env.NOVOSENSE_SIMULATION_DIR ?? ''
  if (!dir || !isAbsolute(dir) || (await realpath(dir)) !== dir)
    throw Error('请管理员配置站点共享 simulation 目录，禁止使用软链接')
  const parent = await lstat(dirname(dir))
  const group = await siteAdminGroup()
  const admins = group ? [...group.users.values()] : await Promise.all(siteAdmins().map(lookupUid))
  if (!admins.length) admins.push(parent.uid)
  const trusted = (st: Stats) =>
    admins.includes(st.uid) &&
    !(st.mode & 2) &&
    (!(st.mode & 0o020) || group?.gid === st.gid) &&
    (!group || (group.gid === st.gid && (!st.isDirectory() || !!(st.mode & 0o2000))))
  function assertSoftwareMode(st: Stats, part: string, isDir: boolean, underStickyWorld: boolean) {
    if (underStickyWorld && st.uid !== 0 && !admins.includes(st.uid)) throw Error('不可信的站点权限 ' + part)
    if (isDir && st.uid === 0 && (st.mode & 0o1002) === 0o1002) return
    if (st.mode & 2 || (st.mode & 0o020 && st.gid !== 0 && group?.gid !== st.gid))
      throw Error('不可信的站点权限 ' + part)
  }
  async function checkSoftwarePath(targetPath: string) {
    if (!isAbsolute(targetPath) || targetPath === '/') throw Error('不可信的站点路径 ' + targetPath)
    assertSoftwareMode(await lstat('/'), '/', true, false)
    const ancestors: Array<{ path: string; stickyWorld: boolean }> = [{ path: '/', stickyWorld: false }]
    const pending = targetPath.split('/').filter(Boolean)
    let hops = 0
    let verifiedLeaf = false
    while (pending.length) {
      const seg = pending.shift()!
      verifiedLeaf = false
      if (seg === '.') continue
      if (seg === '..') {
        if (ancestors.length > 1) ancestors.pop()
        continue
      }
      const parent = ancestors[ancestors.length - 1]
      const next = parent.path === '/' ? '/' + seg : parent.path + '/' + seg
      const st = await lstat(next)
      if (st.isSymbolicLink()) {
        if (parent.stickyWorld && st.uid !== 0 && !admins.includes(st.uid))
          throw Error('不可信的站点权限 ' + next)
        if (++hops > 16) throw Error('不可信的站点路径 ' + next)
        const link = await readlink(next)
        if (!link) throw Error('不可信的站点路径 ' + next)
        if (link.startsWith('/')) ancestors.length = 1
        pending.unshift(...link.split('/').filter(Boolean))
        continue
      }
      const isLeaf = pending.length === 0
      if (isLeaf ? !st.isFile() || !(st.mode & 0o111) : !st.isDirectory())
        throw Error('不可信的站点路径 ' + next)
      assertSoftwareMode(st, next, !isLeaf, parent.stickyWorld)
      if (isLeaf) {
        verifiedLeaf = true
      } else {
        ancestors.push({ path: next, stickyWorld: st.uid === 0 && (st.mode & 0o1002) === 0o1002 })
      }
    }
    if (!verifiedLeaf) throw Error('不可信的站点路径 ' + targetPath)
  }
  async function checkPath(path: string, executable = false) {
    if (executable) return checkSoftwarePath(path)
    for (let part = path; part !== '/'; part = dirname(part)) {
      const stat = await lstat(part)
      if (!stat.isDirectory()) throw Error('不可信的站点路径 ' + part)
      if (stat.uid === 0 && stat.mode & 0o1000) continue
      if (
        (stat.uid !== 0 && !admins.includes(stat.uid)) ||
        stat.mode & 2 ||
        (stat.mode & 0o020 && stat.gid !== 0 && group?.gid !== stat.gid)
      )
        throw Error('不可信的站点权限 ' + part)
    }
  }
  await checkPath(dir)
  if (!trusted(parent) || !trusted(await lstat(dir))) throw Error('共享目录属主或写入权限异常')
  const config = await read(join(dir, 'site-config.json'), site, trusted)
  async function load<T extends { cluster_id: string }>(name: string, schema: z.ZodType<T>) {
    const data = await read(join(dir, name + '.json'), schema, trusted)
    if (data.cluster_id !== config.cluster_id) throw Error('站点不匹配 ' + name)
    return data
  }
  const snapshot = await load('cluster-topology', topology)
  // A missing evidence file means no verified combinations. Invalid data must not be ignored.
  const rows = async <T>(file: string, schema: z.ZodType<{ cluster_id: string; records: T[] }>) =>
    (await load(file, schema).catch(missing))?.records ?? []
  return {
    dir,
    config,
    snapshot,
    checkPath,
    compatibility: () => rows('eda-compatibility', compatibility),
    capabilities: () => rows('maestro-capabilities', capabilities),
    policies: () => rows('job-policies', policies),
  }
}

export async function privateStore(siteDir: string, cluster_id: string, requestedAccount?: string) {
  const home = process.env.DSH_HOME
  if (!home || !isAbsolute(home)) throw Error('缺少 DSH_HOME')
  const { uid, username } = userInfo()
  const homeInfo = await lstat(home)
  if (!homeInfo.isDirectory() || homeInfo.uid !== uid || homeInfo.mode & 0o022)
    throw Error('DSH_HOME 目录的属主或权限异常')
  const safe = (st: Stats) => st.uid === uid && (st.mode & 0o777) === 0o600
  async function ensure(path: string) {
    await mkdir(path, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
    const st = await lstat(path)
    if (!st.isDirectory() || st.uid !== uid || st.mode & 0o077) throw Error('个人仿真目录须为本人私有目录')
  }
  const root = join(home, 'simulation')
  await ensure(root)
  const pref = await read(join(root, 'user-preferences.json'), prefs, safe).catch(missing)
  const preferences = pref?.cluster_id === cluster_id ? pref : undefined
  const account = identifier.parse(requestedAccount ?? preferences?.account ?? username)
  const identity = { cluster_id, uid, host: hostname(), account }
  const key = digest(JSON.stringify([siteDir, identity]))
  const dir = join(root, key)
  await ensure(dir)
  const path = join(dir, 'user-resources.json')
  async function cached() {
    const old = await read(path, personal, safe).catch(missing)
    if (old && Object.entries(identity).some(([k, v]) => old[k as keyof Personal] !== v))
      throw Error('个人配额缓存身份不匹配')
    return old
  }
  return {
    key,
    identity,
    preferred: preferences?.preferred_queue,
    cached,
    async save(data: Personal) {
      const prior = await cached() // refuse overwriting newer schemas or links, even on forced refresh
      if (
        prior &&
        prior.revision === data.revision &&
        Date.parse(prior.updated_at) <= Date.parse(data.updated_at) &&
        Date.parse(data.updated_at) - Date.parse(prior.updated_at) < 86_400_000 &&
        JSON.stringify(prior.partitions) === JSON.stringify(data.partitions)
      )
        return
      const temp = join(dir, '.' + randomUUID())
      const file = await open(temp, 'wx', 0o600)
      try {
        try {
          await file.writeFile(JSON.stringify(personal.parse(data)) + '\n')
        } finally {
          await file.close()
        }
        await rename(temp, path)
      } finally {
        await unlink(temp).catch(missing)
      }
    },
  }
}
