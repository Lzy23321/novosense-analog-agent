import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { arch, release, type as osType } from 'node:os'
import { join } from 'node:path'
import { MAX_LOG_TAIL_CHARS } from '../shared/constants.ts'
import type { DiagnosticsSnapshot, Identity } from '../shared/types.ts'
import { codeIs } from './errors.ts'
import { collectRuntimeSecrets, scrubSecrets } from './redact.ts'

const MAX_READ_BYTES = 256 * 1024

async function readSafeText(
  filePath: string,
  expectedUid?: number,
  warn?: (msg: string) => void,
  dropPartialFirstLine = false,
): Promise<string> {
  try {
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await handle.stat()
      if (!st.isFile() || st.size === 0) return ''
      if (expectedUid !== undefined && st.uid !== expectedUid) return ''
      const readSize = Math.min(st.size, MAX_READ_BYTES)
      const offset = Math.max(0, st.size - readSize)
      const buffer = Buffer.alloc(readSize)
      let total = 0
      while (total < readSize) {
        const { bytesRead } = await handle.read(buffer, total, readSize - total, offset + total)
        if (!bytesRead) break
        total += bytesRead
      }
      let text = buffer.subarray(0, total).toString('utf8')
      if (dropPartialFirstLine && offset > 0) {
        const nl = text.indexOf('\n')
        text = nl >= 0 ? text.slice(nl + 1) : ''
      }
      return text
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!codeIs(error, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP')) {
      warn?.('读取诊断文件失败：' + filePath + ' (' + String(error) + ')')
    }
    return ''
  }
}

async function readRuntimeLogRaw(identity: Identity, warn?: (msg: string) => void): Promise<string> {
  const runtimeDir = join('/tmp', 'novalab-' + identity.username)
  try {
    const st = await lstat(runtimeDir)
    if (!st.isDirectory() || st.uid !== identity.uid) return ''
  } catch (error) {
    if (!codeIs(error, 'ENOENT', 'EACCES', 'EPERM')) {
      warn?.('检查运行态日志目录失败：' + String(error))
    }
    return ''
  }
  return readSafeText(join(runtimeDir, 'dsh.log'), identity.uid, warn, true)
}

function trimLogTail(scrubbed: string): string {
  if (!scrubbed) return ''
  const lines = scrubbed.trimEnd().split(/\r?\n/).slice(-40)
  let tail = lines.join('\n')
  if (tail.length > MAX_LOG_TAIL_CHARS) {
    tail = tail.slice(-MAX_LOG_TAIL_CHARS)
    const nl = tail.indexOf('\n')
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1)
  }
  return tail
}

async function readInstalledPlugins(dshHome: string | undefined, warn?: (msg: string) => void): Promise<string[]> {
  if (!dshHome) return []
  const raw = await readSafeText(join(dshHome, 'profiles', 'web', 'package.json'), undefined, warn)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []
    const dsh = 'dsh' in parsed ? parsed.dsh : undefined
    const profile = dsh && typeof dsh === 'object' && 'profile' in dsh ? dsh.profile : undefined
    const bundles = profile && typeof profile === 'object' && 'bundles' in profile ? profile.bundles : undefined
    if (!Array.isArray(bundles)) return []
    return bundles.filter((item): item is string => typeof item === 'string').slice(0, 64)
  } catch (error) {
    warn?.('解析已安装插件清单失败：' + String(error))
    return []
  }
}

async function readVersions(baseDir: string | undefined, warn?: (msg: string) => void): Promise<{ product: string; dshVersion: string }> {
  let dshVersion = '0.2.3-alpha.4'
  let product = 'NovaLab'
  if (baseDir) {
    const lock = await readSafeText(join(baseDir, 'manifest', 'versions.lock.yaml'), undefined, warn)
    const dshMatch = /^dsh:\s*["']?([^"'\n]+)["']?/m.exec(lock)
    if (dshMatch?.[1]) dshVersion = dshMatch[1].trim()
    const marker = await readSafeText(join(baseDir, 'manifest', 'BASE_MARKER'), undefined, warn)
    const releaseMatch = /^release_id=(.+)$/m.exec(marker)
    if (releaseMatch?.[1]) product = 'NovaLab ' + releaseMatch[1].trim()
  }
  return { product, dshVersion }
}

export async function collectDiagnostics(
  identity: Identity,
  options: { dshHome?: string; baseDir?: string; env?: NodeJS.ProcessEnv; warn?: (msg: string) => void } = {},
): Promise<DiagnosticsSnapshot> {
  const env = options.env ?? process.env
  const dshHome = options.dshHome ?? env.DSH_HOME
  const baseDir = options.baseDir ?? env.NOVOSENSE_BASE_DIR
  const warn = options.warn
  const [secrets, versions, plugins, rawLog] = await Promise.all([
    collectRuntimeSecrets(dshHome, env, warn),
    readVersions(baseDir, warn),
    readInstalledPlugins(dshHome, warn),
    readRuntimeLogRaw(identity, warn),
  ])
  // Always scrub full log buffer BEFORE slicing to avoid splitting secrets across boundaries.
  const logTail = trimLogTail(scrubSecrets(rawLog, secrets))
  return {
    product: versions.product,
    dshVersion: versions.dshVersion,
    os: `${osType()} ${release()} (${arch()})`,
    nodeVersion: process.version,
    plugins,
    logTail,
    collectedAt: new Date().toISOString(),
  }
}
