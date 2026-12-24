import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync , readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DEFAULT_EDA_SCRIPTS } from './paths.ts'

export type EdaProfileSource =
  | 'explicit_param'
  | 'project_file'
  | 'env_profile'
  | 'legacy_script'
  | 'auto_detect'
  | 'none'

export interface ResolvedEdaProfile {
  readonly name?: string            // named profile e.g. "ic618"
  readonly scriptPath?: string      // canonical realpath of readable regular file
  readonly key: string              // stable pool key: e.g. "profile:ic618:<realpath>" | "script:<realpath>" | "default"
  readonly source: EdaProfileSource
}

export interface ResolveEdaProfileOptions {
  readonly profileName?: string     // explicit tool param eda_profile
  readonly explicitScript?: string  // legacy explicit eda_env_script (only when no profile requested)
  readonly workspaceDir?: string    // authorized workspace root for .novalab/eda-profile
  readonly env?: NodeJS.ProcessEnv
}

export const EDA_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

const PROJECT_PROFILE_MAX_BYTES = 256
const FORBIDDEN_SCRIPT_PATH_RE = /[\0\r\n$`;&|<>()'"\\*?[\]{}!#~]/

function assertValidProfileName(name: string, context: string): string {
  if (!EDA_PROFILE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid EDA profile name ${JSON.stringify(name)} in ${context}: must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/`,
    )
  }
  return name
}

function assertSafeProfileScriptSyntax(rawPath: string, context: string): void {
  if (!rawPath || !isAbsolute(rawPath)) {
    throw new Error(`Invalid EDA profile script path in ${context}: must be an absolute path`)
  }
  if (FORBIDDEN_SCRIPT_PATH_RE.test(rawPath)) {
    throw new Error(
      `Invalid EDA profile script path in ${context}: contains forbidden shell metacharacters or control characters`,
    )
  }
}

function assertSafeDirectoryChain(startDir: string, context: string): void {
  let dir = startDir
  for (let hops = 0; hops < 64; hops++) {
    const st = statSync(dir)
    if (!st.isDirectory()) {
      throw new Error(`Invalid EDA profile parent directory in ${context}: ${dir} is not a directory`)
    }
    const worldWritable = (st.mode & 0o002) !== 0
    const sticky = (st.mode & 0o1000) !== 0
    if (worldWritable && !sticky) {
      throw new Error(
        `Refusing EDA profile script in ${context}: parent directory is world-writable without sticky bit: ${dir}`,
      )
    }
    const parent = dirname(dir)
    if (parent === dir) return
    dir = parent
  }
  throw new Error(`Directory chain too deep while validating EDA profile in ${context}`)
}

function validateProfileScriptPath(rawPath: string, profileName: string): string {
  const context = `profile "${profileName}"`
  assertSafeProfileScriptSyntax(rawPath, context)

  // Walk EVERY path component from '/' with lstatSync + readlinkSync so symlinks in parent
  // directories pointing through intermediate world-writable directories can never be bypassed.
  const MAX_SYMLINK_HOPS = 40
  let totalHops = 0
  let remaining = resolve(rawPath).split('/').filter(Boolean)
  let resolvedPrefix = '/'
  while (remaining.length > 0) {
    const seg = remaining.shift()!
    const nextPath = resolvedPrefix === '/' ? `/${seg}` : `${resolvedPrefix}/${seg}`
    const isFinal = remaining.length === 0
    assertSafeProfileScriptSyntax(nextPath, context)
    let lst
    try {
      lst = lstatSync(nextPath)
    } catch (err) {
      throw new Error(
        `EDA profile "${profileName}" script does not exist or cannot be resolved: ${rawPath}`,
        { cause: err },
      )
    }
    if (lst.isSymbolicLink()) {
      totalHops += 1
      if (totalHops > MAX_SYMLINK_HOPS) {
        throw new Error(`EDA profile "${profileName}" script exceeded symlink limit or contains a loop: ${rawPath}`)
      }
      let target: string
      try {
        target = readlinkSync(nextPath)
      } catch (err) {
        throw new Error(`EDA profile "${profileName}" symlink cannot be read: ${nextPath}`, { cause: err })
      }
      const expanded = resolve(resolvedPrefix, target)
      remaining = [...expanded.split('/').filter(Boolean), ...remaining]
      resolvedPrefix = '/'
      continue
    }
    if (!isFinal) {
      if (!lst.isDirectory()) {
        throw new Error(`EDA profile "${profileName}" parent is not a directory: ${nextPath}`)
      }
      if ((lst.mode & 0o002) !== 0 && (lst.mode & 0o1000) === 0) {
        throw new Error(`Refusing parent directory that is world-writable without sticky bit in ${context}: ${nextPath}`)
      }
    }
    resolvedPrefix = nextPath
  }
  const current = resolvedPrefix

  let realPath: string
  try {
    realPath = realpathSync(current)
  } catch (err) {
    throw new Error(
      `EDA profile "${profileName}" script does not exist or cannot be resolved: ${rawPath}`,
      { cause: err },
    )
  }
  assertSafeProfileScriptSyntax(realPath, `${context} (resolved)`)
  assertSafeDirectoryChain(dirname(realPath), context)

  let st
  try {
    st = statSync(realPath)
  } catch (err) {
    throw new Error(`EDA profile "${profileName}" script cannot be inspected: ${realPath}`, { cause: err })
  }
  if (!st.isFile()) {
    throw new Error(`EDA profile "${profileName}" script must be a regular file: ${realPath}`)
  }
  if ((st.mode & 0o002) !== 0) {
    throw new Error(`Refusing world-writable EDA profile "${profileName}" script: ${realPath}`)
  }
  try {
    accessSync(realPath, constants.R_OK)
  } catch (err) {
    throw new Error(`EDA profile "${profileName}" script is not readable: ${realPath}`, { cause: err })
  }

  return realPath
}

function tryReadableCanonicalFile(filePath: string): string | undefined {
  try {
    accessSync(filePath, constants.R_OK)
    const real = realpathSync(filePath)
    if (!statSync(real).isFile()) return undefined
    accessSync(real, constants.R_OK)
    return real
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ELOOP') {
      return undefined
    }
    console.warn(`[novosense-sim] Unexpected error probing EDA script ${filePath}:`, err)
    return undefined
  }
}

export function parseEdaProfilesMap(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>()
  const trimmed = raw?.trim()
  if (!trimmed) return map

  for (const part of trimmed.split(',')) {
    const entry = part.trim()
    if (!entry) continue
    const eq = entry.indexOf('=')
    if (eq <= 0) {
      throw new Error(`Invalid NOVOSENSE_EDA_PROFILES entry ${JSON.stringify(entry)}: expected "name=/abs/path"`)
    }
    const name = assertValidProfileName(entry.slice(0, eq).trim(), 'NOVOSENSE_EDA_PROFILES')
    if (map.has(name)) {
      throw new Error(`Duplicate EDA profile name "${name}" in NOVOSENSE_EDA_PROFILES`)
    }
    const scriptPath = entry.slice(eq + 1).trim()
    assertSafeProfileScriptSyntax(scriptPath, `NOVOSENSE_EDA_PROFILES entry "${name}"`)
    map.set(name, scriptPath)
  }

  return map
}

export function listConfiguredEdaProfiles(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...parseEdaProfilesMap(env.NOVOSENSE_EDA_PROFILES).keys()]
}

export function readProjectEdaProfileName(workspaceDir: string | undefined): string | undefined {
  const ws = workspaceDir?.trim()
  if (!ws) return undefined

  const novalabDir = join(resolve(ws), '.novalab')
  let dirStat
  try {
    dirStat = lstatSync(novalabDir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory .novalab in workspace: ${novalabDir}`)
  }

  let dirFd: number
  try {
    dirFd = openSync(novalabDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new Error(`Refusing symlink or replaced .novalab directory in workspace: ${novalabDir}`, { cause: err })
    }
    throw err
  }

  try {
    const pinnedPath = `/proc/self/fd/${dirFd}/eda-profile`
    let fileFd: number
    try {
      fileFd = openSync(pinnedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      if (code === 'ELOOP') {
        throw new Error(`Refusing symlink .novalab/eda-profile in workspace: ${join(novalabDir, 'eda-profile')}`, { cause: err })
      }
      throw err
    }

    try {
      const st = fstatSync(fileFd)
      if (!st.isFile()) {
        throw new Error(`Project .novalab/eda-profile must be a regular file: ${join(novalabDir, 'eda-profile')}`)
      }
      if (st.size > PROJECT_PROFILE_MAX_BYTES) {
        throw new Error(
          `Project .novalab/eda-profile exceeds ${PROJECT_PROFILE_MAX_BYTES} bytes (${st.size} bytes)`,
        )
      }
      const buf = Buffer.alloc(PROJECT_PROFILE_MAX_BYTES + 1)
      let total = 0
      while (total < buf.length) {
        const n = readSync(fileFd, buf, total, buf.length - total, null)
        if (n === 0) break
        total += n
      }
      if (total > PROJECT_PROFILE_MAX_BYTES) {
        throw new Error(`Project .novalab/eda-profile exceeds ${PROJECT_PROFILE_MAX_BYTES} bytes`)
      }
      const text = buf.subarray(0, total).toString('utf8')
      if (text.includes('\0')) {
        throw new Error('Project .novalab/eda-profile contains NUL byte')
      }
      const nonEmptyLines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      if (nonEmptyLines.length === 0) {
        throw new Error('Project .novalab/eda-profile is empty; expected a single profile name')
      }
      if (nonEmptyLines.length > 1) {
        throw new Error('Project .novalab/eda-profile must contain a single profile name')
      }
      return assertValidProfileName(nonEmptyLines[0], '.novalab/eda-profile')
    } finally {
      closeSync(fileFd)
    }
  } finally {
    closeSync(dirFd)
  }
}

export function resolveEdaProfile(options: ResolveEdaProfileOptions = {}): ResolvedEdaProfile {
  const env = options.env ?? process.env
  const profilesMap = parseEdaProfilesMap(env.NOVOSENSE_EDA_PROFILES)

  let requestedName: string | undefined
  let requestedSource: 'explicit_param' | 'project_file' | 'env_profile' | undefined

  const explicitParam = options.profileName?.trim()
  if (explicitParam) {
    requestedName = assertValidProfileName(explicitParam, 'eda_profile parameter')
    requestedSource = 'explicit_param'
  } else {
    const projectProfile = readProjectEdaProfileName(options.workspaceDir)
    if (projectProfile) {
      requestedName = projectProfile
      requestedSource = 'project_file'
    } else {
      const envProfile = env.NOVOSENSE_EDA_PROFILE?.trim()
      if (envProfile) {
        requestedName = assertValidProfileName(envProfile, 'NOVOSENSE_EDA_PROFILE')
        requestedSource = 'env_profile'
      }
    }
  }

  if (requestedName && requestedSource) {
    if (profilesMap.size === 0) {
      throw new Error(
        `EDA profile "${requestedName}" was requested (${requestedSource}), but NOVOSENSE_EDA_PROFILES is not configured`,
      )
    }
    const configuredPath = profilesMap.get(requestedName)
    if (!configuredPath) {
      const available = [...profilesMap.keys()].join(', ')
      throw new Error(
        `Unknown EDA profile "${requestedName}" (${requestedSource}). Configured profiles: ${available}`,
      )
    }
    const scriptPath = validateProfileScriptPath(configuredPath, requestedName)
    return {
      name: requestedName,
      scriptPath,
      key: `profile:${requestedName}:${scriptPath}`,
      source: requestedSource,
    }
  }

  const directScript = options.explicitScript?.trim()
  if (directScript) {
    const abs = resolve(directScript)
    const canonical = tryReadableCanonicalFile(abs)
    if (!canonical) {
      throw new Error(`EDA environment script is not readable: ${abs}`)
    }
    return {
      scriptPath: canonical,
      key: `script:${canonical}`,
      source: 'legacy_script',
    }
  }

  const envScript = env.NOVOSENSE_EDA_ENV_SCRIPT?.trim()
  if (envScript) {
    const canonical = tryReadableCanonicalFile(resolve(envScript))
    if (canonical) {
      return {
        scriptPath: canonical,
        key: `script:${canonical}`,
        source: 'legacy_script',
      }
    }
  }

  for (const candidate of [...DEFAULT_EDA_SCRIPTS, join(homedir(), '.bashrc.d', 'cadence.sh')]) {
    const canonical = tryReadableCanonicalFile(candidate)
    if (canonical) {
      return {
        scriptPath: canonical,
        key: `script:${canonical}`,
        source: 'auto_detect',
      }
    }
  }

  return {
    key: 'default',
    source: 'none',
  }
}

// Tool definitions are shared by all workspaces. Resolve the project and check the
// selected script only on invocation, never when building the parameter description.
export function describeEdaProfile(env: NodeJS.ProcessEnv = process.env): string {
  let names: string[]
  try {
    names = listConfiguredEdaProfiles(env)
  } catch {
    // A malformed site map must not disable unrelated tools or expose raw config.
    return '本机 Cadence 环境配置格式错误，请联系管理员核对配置。不要猜测环境名称。'
  }
  const fallback = env.NOVOSENSE_EDA_PROFILE?.trim()
  if (!names.length) {
    return fallback
      ? '本机未配置可选的 Cadence 环境，进程默认名称无对应配置。请联系管理员核对。'
      : '本机未配置可选的 Cadence 环境。请省略此参数，程序会尝试查找默认初始化脚本。'
  }

  const hint = !fallback ? '未设置进程默认名称。'
    : names.includes(fallback) ? `进程默认环境为 ${fallback}。`
    : '进程默认名称不在列表中，请核对配置。'
  return `本机已配置的 Cadence 环境有 ${names.join('、')}。${hint}` +
    '用户未指定环境时请省略此参数，程序优先读取工程的 .novalab/eda-profile。指定名称会覆盖工程设置。'
}
