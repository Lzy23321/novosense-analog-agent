import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClvIndex, indexKey, listCells, listViews, type IndexInput } from '../src/host/clv-index.ts'

let fixture: string
let lib: string
let input: IndexInput
let cacheDir: string
const indexes: ClvIndex[] = []
beforeEach(async () => {
  fixture = await mkdtemp('/tmp/novosense-index-')
  lib = join(fixture, 'library')
  cacheDir = join(fixture, 'clv-index')
  await mkdir(lib)
  const cdsLibPath = join(fixture, 'cds.lib')
  await writeFile(cdsLibPath, 'DEFINE lib library')
  const include = join(fixture, 'include.lib')
  await writeFile(include, '# include')
  input = {
    workspaceId: 'workspace-a', cdsLibPath, envOverrides: { ROOT: fixture }, sourcePaths: [include],
    libraries: [{
      name: 'lib', group: 'design', available: true, invisible: false, pinned: false,
      path: lib, rawPath: 'library', sourceFile: cdsLibPath, definedVia: 'DEFINE',
    }],
  }
})
afterEach(async () => {
  await Promise.all(indexes.splice(0).map(index => index.dispose()))
  await rm(fixture, { recursive: true, force: true })
})

async function add(cell: string, view = 'schematic', file = 'sch.oa') {
  const path = join(lib, cell, view)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, file), 'fixture')
}

function makeIndex(options: ConstructorParameters<typeof ClvIndex>[0] = {}) {
  const index = new ClvIndex({ cacheDir, pollMs: 0, onError: error => { throw error }, ...options })
  indexes.push(index)
  return index
}

it('pages recognized cells and discovers OA and generic view payloads', async () => {
  await add('Zeta')
  await add('Alpha')
  await add('Alpha', 'symbol', 'symbol.oa')
  await add('Beta', 'simulation', 'results.log')
  await add('data.dm')
  await add('.hidden')
  await mkdir(join(lib, 'unrelated/subdirectory'), { recursive: true })
  await symlink(fixture, join(lib, 'escape'))
  const page = await listCells(lib, { offset: 1, limit: 1 }, 'logical-lib')
  expect(page).toMatchObject({ total: 3, hasMore: true, cells: [{ cell: 'Beta', library: 'logical-lib', views: ['simulation'] }] })
  expect((await listCells(lib, { query: 'alpha' })).cells[0]?.views).toEqual(['schematic', 'symbol'])
  expect((await listViews(lib, 'Alpha', 'logical-lib')).views.map(({ viewType }) => viewType)).toEqual(['schematic', 'symbol'])
  await expect(listViews(lib, '../outside')).rejects.toThrow('Invalid cell name')
  await expect(listViews(lib, 'escape')).rejects.toThrow('outside')
})

it('persists a private keyed cache and refreshes after file and library root changes', async () => {
  await add('Alpha')
  const index = makeIndex()
  const building = index.start(input)
  expect(index.status(input)).toMatchObject({ indexing: true, ready: false })
  await building
  expect(index.status(input)).toMatchObject({ indexing: false, ready: true, totalCells: 1, totalViews: 1 })
  expect((await stat(cacheDir)).mode & 0o777).toBe(0o700)
  const filename = join(cacheDir, indexKey(input) + '.json')
  expect(await readdir(cacheDir)).toEqual([indexKey(input) + '.json'])
  expect((await stat(filename)).mode & 0o777).toBe(0o600)
  const saved = JSON.parse(await readFile(filename, 'utf8'))
  const another = makeIndex()
  await another.start(input)
  expect(another.status(input).updatedAt).toBe(saved.updatedAt)
  expect(another.search(input, { query: 'ALPHA', kind: 'view' }).items[0]).toMatchObject({ cell: 'Alpha', view: 'schematic', cdsLibPath: input.cdsLibPath })
  const included = input.sourcePaths[0]
  await writeFile(included, '# changed include')
  await another.start(input)
  expect(JSON.parse(await readFile(filename, 'utf8')).fingerprint).not.toBe(saved.fingerprint)
  await add('NewCell')
  await another.start(input)
  expect(another.search(input, { query: 'newcell', scopeLibrary: 'lib', limit: 1 }).total).toBe(2)
  expect(another.search(input, { query: 'newcell', scopeLibrary: 'other' }).total).toBe(0)
  expect(another.search({ ...input, libraries: [{ ...input.libraries[0], invisible: true }] }, { query: 'newcell' }).total).toBe(0)
  expect(another.status({ ...input, workspaceId: 'workspace-b' }).ready).toBe(false)
  expect(indexKey({ ...input, envOverrides: { ROOT: '/new-root' } })).not.toBe(indexKey(input))
})

it('serves the warm index during fingerprint checks and forces an immediate rebuild on refresh', async () => {
  await add('Alpha')
  const index = makeIndex({ pollMs: undefined })
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  try {
    await index.start(input)
    const ready = index.status(input)
    now.mockReturnValue(now() + 45_001)
    const verifying = index.start(input)
    expect(index.status(input)).toEqual(ready)
    expect(index.search(input, { query: 'Alpha' })).toMatchObject({ indexing: false, total: 2 })
    await verifying
    expect(index.status(input)).toEqual(ready)

    await add('Beta')
    now.mockReturnValue(now() + 3_000)
    await index.start(input)
    expect(index.search(input, { query: 'Beta' }).total).toBe(0)
    const refresh = index.start(input, true)
    expect(index.status(input)).toMatchObject({ indexing: true })
    await refresh
    expect(index.search(input, { query: 'Beta' })).toMatchObject({ indexing: false, total: 2 })
  } finally {
    now.mockRestore()
  }
})

it('bounds indexing and preserves paginated reads independently', async () => {
  await add('Alpha')
  await add('Beta')
  const index = makeIndex({ maxCells: 1 })
  await index.start(input)
  expect(index.status(input)).toMatchObject({ totalCells: 1, truncated: true, ready: true })
  expect((await listCells(lib)).total).toBe(2)
})
