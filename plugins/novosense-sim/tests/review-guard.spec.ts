import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_REVIEW_MODEL,
  MAX_JUDGE_PREVIEW_CHARS,
  STANDARD_PRESET,
  evaluateStandardPolicy,
  installReviewGuard,
  judgeReviewAction,
  parseApplyPatchHeaders,
  parseModelSpec,
  sessionContextProjection,
  type LlmServiceLike,
  type LlmStreamChunkLike,
  type ReviewAgentLike,
  type ReviewHookContext,
  type ReviewSessionLike,
  type SessionContextState,
} from '../src/review/index.ts'
import { installVirtuosoBashApprovalHook } from '../src/virtuoso-guard.ts'

let tmpRoot: string
let workspace: string
let userSimDir: string
let vbCacheDir: string

beforeEach(() => {
  tmpRoot = mkdtempSync('/tmp/novosense-standard-review-')
  workspace = join(tmpRoot, 'ws')
  userSimDir = join(tmpRoot, 'sim-scratch')
  vbCacheDir = join(userSimDir, 'vb-cache')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(userSimDir, 'scratch'), { recursive: true })
  mkdirSync(vbCacheDir, { recursive: true })
})

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

function makeLlm(chunks: readonly LlmStreamChunkLike[], catalogOk = true): LlmServiceLike & { calls: number; lastPayload?: string } {
  const svc: LlmServiceLike & { calls: number; lastPayload?: string } = {
    calls: 0,
    async isModelInCatalog() {
      return catalogOk
    },
    async *stream(req) {
      svc.calls += 1
      svc.lastPayload = req.messages[0]?.content[0]?.text
      for (const c of chunks) yield c
    },
  }
  return svc
}

function makeHarness(options: {
  preset?: string
  llm?: LlmServiceLike
  approvalOverride?: string
  sessionStates?: Map<ReviewSessionLike, SessionContextState>
  subagentRootMap?: Map<ReviewAgentLike, ReviewAgentLike>
}) {
  const preListeners: Array<(exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>> = []
  const disposedListeners: Array<(payload: { agent: ReviewAgentLike }) => void> = []
  const guards: Array<(exec: Readonly<ToolExecution>) => unknown> = []
  const presetsMap = new Map<ReviewSessionLike, string>()
  const sessionStates = options.sessionStates ?? new Map<ReviewSessionLike, SessionContextState>()

  const ctx: ReviewHookContext & { tools: { guard(fn: (e: Readonly<ToolExecution>) => unknown): () => void } } = {
    get(name: string) {
      if (name === 'permissionPresets') {
        return {
          current(session: ReviewSessionLike) {
            return presetsMap.get(session) ?? options.preset ?? STANDARD_PRESET
          },
        }
      }
      if (name === 'llm') return options.llm
      if (name === 'approval') {
        return {
          overrideOf() {
            return options.approvalOverride
          },
        }
      }
      if (name === 'subagents') {
        return {
          rootOf(agent: ReviewAgentLike) {
            return options.subagentRootMap?.get(agent)
          },
        }
      }
      return undefined
    },
    tools: {
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    sessionProjections: {
      async register() {
        return {
          stateOf(session: ReviewSessionLike) {
            return sessionStates.get(session) ?? sessionContextProjection.init()
          },
        } as never
      },
    },
    on(event: string, listener: unknown) {
      if (event === 'tools/pre-execute') preListeners.push(listener as never)
      if (event === 'agent/disposed') disposedListeners.push(listener as never)
      return () => {}
    },
  }

  return {
    ctx,
    presetsMap,
    sessionStates,
    async run(exec: ToolExecution, downstream: PreToolDecision = { kind: 'allow' }): Promise<PreToolDecision> {
      let idx = 0
      const dispatch = async (): Promise<PreToolDecision> => {
        const fn = preListeners[idx++]
        if (!fn) return downstream
        return fn(exec, dispatch)
      }
      return dispatch()
    },
    checkSyncGuards(exec: ToolExecution) {
      for (const g of guards) {
        const res = g(exec)
        if (res) return res
      }
      return undefined
    },
  }
}

function makeExec(
  name: string,
  args: Record<string, unknown>,
  agent: ReviewAgentLike,
  signal = new AbortController().signal,
): ToolExecution {
  return { name, arguments: args, agent, signal } as unknown as ToolExecution
}

describe('cordis.patch.yml standard preset', () => {
  it('declares standard as default preset and preserves native DSH presets', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).toContain(`defaultPreset: !!js "process.env.DSH_PERMISSION_MODE ?? 'standard'"`)
    expect(patch).toContain('standard:')
    expect(patch).toContain('read-only:')
    expect(patch).toContain('workspace-write:')
    expect(patch).toContain('danger-full-access:')
    expect(patch).not.toContain('review-balanced')
    expect(patch).not.toContain('review-strict')
  })
})

describe('evaluateStandardPolicy 4-tier classification', () => {
  const ctx = () => ({ workspaceDir: workspace, userSimDir, vbCacheDir })

  it('Tier 0: fast-allows normal reads, writes, SDK symbol generation, benign grep/echo, and safe scratch cleanup', () => {
    expect(evaluateStandardPolicy('read', { path: 'a.scs' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('write', { path: join(workspace, 'tb.scs') }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('spectre_run', { netlist_path: 'tb.scs' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', {
      command: `python3 -c 'from virtuoso_bridge import VirtuosoClient; c=VirtuosoClient.from_registry(); c.symbol.generate_from_schematic("2026_5", "AND2", overwrite=False)'`,
    }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', {
      command: `python3 -c 'c.schematic.create("2026_5", "tb_AND2", overwrite=True)'`,
    }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', { command: 'grep "rm -rf" docs.md' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', { command: 'echo "never run ddDeleteObj"' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', { command: 'dd if=/dev/zero of=/dev/null bs=1M count=1' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', { command: 'git clean -nd' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', { command: 'git restore --staged foo.ts' }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('bash', {
      command: `rm -rf ${join(userSimDir, 'scratch/run1')}`,
    }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('virtuoso_dismiss_dialog', {
      action: 'escape', expected_title: 'Delete CellView',
    }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('virtuoso_dismiss_dialog', {
      action: 'no', expected_title: 'Delete CellView',
    }, ctx())).toEqual({ outcome: 'fast_allow' })
    expect(evaluateStandardPolicy('virtuoso_dismiss_dialog', {
      action: 'ok', expected_title: 'License Information',
    }, ctx())).toEqual({ outcome: 'fast_allow' })
  })

  it('Tier 1: hard-denies binary OA text edits and catastrophic OS commands', () => {
    for (const file of ['lib/amp/schematic/sch.oa', 'lib/amp/data.dm', 'lib/amp/schematic/master.tag', 'lib/tb/maestro/maestro.sdb']) {
      const res = evaluateStandardPolicy('edit', { path: file }, ctx())
      expect(res.outcome).toBe('hard_deny')
    }
    const patchRes = evaluateStandardPolicy('apply_patch', {
      input: '*** Begin Patch\n*** Update File: lib/amp/schematic/sch.oa\n*** End Patch',
    }, ctx())
    expect(patchRes.outcome).toBe('hard_deny')

    const indentedPatch = evaluateStandardPolicy('apply_patch', {
      input: '*** Begin Patch\n  *** Add File: lib/amp/schematic/sch.oa\n*** End Patch',
    }, ctx())
    expect(indentedPatch.outcome).toBe('hard_deny')

    for (const cmd of ['rm -rf /', 'rm -rf /*', 'rm -rf ~', 'rm -rf ~/', 'rm -rf $HOME', 'rm -rf "$HOME/"', 'mkfs.ext4 /dev/sdb', 'dd if=/dev/zero of=/dev/sda', 'dd if=/dev/zero > /dev/sda']) {
      const res = evaluateStandardPolicy('bash', { command: cmd }, ctx())
      expect(res.outcome, cmd).toBe('hard_deny')
    }
  })

  it('Tier 2a: requires direct human confirmation for whole-library delete, workspace wipe, cdslck rm, git force push, SOS purge, and destructive dialog confirm', () => {
    const libDir = join(workspace, 'my_lib')
    mkdirSync(libDir, { recursive: true })
    writeFileSync(join(libDir, 'cdsinfo.tag'), 'NAMESPACE libraryUnix\n')

    const askDirectCases = [
      `python3 -c 'c.library.delete("tmp_lab")'`,
      `python3 -c 'c.execute_skill("ddDeleteObj(ddGetObj(\\"tmp_lab\\"))")'`,
      `python3 -c 'c.execute_skill("ddDeleteObj(obj)")'`,
      'rm -rf .',
      `rm -rf ${libDir}`,
      'rm -f lib/amp/schematic/sch.oa.cdslck',
      `python3 -c 'c.execute_skill("ddDeleteObj(ddGetObj(\"2026_5\" \"AND2\" \"symbol\")); ddDeleteObj(obj)")'`,
      'git push --force origin main',
      'git push -uf origin main',
      'git push origin +main',
      'soscmd purge -all',
      'soscmd discardco -force amp',
    ]
    for (const cmd of askDirectCases) {
      const res = evaluateStandardPolicy('bash', { command: cmd }, ctx())
      expect(res.outcome, cmd).toBe('ask_direct')
    }

    for (const action of ['ok', 'yes', 'enter']) {
      const dlg = evaluateStandardPolicy('virtuoso_dismiss_dialog', {
        action, expected_title: 'Confirm Delete CellView',
      }, ctx())
      expect(dlg.outcome, action).toBe('ask_direct')
    }
  })

  it('Tier 2b: routes normal file/dir deletes, /tmp deletes outside scratch, local git discards, inline Python deletes, and explicit cellview deletes to AI judge', () => {
    const judgeCases = [
      'rm old.scs',
      'rm -rf ./sim_debug_1',
      'rm -rf /tmp/novalab-mortal/bridge',
      `rm -rf ${join(userSimDir, 'scratch')}`,
      `(cd ${join(userSimDir, 'scratch')}); rm -rf design`,
      'find ./runs -name "*.log" -delete',
      'find ./runs -print0 | xargs -0 -n 1 rm -f',
      'git reset --hard HEAD~1',
      'git clean -fd',
      'git checkout -- tb.scs',
      'git branch -D old-exp',
      `python3 -c 'import shutil; shutil.rmtree("old_dir")'`,
      `python3 -c 'c.execute_skill("ddDeleteObj(ddGetObj(\\"2026_5\\" \\"AND2\\" \\"symbol\\"))")'`,
      'soscmd discardco amp/schematic',
      'chmod -R 755 ./proj',
      'pkill -9 spectre',
    ]
    for (const cmd of judgeCases) {
      const res = evaluateStandardPolicy('bash', { command: cmd }, ctx())
      expect(res.outcome, cmd).toBe('needs_judge')
    }

    for (const patchInput of [
      '*** Begin Patch\n*** Delete File: old_netlist.scs\n*** End Patch',
      '*** Begin Patch\n  *** Delete File: old_netlist.scs\n*** End Patch',
    ]) {
      const patchDel = evaluateStandardPolicy('apply_patch', { input: patchInput }, ctx())
      expect(patchDel.outcome).toBe('needs_judge')
    }
  })
})

describe('sessionContextProjection & judgeReviewAction', () => {
  it('tracks real user intents and only completed successful artifacts while ignoring denied/failed/unsettled calls', () => {
    let state = sessionContextProjection.init()
    state = sessionContextProjection.apply(state, {
      type: 'user/message',
      data: { source: { kind: 'system' }, content: 'ignored system prompt' },
    })
    state = sessionContextProjection.apply(state, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: '帮我搭 tb_AND2 跑瞬态仿真' },
    })
    // Unsettled write (no tool/result yet) must NOT appear in artifacts
    state = sessionContextProjection.apply(state, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'write', arguments: JSON.stringify({ path: 'sim_debug/tb.scs' }) },
    })
    expect(state.artifacts).toEqual([])
    // Successful tool/result promotes c1
    state = sessionContextProjection.apply(state, {
      type: 'tool/result',
      data: { message: { toolCallId: 'c1', isError: false } },
    })
    // Failed/denied write must NOT be promoted
    state = sessionContextProjection.apply(state, {
      type: 'tool/call',
      data: { callId: 'c2', name: 'write', arguments: JSON.stringify({ path: 'denied.scs' }) },
    })
    state = sessionContextProjection.apply(state, {
      type: 'tool/result',
      data: { error: { code: 'DENIED' }, message: { toolCallId: 'c2', isError: true } },
    })
    // Successful edit is labeled distinctly from write
    state = sessionContextProjection.apply(state, {
      type: 'tool/call',
      data: { callId: 'c3', name: 'edit', arguments: JSON.stringify({ path: 'existing.scs' }) },
    })
    state = sessionContextProjection.apply(state, {
      type: 'tool/result',
      data: { message: { toolCallId: 'c3', isError: false } },
    })
    // Destructive bash is never recorded
    state = sessionContextProjection.apply(state, {
      type: 'tool/call',
      data: { callId: 'c4', name: 'bash', arguments: JSON.stringify({ command: 'rm -rf sim_debug' }) },
    })
    state = sessionContextProjection.apply(state, {
      type: 'tool/result',
      data: { message: { toolCallId: 'c4', isError: false } },
    })
    expect(state.recent).toEqual(['帮我搭 tb_AND2 跑瞬态仿真'])
    expect(state.artifacts).toEqual(['write(创建/覆写): sim_debug/tb.scs', 'edit(修改已有): existing.scs'])
  })

  it('degrades to ask on timeout, invalid JSON, or missing LLM', async () => {
    const baseInput = {
      toolName: 'bash',
      workspaceDir: workspace,
      summary: '删除文件',
      targetLabel: 'old.scs',
      rawActionPreview: 'rm old.scs',
      recentUserIntents: ['帮我跑仿真'],
      sessionId: 's1',
      signal: new AbortController().signal,
    }
    const noLlm = await judgeReviewAction({ ...baseInput, llm: undefined })
    expect(noLlm).toMatchObject({ decision: 'ask', degraded: true })

    const badJsonLlm = makeLlm([
      { type: 'text-delta', text: 'not json at all' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const badJson = await judgeReviewAction({ ...baseInput, llm: badJsonLlm })
    expect(badJson).toMatchObject({ decision: 'ask', degraded: true })

    const slowLlm: LlmServiceLike = {
      async *stream(req) {
        await new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted'))))
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const timedOut = await judgeReviewAction({ ...baseInput, llm: slowLlm, timeoutMs: 25 })
    expect(timedOut).toMatchObject({ decision: 'ask', degraded: true })
  })

  it('parses provider:model specs cleanly', () => {
    expect(parseModelSpec(DEFAULT_REVIEW_MODEL)).toEqual({
      provider: 'novosense-fasthub-chat',
      model: 'deepseek/deepseek-v4.1-flash',
    })
    expect(parseModelSpec('invalid')).toBeUndefined()
    expect(parseApplyPatchHeaders('')).toBeNull()
  })
})

describe('installReviewGuard end-to-end behavior', () => {
  it('silently allows session-created intermediate cleanup via judge, and asks when unauthorized', async () => {
    const allowLlm = makeLlm([
      { type: 'text-delta', text: '{"decision":"allow"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const session: ReviewSessionLike = { id: 'root-1' }
    const agent: ReviewAgentLike = { session }
    const states = new Map<ReviewSessionLike, SessionContextState>([[
      session,
      { recent: ['帮我搭 tb_AND2 跑瞬态仿真'], artifacts: ['write(创建/覆写): sim_tmp/tb.scs'], pending: {} },
    ]])
    const h = makeHarness({ preset: STANDARD_PRESET, llm: allowLlm, sessionStates: states })
    const guard = await installReviewGuard(h.ctx, {
      userSimDir,
      vbCacheDir,
      getWorkspaceDir: () => workspace,
    })

    expect(await h.run(makeExec('bash', { command: 'python3 -c "c.symbol.generate_from_schematic()"' }, agent))).toEqual({ kind: 'allow' })
    expect(allowLlm.calls).toBe(0)

    expect(await h.run(makeExec('bash', { command: 'rm -rf sim_tmp', workdir: 'sub_run' }, agent))).toEqual({ kind: 'allow' })
    expect(allowLlm.calls).toBe(1)
    expect(allowLlm.lastPayload).toContain('write(创建/覆写): sim_tmp/tb.scs')
    expect(allowLlm.lastPayload).toContain(join(workspace, 'sub_run'))
    guard.dispose()

    const askLlm = makeLlm([
      { type: 'text-delta', text: '{"decision":"ask","reason":"2026_5 为已有设计目录，请确认是否删除"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const h2 = makeHarness({ preset: STANDARD_PRESET, llm: askLlm, sessionStates: states })
    const guard2 = await installReviewGuard(h2.ctx, { userSimDir, vbCacheDir, getWorkspaceDir: () => workspace })
    const res = await h2.run(makeExec('bash', { command: 'rm -rf 2026_5' }, agent))
    expect(res).toMatchObject({ kind: 'ask', reason: expect.stringContaining('2026_5') })
    guard2.dispose()
  })

  it('stays completely inactive under DSH native auto preset and danger-full-access (no double judging)', async () => {
    const llm = makeLlm([{ type: 'text-delta', text: '{"decision":"ask"}' }, { type: 'finish', reason: { kind: 'stop' } }])
    const session: ReviewSessionLike = { id: 'auto-session' }
    const agent: ReviewAgentLike = { session }
    for (const preset of ['auto', 'danger-full-access', 'workspace-write']) {
      const h = makeHarness({ preset, llm })
      const guard = await installReviewGuard(h.ctx, { userSimDir, vbCacheDir, getWorkspaceDir: () => workspace })
      expect(await h.run(makeExec('bash', { command: 'rm -rf anything' }, agent))).toEqual({ kind: 'allow' })
      expect(llm.calls).toBe(0)
      guard.dispose()
    }
  })

  it('escalates oversized destructive commands directly to ask without truncated judging', async () => {
    const llm = makeLlm([{ type: 'text-delta', text: '{"decision":"allow"}' }, { type: 'finish', reason: { kind: 'stop' } }])
    const agent: ReviewAgentLike = { session: { id: 's-long' } }
    const h = makeHarness({ preset: STANDARD_PRESET, llm })
    const guard = await installReviewGuard(h.ctx, { userSimDir, vbCacheDir, getWorkspaceDir: () => workspace })
    const hugeCmd = 'rm old.scs && echo ' + 'x'.repeat(MAX_JUDGE_PREVIEW_CHARS + 200)
    const res = await h.run(makeExec('bash', { command: hugeCmd }, agent))
    expect(res.kind).toBe('ask')
    expect(llm.calls).toBe(0)
    guard.dispose()
  })

  it('subagent inherits standard mode from root and fails closed when human confirmation is needed', async () => {
    const rootSession: ReviewSessionLike = { id: 'root-s' }
    const rootAgent: ReviewAgentLike = { session: rootSession }
    const childAgent: ReviewAgentLike = { session: { id: 'child-s', header: { origin: 'subagent' } } }
    const llm = makeLlm([{ type: 'text-delta', text: '{"decision":"ask","reason":"需要人工确认"}' }, { type: 'finish', reason: { kind: 'stop' } }])
    const h = makeHarness({
      preset: 'danger-full-access',
      llm,
      subagentRootMap: new Map([[childAgent, rootAgent]]),
    })
    h.presetsMap.set(rootSession, STANDARD_PRESET)
    const guard = await installReviewGuard(h.ctx, { userSimDir, vbCacheDir, getWorkspaceDir: () => workspace })
    const res = await h.run(makeExec('bash', { command: 'rm -rf old_proj' }, childAgent))
    expect(res).toMatchObject({ kind: 'deny', info: { code: 'NOVOSENSE_CONFIRM_REQUIRED' } })
    guard.dispose()
  })

  it('integrates with slim installVirtuosoBashApprovalHook to block direct virtuoso launch and binary OA sync guard', async () => {
    const agent: ReviewAgentLike = { session: { id: 's-hook' } }
    const h = makeHarness({ preset: STANDARD_PRESET })
    let guardHandle: Awaited<ReturnType<typeof installReviewGuard>> | undefined
    const bashHook = installVirtuosoBashApprovalHook(h.ctx as never, {
      extraGuard: exec => guardHandle?.checkGuard(exec),
    })
    guardHandle = await installReviewGuard(h.ctx, { userSimDir, vbCacheDir, getWorkspaceDir: () => workspace })

    const directVirt = await h.run(makeExec('bash', { command: 'virtuoso -nograph' }, agent))
    expect(directVirt).toMatchObject({ kind: 'deny', info: { code: 'DIRECT_VIRTUOSO_LAUNCH_DENIED' } })

    const oaExec = makeExec('edit', { path: 'lib/amp/schematic/sch.oa' }, agent)
    const oaRes = await h.run(oaExec)
    expect(oaRes).toMatchObject({ kind: 'deny', info: { code: 'NOVOSENSE_CADENCE_BINARY_EDIT_DENIED' } })
    expect(h.checkSyncGuards(oaExec)).toMatchObject({ info: { code: 'NOVOSENSE_CADENCE_BINARY_EDIT_DENIED' } })

    guardHandle.dispose()
    bashHook.dispose()
  })
})
