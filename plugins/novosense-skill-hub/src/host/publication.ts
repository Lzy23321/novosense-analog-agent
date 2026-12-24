import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { hostname } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { realpath, rename, rm } from 'node:fs/promises'
import { atomicText, codeIs, dir, HubError, info, readJson, readText, relativeFile, requireValue, temporary } from './files'

// The per-directory mutex lives in the Linux kernel. It spans users and releases
// on process exit. Shared publication additionally claims a durable NFS journal.
export async function exclusive<T>(root: string, fn: () => Promise<T>) {
  const key = createHash('sha256').update(await realpath(root)).digest('hex')
  const server = createServer(socket => socket.destroy())
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen('\0novosense-skill-write-' + key, () => { server.off('error', reject); resolve() })
    })
  } catch (error) {
    if (codeIs(error, 'EADDRINUSE')) throw new HubError('另一项写入正在进行，请稍后重试', 409)
    throw error
  }
  try { return await fn() }
  finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}
type Undo = { move: [string, string] } | { file: string; saved?: string }
interface Journal { host: string; committed: boolean; actions: Undo[] }
export const journalDir = '.skill-hub-publication'
const manifest = 'transaction.json'
export class Publication {
  readonly temp: string
  private constructor(private root: string, private journal: Journal, private fileMode: number) {
    this.temp = join(root, journalDir)
  }
  private persist() { return atomicText(join(this.temp, manifest), JSON.stringify(this.journal), this.fileMode) }
  private key(path: string) { return relativeFile(relative(this.root, path)) }
  private async path(key: string) {
    const path = join(this.root, relativeFile(key))
    const parent = await realpath(dirname(path)), root = await realpath(this.root)
    requireValue(parent === root || parent.startsWith(root + '/'), '发布记录的目标目录越界', 403)
    return path
  }
  static async begin(root: string, rebuild: () => Promise<void>, fileMode = 0o644, groupWrite = true) {
    const existing = join(root, journalDir)
    if (await info(existing)) {
      const saved = await readJson<Journal>(join(existing, manifest))
      requireValue(saved.host === hostname(), '另一台服务器正在发布，须先在该服务器完成或恢复操作', 409)
      const previous = new Publication(root, saved, fileMode)
      if (!saved.committed) {
        await previous.rollback()
        await rebuild()
      }
      await previous.clean()
    }
    const journal = { host: hostname(), committed: false, actions: [] }
    const tx = new Publication(root, journal, fileMode)
    const staging = temporary(root)
    await dir(staging, groupWrite ? 0o775 : 0o755)
    try {
      await atomicText(join(staging, manifest), JSON.stringify(journal), fileMode)
      // Both directories always contain a manifest. rename cannot overwrite a
      // competing nonempty journal, even when another NFS host owns it.
      await rename(staging, tx.temp)
    } catch (e) {
      if (codeIs(e, 'EEXIST', 'ENOTEMPTY')) throw new HubError('另一台服务器正在发布，请稍后重试', 409)
      throw e
    } finally { await rm(staging, { recursive: true, force: true }) }
    return tx
  }
  async move(from: string, to: string) {
    requireValue(!await info(to), '目标目录已经存在，请刷新重试', 409)
    this.journal.actions.push({ move: [this.key(from), this.key(to)] })
    await this.persist()
    await rename(from, to)
  }
  async stash(path: string) { if (await info(path)) await this.move(path, temporary(this.temp)) }
  async replaceText(path: string, value: string) {
    let saved: string | undefined
    if (await info(path)) {
      const backup = temporary(this.temp)
      await atomicText(backup, await readText(path), this.fileMode)
      saved = this.key(backup)
    }
    this.journal.actions.push({ file: this.key(path), saved })
    await this.persist()
    await atomicText(path, value, this.fileMode)
  }
  get changed() { return this.journal.actions.length > 0 }
  async rollback() {
    while (this.journal.actions.length) {
      const undo = this.journal.actions.at(-1)!
      if ('move' in undo) {
        const from = await this.path(undo.move[0]), to = await this.path(undo.move[1])
        if (await info(to)) {
          requireValue(!await info(from), '发布恢复时出现同名目录，已保留现场', 409)
          await rename(to, from)
        }
      } else {
        const path = await this.path(undo.file)
        if (undo.saved) await atomicText(path, await readText(await this.path(undo.saved)), this.fileMode)
        else await rm(path, { force: true })
      }
      this.journal.actions.pop()
      await this.persist()
    }
  }
  async commit() { this.journal.committed = true; await this.persist() }
  async clean() {
    // Detach first, so interruption during recursive cleanup leaves the next
    // publisher a free journal slot and never an incomplete recovery manifest.
    const garbage = temporary(this.root)
    await rename(this.temp, garbage)
    await rm(garbage, { recursive: true, force: true })
  }
}

