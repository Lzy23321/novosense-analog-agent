import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, realpath, rm, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseProject } from '@icm/project-protocol'
import { readLimited, writeDurable } from './durable-files.js'

type Root = { path: string }
type Creation = { key?: string; bytes?: Buffer; name?: string }
type Receipt = { directoryName: string; key: string; digest: string }
const projectFile = 'project.icproj.json'
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const conflict = () => Object.assign(new Error('Creation conflict: the previous Project or its receipt changed; no file was overwritten'), { code: 'FILE_CONFLICT' })

export function sanitizeProjectDirName(name: string) {
  const cleaned = name.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} ._-]/gu, '').trim()
  if (/^\.(?:recycle|history|creations|analog-canvas|pending-create|creation\.json|project-meta\.json)$/iu.test(cleaned)) return 'Untitled'
  let result = ''
  let length = 0
  for (const character of cleaned.replace(/^[. ]+/u, '')) {
    if (++length > 80 || Buffer.byteLength(result + character) > 180) break
    result += character
  }
  return result.replace(/[. ]+$/u, '') || 'Untitled'
}

function projectName({ name, bytes }: Creation) {
  if (name !== undefined) return name
  if (!bytes) return 'Untitled'
  try {
    return parseProject(bytes.toString('utf8')).name
  } catch {
    return 'Untitled'
  }
}

async function inspect(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function checkDirectory(path: string, optional = false) {
  const info = await inspect(path)
  if (!info && optional) return false
  if (!info?.isDirectory() || await realpath(path) !== path) throw new Error('Project directory moved or invalid')
  return true
}

export async function checkManagementDirectories(root: string) {
  await checkDirectory(join(root, '.recycle'), true)
  await checkDirectory(join(root, '.creations'), true)
}

async function readReceipt(path: string): Promise<Receipt | undefined> {
  const info = await inspect(path)
  if (!info) return undefined
  if (!info.isFile()) throw conflict()
  const receipt = JSON.parse((await readLimited(path, 4096)).toString('utf8'))
  if (!receipt || typeof receipt.key !== 'string' || typeof receipt.digest !== 'string') throw conflict()
  return receipt
}

async function reuse(root: string, name: string, key: string, digest: string) {
  if (typeof name !== 'string' || !name || name.startsWith('.') || /[\\/\0]/u.test(name)) throw conflict()
  const directory = join(root, name)
  if (!await checkDirectory(directory, true)) throw conflict()
  const receipt = await readReceipt(join(directory, '.creation.json'))
  if (receipt?.key !== key || receipt.digest !== digest) throw conflict()
  const path = join(directory, projectFile)
  const file = await inspect(path)
  if (file) {
    if (!file.isFile() || hash(await readLimited(path)) !== digest) throw conflict()
  } else {
    if (!(await inspect(join(directory, '.pending-create')))?.isFile()) throw conflict()
    const history = join(directory, '.history')
    if (await checkDirectory(history, true)) {
      const manifest = join(history, 'manifest.json')
      const info = await inspect(manifest)
      if (info && (!info.isFile() || !JSON.parse((await readLimited(manifest, 16384)).toString()).pending)) throw conflict()
    }
  }
  return path
}

async function previous(root: string, keyHash: string, key: string, digest: string) {
  await checkDirectory(root)
  await checkManagementDirectories(root)
  const uuid = [keyHash.slice(0, 8), keyHash.slice(8, 12), keyHash.slice(12, 16), keyHash.slice(16, 20), keyHash.slice(20, 32)].join('-')
  if (await inspect(join(root, uuid))) return reuse(root, uuid, key, digest)
  if (await inspect(join(root, '.recycle', uuid))) throw conflict()
  const index = join(root, '.creations', `${keyHash}.json`)
  const indexed = await readReceipt(index)
  if (indexed) {
    if (indexed.key !== key || indexed.digest !== digest) throw conflict()
    return reuse(root, indexed.directoryName, key, digest)
  }
  for (const parent of [root, join(root, '.recycle')]) {
    if (!await checkDirectory(parent, true)) continue
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const path = join(parent, entry.name, '.creation.json')
      const receipt = await readReceipt(path)
      if (receipt?.key !== key) continue
      if (parent !== root || receipt.digest !== digest) throw conflict()
      return publish(root, keyHash, { key, digest, directoryName: entry.name })
    }
  }
}

async function publish(root: string, keyHash: string, receipt: Receipt, fresh = false) {
  const { key, digest, directoryName } = receipt
  const directory = join(root, directoryName)
  const index = join(root, '.creations', `${keyHash}.json`)
  await checkDirectory(directory)
  try {
    await mkdir(dirname(index))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await checkDirectory(dirname(index))
  const temporary = join(dirname(index), `.${randomUUID()}`)
  await writeDurable(temporary, JSON.stringify(receipt))
  try {
    await link(temporary, index)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    await unlink(temporary)
  }
  const winner = await readReceipt(index)
  if (fresh && winner?.key === key && winner.directoryName !== directoryName) {
    await checkDirectory(directory)
    await unlink(join(directory, '.creation.json'))
    await discardAllocation([{ path: root }], join(directory, projectFile))
  }
  if (!winner || winner.key !== key || winner.digest !== digest) throw conflict()
  return reuse(root, winner.directoryName, key, digest)
}

export async function allocateProject(root: string, roots: Root[], creation: Creation = {}) {
  const { key, bytes } = creation
  await checkDirectory(root)
  await checkManagementDirectories(root)
  let identity: { key: string; digest: string; keyHash: string } | undefined
  if (key !== undefined) {
    if (typeof key !== 'string' || !key || key.length > 200 || !bytes) throw new Error('Invalid creation identity')
    const keyHash = hash(key)
    const digest = hash(bytes)
    for (const candidate of roots) {
      const existing = await previous(candidate.path, keyHash, key, digest)
      if (existing) return existing
    }
    identity = { key, digest, keyHash }
  }
  const slug = sanitizeProjectDirName(projectName(creation))
  for (let suffix = 0; suffix <= 9999; suffix++) {
    const directoryName = suffix ? `${slug}_${suffix}` : slug
    if (await inspect(join(root, '.recycle', directoryName))) continue
    const directory = join(root, directoryName)
    try {
      await mkdir(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    await checkDirectory(directory)
    await writeDurable(join(directory, '.pending-create'), '1')
    const path = join(directory, projectFile)
    if (!identity) return path
    const receipt = { key: identity.key, digest: identity.digest, directoryName }
    await writeDurable(join(directory, '.creation.json'), JSON.stringify(receipt))
    return publish(root, identity.keyHash, receipt, true)
  }
  throw new Error('Project directory name exhausted')
}

export async function discardAllocation(roots: Root[], path: string) {
  const directory = dirname(path)
  if (path !== join(directory, projectFile) || basename(directory).startsWith('.') || !roots.some(root => root.path === dirname(directory))) return
  if (!(await inspect(directory))?.isDirectory() || await realpath(directory) !== directory) return
  const marker = join(directory, '.pending-create')
  if (!(await inspect(marker))?.isFile()) return
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.some(entry => entry.name !== '.pending-create' && !(entry.name === '.history' && entry.isDirectory()))) return
  if (entries.some(entry => entry.name === '.history')) await rm(join(directory, '.history'), { recursive: true })
  await unlink(marker)
  await rmdir(directory)
}
