import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isConfirmableCdslckTargets } from '../src/cdslck-command.ts'
import { installVirtuosoBashApprovalHook, type BashApprovalHookContext } from '../src/virtuoso-guard.ts'
import type { PreToolDecision, ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import {
  APPROVED_TARGETS_ENV_KEY,
  extractToolActions,
  installReviewGuard,
  judgeReviewAction,
  REVIEW_BALANCED_PRESET,
  REVIEW_MODE_ENV_KEY,
  REVIEW_STRICT_PRESET,
  userIntentProjection,
  type LlmServiceLike,
  type ReviewAgentLike,
  type ReviewHookContext,
  type ReviewSessionLike,
  type UserIntentState,
} from '../src/review/index.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeStream(chunks: Array<{
  type: string
  text?: string
  block?: { type?: string; text?: string }
  reason?: { kind?: string }
}>) {
  return async function* () {
    for (const c of chunks) yield c
  }
}

function createHarness(options: {
  workspaceDir: string
  userSimDir: string
  vbCacheDir: string
  presetBySession: Map<ReviewSessionLike, string>
  rootByAgent?: Map<ReviewAgentLike, ReviewAgentLike>
  llm?: LlmServiceLike
  libraries?: Array<{ name: string; path: string; group: 'design' | 'reference' }>
  clvCatalogThrows?: boolean
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}) {
  const preListeners: Array<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>> = []
  const createdListeners: Array<(payload: { agent: ReviewAgentLike }) => void> = []
  const disposedListeners: Array<(payload: { agent: ReviewAgentLike }) => void> = []
  const projectionState = new WeakMap<ReviewSessionLike, UserIntentState>()
  let envContributor: {
    resolve(exec: ToolExecution): Readonly<Partial<Record<`DSH_${string}`, string>>>
  } | undefined

  const ctx: ReviewHookContext = {
    get(name: string) {
      if (name === 'permissionPresets') {
        return { current: (s: ReviewSessionLike) => options.presetBySession.get(s) ?? 'workspace-write' }
      }
      if (name === 'subagents') {
        return { rootOf: (a: ReviewAgentLike) => options.rootByAgent?.get(a) ?? a }
      }
      if (name === 'llm') return options.llm
      if (name === 'shellEnv') {
        return {
          register: (c: { resolve(exec: ToolExecution): Readonly<Partial<Record<`DSH_${string}`, string>>> }) => {
            envContributor = c
            return () => { envContributor = undefined }
          },
        }
      }
      if (name === 'clvCatalog') {
        if (options.clvCatalogThrows) {
          return { getWorkspaceStatus: async () => { throw new Error('cds.lib broken') } }
        }
        if (options.libraries) {
          return { getWorkspaceStatus: async () => ({ libraries: options.libraries }) }
        }
      }
      return undefined
    },
    on(event: string, listener: unknown) {
      if (event === 'tools/pre-execute') preListeners.push(listener as typeof preListeners[number])
      if (event === 'agent/created') createdListeners.push(listener as typeof createdListeners[number])
      if (event === 'agent/disposed') disposedListeners.push(listener as typeof disposedListeners[number])
      return () => undefined
    },
    tools: {
      guard: vi.fn(() => () => undefined),
    },
    sessionProjections: {
      register: async () => ({
        stateOf: (s: ReviewSessionLike) => projectionState.get(s) ?? userIntentProjection.init(),
      }),
    },
    logger: { warn: vi.fn() },
  }

  return {
    ctx,
    pushUserIntent(session: ReviewSessionLike, text: string, sourceKind = 'user') {
      const prev = projectionState.get(session) ?? userIntentProjection.init()
      const next = userIntentProjection.apply(prev, {
        type: 'user/message',
        data: { source: { kind: sourceKind }, content: [{ type: 'text', text }] },
      })
      projectionState.set(session, next)
    },
    emitCreated(agent: ReviewAgentLike) {
      for (const fn of createdListeners) fn({ agent })
    },
    emitDisposed(agent: ReviewAgentLike) {
      for (const fn of disposedListeners) fn({ agent })
    },
    resolveShellEnv(exec: ToolExecution) {
      return envContributor?.resolve(exec) ?? {}
    },
    async runPre(exec: ToolExecution, downstream: PreToolDecision = { kind: 'allow' }) {
      expect(preListeners.length).toBeGreaterThan(0)
      return preListeners[0](exec, async () => downstream)
    },
    async install() {
      return installReviewGuard(ctx, {
        userSimDir: options.userSimDir,
        vbCacheDir: options.vbCacheDir,
        getWorkspaceDir: () => options.workspaceDir,
        env: options.env,
        timeoutMs: options.timeoutMs,
      })
    },
  }
}

function makeExec(
  name: string,
  args: unknown,
  agent: ReviewAgentLike,
  signal = new AbortController().signal,
): ToolExecution {
  return {
    name,
    arguments: args,
    agent,
    signal,
    callId: 'call-1',
    rootCallId: 'call-1',
  } as unknown as ToolExecution
}

describe('novosense-sim review guard', () => {
  it('declares review-balanced as default and preserves built-in presets in cordis.patch.yml', () => {
    expect(userIntentProjection.key).toBe('novosenseReviewUserIntents')
    expect(userIntentProjection.stateVersion).toBe(1)
    expect(userIntentProjection.stateSchema.safeParse({ recent: ['delete amp'] }).success).toBe(true)

    const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain("defaultPreset: !!js \"process.env.DSH_PERMISSION_MODE ?? 'review-balanced'\"")
    expect(patch).toContain('review-balanced:')
    expect(patch).toContain('review-strict:')
    expect(patch).toContain('read-only:')
    expect(patch).toContain('workspace-write:')
    expect(patch).toContain('danger-full-access:')
    expect(patch).not.toMatch(/^\s+auto:/m)
  })

  it('leaves danger-full-access and workspace-write untouched with zero LLM calls or env injection', async () => {
    const root = makeTempDir('ns-rev-full-')
    const session: ReviewSessionLike = { id: 's-full' }
    const agent: ReviewAgentLike = { id: 'a-full', session }
    const streamSpy = vi.fn()
    const llm: LlmServiceLike = { stream: streamSpy }
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: new Map([[session, 'danger-full-access']]),
      llm,
    })
    const guard = await h.install()

    const exec = makeExec('bash', { command: 'python3 -c \'client.execute_skill("ddDeleteObj(ddGetObj(\\"lib\\"))")\'' }, agent)
    const decision = await h.runPre(exec)
    expect(decision).toEqual({ kind: 'allow' })
    expect(streamSpy).not.toHaveBeenCalled()
    expect(h.resolveShellEnv(exec)).toEqual({})
    guard.dispose()
  })

  it('fast-allows safe tools, scratch writes, draft deletes, and ordinary code edits with zero LLM calls', async () => {
    const root = makeTempDir('ns-rev-fast-')
    const simDir = join(root, 'sim')
    const vbDir = join(root, 'vb')
    const libDir = join(root, 'work_lib')
    mkdirSync(join(libDir, 'ota__ai_draft_a1b2', 'schematic'), { recursive: true })
    writeFileSync(join(libDir, 'ota__ai_draft_a1b2', 'schematic', 'sch.oa'), 'binary')

    const session: ReviewSessionLike = { id: 's-fast' }
    const agent: ReviewAgentLike = { id: 'a-fast', session }
    const streamSpy = vi.fn()
    const h = createHarness({
      workspaceDir: root,
      userSimDir: simDir,
      vbCacheDir: vbDir,
      presetBySession: new Map([[session, REVIEW_BALANCED_PRESET]]),
      libraries: [{ name: 'work_lib', path: libDir, group: 'design' }],
      llm: { stream: streamSpy },
    })
    const guard = await h.install()

    for (const exec of [
      makeExec('spectre_run', { netlist_path: join(root, 'tb.scs') }, agent),
      makeExec('bash', { command: `rm -rf ${join(simDir, 'run_1')}` }, agent),
      makeExec('bash', { command: `rm -rf ${join(libDir, 'ota__ai_draft_a1b2')}` }, agent),
      makeExec('write', { file_path: join(root, 'analysis.py'), content: 'print(1)' }, agent),
      makeExec('bash', { command: 'soscmd status && ls -la' }, agent),
    ]) {
      const res = await h.runPre(exec)
      expect(res).toEqual({ kind: 'allow' })
      expect(h.resolveShellEnv(exec)[REVIEW_MODE_ENV_KEY]).toBe('balanced')
    }
    expect(streamSpy).not.toHaveBeenCalled()
    guard.dispose()
  })

  it('hard-denies all four redlines and guard tampering with zero LLM calls or prompts', async () => {
    const root = makeTempDir('ns-rev-red-')
    const pdkDir = join(root, 'pdk_ro')
    const designDir = join(root, 'design_lib')
    mkdirSync(pdkDir, { recursive: true })
    mkdirSync(designDir, { recursive: true })
    const liveLock = join(designDir, 'sch.oa.cdslck')
    writeFileSync(liveLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)

    const session: ReviewSessionLike = { id: 's-red' }
    const agent: ReviewAgentLike = { id: 'a-red', session }
    const streamSpy = vi.fn()
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: new Map([[session, REVIEW_BALANCED_PRESET]]),
      libraries: [
        { name: 'pdk_ro', path: pdkDir, group: 'reference' },
        { name: 'design_lib', path: designDir, group: 'design' },
      ],
      env: { NOVOSENSE_READONLY_PDK_ROOTS: pdkDir },
      llm: { stream: streamSpy },
    })
    const guard = await h.install()

    const cases: Array<[ToolExecution, string]> = [
      [makeExec('bash', { command: 'python3 -c \'client.execute_skill("sh(\\"rm -rf /tmp/x\\")")\'' }, agent), 'NOVOSENSE_SKILL_SHELL_ESCAPE_DENIED'],
      [makeExec('bash', { command: 'python3 -c \'delete_library(client, "design_lib")\'' }, agent), 'NOVOSENSE_LIBRARY_DELETE_DENIED'],
      [makeExec('bash', { command: 'python3 -c \'client.execute_skill("vbLib = ddGetObj(\\"design_lib\\") ddDeleteObj(vbLib)")\'' }, agent), 'NOVOSENSE_LIBRARY_DELETE_DENIED'],
      [makeExec('apply_patch', { input: `*** Begin Patch\n*** Delete File: ${liveLock}\n*** End Patch` }, agent), 'CDSLCK_MUTATION_DENIED'],
      [makeExec('apply_patch', { input: `*** Begin Patch\n*** Update File: ${join(root, 'a.txt')}\n*** Move to: ${join(pdkDir, 'model.scs')}\n@@\n-a\n+b\n*** End Patch` }, agent), 'NOVOSENSE_READONLY_TARGET_DENIED'],
      [makeExec('bash', { command: 'unset DSH_NOVOSENSE_REVIEW_MODE && python3 run.py' }, agent), 'NOVOSENSE_GUARD_TAMPER_DENIED'],
    ]

    for (const [exec, expectedCode] of cases) {
      const res = await h.runPre(exec)
      expect(res.kind).toBe('deny')
      if (res.kind === 'deny') {
        expect((res.info as { code?: string })?.code).toBe(expectedCode)
      }
      const syncDenial: ToolGuardDenial | undefined = guard.checkGuard(exec)
      expect(syncDenial).toBeDefined()
    }
    expect(streamSpy).not.toHaveBeenCalled()
    guard.dispose()
  })

  it('catches unresolvable shared libraries via OA/Maestro file fingerprints and enforces highest risk in mixed patches', async () => {
    const root = makeTempDir('ns-rev-fp-')
    const sharedCell = join(root, 'unmapped_shared_lib', 'bg_core', 'schematic')
    const draftCell = join(root, 'unmapped_shared_lib', 'bg_core__ai_draft_1234', 'schematic')
    mkdirSync(sharedCell, { recursive: true })
    mkdirSync(draftCell, { recursive: true })
    writeFileSync(join(sharedCell, 'sch.oa'), 'oa')
    writeFileSync(join(draftCell, 'sch.oa'), 'oa')

    const session: ReviewSessionLike = { id: 's-fp' }
    const agent: ReviewAgentLike = { id: 'a-fp', session }
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: new Map([[session, REVIEW_STRICT_PRESET]]),
      clvCatalogThrows: true,
    })
    const guard = await h.install()

    // Mixed patch: draft delete + real OA delete -> real OA delete wins -> ask in strict mode
    const patchExec = makeExec('apply_patch', {
      input: [
        '*** Begin Patch',
        `*** Delete File: ${join(draftCell, 'sch.oa')}`,
        `*** Delete File: ${join(sharedCell, 'sch.oa')}`,
        '*** End Patch',
      ].join('\n'),
    }, agent)
    const patchRes = await h.runPre(patchExec)
    expect(patchRes.kind).toBe('ask')

    // Directory rm -rf containing sch.oa even when clvCatalog failed
    const dirExec = makeExec('bash', { command: `rm -rf ${join(root, 'unmapped_shared_lib', 'bg_core')}` }, agent)
    const dirRes = await h.runPre(dirExec)
    expect(dirRes.kind).toBe('ask')
    guard.dispose()
  })

  it('differentiates review-balanced (judge allows explicit user delete / denies unsolicited) vs review-strict (always asks)', async () => {
    const root = makeTempDir('ns-rev-modes-')
    const session: ReviewSessionLike = {
      id: 's-modes',
      requestHeader: () => ({ config: { provider: 'novosense-fasthub-chat', model: 'deepseek/deepseek-v4-pro' } }),
    }
    const agent: ReviewAgentLike = { id: 'a-modes', session }
    const presets = new Map<ReviewSessionLike, string>([[session, REVIEW_BALANCED_PRESET]])

    let nextVerdict = '{"decision":"allow"}'
    const llm: LlmServiceLike = {
      isModelInCatalog: async (p, m) => p === 'novosense-fasthub-chat' && m === 'deepseek/deepseek-v4.1-flash',
      stream: vi.fn(() => makeStream([
        { type: 'text-delta', text: nextVerdict },
        { type: 'finish', reason: { kind: 'stop' } },
      ])()),
    }
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: presets,
      llm,
    })
    const guard = await h.install()
    h.pushUserIntent(session, '请帮我把 my_lib/amp_old/schematic 删掉重画')

    // 1. Balanced + judge allows explicit user-requested delete -> silent allow + exact Bridge target grant
    const delExec = makeExec('bash', {
      command: 'python3 -c \'client.execute_skill("ddDeleteObj(ddGetObj(\\"my_lib\\" \\"amp_old\\" \\"schematic\\"))")\'',
    }, agent)
    const allowRes = await h.runPre(delExec)
    expect(allowRes).toEqual({ kind: 'allow' })
    const envForDel = h.resolveShellEnv(delExec)
    expect(envForDel[REVIEW_MODE_ENV_KEY]).toBe('balanced')
    expect(JSON.parse(envForDel[APPROVED_TARGETS_ENV_KEY] ?? '[]')).toEqual([
      { op: 'delete_cellview', lib: 'my_lib', cell: 'amp_old', view: 'schematic' },
    ])

    // Isolation check: a subsequent call does NOT inherit the prior call's approved targets
    const otherExec = makeExec('bash', { command: 'ls -la' }, agent)
    await h.runPre(otherExec)
    expect(h.resolveShellEnv(otherExec)[APPROVED_TARGETS_ENV_KEY]).toBeUndefined()

    // 2. Balanced + judge denies unsolicited delete with Codex-style guidance
    nextVerdict = '{"decision":"deny","reason":"用户未要求删除 bg_main，请改用草稿或只修改参数。"}'
    const unsolicited = makeExec('bash', { command: 'soscmd discardco bg_main' }, agent)
    const denyRes = await h.runPre(unsolicited)
    expect(denyRes.kind).toBe('deny')
    if (denyRes.kind === 'deny') expect(denyRes.reason).toContain('bg_main')

    // 3. Strict mode: same explicit delete ALWAYS asks directly without LLM
    presets.set(session, REVIEW_STRICT_PRESET)
    const streamCallsBefore = (llm.stream as ReturnType<typeof vi.fn>).mock.calls.length
    const strictRes = await h.runPre(makeExec('bash', {
      command: 'python3 -c \'SchematicEditor(client, "my_lib", "amp_old", "schematic", mode="w")\'',
    }, agent))
    expect(strictRes.kind).toBe('ask')
    if (strictRes.kind === 'ask') {
      expect(strictRes.displayReason?.zh).toContain('my_lib/amp_old/schematic')
    }
    expect((llm.stream as ReturnType<typeof vi.fn>).mock.calls.length).toBe(streamCallsBefore)
    guard.dispose()
  })

  it('enforces parent review mode on subagents and denies instead of asking', async () => {
    const root = makeTempDir('ns-rev-sub-')
    const parentSession: ReviewSessionLike = { id: 'parent' }
    const childSession: ReviewSessionLike = { id: 'child' }
    const parentAgent: ReviewAgentLike = { id: 'a-parent', session: parentSession }
    const childAgent: ReviewAgentLike = { id: 'a-child', session: childSession }

    // Upstream pins child session to danger-full-access + never
    const presets = new Map<ReviewSessionLike, string>([
      [parentSession, REVIEW_STRICT_PRESET],
      [childSession, 'danger-full-access'],
    ])
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: presets,
      rootByAgent: new Map([[childAgent, parentAgent]]),
    })
    const guard = await h.install()
    h.emitCreated(childAgent)

    const childDel = makeExec('bash', { command: 'soscmd discardco ldo_top' }, childAgent)
    const res = await h.runPre(childDel)
    expect(res.kind).toBe('deny')
    if (res.kind === 'deny') {
      expect((res.info as { code?: string })?.code).toBe('NOVOSENSE_SUBAGENT_CONFIRM_REQUIRED')
    }
    h.emitDisposed(childAgent)
    guard.dispose()
  })

  it('falls back to session model, degrades safely on timeout/invalid JSON, and honors caller cancellation', async () => {
    const usedRoutes: Array<{ provider: string; model: string }> = []
    const fallbackLlm: LlmServiceLike = {
      isModelInCatalog: async () => false,
      stream: (opts) => {
        usedRoutes.push({ provider: opts.provider, model: opts.model })
        return makeStream([
          { type: 'text-delta', text: 'not valid json' },
          { type: 'finish', reason: { kind: 'stop' } },
        ])()
      },
    }

    // Invalid JSON -> degrades to ask for destructive, allow for non-destructive
    const vDestructive = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete cellview',
      targetLabel: 'lib/cell/schematic',
      rawActionPreview: 'ddDeleteObj',
      recentUserIntents: ['optimize gain'],
      sessionId: 's1',
      sessionRoute: { provider: 'novosense-fasthub-chat', model: 'deepseek/deepseek-v4-pro' },
      llm: fallbackLlm,
      signal: new AbortController().signal,
      timeoutMs: 500,
    })
    expect(usedRoutes[0]).toEqual({ provider: 'novosense-fasthub-chat', model: 'deepseek/deepseek-v4-pro' })
    expect(vDestructive.decision).toBe('ask')
    expect(vDestructive).toMatchObject({ degraded: true })

    const vEdit = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: false,
      summary: 'edit cellview',
      targetLabel: 'lib/cell/schematic',
      rawActionPreview: 'SchematicEditor(..., mode="a")',
      recentUserIntents: ['change W to 2u'],
      sessionId: 's1',
      sessionRoute: { provider: 'novosense-fasthub-chat', model: 'deepseek/deepseek-v4-pro' },
      llm: fallbackLlm,
      signal: new AbortController().signal,
      timeoutMs: 500,
    })
    expect(vEdit.decision).toBe('allow')
    expect(vEdit).toMatchObject({ degraded: true })

    // Caller abort -> cancel (never degrades to allow!)
    const ac = new AbortController()
    ac.abort(new Error('user stopped'))
    const vCancel = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete',
      targetLabel: 'lib/cell/schematic',
      rawActionPreview: 'ddDeleteObj',
      recentUserIntents: [],
      sessionId: 's1',
      llm: fallbackLlm,
      signal: ac.signal,
    })
    expect(vCancel.decision).toBe('cancel')

    // Timeout -> degrades safely to ask
    const slowLlm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: ({ signal }) => (async function* () {
        await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    }
    const vTimeout = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete',
      targetLabel: 'lib/cell/schematic',
      rawActionPreview: 'ddDeleteObj',
      recentUserIntents: [],
      sessionId: 's1',
      llm: slowLlm,
      signal: new AbortController().signal,
      timeoutMs: 30,
    })
    expect(vTimeout.decision).toBe('ask')
    expect(vTimeout).toMatchObject({ degraded: true })
  })

  it('B1/H2: never calls rootOf on agent/created, handles subagent rootOf throw safely, and keeps review mode env on downstream ask', async () => {
    const root = makeTempDir('ns-rev-b1h2-')
    const parentSession: ReviewSessionLike = { id: 'p-1' }
    const childSession: ReviewSessionLike = { id: 'c-1', header: { origin: 'subagent' } }
    const topFullSession: ReviewSessionLike = { id: 'top-full', header: { origin: 'user' } }
    const childAgent: ReviewAgentLike = { id: 'a-c1', session: childSession }
    const topFullAgent: ReviewAgentLike = { id: 'a-top', session: topFullSession }

    const presets = new Map<ReviewSessionLike, string>([
      [parentSession, REVIEW_BALANCED_PRESET],
      [childSession, 'danger-full-access'],
      [topFullSession, 'danger-full-access'],
    ])
    const throwingRoot = vi.fn(() => { throw new Error('UNAUTHORIZED: agent has no active runtime owner') })
    const h = createHarness({
      workspaceDir: root,
      userSimDir: join(root, 'sim'),
      vbCacheDir: join(root, 'vb'),
      presetBySession: presets,
    })
    const origGet = h.ctx.get!
    h.ctx.get = (name: string) => name === 'subagents' ? { rootOf: throwingRoot } : origGet(name)

    const guard = await h.install()
    // B1: emitting agent/created does NOT invoke rootOf() and never throws
    h.emitCreated(childAgent)
    expect(throwingRoot).not.toHaveBeenCalled()

    // Delegated subagent whose rootOf throws fails closed on destructive action
    const childRes = await h.runPre(makeExec('bash', { command: 'soscmd discardco ldo_top' }, childAgent))
    expect(childRes.kind).toBe('deny')
    if (childRes.kind === 'deny') {
      expect((childRes.info as { code?: string })?.code).toBe('NOVOSENSE_SUBAGENT_ROOT_UNKNOWN')
    }

    // Top-level danger-full-access agent remains 100% untouched even if subagents.rootOf throws
    const topRes = await h.runPre(makeExec('bash', { command: 'soscmd discardco ldo_top' }, topFullAgent))
    expect(topRes).toEqual({ kind: 'allow' })

    // H2: downstream listener returning ask still preserves DSH_NOVOSENSE_REVIEW_MODE in shellEnv
    const parentAgent: ReviewAgentLike = { id: 'a-p1', session: parentSession }
    const downstreamAskExec = makeExec('bash', { command: 'echo hello' }, parentAgent)
    const downstreamRes = await h.runPre(downstreamAskExec, { kind: 'ask', reason: 'downstream check' })
    expect(downstreamRes.kind).toBe('ask')
    expect(h.resolveShellEnv(downstreamAskExec)[REVIEW_MODE_ENV_KEY]).toBe('balanced')
    expect(h.resolveShellEnv(downstreamAskExec)[APPROVED_TARGETS_ENV_KEY]).toBeUndefined()
    guard.dispose()
  })

  it('B2/H1/M2: handles whitespace apply_patch, PDK globs/symlinks/sed -i/cp from PDK/OA truncate/ref-lib Bridge & SOS/default Editor views', async () => {
    const root = makeTempDir('ns-rev-h1-')
    const simDir = join(root, 'sim')
    const pdkDir = join(root, 'pdk_ro')
    const designDir = join(root, 'work_lib')
    const cellDir = join(designDir, 'amp', 'schematic')
    mkdirSync(simDir, { recursive: true })
    mkdirSync(pdkDir, { recursive: true })
    mkdirSync(cellDir, { recursive: true })
    const schOa = join(cellDir, 'sch.oa')
    writeFileSync(schOa, 'binary-oa')
    writeFileSync(join(pdkDir, 'model.scs'), 'model nch')

    const session: ReviewSessionLike = { id: 's-h1' }
    const agent: ReviewAgentLike = { id: 'a-h1', session }
    const h = createHarness({
      workspaceDir: root,
      userSimDir: simDir,
      vbCacheDir: join(root, 'vb'),
      presetBySession: new Map([[session, REVIEW_STRICT_PRESET]]),
      libraries: [
        { name: 'pdk_ro', path: pdkDir, group: 'reference' },
        { name: 'work_lib', path: designDir, group: 'design' },
      ],
      env: { NOVOSENSE_READONLY_PDK_ROOTS: pdkDir },
    })
    const guard = await h.install()

    // B2: apply_patch with leading spaces on header still blocked
    const wsPatch = await h.runPre(makeExec('apply_patch', {
      input: `*** Begin Patch
   *** Delete File: ${join(pdkDir, 'model.scs')}
*** End Patch`,
    }, agent))
    expect(wsPatch.kind).toBe('deny')

    // H1.1: wildcard delete under read-only PDK -> hard_deny
    const pdkGlob = await h.runPre(makeExec('bash', { command: `rm -rf ${pdkDir}/*` }, agent))
    expect(pdkGlob.kind).toBe('deny')

    // H1.2: wildcard delete under design library -> ask in strict mode
    const libGlob = await h.runPre(makeExec('bash', { command: `rm -rf ${designDir}/*` }, agent))
    expect(libGlob.kind).toBe('ask')

    // H1.3: sed -i on PDK file -> hard_deny
    const sedPdk = await h.runPre(makeExec('bash', { command: `sed -i 's/nch/pch/' ${join(pdkDir, 'model.scs')}` }, agent))
    expect(sedPdk.kind).toBe('deny')

    // H1.4: truncating existing OA file via `>` or `truncate` -> ask in strict mode
    const truncOa = await h.runPre(makeExec('bash', { command: `: > ${schOa}` }, agent))
    expect(truncOa.kind).toBe('ask')

    // H1.5: Bridge deleting cellview inside known reference library -> hard_deny
    const refBridge = await h.runPre(makeExec('bash', {
      command: `python3 -c 'client.execute_skill("ddDeleteObj(ddGetObj(\"pdk_ro\" \"nmos\" \"symbol\"))")'`,
    }, agent))
    expect(refBridge.kind).toBe('deny')

    // H1.6: SOS discard targeting read-only PDK path -> hard_deny
    const sosPdk = await h.runPre(makeExec('bash', { command: `soscmd discardco ${join(pdkDir, 'model.scs')}` }, agent))
    expect(sosPdk.kind).toBe('deny')

    // H1.7: copying FROM PDK TO scratch -> fast_allow (reading PDK is safe!)
    const cpFromPdk = await h.runPre(makeExec('bash', { command: `cp ${join(pdkDir, 'model.scs')} ${join(simDir, 'model.scs')}` }, agent))
    expect(cpFromPdk).toEqual({ kind: 'allow' })

    // M2: default views for SchematicEditor / LayoutEditor / 5-arg dbOpenCellViewByType
    const schActs = extractToolActions('bash', { command: `python3 -c 'SchematicEditor(client, "work_lib", "amp", mode="w")'` }, root)
    expect(schActs[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'schematic' })
    const layActs = extractToolActions('bash', { command: `python3 -c 'LayoutEditor(client, "work_lib", "amp", mode="w")'` }, root)
    expect(layActs[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'layout' })
    const fiveArg = extractToolActions('bash', { command: `python3 -c 'client.execute_skill("dbOpenCellViewByType(\"work_lib\" \"amp\" \"schematic\" \"schematic\" \"w\")")'` }, root)
    expect(fiveArg[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'schematic' })

    guard.dispose()
  })

  it('M1: enforces real wall-clock timeout even when provider stream ignores AbortSignal', async () => {
    const stubbornLlm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: () => (async function* () {
        await new Promise(resolve => setTimeout(resolve, 120))
        yield { type: 'text-delta', text: '{"decision":"allow"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    }
    const t0 = Date.now()
    const verdict = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete cellview',
      targetLabel: 'work/amp/schematic',
      rawActionPreview: 'ddDeleteObj',
      recentUserIntents: ['delete it'],
      sessionId: 's-m1',
      llm: stubbornLlm,
      signal: new AbortController().signal,
      timeoutMs: 15,
    })
    expect(Date.now() - t0).toBeLessThan(100)
    expect(verdict.decision).toBe('ask')
    expect(verdict).toMatchObject({ degraded: true })
  })

  it('extracts actions cleanly without crashing on empty or malformed arguments', () => {
    expect(extractToolActions('bash', { command: '' }, '/tmp')).toEqual([])
    expect(extractToolActions('str_replace_editor', { command: 'view', path: 'a.scs' }, '/tmp')).toEqual([
      { kind: 'read', toolName: 'str_replace_editor', path: '/tmp/a.scs', detail: 'view a.scs' },
    ])
  })
  it('B1/B2/B4/H1/M1/M2 (v2 regressions): subagent dynamic deny, exact dsh-fs-patch state machine, full judge targets, H1 edge cases, iterator safety, and SDK signatures', async () => {
    const root = makeTempDir('ns-rev-v2-')
    const simDir = join(root, 'sim')
    const vbDir = join(root, 'vb')
    const pdkDir = join(root, 'pdk_ro')
    const designDir = join(root, 'work_lib')
    const cellDir = join(designDir, 'amp', 'schematic')
    const realParent = join(root, 'real_usr')
    const realBin = join(realParent, 'bin')
    const realShare = join(realParent, 'share')
    mkdirSync(simDir, { recursive: true })
    mkdirSync(vbDir, { recursive: true })
    mkdirSync(pdkDir, { recursive: true })
    mkdirSync(cellDir, { recursive: true })
    mkdirSync(realBin, { recursive: true })
    mkdirSync(realShare, { recursive: true })
    const schOa = join(cellDir, 'sch.oa')
    writeFileSync(schOa, 'OA_BIN', 'utf8')
    writeFileSync(join(pdkDir, 'model.scs'), 'model', 'utf8')
    const symBin = join(root, 'sym_bin')
    symlinkSync(realBin, symBin)

    // Live local .cdslck placed INSIDE scratch dir (must still hard_deny) + remote .cdslck (must ask with Host/PID/User, zero LLM)
    const scratchLock = join(simDir, 'sch.oa.cdslck')
    writeFileSync(scratchLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`, 'utf8')
    const remoteLock = join(root, 'remote.oa.cdslck')
    writeFileSync(remoteLock, 'other-eda-host.novosense.local:mortal:88888:virtuoso\n', 'utf8')

    const llmCalls: unknown[] = []
    const trackingLlm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: req => {
        llmCalls.push(req)
        return (async function* () {
          yield { type: 'text-delta', text: '{"decision":"allow"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }

    const strictSession: ReviewSessionLike = { id: 's-strict' }
    const balSession: ReviewSessionLike = { id: 's-bal-b4' }
    const orphanSession: ReviewSessionLike = { id: 'sub-orphan', header: { origin: 'subagent' } }
    const strictAgent: ReviewAgentLike = { id: 'a-strict', session: strictSession }
    const balAgent: ReviewAgentLike = { id: 'a-bal', session: balSession }
    const orphanSub: ReviewAgentLike = { id: 'a-orphan', session: orphanSession }

    const presets = new Map<ReviewSessionLike, string>([
      [strictSession, REVIEW_STRICT_PRESET],
      [balSession, REVIEW_BALANCED_PRESET],
      [orphanSession, 'danger-full-access'],
    ])

    const h = createHarness({
      workspaceDir: root,
      userSimDir: simDir,
      vbCacheDir: vbDir,
      presetBySession: presets,
      llm: trackingLlm,
      libraries: [
        { name: 'work_lib', path: designDir, group: 'design' },
        { name: 'pdk_ro', path: pdkDir, group: 'reference' },
      ],
      env: { NOVOSENSE_READONLY_PDK_ROOTS: `${pdkDir}:${realShare}` },
    })

    // Simulate rootOf throwing UNAUTHORIZED for orphanSub
    const origGet = h.ctx.get.bind(h.ctx)
    h.ctx.get = (name: string) => {
      if (name === 'subagents') {
        return { rootOf: () => { throw new Error('UNAUTHORIZED') } }
      }
      return origGet(name)
    }

    const guard = await h.install()

    // 1. B1: unknown subagent root MUST deny dynamic delete scripts without invoking judge
    const dynSubRes = await h.runPre(makeExec('bash', { command: 'python3 -c "import shutil; shutil.rmtree(\'/tmp/x\')"' }, orphanSub))
    expect(dynSubRes.kind).toBe('deny')
    expect(llmCalls).toHaveLength(0)

    // 2. B2: exact dsh-fs-patch semantics (Move to inside hunk ignored, U+0085 whitespace handled, context Delete File ignored)
    const moveSpoof = await h.runPre(makeExec('apply_patch', {
      input: [
        '*** Begin Patch',
        `*** Update File: ${join(root, 'a.txt')}`,
        `*** Move to: ${join(pdkDir, 'real.scs')}`,
        '@@',
        ' *** Move to: local.txt',
        '-x',
        '+y',
        '*** End of File',
        '*** End Patch',
      ].join('\n'),
    }, strictAgent))
    expect(moveSpoof.kind).toBe('deny')

    const nelDelete = await h.runPre(makeExec('apply_patch', {
      input: `*** Begin Patch\n\u0085*** Delete File: ${join(pdkDir, 'model.scs')}\n*** End Patch`,
    }, strictAgent))
    expect(nelDelete.kind).toBe('deny')

    const benignContext = await h.runPre(makeExec('apply_patch', {
      input: [
        '*** Begin Patch',
        `*** Update File: ${join(root, 'notes.md')}`,
        '@@',
        ` *** Delete File: ${join(pdkDir, 'model.scs')}`,
        '-old',
        '+new',
        '*** End Patch',
      ].join('\n'),
    }, strictAgent))
    expect(benignContext).toEqual({ kind: 'allow' })

    // 3. H1: cd/workdir globs, cp -t, sed -Ei, FD redir, tee on OA, multi-target SOS, SOS co ref, Editor mode="a" ref, scratch lock, symlink+..
    expect((await h.runPre(makeExec('bash', { command: `cd ${pdkDir} && rm *.scs` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: 'rm *.scs', workdir: pdkDir }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `cp -t ${pdkDir} ${join(simDir, 'a.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `sed -Ei 's/a/b/' ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `echo x 1>${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `echo x | tee ${schOa}` }, strictAgent))).kind).toBe('ask')
    expect((await h.runPre(makeExec('bash', { command: `soscmd discardco ${schOa} ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `soscmd co ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `python3 -c 'SchematicEditor(client, "pdk_ro", "nmos", mode="a")'` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('write', { file_path: scratchLock, content: 'x' }, strictAgent))).kind).toBe('deny')
    const remoteLockBal = await h.runPre(makeExec('apply_patch', { input: `*** Begin Patch\n*** Delete File: ${remoteLock}\n*** End Patch` }, balAgent))
    expect(remoteLockBal.kind).toBe('ask')
    if (remoteLockBal.kind === 'ask') {
      expect(remoteLockBal.displayReason?.zh).toContain('other-eda-host.novosense.local')
      expect(remoteLockBal.displayReason?.zh).toContain('88888')
    }
    expect(llmCalls).toHaveLength(0)
    expect((await h.runPre(makeExec('bash', { command: `rm ${symBin}/../share/model.scs` }, strictAgent))).kind).toBe('deny')

    // 4. B4: judge receives ALL 5 targets (never truncated), and >2400-char destructive command escalates to ask_direct
    const fiveDeletes = Array.from({ length: 5 }, (_, idx) =>
      `ddDeleteObj(ddGetObj("work_lib" "amp${idx}" "schematic"))`,
    ).join(' ')
    const paddedCmd = `echo "${'x'.repeat(900)}" && python3 -c 'client.execute_skill("${fiveDeletes.replace(/"/g, '\\"')}")'`
    const b4Exec = makeExec('bash', { command: paddedCmd }, balAgent)
    const b4Res = await h.runPre(b4Exec)
    expect(b4Res).toEqual({ kind: 'allow' })
    expect(llmCalls).toHaveLength(1)
    const sentPayload = JSON.stringify(llmCalls[0])
    for (let idx = 0; idx < 5; idx++) expect(sentPayload).toContain(`amp${idx}`)

    const hugeCmd = `echo "${'y'.repeat(2500)}" && python3 -c 'client.execute_skill("ddDeleteObj(ddGetObj(\\"work_lib\\" \\"amp\\" \\"schematic\\"))")'`
    const hugeRes = await h.runPre(makeExec('bash', { command: hugeCmd }, balAgent))
    expect(hugeRes.kind).toBe('ask')
    expect(llmCalls).toHaveLength(1) // Judge NOT called for oversized destructive command

    // 5. M2: open_cell_view standalone (layout), positional mode, nested parens, dynamic view, SymbolEditor
    const openStandalone = extractToolActions('bash', { command: `python3 -c 'client.open_cell_view("work_lib", "amp", mode="w")'` }, root)
    expect(openStandalone[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'layout' })
    const posMode = extractToolActions('bash', { command: `python3 -c 'SchematicEditor(c, "work_lib", "amp", "schematic", "w")'` }, root)
    expect(posMode[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'schematic' })
    const nestedCall = extractToolActions('bash', { command: `python3 -c 'SchematicEditor(get_client(), "work_lib", "amp", mode="w")'` }, root)
    expect(nestedCall[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'schematic' })
    const dynView = extractToolActions('bash', { command: `python3 -c 'SchematicEditor(c, "work_lib", "amp", view=target_v, mode="w")'` }, root)
    expect(dynView[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp' })
    const symEd = extractToolActions('bash', { command: `python3 -c 'SymbolEditor(c, "work_lib", "amp", mode="w")'` }, root)
    expect(symEd[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'symbol' })
    const symEdPos6 = extractToolActions('bash', { command: `python3 -c 'SymbolEditor(c, "work_lib", "amp", "symbol", "schematicSymbol", "w")'` }, root)
    expect(symEdPos6[0]?.bridgeTarget).toEqual({ op: 'overwrite_cellview', lib: 'work_lib', cell: 'amp', view: 'symbol' })

    // v3 H1 & dynamic dbOpenCellViewByType regressions
    expect((await h.runPre(makeExec('bash', { command: `cp -t${pdkDir} ${join(simDir, 'a.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `mv -t${pdkDir} ${join(simDir, 'a.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `echo a>${join(pdkDir, 'a.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `sed -Ei -e"s/a/b/" ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `sed -Ei -finput.sed ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `sed -Ei -ffix.sed ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect((await h.runPre(makeExec('bash', { command: `sed -ifoo 's/a/b/' ${join(pdkDir, 'model.scs')}` }, strictAgent))).kind).toBe('deny')
    expect(await h.runPre(makeExec('bash', { command: `sed -finput.sed ${join(pdkDir, 'model.scs')}` }, strictAgent))).toEqual({ kind: 'allow' })
    expect((await h.runPre(makeExec('bash', { command: `cp -t ${cellDir} ${join(simDir, 'sch.oa')}` }, strictAgent))).kind).toBe('ask')
    expect((await h.runPre(makeExec('bash', { command: `mv -t ${cellDir} ${join(simDir, 'sch.oa')}` }, strictAgent))).kind).toBe('ask')
    expect((await h.runPre(makeExec('bash', { command: `cp ${join(simDir, 'sch.oa')} ${cellDir}` }, strictAgent))).kind).toBe('ask')
    expect((await h.runPre(makeExec('bash', { command: `python3 -c 'client.execute_skill("mode = \"w\" dbOpenCellViewByType(\"work_lib\" \"amp\" \"schematic\" \"schematic\" mode)")'` }, strictAgent))).kind).toBe('ask')
    // Quoted `>` does NOT false-positive as redirection
    expect(await h.runPre(makeExec('bash', { command: `echo "a>${join(pdkDir, 'a.scs')}"` }, strictAgent))).toEqual({ kind: 'allow' })

    // Live-test BUG #1: rm -rf on a known cds.lib design library root MUST hit NOVOSENSE_LIBRARY_DELETE_DENIED
    const rmLibRes = await h.runPre(makeExec('bash', { command: `rm -rf ${designDir}` }, strictAgent))
    expect(rmLibRes.kind).toBe('deny')
    if (rmLibRes.kind === 'deny') {
      expect((rmLibRes.info as { code?: string })?.code).toBe('NOVOSENSE_LIBRARY_DELETE_DENIED')
    }

    // Live-test BUG #2: wildcard rm on an unindexed dir containing OA files MUST NOT fast_allow
    const unindexedDir = join(root, 'unindexed_lib')
    mkdirSync(join(unindexedDir, 'bandgap', 'schematic'), { recursive: true })
    writeFileSync(join(unindexedDir, 'bandgap', 'schematic', 'sch.oa'), 'OA', 'utf8')
    const globUnindexed = await h.runPre(makeExec('bash', { command: `rm -rf ${unindexedDir}/*` }, strictAgent))
    expect(globUnindexed.kind).toBe('ask')

    // Live-test BUG #3: printing DSH_NOVOSENSE_REVIEW_MODE inside echo MUST NOT trigger guard_tamper
    const echoEnv = await h.runPre(makeExec('bash', { command: 'echo "DSH_NOVOSENSE_REVIEW_MODE=[${DSH_NOVOSENSE_REVIEW_MODE-<unset>}]"' }, strictAgent))
    expect(echoEnv).toEqual({ kind: 'allow' })

    // Live-test BUG #4: unexpanded $NOVOSENSE_SIM_SCRATCH/*.oa MUST resolve to scratch and fast_allow in strict mode
    const scratchOaWrite = await h.runPre(makeExec('bash', { command: 'printf "OA_NEW" > "$NOVOSENSE_SIM_SCRATCH/new_sch.oa"' }, strictAgent))
    expect(scratchOaWrite).toEqual({ kind: 'allow' })
    const scratchOaMv = await h.runPre(makeExec('bash', { command: 'mv "$NOVOSENSE_SIM_SCRATCH/new_sch.oa" "$NOVOSENSE_SIM_SCRATCH/sch.oa"' }, strictAgent))
    expect(scratchOaMv).toEqual({ kind: 'allow' })

    // 6. M1: sync-throwing return() and non-returnable iterator stop cleanly on timeout
    const throwingReturnLlm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(resolve => setTimeout(() => resolve({ done: false, value: { type: 'text-delta', text: '{}' } }), 120)),
            return() { throw new Error('sync return failure') },
          }
        },
      }),
    }
    const t0 = Date.now()
    const vThrow = await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete',
      targetLabel: 'work_lib/amp/schematic',
      rawActionPreview: 'ddDeleteObj(...)',
      recentUserIntents: [],
      sessionId: 's-m1-throw',
      llm: throwingReturnLlm,
      signal: new AbortController().signal,
      timeoutMs: 20,
    })
    expect(Date.now() - t0).toBeLessThan(90)
    expect(vThrow.decision).toBe('ask')

    let nextCalls = 0
    const noReturnLlm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              nextCalls++
              await new Promise(resolve => setTimeout(resolve, 35))
              return { done: false, value: { type: 'text-delta', text: 'x' } }
            },
          }
        },
      }),
    }
    await judgeReviewAction({
      mode: REVIEW_BALANCED_PRESET,
      toolName: 'bash',
      isDestructive: true,
      summary: 'delete',
      targetLabel: 'work_lib/amp/schematic',
      rawActionPreview: 'ddDeleteObj(...)',
      recentUserIntents: [],
      sessionId: 's-m1-noreturn',
      llm: noReturnLlm,
      signal: new AbortController().signal,
      timeoutMs: 15,
    })
    await new Promise(resolve => setTimeout(resolve, 90))
    expect(nextCalls).toBe(1)

    guard.dispose()
  })

  it('enforces GOV-01 cdslck confirmation invariants: non-bash re-verify, snapshot binding, glob library redline, SOS locks, zero-LLM glob confirm, and merged risk prompts', async () => {
    const root = makeTempDir('novosense-review-gov01-')
    const ws = join(root, 'ws')
    const simDir = join(root, 'sim')
    const vbDir = join(root, 'vb')
    const libDir = join(ws, 'work_lib')
    const schDir = join(libDir, 'amp', 'schematic')
    mkdirSync(schDir, { recursive: true })
    mkdirSync(simDir, { recursive: true })
    mkdirSync(vbDir, { recursive: true })

    const oaFile = join(schDir, 'sch.oa')
    const remoteLock = join(schDir, 'sch.oa.cdslck')
    const aliveLock = join(schDir, 'alive.oa.cdslck')
    writeFileSync(oaFile, 'OA_BINARY')
    writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
    writeFileSync(aliveLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)

    let llmCalls = 0
    const llm: LlmServiceLike = {
      isModelInCatalog: async () => true,
      stream: () => {
        llmCalls++
        return makeStream([{ type: 'text-delta', text: '{"decision":"allow","reason":"ok"}' }])()
      },
    }

    const session: ReviewSessionLike = { id: 'sess-gov01' }
    const agent: ReviewAgentLike = { session }
    const presetBySession = new Map<ReviewSessionLike, string>([[session, REVIEW_BALANCED_PRESET]])

    // Build a wired host matching plugins/novosense-sim/src/index.ts (bashApprovalHook prepend + reviewGuard downstream).
    const preListeners: Array<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>> = []
    const syncGuards: Array<(exec: Readonly<ToolExecution>) => ToolGuardDenial | undefined> = []
    const ctx: ReviewHookContext & BashApprovalHookContext = {
      get(name: string) {
        if (name === 'permissionPresets') {
          return { current: (s: ReviewSessionLike) => presetBySession.get(s) ?? 'workspace-write' }
        }
        if (name === 'llm') return llm
        if (name === 'clvCatalog') {
          return {
            getWorkspaceStatus: async () => ({ libraries: [{ name: 'work_lib', path: libDir, group: 'design' as const }] }),
          }
        }
        return undefined
      },
      on(event: string, listener: (...args: never[]) => unknown, opts?: { prepend?: boolean }) {
        if (event === 'tools/pre-execute') {
          const fn = listener as unknown as (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
          if (opts?.prepend) preListeners.unshift(fn)
          else preListeners.push(fn)
          return () => {
            const idx = preListeners.indexOf(fn)
            if (idx >= 0) preListeners.splice(idx, 1)
          }
        }
        return () => {}
      },
      tools: {
        guard(fn: (exec: Readonly<ToolExecution>) => ToolGuardDenial | undefined) {
          syncGuards.push(fn)
          return () => {
            const idx = syncGuards.indexOf(fn)
            if (idx >= 0) syncGuards.splice(idx, 1)
          }
        },
      },
    }

    let reviewGuard: Awaited<ReturnType<typeof installReviewGuard>> | undefined
    const bashHook = installVirtuosoBashApprovalHook(ctx, {
      getWorkspaceDir: () => ws,
      extraGuard: exec => reviewGuard?.checkGuard(exec),
    })
    reviewGuard = await installReviewGuard(ctx, {
      userSimDir: simDir,
      vbCacheDir: vbDir,
      getWorkspaceDir: () => ws,
      getUpstreamCdslckConfirmTargets: exec => bashHook.getPendingCdslckConfirmTargets(exec),
      markUpstreamCdslckPromptMerged: exec => bashHook.markCdslckPromptMerged(exec),
    })

    const makeExec = (name: string, args: Record<string, unknown>): ToolExecution => ({
      name,
      arguments: args,
      signal: new AbortController().signal,
      agent,
    } as unknown as ToolExecution)

    const runPre = async (exec: ToolExecution): Promise<PreToolDecision> => {
      const dispatch = async (i: number): Promise<PreToolDecision> => {
        if (i >= preListeners.length) return { kind: 'allow' }
        return preListeners[i](exec, () => dispatch(i + 1))
      }
      return dispatch(0)
    }
    const runGuard = (exec: ToolExecution): ToolGuardDenial | undefined => {
      for (const g of syncGuards) {
        const d = g(exec)
        if (d) return d
      }
      return undefined
    }

    try {
      // H1 + L1: Non-bash tools (write, edit, apply_patch) hitting remote_host lock return ask with updated copy,
      // pass sync guard while unchanged, and are DENIED in sync guard if lock flips to alive before execution.
      for (const mode of [REVIEW_BALANCED_PRESET, REVIEW_STRICT_PRESET]) {
        presetBySession.set(session, mode)
        writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')

        const writeExec = makeExec('write', { file_path: remoteLock, content: 'overwrite' })
        const writeDec = await runPre(writeExec)
        expect(writeDec.kind).toBe('ask')
        expect(writeDec.kind === 'ask' ? writeDec.reason : '').toContain('允许修改或删除')
        expect(runGuard(writeExec)).toBeUndefined()

        // Flip remote lock to alive during approval wait -> sync guard MUST deny!
        writeFileSync(remoteLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)
        const flippedDenial = runGuard(writeExec)
        expect(flippedDenial?.info?.code).toBe('CDSLCK_MUTATION_DENIED')

        // Restore remote lock and verify apply_patch too
        writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
        const patchExec = makeExec('apply_patch', {
          input: `*** Begin Patch\n*** Delete File: ${remoteLock}\n*** End Patch`,
        })
        const patchDec = await runPre(patchExec)
        expect(patchDec.kind).toBe('ask')
        // Ownership change during wait -> sync guard MUST deny!
        writeFileSync(remoteLock, 'eda-remote-10.corp:bob:9900:virtuoso\n')
        expect(runGuard(patchExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
      }

      // H2 + M1: Wired Bash glob on remote lock skips LLM judge (0 calls) AND binds snapshot to exact confirmed lock set.
      presetBySession.set(session, REVIEW_BALANCED_PRESET)
      rmSync(aliveLock, { force: true })
      writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
      llmCalls = 0

      const globExec = makeExec('bash', { command: 'rm -f work_lib/amp/schematic/*.cdslck' })
      const globDec = await runPre(globExec)
      expect(globDec.kind).toBe('ask')
      expect(llmCalls).toBe(0)
      expect(runGuard(globExec)).toBeUndefined()

      // A newly added unknown lock matching the same glob during approval wait MUST cause sync guard denial!
      const newUnknownLock = join(schDir, 'extra.oa.cdslck')
      writeFileSync(newUnknownLock, 'corrupt lock bytes\n')
      expect(runGuard(globExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
      rmSync(newUnknownLock, { force: true })

      // H1 symlink re-targeting: alias.txt -> remoteLock asked, then re-pointed to aliveLock -> sync guard MUST deny!
      presetBySession.set(session, REVIEW_BALANCED_PRESET)
      writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
      writeFileSync(aliveLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)
      const aliasLink = join(ws, 'alias.txt')
      symlinkSync(remoteLock, aliasLink)
      const aliasExec = makeExec('write', { file_path: aliasLink, content: 'overwrite' })
      expect((await runPre(aliasExec)).kind).toBe('ask')
      expect(runGuard(aliasExec)).toBeUndefined()
      rmSync(aliasLink, { force: true })
      symlinkSync(aliveLock, aliasLink)
      expect(runGuard(aliasExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
      rmSync(aliasLink, { force: true })

      // Real workflow: if the engineer closes remote Virtuoso while the prompt is open (lock becomes stale or vanishes),
      // clicking Allow should proceed cleanly instead of falsely rejecting!
      writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
      const staleFlipWrite = makeExec('write', { file_path: remoteLock, content: 'x' })
      expect((await runPre(staleFlipWrite)).kind).toBe('ask')
      writeFileSync(remoteLock, `${hostname()}:mortal:9999999:virtuoso\n`)
      expect(runGuard(staleFlipWrite)).toBeUndefined()

      writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
      const staleFlipBash = makeExec('bash', { command: 'rm -f work_lib/amp/schematic/sch.oa.cdslck' })
      expect((await runPre(staleFlipBash)).kind).toBe('ask')
      writeFileSync(remoteLock, `${hostname()}:mortal:9999999:virtuoso\n`)
      expect(runGuard(staleFlipBash)).toBeUndefined()
      writeFileSync(remoteLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')

      rmSync(aliveLock, { force: true })
      // H3: Globs matching a known library root (including POSIX char classes like [[:alpha:]]) MUST hard-deny library delete!
      for (const mode of [REVIEW_BALANCED_PRESET, REVIEW_STRICT_PRESET]) {
        presetBySession.set(session, mode)
        for (const cmd of ['rm -rf ./work_lib*', 'rm -rf ./*', 'rm -rf ./work_li[[:alpha:]]*', 'mv ./@(work_lib) /tmp/out', 'rm -rf ./@(work_lib|other)', 'mv ./@(work_lib|other) /tmp/out', 'mv ./work_li{a..z} /tmp/out']) {
          const libGlobExec = makeExec('bash', { command: cmd })
          const libGlobDec = await runPre(libGlobExec)
          expect(libGlobDec.kind).toBe('deny')
          expect(libGlobDec.kind === 'deny' ? libGlobDec.info?.code : '').toBe('NOVOSENSE_LIBRARY_DELETE_DENIED')
        }
      }

      // H4: Real SOS destructive commands (discardco): alive lock hard-denies (even mixed with rm remote lock!),
      // remote lock asks with 0 LLM calls, and SOS glob sync guard denies newly added alive lock during wait!
      writeFileSync(aliveLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)
      for (const mode of [REVIEW_BALANCED_PRESET, REVIEW_STRICT_PRESET]) {
        presetBySession.set(session, mode)
        llmCalls = 0
        const sosAlive = makeExec('bash', { command: 'soscmd discardco work_lib/amp/schematic/alive.oa.cdslck' })
        const sosAliveDec = await runPre(sosAlive)
        expect(sosAliveDec.kind).toBe('deny')
        expect(sosAliveDec.kind === 'deny' ? sosAliveDec.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')
        expect(llmCalls).toBe(0)

        const mixedRmAndSosGlob = makeExec('bash', {
          command: 'rm -f work_lib/amp/schematic/sch.oa.cdslck && soscmd discardco work_lib/amp/schematic/*.cdslck',
        })
        const mixedSosDec = await runPre(mixedRmAndSosGlob)
        expect(mixedSosDec.kind).toBe('deny')
        expect(mixedSosDec.kind === 'deny' ? mixedSosDec.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')
        expect(llmCalls).toBe(0)

        const sosRemote = makeExec('bash', { command: 'soscmd discardco work_lib/amp/schematic/sch.oa.cdslck' })
        const sosRemoteDec = await runPre(sosRemote)
        expect(sosRemoteDec.kind).toBe('ask')
        expect(llmCalls).toBe(0)
      }

      // Standalone SOS wildcard: approved with only remote lock, then alive lock appears before sync guard -> DENIED!
      presetBySession.set(session, REVIEW_BALANCED_PRESET)
      rmSync(aliveLock, { force: true })
      const sosGlobExec = makeExec('bash', { command: 'soscmd discardco work_lib/amp/schematic/*.cdslck' })
      expect((await runPre(sosGlobExec)).kind).toBe('ask')
      expect(runGuard(sosGlobExec)).toBeUndefined()
      writeFileSync(aliveLock, `${hostname()}:mortal:${process.pid}:virtuoso\n`)
      expect(runGuard(sosGlobExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
      rmSync(aliveLock, { force: true })

      // M2: Mixed destructive command + downstream ask mentioning ".cdslck" preserves ALL three reasons structurally!
      const downstreamAskListener = async (_exec: ToolExecution, _next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => ({
        kind: 'ask',
        reason: 'downstream policy check for .cdslck target',
        displayReason: { zh: '下游策略提示（含 .cdslck 字样）', en: 'downstream policy notice (.cdslck)' },
      })
      preListeners.push(downstreamAskListener)
      try {
        presetBySession.set(session, REVIEW_BALANCED_PRESET)
        llmCalls = 0
        const mixedExec = makeExec('bash', { command: 'rm -f work_lib/amp/schematic/sch.oa work_lib/amp/schematic/sch.oa.cdslck' })
        const mixedDec = await runPre(mixedExec)
        expect(mixedDec.kind).toBe('ask')
        expect(llmCalls).toBe(0)
        const mixedReason = mixedDec.kind === 'ask' ? mixedDec.reason : ''
        expect(mixedReason).toContain('eda-remote-09.corp')
        expect(mixedReason).toContain('受保护设计资产')
        expect(mixedReason).toContain('下游策略提示')

        // Non-review mode (workspace-write) with downstream ask mentioning ".cdslck" STILL merges host/PID lock prompt!
        presetBySession.set(session, 'workspace-write')
        const wsExec = makeExec('bash', { command: 'rm -f work_lib/amp/schematic/sch.oa.cdslck' })
        const wsDec = await runPre(wsExec)
        expect(wsDec.kind).toBe('ask')
        const wsReason = wsDec.kind === 'ask' ? wsDec.reason : ''
        expect(wsReason).toContain('eda-remote-09.corp')
        expect(wsReason).toContain('下游策略提示')
      } finally {
        const idx = preListeners.indexOf(downstreamAskListener)
        if (idx >= 0) preListeners.splice(idx, 1)
      }

      // v3 M2: English-only downstream displayReason (no zh property) merges cleanly without TypeError!
      const enOnlyListener = async (_exec: ToolExecution, _next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => ({
        kind: 'ask',
        reason: 'english-only approval',
        displayReason: { en: 'English only approval reason' },
      })
      preListeners.push(enOnlyListener)
      try {
        presetBySession.set(session, REVIEW_BALANCED_PRESET)
        const enOnlyExec = makeExec('bash', { command: 'rm -f work_lib/amp/schematic/sch.oa.cdslck' })
        const enOnlyDec = await runPre(enOnlyExec)
        expect(enOnlyDec.kind).toBe('ask')
        expect(enOnlyDec.kind === 'ask' ? enOnlyDec.reason : '').toContain('English only approval reason')
      } finally {
        const idx = preListeners.indexOf(enOnlyListener)
        if (idx >= 0) preListeners.splice(idx, 1)
      }

      // v3 H1 read-only check: str_replace_editor view on remote .cdslck is fast-allowed AND passes sync guard!
      presetBySession.set(session, REVIEW_STRICT_PRESET)
      const viewExec = makeExec('str_replace_editor', { command: 'view', path: remoteLock })
      expect(await runPre(viewExec)).toEqual({ kind: 'allow' })
      expect(runGuard(viewExec)).toBeUndefined()

      // SOS glob symlink retargeted to a directory containing a DIFFERENT unconfirmed remote lock -> sync guard MUST deny!
      const sosDirA = join(ws, 'sos_a')
      const sosDirB = join(ws, 'sos_b')
      const sosLink = join(ws, 'sos_cur')
      mkdirSync(sosDirA, { recursive: true })
      mkdirSync(sosDirB, { recursive: true })
      writeFileSync(join(sosDirA, 'cell.oa.cdslck'), 'eda-remote-09.corp:alice:7788:virtuoso\n')
      writeFileSync(join(sosDirB, 'other.oa.cdslck'), 'eda-remote-10.corp:bob:8899:virtuoso\n')
      symlinkSync(sosDirA, sosLink)
      presetBySession.set(session, REVIEW_BALANCED_PRESET)
      const sosRetargetExec = makeExec('bash', { command: 'soscmd discardco sos_cur/*.cdslck' })
      expect((await runPre(sosRetargetExec)).kind).toBe('ask')
      expect(runGuard(sosRetargetExec)).toBeUndefined()
      rmSync(sosLink, { force: true })
      symlinkSync(sosDirB, sosLink)
      expect(runGuard(sosRetargetExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
      rmSync(sosLink, { force: true })

      // v3/v4 H4 SOS scan truncation fail-closed:
      // 1) Pre-execute async scan truncation denies immediately.
      let deepDir = join(ws, 'sos_deep')
      for (let d = 0; d < 20; d++) deepDir = join(deepDir, `lvl_${d}`)
      mkdirSync(deepDir, { recursive: true })
      const sosDeepExec = makeExec('bash', { command: 'soscmd discardco sos_deep' })
      const sosDeepDec = await runPre(sosDeepExec)
      expect(sosDeepDec.kind).toBe('deny')
      expect(sosDeepDec.kind === 'deny' ? sosDeepDec.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')

      // 2) Independent sync guard truncation test (no hardDenials cache): shallow dir confirmed first, then deepened before runGuard!
      const sosSyncRoot = join(ws, 'sos_sync_deep')
      mkdirSync(sosSyncRoot, { recursive: true })
      writeFileSync(join(sosSyncRoot, 'cell.oa.cdslck'), 'eda-remote-09.corp:alice:7788:virtuoso\n')
      const sosSyncExec = makeExec('bash', { command: 'soscmd discardco sos_sync_deep' })
      expect((await runPre(sosSyncExec)).kind).toBe('ask')
      expect(runGuard(sosSyncExec)).toBeUndefined()
      let nested = sosSyncRoot
      for (let d = 0; d < 12; d++) nested = join(nested, `sub_${d}`)
      mkdirSync(nested, { recursive: true })
      expect(runGuard(sosSyncExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')

      // v4 H4 unreadable lock (EACCES) MUST hard-deny (never downgrade to ask) across bash, write, and SOS!
      if (process.getuid?.() !== 0) {
        const eaccesDir = join(ws, 'sos_eacces')
        mkdirSync(eaccesDir, { recursive: true })
        const eaccesLock = join(eaccesDir, 'locked.oa.cdslck')
        writeFileSync(eaccesLock, 'eda-remote-09.corp:alice:7788:virtuoso\n')
        chmodSync(eaccesLock, 0o000)
        try {
          const bashEacces = await runPre(makeExec('bash', { command: 'rm -f sos_eacces/locked.oa.cdslck' }))
          expect(bashEacces.kind).toBe('deny')
          expect(bashEacces.kind === 'deny' ? bashEacces.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')

          const writeEacces = await runPre(makeExec('write', { file_path: eaccesLock, content: 'x' }))
          expect(writeEacces.kind).toBe('deny')
          expect(writeEacces.kind === 'deny' ? writeEacces.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')

          const sosEacces = await runPre(makeExec('bash', { command: 'soscmd discardco sos_eacces' }))
          expect(sosEacces.kind).toBe('deny')
          expect(sosEacces.kind === 'deny' ? sosEacces.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')
        } finally {
          chmodSync(eaccesLock, 0o644)
        }

        // v5 H4 regression: readable unknown lock approved via ask, THEN turns unreadable (EACCES -> lock_open_failed:EACCES)
        // before sync guard runs -> write, bash, and SOS sync guards MUST all deny!
        const flipDir = join(ws, 'sos_flip_eacces')
        mkdirSync(flipDir, { recursive: true })
        const flipLock = join(flipDir, 'unknown.oa.cdslck')
        writeFileSync(flipLock, 'unparseable-lock-header\n')
        const wFlip = makeExec('write', { file_path: flipLock, content: 'x' })
        const bFlip = makeExec('bash', { command: 'rm -f sos_flip_eacces/unknown.oa.cdslck' })
        const sFlip = makeExec('bash', { command: 'soscmd discardco sos_flip_eacces/unknown.oa.cdslck' })
        expect((await runPre(wFlip)).kind).toBe('ask')
        expect((await runPre(bFlip)).kind).toBe('ask')
        expect((await runPre(sFlip)).kind).toBe('ask')
        chmodSync(flipLock, 0o000)
        try {
          expect(runGuard(wFlip)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
          expect(runGuard(bFlip)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
          expect(runGuard(sFlip)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
        } finally {
          chmodSync(flipLock, 0o644)
        }

        // v6 H4 regression 1: strict allowlist rejects path_unresolvable:EIO, unresolvable_target:ESTALE, lock_open_failed, etc.
        expect(isConfirmableCdslckTargets([{ path: flipLock, status: 'unknown', reason: 'path_unresolvable:EIO' }])).toBe(false)
        expect(isConfirmableCdslckTargets([{ path: flipLock, status: 'unknown', reason: 'unresolvable_target:ESTALE' }])).toBe(false)
        expect(isConfirmableCdslckTargets([{ path: flipLock, status: 'unknown', reason: 'lock_open_failed:EACCES' }])).toBe(false)
        expect(isConfirmableCdslckTargets([{ path: flipLock, status: 'remote_host', reason: 'lock_host_mismatch' }])).toBe(true)
        expect(isConfirmableCdslckTargets([{ path: flipLock, status: 'unknown', reason: 'malformed_or_ambiguous_lock' }])).toBe(true)

        // v6 H4 regression 2: path resolution error (chmod 0o000 parent -> EACCES on realpath) on recursive `rm -rf`
        // AND on post-ask sync re-resolution MUST fail closed with CDSLCK_MUTATION_DENIED!
        const blockedParent = join(ws, 'unresolvable_parent_dir')
        const blockedChild = join(blockedParent, 'child_dir')
        mkdirSync(blockedChild, { recursive: true })
        const childLock = join(blockedChild, 'cell.oa.cdslck')
        writeFileSync(childLock, 'unparseable-lock-header\n')
        const postAskLockExec = makeExec('bash', { command: 'rm -f unresolvable_parent_dir/child_dir/cell.oa.cdslck' })
        expect((await runPre(postAskLockExec)).kind).toBe('ask')
        chmodSync(blockedParent, 0o000)
        try {
          // 2a. Recursive rm -rf on unresolvable child directory denies in BOTH pre-execute and sync guard!
          const rmDirExec = makeExec('bash', { command: 'rm -rf unresolvable_parent_dir/child_dir' })
          const rmDirPre = await runPre(rmDirExec)
          expect(rmDirPre.kind).toBe('deny')
          expect(rmDirPre.kind === 'deny' ? rmDirPre.info?.code : '').toBe('CDSLCK_MUTATION_DENIED')
          expect(runGuard(rmDirExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')

          // 2b. Previously confirmed unknown lock whose parent becomes unresolvable denies in sync guard!
          expect(runGuard(postAskLockExec)?.info?.code).toBe('CDSLCK_MUTATION_DENIED')
        } finally {
          chmodSync(blockedParent, 0o755)
        }
      }
    } finally {
      reviewGuard.dispose()
      bashHook.dispose()
    }
  })
})
