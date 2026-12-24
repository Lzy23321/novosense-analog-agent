import { accessSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, statSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildScrubbedEdaEnv, resolvePdkHostDir } from '../src/paths.ts'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, type NovosenseSimService, allocateRunDir, buildEdaCommand, generateRunId, projectKey, resolveUserSimDir } from '../src/index.ts'

vi.mock('node:fs', { spy: true })
vi.mock('node:os', { spy: true })

const temps: string[] = []
function makeTemp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ns-sim-test-'))
  temps.push(d)
  return d
}

function checkParameterDescriptions(path: string, schema: unknown): void {
  if (!schema || typeof schema !== 'object') return
  if ('properties' in schema && schema.properties) {
    for (const [key, field] of Object.entries(schema.properties)) {
      const name = `${path}.${key}`
      expect(field, name).toMatchObject({ description: expect.stringMatching(/\p{Script=Han}/u) })
      checkParameterDescriptions(name, field)
    }
  }
  if ('items' in schema) checkParameterDescriptions(path + '[]', schema.items)
}

afterEach(() => {
  vi.resetAllMocks()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('paths and plugin lifecycle', () => {
  it('uses the system account for local defaults even when USER is forged', () => {
    // Simulate private directories without depending on /simulation or touching live runtime data.
    const privateDir = statSync(makeTemp())
    vi.mocked(lstatSync).mockReturnValue(privateDir)
    vi.mocked(accessSync).mockImplementation(() => {})
    vi.mocked(realpathSync).mockImplementation(path => String(path))
    const user = userInfo().username.replace(/[^a-zA-Z0-9_.-]/g, '_')
    expect(resolveUserSimDir({ USER: 'forged-user' })).toBe(`/simulation/${user}/ai_sim`)

    vi.mocked(lstatSync).mockImplementationOnce(() => { throw new Error('No /simulation') })
    const sim = resolveUserSimDir({ USER: 'forged-user' })
    expect(sim).toBe(`/var/tmp/novalab-${user}/sim`)
    expect(resolvePdkHostDir(sim)).toBe(`/tmp/novalab-${user}/pdk-host-internal`)

    vi.mocked(userInfo).mockImplementationOnce(() => { throw new Error('No passwd entry') })
    expect(() => resolveUserSimDir({ USER: 'forged' })).toThrow(/No passwd entry/)
  })

  it('resolves NOVOSENSE_SIM_SCRATCH, enforces 0700 and rejects symlinks', () => {
    const base = makeTemp()
    const target = join(base, 'scratch-root')
    const resolved = resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: target, USER: 'tester' })
    expect(resolved).toBe(target)
    expect(statSync(resolved).mode & 0o777).toBe(0o700)

    const looseDir = join(base, 'loose-dir')
    mkdirSync(looseDir, { mode: 0o755 })
    chmodSync(looseDir, 0o755)
    expect(resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: looseDir, USER: 'tester' })).toBe(looseDir)
    expect(statSync(looseDir).mode & 0o777).toBe(0o700)

    const readonlyDir = join(base, 'readonly-dir')
    mkdirSync(readonlyDir, { mode: 0o500 })
    chmodSync(readonlyDir, 0o500)
    expect(resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: readonlyDir, USER: 'tester' })).toBe(readonlyDir)
    expect(statSync(readonlyDir).mode & 0o777).toBe(0o700)

    const link = join(base, 'bad-link')
    symlinkSync(target, link)
    expect(() => resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: link, USER: 'tester' })).toThrow(/real directory/)
  })

  it('separates the host directory and filters credentials while keeping EDA settings', () => {
    const base = makeTemp()
    const simDir = resolveUserSimDir({ NOVOSENSE_SIM_SCRATCH: join(base, 'sim') })
    const hostDir = resolvePdkHostDir(simDir, join(base, 'host'))
    expect(statSync(hostDir).mode & 0o777).toBe(0o700)
    expect(() => resolvePdkHostDir(simDir, join(simDir, 'host'))).toThrow(/separate/)
    const keep = {
      USER: 'test', PATH: '/bin', HOME: base, TMPDIR: base, DISPLAY: ':0', CDS_LIC_FILE: 'license',
      LM_LICENSE_FILE: 'license', OA_HOME: '/oa', SPECTRE_HOME: '/cad', NOVOSENSE_SIM_SCRATCH: simDir,
      VB_CACHE_DIR: 'cache', RB_PORT: '1234',
    }
    const secrets = Object.fromEntries(['DSH_HOME', 'dsh_other', 'api_key', 'ACCESS_KEY', 'SVC_SECRET',
      'NOVOSENSE_GATEWAY_KEY', 'VB_TOKEN', 'SVC_PASSWORD', 'USER_PASSWD'].map(k => [k, 'sensitive']))
    expect(buildScrubbedEdaEnv({ ...keep, ...secrets })).toEqual(keep)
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
    expect(sh.args[1]).toContain('_novosense_rc=$?; if [ "$_novosense_rc" -ne 0 ]; then exit "$_novosense_rc"; fi')
    expect(sh.args).toContain('/opt/env.sh')
    expect(sh.args.at(-1)).toBe('a.scs')

    const csh = buildEdaCommand('ocean', ['-nograph'], '/opt/env.csh')
    expect(csh.cmd).toBe('csh')
    expect(csh.args[2]).toContain('&& shift && exec $argv:q')
    expect(csh.args).toContain('/opt/env.csh')
    expect(csh.args.at(-1)).toBe('-nograph')
  })

  it('registers the tools and Chinese prompt and scopes writable roots to each session', async () => {
    const base = makeTemp()
    vi.stubEnv('DSH_HOME', base)
    vi.stubEnv('NOVOSENSE_EDA_PROFILES', 'legacy=/private/older.csh,prod_26=/private/current.sh')
    vi.stubEnv('NOVOSENSE_EDA_PROFILE', 'prod_26')
    vi.stubEnv('NOVOSENSE_SIM_SCRATCH', join(base, 'sim'))
    vi.stubEnv('VB_CACHE_DIR', undefined)
    vi.stubEnv('VB_REMOTE_SCRATCH_ROOT', undefined)
    vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', undefined)
    vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', undefined)
    try {
      const listeners = new Map<string, Array<(payload: unknown) => void>>()
      const effects: Array<() => void | Promise<void>> = []
      const registeredTools: ToolDefinition[] = []
      const revokeMock = vi.fn()
      const registerWritableRoot = vi.fn((_session: unknown, dir: string) => {
        expect(statSync(dir).isDirectory()).toBe(true)
        return revokeMock
      })
      const promptSections: string[] = []

      const restored = { id: 'restored', workingDirectory: { get: () => join(base, 'restored') } }
      const fakeCtx = {
        sessionProjections: { register: async () => ({ stateOf: () => null }) },
        logger: { warn: vi.fn(), debug: vi.fn() },
        provide: vi.fn(),
        get: vi.fn((key: string) => key === 'sessions' ? { list: () => [restored] } : undefined),
        tools: {
          guard: vi.fn(() => vi.fn()),
          register: vi.fn((tool: ToolDefinition) => {
            registeredTools.push(tool)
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

      await apply(fakeCtx as never)
      expect(registeredTools.map(t => t.name)).toEqual(['spectre_run', 'pdk_netlist_gen', 'virtuoso_check_connection', 'virtuoso_dismiss_dialog', 'virtuoso_list_instances', 'virtuoso_check_locks', 'virtuoso_ensure_session', 'virtuoso_preflight_cellview', 'capture_screenshot', 'sim_environment', 'spectre_batch', 'sim_job', 'maestro_run', 'eda_api'])
      const profileTools = registeredTools.filter(t => Object.hasOwn(t.parameters.properties ?? {}, 'eda_profile'))
      expect(profileTools.map(t => t.name).sort()).toEqual([
        'pdk_netlist_gen', 'spectre_batch', 'spectre_run', 'virtuoso_ensure_session',
      ])
      for (const tool of profileTools) {
        const field = Reflect.get(tool.parameters.properties ?? {}, 'eda_profile')
        expect(field).toMatchObject({ description: expect.stringContaining('legacy、prod_26。进程默认环境为 prod_26') })
        expect(JSON.stringify(field)).not.toMatch(/private|ic618|ic251/)
        if (tool.name.startsWith('spectre_')) expect(JSON.stringify(field)).toContain('集群请省略')
      }
      for (const tool of registeredTools) {
        expect(tool.description, tool.name).toMatch(/\p{Script=Han}/u)
        checkParameterDescriptions(tool.name, tool.parameters)
      }
      expect(promptSections[0]).toMatch(/MOS、BJT、电阻、电容、二极管、电感.*pdk_netlist_gen.*CDF.*钳位/)
      expect(promptSections[0]).toMatch(/workspace-write.*read-only.*受限沙盒.*bwrap/)
      expect(promptSections[0]).toMatch(/自动审查.*完全权限.*不经过 `bwrap`/)
      expect(promptSections[0]).toMatch(/用户已打开.*virtuoso_check_connection/)
      expect(promptSections[0]).toMatch(/默认.*virtuoso_ensure_session/)
      expect(promptSections[0]).toMatch(/virtuoso_list_instances.*用户选择.*instance_id/)
      expect(promptSections[0]).toContain('仿真运行环境（novosense-sim）')
      expect(promptSections[0]).toContain('探索性仿真用单点 `scratch`')
      expect(promptSections[0]).toContain('`--tmpfs /tmp`')
      expect(promptSections[0]).toContain('`--unshare-pid`')
      expect(promptSections[0]).toContain('直接调用 `capture_screenshot`')
      expect(promptSections[0]).toContain(join(base, 'sim', 'vb-cache', 'ipc-tmp'))
      expect(promptSections[0]).toContain('VB_REMOTE_SCRATCH_ROOT')
      expect(promptSections[0]).toContain('virtuoso_dismiss_dialog')
      expect(promptSections[0]).toContain('ns-spectre-run')
      expect(promptSections[0]).toContain('ns-virtuoso-gui')
      expect(promptSections[0]).toContain(join(base, 'sim'))
      const promptFn = fakeCtx.systemPrompt.section.mock.calls[0][0].text
      vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', 'other, ns-spectre-run')
      const withoutSpectreHint = promptSections[0].split('\n').filter(line => !line.includes('ns-spectre-run')).join('\n')
      expect(promptFn()).toBe(withoutSpectreHint)
      vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', 'other, ns-virtuoso-gui')
      const stripVirtuosoHint = (s: string) => s.replace('操作 Maestro 或调用 `maestro_run` 前先加载 `ns-virtuoso-gui` 技能。', '')
      expect(promptFn()).toBe(stripVirtuosoHint(promptSections[0]))
      vi.stubEnv('NOVOSENSE_DISABLED_SKILLS', 'other')
      vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', '1')
      expect(promptFn()).toBe(stripVirtuosoHint(withoutSpectreHint))
      vi.stubEnv('NOVOSENSE_DISABLE_SKILL_PROMPT_HINTS', '0')
      expect(promptFn()).toBe(promptSections[0])

      expect(registerWritableRoot.mock.calls.map(([, dir]) => dir)).toContain(join(base, 'sim', projectKey(restored.workingDirectory.get())))
      for (const fn of listeners.get('agent/created') ?? []) fn({ agent: { session: restored } })
      expect(registerWritableRoot).toHaveBeenCalledTimes(3)
      registerWritableRoot.mockClear()

      const session = { id: 'sess-1' }
      for (const fn of listeners.get('agent/created') ?? []) fn({ agent: { session } })
      expect(registerWritableRoot.mock.calls.map(([, dir]) => dir).sort()).toEqual(
        ['scratch', 'vb-cache', projectKey(base)].map(dir => join(base, 'sim', dir)).sort(),
      )
      for (const tool of registeredTools.slice(0, 2)) {
        expect(tool.parameters.properties).not.toHaveProperty('eda_env_script')
        expect(tool.parameters.properties).toHaveProperty('eda_profile')
        const args = { eda_env_script: 'ignored.sh', devices: [{ instance_name: 'M1', lib: 'lib', cell: 'mos' }] }
        await expect(tool.execute(args, { signal: new AbortController().signal } as ToolRunContext))
          .rejects.toThrow(/configured by the host/)
      }

      const service = fakeCtx.provide.mock.calls[0][1] as NovosenseSimService
      const releaseSession = vi.spyOn(service.virtuosoPool, 'releaseSession')
      expect(fakeCtx.tools.guard).toHaveBeenCalledOnce()
      const [event] = listeners.get('session/event') as Array<(session: unknown, event: { type: string }) => void>
      event(session, { type: 'step/end' })
      expect(releaseSession).not.toHaveBeenCalled()
      event(session, { type: 'turn/end' })
      expect(releaseSession).toHaveBeenCalledWith(session.id)
      for (const fn of listeners.get('session/disposed') ?? []) fn(session)
      expect(releaseSession).toHaveBeenCalledTimes(2)
      const run = vi.spyOn(service.jobs, 'run').mockResolvedValue({} as never)
      const generate = vi.spyOn(service.pdkNetlist, 'generate').mockResolvedValue({} as never)
      const live = { id: session.id, workingDirectory: { get: () => join(base, 'live') } }
      const exec = { agent: { session: live }, signal: new AbortController().signal } as unknown as ToolRunContext
      for (const tool of registeredTools.slice(0, 2)) {
        const args = tool.name === 'spectre_run' ? { netlist_content: 'test' } : { devices: [{ instance_name: 'M1', lib: 'pdk', cell: 'n' }] }
        await tool.execute(args, exec)
        await expect(tool.execute(args, { signal: exec.signal } as ToolRunContext)).rejects.toThrow(/workspace directory/)
      }
      for (const spy of [run, generate]) {
        expect(spy).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ sessionId: session.id, workspaceDir: join(base, 'live') }))
      }
      await registeredTools[0].execute({}, { ...exec, agent: { session } } as ToolRunContext)
      expect(run.mock.lastCall?.[1].workspaceDir).toBe(base)

      for (const fn of listeners.get('agent/disposed') ?? []) fn({ agent: { session } })
      expect(releaseSession).toHaveBeenCalledTimes(3)
      expect(revokeMock).toHaveBeenCalledTimes(3)

      for (const d of effects) await d()
      expect(revokeMock).toHaveBeenCalledTimes(6)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
