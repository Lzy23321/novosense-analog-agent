import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseCdsLib } from '../src/host/cds-lib-parser.ts'

let fixture: string
let workspace: string
let primary: string

beforeEach(async () => {
  fixture = await mkdtemp('/tmp/novosense-parser-')
  workspace = join(fixture, 'workspace')
  await mkdir(join(workspace, 'Includes'), { recursive: true })
  primary = join(workspace, 'cds.lib')
})
afterEach(() => rm(fixture, { recursive: true, force: true }))

describe('static cds.lib parser', () => {
  it('parses includes, directives, quoted paths, continuations and display overrides', async () => {
    await mkdir(join(workspace, 'local dir'))
    await mkdir(join(fixture, 'external'))
    await symlink(join(fixture, 'external'), join(workspace, 'external-alias'))
    await writeFile(join(workspace, 'Includes/base.lib'), [
      '# This is a comment',
      'define included "../local dir" -- trailing comment',
      'DEFINE candidate "../local dir"',
      'DEFINE remove "../local dir"',
      'DEFINE missing ghost',
      'SOFTINCLUDE absent.lib',
    ].join('\n'))
    await writeFile(primary, [
      '-- lead comment',
      'INCLUDE Includes/base.lib',
      'DEFINE local \\',
      '  "local dir" # comment \\',
      'SOFTDEFINE candidate "./external-alias"',
      'SOFTDEFINE fallback "local dir"',
      'SOFTDEFINE fallback missing',
      'DEFINE external ./external-alias',
      'ASSIGN local DISPLAY Invisible',
      'ASSIGN candidate DISPLAY Invisible',
      'ASSIGN candidate DISPLAY Visible',
      'UNDEFINE remove',
      'INCLUDE missing.lib',
    ].join('\r\n'))
    const result = await parseCdsLib(primary, { workspaceRoot: workspace, pinnedLibraries: ['local'] })
    expect(result.libraries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'local', group: 'design', invisible: true, pinned: true, available: true, path: join(workspace, 'local dir') }),
      expect.objectContaining({ name: 'included', group: 'reference', available: true, sourceFile: join(workspace, 'Includes/base.lib') }),
      expect.objectContaining({ name: 'candidate', invisible: false, definedVia: 'SOFTDEFINE', group: 'reference', path: join(fixture, 'external') }),
      expect.objectContaining({ name: 'fallback', definedVia: 'SOFTDEFINE', group: 'design' }),
      expect.objectContaining({ name: 'external', group: 'reference', path: join(fixture, 'external'), rawPath: './external-alias' }),
      expect.objectContaining({ name: 'missing', available: false, unavailableReason: expect.any(String) }),
    ]))
    expect(result.libraries.some(entry => entry.name === 'remove')).toBe(false)
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'missing_include', line: 13 })])
  })

  it('resolves workspace overrides before the process environment and keeps unknown variables literal', async () => {
    await mkdir(join(workspace, 'override'))
    await mkdir(join(workspace, 'env'))
    await writeFile(primary, [
      'DEFINE configured "$ROOT"',
      'DEFINE process "\${PROCESS_ONLY}"',
      'DEFINE unresolved "$MISSING/abc"',
      'SOFTINCLUDE "$NOT_SET/foo"',
    ].join('\n').replaceAll('\\$', '$'))
    const result = await parseCdsLib(primary, {
      workspaceRoot: workspace, envOverrides: { ROOT: 'override' },
      processEnv: { ROOT: 'env', PROCESS_ONLY: 'env' },
    })
    expect(result.libraries.map(({ name, path, available }) => [name, path, available])).toEqual([
      ['configured', join(workspace, 'override'), true],
      ['process', join(workspace, 'env'), true],
      ['unresolved', join(workspace, '$MISSING/abc'), false],
    ])
    expect(result.unresolvedEnvVars).toEqual(['MISSING', 'NOT_SET'])
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'missing_env', variable: 'MISSING', line: 3 }),
      expect.objectContaining({ code: 'missing_env', variable: 'NOT_SET', line: 4 }),
    ])
  })

  it('stops symlink include cycles and reports malformed supported directives', async () => {
    await symlink(primary, join(workspace, 'alias.lib'))
    await writeFile(primary, 'INCLUDE alias.lib\nDEFINE bad "unclosed\nUNDEFINE\n')
    const result = await parseCdsLib(primary, { workspaceRoot: workspace })
    expect(result.warnings.map(({ code, line }) => [code, line])).toEqual([['cycle', 1], ['syntax', 2], ['syntax', 3]])
  })
})
