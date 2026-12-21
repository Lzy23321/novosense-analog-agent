import { createHash, randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const DEFAULT_EDA_SCRIPTS = [
  '/opt/virtuoso-bridge-lite/cadence-env.sh',
] as const

function sanitizeUserKey(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_.-]/g, '_')
  if (!cleaned) throw new Error('Unable to determine current username for simulation scratch directory')
  return cleaned
}

function ensurePrivateDir(dirPath: string, expectedUid: number): string {
  const parent = dirname(dirPath)
  try {
    const parentStat = lstatSync(parent)
    if (parentStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink parent directory: ${parent}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  }

  try {
    const stat = lstatSync(dirPath)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Simulation directory must be a real directory: ${dirPath}`)
    }
    if (stat.uid !== expectedUid) {
      throw new Error(`Simulation directory is not owned by current user (uid ${expectedUid}): ${dirPath}`)
    }
    if ((stat.mode & 0o777) !== 0o700) {
      chmodSync(dirPath, 0o700)
    }
    if ((lstatSync(dirPath).mode & 0o777) !== 0o700) {
      throw new Error(`Simulation directory must be private (0700): ${dirPath}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    mkdirSync(dirPath, { mode: 0o700 })
  }
  accessSync(dirPath, constants.R_OK | constants.W_OK | constants.X_OK)
  return realpathSync(dirPath)
}

function trySimulationMount(userKey: string, uid: number): string | undefined {
  try {
    const rootStat = lstatSync('/simulation')
    if (!rootStat.isDirectory()) return undefined
  } catch {
    return undefined
  }
  const userBase = join('/simulation', userKey)
  try {
    try {
      const stat = lstatSync(userBase)
      if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== uid) return undefined
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
      mkdirSync(userBase, { mode: 0o700 })
    }
    return ensurePrivateDir(join(userBase, 'ai_sim'), uid)
  } catch {
    return undefined
  }
}

/**
 * Three-tier external hot-disk routing:
 *   1. $NOVOSENSE_SIM_SCRATCH
 *   2. /simulation/<user>/ai_sim (when /simulation is available and writable)
 *   3. /var/tmp/novalab-<user>/sim (0700, avoids bwrap --tmpfs /tmp wipe)
 */
export function resolveUserSimDir(env: NodeJS.ProcessEnv = process.env): string {
  const uid = process.getuid ? process.getuid() : 0
  const userKey = sanitizeUserKey(userInfo().username)

  const explicit = env.NOVOSENSE_SIM_SCRATCH?.trim()
  if (explicit) {
    return ensurePrivateDir(resolve(explicit), uid)
  }

  const mounted = trySimulationMount(userKey, uid)
  if (mounted) return mounted

  const fallbackParent = join('/var/tmp', `novalab-${userKey}`)
  const verifiedParent = ensurePrivateDir(fallbackParent, uid)
  return ensurePrivateDir(join(verifiedParent, 'sim'), uid)
}

export function resolvePdkHostDir(userSimDir: string, override?: string): string {
  const { uid, username } = userInfo()
  const target = override ? resolve(override) : join('/tmp', `novalab-${sanitizeUserKey(username)}`, 'pdk-host-internal')
  const parent = ensurePrivateDir(dirname(target), uid)
  if (!override && (lstatSync(parent).mode & 0o077)) chmodSync(parent, 0o700)
  if (lstatSync(parent).mode & 0o022) throw new Error(`PDK host parent must not be writable by other users: ${parent}`)
  const hostDir = join(parent, basename(target))
  const simDir = resolve(userSimDir)
  if (hostDir === simDir || hostDir.startsWith(simDir + sep) || simDir.startsWith(hostDir + sep)) {
    throw new Error('PDK host directory and simulation scratch must be separate directories')
  }
  const canonical = ensurePrivateDir(hostDir, uid)
  if (lstatSync(canonical).mode & 0o077) chmodSync(canonical, 0o700)
  if (lstatSync(canonical).mode & 0o077) throw new Error(`PDK host directory must be private (0700): ${canonical}`)
  return canonical
}

export function buildScrubbedEdaEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sensitive = /^(?:DSH_.*|NOVOSENSE_GATEWAY_KEY|.*(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD))/i
  const cleaned = Object.fromEntries(Object.entries(env).filter(([key]) => !sensitive.test(key)))
  const base = cleaned.NOVOSENSE_BASE_DIR?.trim()
  if (base && cleaned.LD_LIBRARY_PATH) {
    const nodeLib = resolve(base, 'runtime/node/lib')
    const kept = cleaned.LD_LIBRARY_PATH.split(':').filter(entry => entry && resolve(entry) !== nodeLib)
    if (kept.length > 0) cleaned.LD_LIBRARY_PATH = kept.join(':')
    else delete cleaned.LD_LIBRARY_PATH
  }
  return cleaned
}

export function projectKey(workspaceDir: string): string {
  let canonical = resolve(workspaceDir)
  try {
    canonical = realpathSync(canonical)
  } catch {
    // allow-silent-catch: A virtual or not-yet-created workspace still needs a stable project key. Hash its resolved path.
  }
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export async function removeScratchDirectory(path: string): Promise<void> {
  try {
    // force makes an already removed directory a successful cleanup.
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    console.warn(`[novosense-sim] Could not remove scratch directory ${path}:`, error)
  }
}

export function generateRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${stamp}-${randomBytes(8).toString('hex')}`
}

export async function allocateRunDir(parentDir: string): Promise<{ runId: string; dir: string }> {
  await mkdir(parentDir, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 5; attempt++) {
    const runId = generateRunId()
    const dir = join(parentDir, runId)
    try {
      await mkdir(dir, { mode: 0o700 })
      return { runId, dir }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
  }
  throw new Error(`Failed to allocate unique run_id directory in ${parentDir}`)
}

// Pin each Linux directory while resolving its child. An exchanged symlink
// cannot redirect a write through the file descriptor.
export async function withRunDirectory(
  canonicalRoot: string,
  parents: readonly string[],
  runId: string,
  createRun: boolean,
  write: (directory: string) => Promise<void>,
): Promise<void> {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  let expected = canonicalRoot
  let current = await open(expected, flags)
  try {
    for (const component of [...parents, runId]) {
      const pinned = `/proc/self/fd/${current.fd}`
      if (await realpath(pinned) !== expected) throw new Error(`Run directory moved: ${expected}`)
      const child = join(pinned, component)
      let existed = false
      if (createRun) {
        try {
          await mkdir(child, { mode: 0o700 })
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
          existed = true
        }
      }
      if (!(await lstat(child)).isDirectory()) throw new Error(`Refusing symlink or non-directory in run path: ${component}`)
      if (existed && component === runId) throw new Error(`Run directory already exists: ${join(expected, component)}`)
      const next = await open(child, flags)
      await current.close()
      current = next
      expected = join(expected, component)
    }
    const pinned = `/proc/self/fd/${current.fd}`
    if (await realpath(pinned) !== expected) throw new Error(`Run directory moved: ${expected}`)
    await write(pinned)
  } finally {
    await current.close()
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.R_OK)
    return lstatSync(filePath).isFile() || lstatSync(realpathSync(filePath)).isFile()
  } catch {
    return false
  }
}

export function resolveEdaEnvScript(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = explicit?.trim()
  if (direct) {
    const abs = resolve(direct)
    if (!isReadableFile(abs)) throw new Error(`EDA environment script is not readable: ${abs}`)
    return abs
  }
  const fromEnv = env.NOVOSENSE_EDA_ENV_SCRIPT?.trim()
  if (fromEnv && isReadableFile(resolve(fromEnv))) return resolve(fromEnv)

  for (const candidate of [...DEFAULT_EDA_SCRIPTS, join(homedir(), '.bashrc.d', 'cadence.sh')]) {
    if (isReadableFile(candidate)) return candidate
  }
  return undefined
}

/**
 * Wrap an EDA binary invocation with the site environment script using argv (zero shell interpolation).
 * Uses csh/tcsh for .csh/.tcsh scripts and bash for .sh scripts.
 */
export function buildEdaCommand(
  binary: string,
  args: readonly string[],
  envScript?: string,
): { cmd: string; args: string[] } {
  if (!envScript) return { cmd: binary, args: [...args] }
  if (/\.(?:c|tc)sh$/i.test(envScript)) {
    return {
      cmd: 'csh',
      args: ['-f', '-c', 'source $1:q >/dev/null && shift && exec $argv:q', envScript, binary, ...args],
    }
  }
  return {
    cmd: 'bash',
    args: ['-c', 'source "$1" >/dev/null; _novosense_rc=$?; if [ "$_novosense_rc" -ne 0 ]; then exit "$_novosense_rc"; fi; shift; exec "$@"', '_', envScript, binary, ...args],
  }
}
