import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseCdsLib } from '../src/host/cds-lib-parser.ts'
import { listCells, listViews } from '../src/host/clv-index.ts'

const workspaceRoot = '/home/mortal/Workspace_IC261/virtuoso_workspace'
const cdsLibPath = join(workspaceRoot, 'cds.lib')

it.skipIf(!existsSync(cdsLibPath))('reads the real IC26.1 workspace, reference PDK, and OA views', async () => {
  const result = await parseCdsLib(cdsLibPath, { workspaceRoot })
  expect(result.libraries).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'test_prj', group: 'design', available: true }),
    expect.objectContaining({ name: 'tsmcN65', group: 'reference' }),
    expect.objectContaining({ name: 'Animate_Cache', invisible: true }),
  ]))
  const design = result.libraries.find(library => library.name === 'test_prj')!
  const cells = await listCells(design.path)
  expect(cells.cells.map(cell => cell.cell)).toContain('gmid')
  const views = await listViews(design.path, 'gmid')
  expect(views.views).toEqual(expect.arrayContaining([
    expect.objectContaining({ view: 'schematic', viewType: 'schematic' }),
    expect.objectContaining({ view: 'maestro' }),
  ]))
})
