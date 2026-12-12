import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseCdsLib } from '../src/host/cds-lib-parser.ts'
import { listCells, listViews } from '../src/host/clv-index.ts'

const workspaceRoot = process.env.NOVOSENSE_TEST_WORKSPACE || '/home/mortal/Workspace_IC261/virtuoso_workspace'
const cdsLibPath = join(workspaceRoot, 'cds.lib')

it('reads the real IC26.1 workspace, reference PDK, and OA views', async ({ skip }) => {
  if (!existsSync(cdsLibPath)) {
    const reason = `缺少真实设计库样例：${cdsLibPath}`
    if (process.env.NOVOSENSE_TEST_MODE === 'release') throw new Error(reason)
    console.warn(`SKIPPED(dev): ${reason}`)
    // skip-reason: 开发机可能没有真实 IC26.1 工作区的 cds.lib，release 模式必须提供。
    skip(reason)
  }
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
