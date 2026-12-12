import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { BindingRecord } from '../shared/types.ts'
import { isMissing } from './fs-boundary.ts'

const bindingSchema = z.object({
  workspaceId: z.string().min(1),
  workspaceRoot: z.string().refine(isAbsolute),
  cdsLibPath: z.string().refine(isAbsolute),
  envOverrides: z.record(z.string().regex(/^[A-Za-z_]\w*$/), z.string()),
  pinnedLibraries: z.array(z.string()),
  showInvisible: z.boolean(),
  updatedAt: z.number().nonnegative(),
})

export const bindingDomainSpec = {
  name: 'novosense_design_library',
  version: 1,
  layout: 'per-record',
  tables: { bindings: { valueSchema: bindingSchema } },
} as const

interface BindingTable {
  get(key: string): BindingRecord | undefined
  put(key: string, record: BindingRecord): Promise<void>
  delete(key: string): Promise<boolean>
}

interface BindingDomain {
  table(name: 'bindings'): BindingTable
  close(): Promise<void>
}

export interface StorageDomain {
  open(spec: typeof bindingDomainSpec): Promise<BindingDomain>
}

export interface BindingStore {
  get(id: string): Promise<BindingRecord | undefined>
  put(record: BindingRecord): Promise<void>
  delete(id: string): Promise<void>
  close(): Promise<void>
}

export function createBindingStore(domain?: StorageDomain | (() => StorageDomain | undefined), profileDir?: string): BindingStore {
  if (typeof domain === 'function') {
    // Optional services can come online after the plugin starts.
    let chosen: BindingStore | undefined
    const store = () => chosen ??= createBindingStore(domain(), profileDir)
    return {
      get: id => store().get(id),
      put: record => store().put(record),
      delete: id => store().delete(id),
      async close() { await chosen?.close() },
    }
  }
  if (domain) {
    let opening: Promise<BindingDomain> | undefined
    const open = () => opening ??= domain.open(bindingDomainSpec).catch(error => {
      opening = undefined
      throw error
    })
    return {
      async get(id) { return (await open()).table('bindings').get(id) },
      async put(record) { await (await open()).table('bindings').put(record.workspaceId, record) },
      async delete(id) { await (await open()).table('bindings').delete(id) },
      async close() {
        const opened = await opening?.catch(() => {
          // allow-silent-catch: The caller of open receives the failure. A failed open leaves no domain to close.
        })
        await opened?.close()
      },
    }
  }

  const stateHome = process.env.XDG_STATE_HOME
  const state = stateHome && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state')
  const directory = join(profileDir ?? state, 'novosense-design-library', 'bindings')
  const pathOf = (id: string) => join(directory, createHash('sha256').update(id).digest('hex') + '.json')

  return {
    async get(id) {
      const path = pathOf(id)
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.size > 128 * 1024) throw new Error('Invalid design library binding file')
        const record = bindingSchema.parse(JSON.parse(await readFile(path, 'utf8')))
        if (record.workspaceId !== id) throw new Error('Design library binding belongs to another workspace')
        return record
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
    },
    async put(record) {
      const path = pathOf(record.workspaceId)
      const temporary = path + '.' + randomUUID() + '.tmp'
      await mkdir(directory, { mode: 0o700, recursive: true })
      try {
        await writeFile(temporary, JSON.stringify(bindingSchema.parse(record)), { mode: 0o600, flag: 'wx' })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async delete(id) { await rm(pathOf(id), { force: true }) },
    async close() {},
  }
}
