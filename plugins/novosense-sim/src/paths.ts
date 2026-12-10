import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const DEFAULT_EDA_SCRIPTS = [
  '/opt/virtuoso-bridge-lite/cadence-env.sh',
]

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
 *   2. /simulation/<USER>/ai_sim (when /simulation is available and writable)
 *   3. /var/tmp/novosense-analog-agent-<USER>/sim (0700, avoids bwrap --tmpfs /tmp wipe)
 */
export function resolveUserSimDir(env: NodeJS.ProcessEnv = process.env): string {
  const uid = process.getuid ? process.getuid() : 0
  const userKey = sanitizeUserKey(env.USER || userInfo().username)

  const explicit = env.NOVOSENSE_SIM_SCRATCH?.trim()
  if (explicit) {
    return ensurePrivateDir(resolve(explicit), uid)
  }

  const mounted = trySimulationMount(userKey, uid)
  if (mounted) return mounted

  const fallbackParent = join('/var/tmp', `novosense-analog-agent-${userKey}`)
  const verifiedParent = ensurePrivateDir(fallbackParent, uid)
  return ensurePrivateDir(join(verifiedParent, 'sim'), uid)
}

export function projectKey(workspaceDir: string): string {
  let canonical = resolve(workspaceDir)
  try {
    canonical = realpathSync(canonical)
  } catch {
    // Keep resolved path when workspace is virtual or not yet created.
  }
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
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
      args: ['-f', '-c', 'source "$1"; shift; exec $argv:q', envScript, binary, ...args],
    }
  }
  return {
    cmd: 'bash',
    args: ['-c', 'source "$1" >/dev/null && shift && exec "$@"', '_', envScript, binary, ...args],
  }
}
