import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createEdaApiTool } from '../src/eda-api.ts'
import { invokeTool } from './tool-pipeline.ts'
import * as guard from '../src/virtuoso-guard.ts'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eda-api-'))
  vi.stubEnv('NOVOSENSE_BASE_DIR', undefined)
  vi.stubEnv('NOVOSENSE_SHARED_DIR', root)
  vi.stubEnv('NOVOSENSE_CADENCE_INDEX_DIR', join(root, 'cadence-index'))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function fixture(tag: string, single = false, patch: object = {}) {
  const ic = tag.startsWith('IC')
  const dir = join(root, ic ? 'cadence-index' : 'spectre-index', single ? '' : tag)
  mkdirSync(dir, { recursive: true })
  const man = {
    [ic ? 'ic_tag' : 'spectre_tag']: tag, install_root: root, cds_dir: root,
    generation: 'test-generation', doc_fingerprint: 'a'.repeat(64), sub_version: tag === 'IC261' ? 'IC26.1-64b.42' : tag, ...patch,
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(man))
  execFileSync('python3.11', ['-I', '-B', '-c', [
    'import sys,sqlite3',
    'db=sqlite3.connect(sys.argv[1])',
    'db.execute("create table index_metadata(key,value)")',
    'db.execute("insert into index_metadata values(?,?)",("manifest",sys.argv[2]))',
    'db.execute("create virtual table entries using fts5(kind,path,title,body)")',
    'db.execute("insert into entries values(?,?,?,?)",("doc","guide.html","maeSetAnalysis","AC Points Per Decade"))',
    'db.commit()',
  ].join('\n'), join(dir, 'search.sqlite'), JSON.stringify(man)])
  return dir
}
const lookup = async (args: Record<string, unknown>) =>
  (await invokeTool(createEdaApiTool(() => ['lease']), { product: 'virtuoso', action: 'versions', ...args })).value
const describe = { action: 'describe', symbol: 'maeSetAnalysis' }

it('searches only the requested catalog and carries source and generation through DSH', async () => {
  fixture('IC261')
  fixture('IC251')
  fixture('SPECTRE261')
  expect(await lookup({})).toMatchObject({ versions: ['IC251', 'IC261'] })
  expect(await lookup(describe)).toMatchObject({ status: 'choose_version', hits: [] })
  expect(await lookup({ ...describe, version: 'IC231' })).toMatchObject({ status: 'version_mismatch' })
  expect(await lookup({ ...describe, version: 'IC261' })).toMatchObject({
    status: 'ok', version: 'IC261', generation: 'test-generation', hits: [{ source: 'guide.html' }],
  })
  expect(await lookup({ product: 'spectre', action: 'search', query: 'AC Points' }))
    .toMatchObject({ status: 'ok', version: 'SPECTRE261', hits: [{ title: 'maeSetAnalysis' }] })
  expect(await lookup({ product: 'spectre', action: 'search', query: 'unrelated OR phrase' }))
    .toMatchObject({ status: 'no_match', hits: [] })
  await expect(lookup({ ...describe, limit: 99 })).rejects.toThrow()
})

it('prefers the entire shared Spectre catalog over the packaged copy', async () => {
  fixture('SPECTRE261')
  const base = join(root, 'base')
  mkdirSync(join(base, 'spectre-index', 'SPECTRE261'), { recursive: true })
  mkdirSync(join(base, 'runtime', 'python', 'bin'), { recursive: true })
  symlinkSync(execFileSync('python3.11', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).trim(),
    join(base, 'runtime', 'python', 'bin', 'python3'))
  vi.stubEnv('NOVOSENSE_BASE_DIR', base)
  writeFileSync(join(base, 'spectre-index', 'SPECTRE261', 'search.sqlite'), 'outdated')
  expect(await lookup({ product: 'spectre' })).toMatchObject({ status: 'ok', versions: ['SPECTRE261'] })
})

it('excludes damaged catalogs when listing installed versions', async () => {
  fixture('IC261')
  const dir = fixture('IC251')
  writeFileSync(join(dir, 'search.sqlite'), 'damaged database')
  expect(await lookup({})).toMatchObject({ status: 'partial', versions: ['IC261'] })
  expect(await lookup({ ...describe, version: 'IC251' })).toMatchObject({ status: 'invalid_index' })
})

it('preserves single-index identity and rejects mixed generations and linked mirrors', async () => {
  const dir = fixture('IC261', true)
  expect(await lookup(describe)).toMatchObject({ status: 'ok', version: 'IC261' })
  writeFileSync(join(dir, 'manifest.json'), '{"ic_tag":"IC251"}')
  expect(await lookup(describe)).toMatchObject({ status: 'invalid_index' })
  rmSync(join(dir, 'manifest.json'))
  symlinkSync('/dev/null', join(dir, 'manifest.json'))
  expect(await lookup(describe)).toMatchObject({ status: 'invalid_index' })
})

it('matches an installation suffix by root and keeps the entire ISR build identifier', async () => {
  const version = 'IC25.1-64b.ISR8.24'
  fixture('IC251.824', false, { sub_version: version, isr: 'ISR8' })
  fixture('IC251', false, { install_root: '/', cds_dir: '/' })
  const observed = { ic: 'IC251', version, installRoot: root, isr: 'ISR8', functions: [] }
  const probe = vi.spyOn(guard, 'probeVirtuosoConnection')
  const reply = { connected: true, instance_id: 'lease', observed }
  probe.mockResolvedValue(reply as never)
  const req = { ...describe, instance_id: 'lease' }
  expect(await lookup(req)).toMatchObject({ status: 'ok', version: 'IC251.824' })
  expect(await lookup({ ...req, version: 'IC251.824' })).toMatchObject({ status: 'ok' })
  expect(await lookup({ ...req, version: 'IC251' })).toMatchObject({ status: 'installation_mismatch' })
  probe.mockResolvedValue({ ...reply, observed: { ...observed, version: 'IC25.1', isr: null } } as never)
  expect(await lookup(req)).toMatchObject({ status: 'isr_mismatch' })
  probe.mockResolvedValue({ ...reply, observed: { ...observed, version: 'IC25.1-64b.ISR8.25' } } as never)
  expect(await lookup(req)).toMatchObject({ status: 'build_mismatch' })
})

it('uses the live installation and never infers an ISR from a build suffix', async () => {
  fixture('IC261')
  const observed = { ic: 'IC261', version: 'sub-version IC26.1-64b.42 ', installRoot: root, isr: null, functions: [] }
  const probe = vi.spyOn(guard, 'probeVirtuosoConnection')
  const call = () => lookup({ ...describe, instance_id: 'lease' })
  const reply = { connected: true, instance_id: 'lease', observed }
  probe.mockResolvedValue(reply as never)
  expect(await call()).toMatchObject({ status: 'ok' })
  probe.mockResolvedValue({ ...reply, observed: { ...observed, version: 'IC26.1' } } as never)
  expect(await call()).toMatchObject({ status: 'build_unverified', hits: [] })
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({ allowedManagedIds: new Set(['lease']) }))
  probe.mockResolvedValue({ ...reply, observed: { ...observed, isr: 'ISR42' } } as never)
  expect(await call()).toMatchObject({ status: 'isr_mismatch' })
  probe.mockResolvedValue({ ...reply, observed: { ...observed, installRoot: '/' } } as never)
  expect(await call()).toMatchObject({ status: 'installation_mismatch' })
})
