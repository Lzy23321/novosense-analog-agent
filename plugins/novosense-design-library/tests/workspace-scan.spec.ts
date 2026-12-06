import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isPathInsideWorkspace, scanWorkspace } from '../src/host/workspace-scan.ts'

let fixture: string
let root: string
beforeEach(async () => {
  fixture = await mkdtemp('/tmp/novosense-scan-')
  root = join(fixture, 'workspace')
  await mkdir(root)
})
afterEach(() => rm(fixture, { recursive: true, force: true }))

async function add(relative: string, marker?: string) {
  const dir = join(root, relative)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'cds.lib'), '# file')
  if (marker) await writeFile(join(dir, marker), '')
}

it('prunes OA libraries, hidden folders, dependencies and filesystem escapes', async () => {
  await add('.')
  await add('sub/project')
  for (const marker of ['.oalib', 'cdsinfo.tag', 'data.dm', 'prop.xx']) await add('lib-' + marker, marker)
  await add('.git')
  await add('.hidden')
  await add('node_modules/pkg')
  await add('../outside')
  await symlink(join(fixture, 'outside'), join(root, 'escape'))
  await symlink(join(root, '.hidden'), join(root, 'alias'))
  await symlink(root, join(root, 'sub', 'loop'))
  const scan = await scanWorkspace(root)
  expect(scan.candidates.map(candidate => candidate.relativePath)).toEqual(['cds.lib', 'sub/project/cds.lib'])
  expect(scan.scanTruncated).toBe(false)
  expect(await isPathInsideWorkspace(root, join(root, 'escape/cds.lib'))).toBe(false)
  expect(await isPathInsideWorkspace(root, join(root, 'sub/project/cds.lib'))).toBe(true)
})

it('returns partial results at the depth and directory bounds', async () => {
  await add('.')
  await add('deep/project')
  for (const options of [{ maxDepth: 0 }, { maxDirectories: 1 }]) {
    const scan = await scanWorkspace(root, options)
    expect(scan.scanTruncated).toBe(true)
    expect(scan.candidates.map(candidate => candidate.relativePath)).toEqual(['cds.lib'])
  }
})
