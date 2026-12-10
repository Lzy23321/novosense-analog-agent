import { mkdtempSync, rmSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, allocateRunDir, buildEdaCommand, generateRunId, projectKey, resolveUserSimDir } from '../src/index.ts'

const temps: string[] = []
function makeTemp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ns-sim-test-'))
  temps.push(d)
  return d
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('paths and plugin lifecycle', () => {
  it('resolves NOVOSENSE_SIM_SCRATCH, enforces 0700 and rejects symlinks', () => {
    const base = makeTemp()
    const target = join(base, 'scratch-root')
    const resolved = resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: target, USER: 'tester' })
    expect(resolved).toBe(target)
    expect(statSync(resolved).mode & 0o777).toBe(0o700)

    const link = join(base, 'bad-link')
    symlinkSync(target, link)
    expect(() => resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: link, USER: 'tester' })).toThrow(/real directory/)
  })

  it('generates UTC + 16 hex run_id and allocates atomically', async () => {
    const base = makeTemp()
    const id = generateRunId(new Date('2026-12-09T08:15:30.000Z'))
    expect(id).toMatch(/^20261209T081530Z-[0-9a-f]{16}$/)

    const a = await allocateRunDir(base)
    const b = await allocateRunDir(base)
    expect(a.runId).not.toBe(b.runId)
    expect(a.dir).not.toBe(b.dir)
    expect(projectKey(base)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('builds argv-safe EDA wrapper commands for sh and csh scripts', () => {
    const sh = buildEdaCommand('spectre', ['-format', 'psfascii', 'a.scs'], '/opt/env.sh')
    expect(sh.cmd).toBe('bash')
    expect(sh.args).toContain('/opt/env.sh')
    expect(sh.args.at(-1)).toBe('a.scs')

    const csh = buildEdaCommand('ocean', ['-nograph'], '/opt/env.csh')
    expect(csh.cmd).toBe('csh')
    expect(csh.args).toContain('/opt/env.csh')
    expect(csh.args.at(-1)).toBe('-nograph')
  })

  it('registers writable root on agent/created, revokes on agent/disposed, and registers both tools', async () => {
    const base = makeTemp()
    const prevScratch = process.env.NOVOSENSE_SIM_SCRATCH
    process.env.NOVOSENSE_SIM_SCRATCH = join(base, 'sim')
    try {
      const listeners = new Map<string, Array<(payload: unknown) => void>>()
      const effects: Array<() => void | Promise<void>> = []
      const registeredTools: string[] = []
      const revokeMock = vi.fn()
      const registerWritableRoot = vi.fn(() => revokeMock)
      const promptSections: string[] = []

      const fakeCtx = {
        logger: { warn: vi.fn(), debug: vi.fn() },
        provide: vi.fn(),
        get: vi.fn(() => undefined),
        tools: {
          register: vi.fn((tool: { name: string }) => {
            registeredTools.push(tool.name)
            return () => undefined
          }),
        },
        systemPrompt: {
          section: vi.fn((s: { text(): string }) => {
            promptSections.push(s.text())
            return () => undefined
          }),
        },
        sandboxPolicy: { registerWritableRoot },
        workingDirectory: { get: vi.fn(() => base) },
        on: vi.fn((event: string, fn: (payload: unknown) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => undefined
        }),
        effect: vi.fn((fn: () => (() => void | Promise<void>)) => {
          const disposer = fn()
          if (typeof disposer === 'function') effects.push(disposer)
        }),
      }

      apply(fakeCtx as never)
      expect(registeredTools).toEqual(['spectre_run', 'pdk_netlist_gen', 'virtuoso_check_connection'])
      expect(promptSections[0]).toContain(join(base, 'sim'))

      const session = { id: 'sess-1' }
      for (const fn of listeners.get('agent/created') ?? []) fn({ agent: { session } })
      expect(registerWritableRoot).toHaveBeenCalledWith(session, join(base, 'sim'))

      for (const fn of listeners.get('agent/disposed') ?? []) fn({ agent: { session } })
      expect(revokeMock).toHaveBeenCalledTimes(1)

      for (const d of effects) await d()
    } finally {
      if (prevScratch === undefined) delete process.env.NOVOSENSE_SIM_SCRATCH
      else process.env.NOVOSENSE_SIM_SCRATCH = prevScratch
    }
  })
})
