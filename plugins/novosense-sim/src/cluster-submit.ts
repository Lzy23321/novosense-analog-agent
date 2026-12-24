import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, realpath, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { digest, identifier, loadSite } from './cluster-storage.ts'
import { spawnManaged } from './process.ts'
import { resolveStandaloneSpectre, type SimulationEnvironment } from './sim-environment.ts'
import type { RunRecord } from './spectre.ts'

type SiteData = Awaited<ReturnType<typeof loadSite>>

export interface ClusterTarget {
  cluster_id: string
  account: string
  queue: string
  spectre: string
  cpu_limit: number
  cpu_remaining?: number
  threads: number
  siteKey: string
  inputRoots?: readonly string[]
}

function siteKey(site: SiteData) {
  return digest(JSON.stringify([site.dir, site.config, site.snapshot.revision]))
}

async function programs(site: SiteData, version: string) {
  const { sge_bin, spectre_bins } = site.config
  if (!sge_bin || !spectre_bins || !Object.hasOwn(spectre_bins, version))
    throw Error('请管理员配置 sge_bin 和对应版本的 spectre_bins')
  const qsub = join(sge_bin, 'qsub')
  const spectre = spectre_bins[version]
  for (const path of [qsub, spectre]) {
    await site.checkPath(path, true)
    await access(path, constants.X_OK)
  }
  return { qsub, spectre }
}

export async function prepareCluster(
  environment: SimulationEnvironment,
  input: { queue?: string; account?: string; spectre?: string; threads: number },
  signal: AbortSignal,
  batchScratch?: string,
): Promise<ClusterTarget> {
  signal.throwIfAborted()
  const { username } = userInfo()
  if (!Number.isSafeInteger(input.threads) || input.threads < 1) throw Error('集群线程数必须为正整数')
  if (input.account !== undefined && input.account !== username) throw Error('集群提交仅支持当前 Linux 用户')
  const site = await loadSite()
  const spectre = resolveStandaloneSpectre(site.config, input.spectre)
  if (!spectre) throw Error('请配置 spectre_bins 并明确指定 Spectre 版本')
  await programs(site, spectre)
  const preflight = await environment.query(
    { action: 'preflight', engine: 'spectre', account: username, queue: input.queue, spectre, threads: input.threads },
    undefined,
    signal,
  )
  signal.throwIfAborted()
  const selected = preflight.partitions.find((p) => p.name === preflight.selected_queue)
  if (
    preflight.cluster_id !== site.config.cluster_id ||
    preflight.revision !== site.snapshot.revision ||
    preflight.account !== username ||
    preflight.quota_source !== 'live' ||
    selected?.state !== 'ready' ||
    !selected.cpu_limit
  ) {
    const reasons = new Set(preflight.partitions.flatMap((p) => p.reasons))
    throw Error(`集群预检未通过，${preflight.status} ${[...reasons].join(', ')}`)
  }
  const target = {
    cluster_id: preflight.cluster_id,
    account: username,
    queue: selected.name,
    spectre,
    cpu_limit: selected.cpu_limit,
    cpu_remaining: selected.cpu_remaining,
    threads: input.threads,
    siteKey: siteKey(site),
  }
  if (!batchScratch) return Object.freeze(target)
  const roots = await verifiedRoots(site, target)
  await sharedPath(batchScratch, roots)
  return Object.freeze({ ...target, inputRoots: Object.freeze(inputRoots(site, roots)) })
}

async function verifiedRoots(site: SiteData, target: ClusterTarget) {
  const fingerprint = site.snapshot.partitions.find((p) => p.name === target.queue)?.fingerprint
  const now = Date.now()
  return (await site.compatibility())
    .filter(
      (r) =>
        r.partition === target.queue &&
        r.fingerprint === fingerprint &&
        !r.ic &&
        !r.isr &&
        r.spectre === target.spectre &&
        Date.parse(r.verified_at) <= now &&
        now < Date.parse(r.valid_until),
    )
    .map((r) => r.shared_root)
}

const localPath = /^\/(?:tmp|var\/tmp|dev|proc|sys|run)(?:\/|$)/

function inputRoots(site: SiteData, roots: string[]) {
  return [...new Set([...roots, ...(site.config.shared_roots ?? [])])].filter((root) => !localPath.test(root))
}

export class ClusterInputError extends Error {
  constructor(readonly description: string, readonly path: string, readonly actual?: string) {
    super(description + ' ' + path + (actual ? ' → ' + actual : ''))
  }
}

async function sharedPath(path: string, roots: readonly string[]) {
  const allowed = (p: string) =>
    !localPath.test(p) && !/[\x00-\x1f]/.test(p) && roots.some((root) => p === root || p.startsWith(root + '/'))
  if (!isAbsolute(path) || path !== resolve(path) || !allowed(path)) throw new ClusterInputError('未验证的共享路径', path)
  const actual = await realpath(path)
  if (!allowed(actual)) throw new ClusterInputError('软链接指向未验证的共享路径', path, actual)
  return actual
}

export async function checkClusterSource(path: string, roots: readonly string[]) {
  await sharedPath(path, roots)
  await sharedPath(dirname(path), roots)
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

// A matching hash alone does not prove every directive was covered by the preparation scan.
function checkDirectives(data: Buffer, path: string, record: RunRecord, files: Map<string, string>) {
  const source = data.toString('utf8').replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
  const bases = [dirname(path), dirname(record.source_netlist ?? record.paths.input_scs), record.paths.heavy_dir]
  for (const match of source.matchAll(
    /^[ \t]*((?:[\w]+_)?include|\.(?:inc(?:lude)?|lib)|[`#]include)\b([^\r\n]*)/gim,
  )) {
    const name = match[1].toLowerCase()
    const value = /^[ \t]+(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(match[2])
    const file = value && (value[1] ?? value[2] ?? value[3])
    if (
      (name !== 'include' && name !== 'ahdl_include') ||
      !file ||
      /[\\$`]|^~/.test(file) ||
      !bases.some((base) => files.has(resolve(base, file)))
    )
      throw new ClusterInputError('网表含未追踪的依赖指令', path)
  }
}

async function checkInputs(
  record: RunRecord,
  roots: readonly string[],
  signal: AbortSignal,
  phase: 'staging' | 'submission',
) {
  if (record.dependencies_truncated !== false) throw Error('集群仿真不接受截断的依赖清单')
  const files = new Map([[record.paths.input_scs, record.input_sha256]])
  for (const dep of record.dependencies) {
    if (dep.status !== 'ok' || !dep.sha256 || (files.has(dep.path) && files.get(dep.path) !== dep.sha256))
      throw new ClusterInputError('依赖未知或指纹冲突', dep.path)
    files.set(dep.path, dep.sha256)
  }
  const checks: string[] = []
  for (const [path, expected] of files) {
    signal.throwIfAborted()
    // During staging only the newly allocated snapshot comes from the already verified scratch.
    // At submission revalidate every path against fresh site evidence, including the snapshot.
    const actual = phase === 'staging' && path === record.paths.input_scs
      ? await realpath(path)
      : await sharedPath(path, roots)
    if (path === record.paths.input_scs && path !== actual) throw Error('网表快照不能是软链接')
    const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new ClusterInputError('网表或依赖超出完整扫描范围', path)
      if ((await realpath('/proc/self/fd/' + file.fd)) !== actual) throw new ClusterInputError('读取时共享路径已变更', path)
      const data = await file.readFile({ signal })
      if (createHash('sha256').update(data).digest('hex') !== expected) throw new ClusterInputError('网表或依赖指纹已变更', path)
      checkDirectives(data, path, record, files)
      checks.push(quote(expected + '  ' + path))
    } finally {
      await file.close()
    }
  }
  // Shared files can change while queued. Verify again on the execution node.
  return `printf '%s\\n' ${checks.join(' ')} | /usr/bin/sha256sum --check --status`
}

function validateArguments(record: RunRecord, target: ClusterTarget) {
  const { heavy_dir, input_scs, raw_dir, log_path } = record.paths
  if (
    record.execution !== 'cluster' ||
    record.status !== 'running' ||
    record.threads !== target.threads ||
    record.spectre !== target.spectre ||
    (record.queue !== undefined && record.queue !== target.queue) ||
    record.eda_env_script ||
    record.eda_profile ||
    record.extra_args.length ||
    basename(heavy_dir) !== record.run_id ||
    input_scs !== join(heavy_dir, 'input.scs') ||
    raw_dir !== join(heavy_dir, 'spectre.raw') ||
    log_path !== join(heavy_dir, 'spectre.out')
  )
    throw Error('集群运行单与预检目标或受管路径不符')

  // Only accept the prepared CLI. In particular no duplicate thread, script or output options.
  const args = record.spectre_args
  const solver = /^\+(?:aps|preset=(?:ax|cx|mx))$/.test(args[0]) ? 1 : 0
  const expected = [
    '+mt=' + target.threads,
    ...(record.source_netlist ? ['-I' + dirname(record.source_netlist)] : []),
    '-format',
    identifier.parse(record.output_format),
    '-raw',
    raw_dir,
    '=log',
    log_path,
    input_scs,
  ]
  if (args.length !== expected.length + solver || expected.some((arg, i) => args[i + solver] !== arg))
    throw Error('集群 Spectre 参数或 +mt 线程数不符')
}

export async function checkClusterDeck(record: RunRecord, target: ClusterTarget, signal: AbortSignal) {
  validateArguments(record, target)
  await checkInputs(record, target.inputRoots ?? [], signal, 'staging')
}

function wallTime(seconds = 0) {
  if (seconds === 0) return []
  const total = Math.ceil(seconds)
  if (total <= 0 || !Number.isSafeInteger(total)) throw Error('无效的 timeout_sec')
  const time = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
  return ['-l', 'h_rt=' + time]
}

export async function submitCluster(
  target: ClusterTarget,
  record: RunRecord,
  tag: string,
  signal: AbortSignal,
  persistIntent: () => Promise<void>,
): Promise<string | undefined> {
  signal.throwIfAborted()
  const { username, uid, homedir } = userInfo()
  const site = await loadSite()
  if (siteKey(site) !== target.siteKey || target.account !== username || site.config.cluster_id !== target.cluster_id)
    throw Error('预检后站点配置或账号发生变化')
  identifier.parse(tag)
  validateArguments(record, target)
  const { heavy_dir, raw_dir, log_path } = record.paths
  const roots = await verifiedRoots(site, target)
  const cwd = await sharedPath(heavy_dir, roots)
  const info = await lstat(cwd)
  if (cwd !== heavy_dir || !info.isDirectory() || info.uid !== uid || info.mode & 0o077)
    throw Error('集群运行目录必须是本人私有的真实目录')
  const dependencies = inputRoots(site, roots)
  if (record.source_netlist) await checkClusterSource(record.source_netlist, dependencies)
  const checks = await checkInputs(record, dependencies, signal, 'submission')
  const { qsub, spectre } = await programs(site, target.spectre)
  const log = join(cwd, 'qsub.log')
  for (const path of [raw_dir, log_path, log]) {
    const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (exists) throw Error('拒绝覆盖既有集群输出 ' + path)
  }
  const args = [
    '-b',
    'y',
    '-V',
    '-wd',
    cwd,
    '-q',
    target.queue,
    ...(target.threads > 1 ? ['-pe', 'smp', String(target.threads)] : []),
    ...wallTime(record.timeout_sec),
    '-N',
    tag,
    '-j',
    'y',
    '-o',
    log,
    '/bin/bash ./cluster-run.sh',
  ]
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    HOME: homedir,
    USER: username,
    LOGNAME: username,
  }
  for (const key of ['CDS_LIC_FILE', 'LM_LICENSE_FILE']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const command = [spectre, ...record.spectre_args].map(quote).join(' ')
  const script = `#!/bin/bash\nset -euo pipefail\numask 077\ncd -- ${quote(cwd)}\n${checks}\nexec ${command}\n`
  await writeFile(join(cwd, 'cluster-run.sh'), script, { mode: 0o700, flag: 'wx', signal })
  signal.throwIfAborted()

  // Finish NFS validation before starting the submission time window.
  await persistIntent()
  signal.throwIfAborted()
  // From this point even an error or abort can mean a job was enqueued. Never resubmit.
  try {
    const result = await spawnManaged(qsub, args, {
      cwd,
      env,
      signal,
      maxWallTimeoutMs: 10_000,
      pollIntervalMs: 100,
      graceMs: 150,
      stdoutLimit: 4096,
    }).promise
    if (result.exitCode !== 0 || result.stopReason || result.stderrTail || signal.aborted) return undefined
    const receipt = /^Your job ([1-9]\d{0,9}) \("([^"\r\n]+)"\) has been submitted(?:\r?\n)?$/.exec(result.stdoutTail)
    return receipt?.[2] === tag && Number(receipt[1]) < 0xffffffff ? receipt[1] : undefined
  } catch {
    return undefined
  }
}
