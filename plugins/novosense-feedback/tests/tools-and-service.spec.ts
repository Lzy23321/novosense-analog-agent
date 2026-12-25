import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FeedbackError } from '../src/host/errors.ts'
import { FeedbackService, type FeedbackEvent } from '../src/host/service.ts'
import { registerDiagnoseSkillProvider, type SkillProvider } from '../src/host/skill-provider.ts'
import { registerFeedbackTools } from '../src/host/tools.ts'
import { DIAGNOSE_SKILL_NAME, SUBMIT_RATE_LIMIT } from '../src/shared/constants.ts'
import type { Identity } from '../src/shared/types.ts'

describe('skill provider, ARCH-01 tools, and FeedbackService', () => {
  let root: string
  let feedbackDir: string
  let dshHome: string
  const uid = process.getuid?.() ?? 1000
  const savedAdmins = process.env.NOVOSENSE_ADMIN_USERS
  const savedGroup = process.env.NOVOSENSE_ADMIN_GROUP

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nfb-service-'))
    feedbackDir = join(root, 'feedback')
    dshHome = join(root, 'dsh')
    mkdirSync(feedbackDir, { recursive: true, mode: 0o755 })
    mkdirSync(join(feedbackDir, 'inbox'), { recursive: true })
    chmodSync(join(feedbackDir, 'inbox'), 0o1777)
    mkdirSync(join(feedbackDir, 'triage'), { recursive: true })
    chmodSync(join(feedbackDir, 'triage'), 0o755)
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(dshHome, '.credentials.yaml'), 'apiKey: "super_secret_key_1234567890"\n')
    process.env.NOVOSENSE_ADMIN_USERS = 'admin1'
    delete process.env.NOVOSENSE_ADMIN_GROUP
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    if (savedAdmins === undefined) delete process.env.NOVOSENSE_ADMIN_USERS
    else process.env.NOVOSENSE_ADMIN_USERS = savedAdmins
    if (savedGroup === undefined) delete process.env.NOVOSENSE_ADMIN_GROUP
    else process.env.NOVOSENSE_ADMIN_GROUP = savedGroup
  })

  function makeService(username: string, isAdminUser = false) {
    const identity: Identity = { username, displayName: username, uid }
    const deps = {
      uidFor: async (name: string) => (name === username || name === 'admin1' ? uid : uid + 100),
      adminGroupFor: async () => undefined,
      hasDefaultAclFor: async () => true,
    }
    return new FeedbackService(identity, {
      feedbackDir,
      dshHome,
      env: { ...process.env, DSH_HOME: dshHome },
      storageDeps: deps,
      sessionQuery: {
        async observeSession() {
          return {
            events: [
              { type: 'user/message', content: 'Run spectre with super_secret_key_1234567890' },
              { type: 'assistant/message', content: [{ type: 'text', text: 'Spectre exited with 134' }] },
            ],
            [Symbol.dispose]() {},
          }
        },
      },
    })
  }

  it('registers ns-bug-diagnose as user-invocable only (never model-auto-invocable)', async () => {
    let provider: SkillProvider | undefined
    const dispose = registerDiagnoseSkillProvider({
      registerProvider(factory) {
        provider = factory({ signal: new AbortController().signal, invalidate() {} })
        return () => { provider = undefined }
      },
    }, () => undefined)

    expect(provider).toBeDefined()
    const list = await provider!.list({})
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe(DIAGNOSE_SKILL_NAME)
    expect(list[0].invocation).toEqual({ modelInvocable: false, userInvocable: true })

    const loaded = await provider!.get(list[0], {})
    expect(loaded?.content).toContain('feedback_prepare_report')
    expect(loaded?.invocation).toEqual({ modelInvocable: false, userInvocable: true })

    dispose()
    expect(provider).toBeUndefined()
  })

  it('enforces ARCH-01: tools only collect diagnostics and prepare in-memory draft without writing inbox', async () => {
    const svc = makeService('colleague2')
    const events: FeedbackEvent[] = []
    svc.listeners.add(e => events.push(e))

    const registered = new Map<string, { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> }>()
    const dispose = registerFeedbackTools({
      register(tool) {
        registered.set(tool.name, tool as unknown as { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> })
        return () => { registered.delete(tool.name) }
      },
    }, svc)

    expect([...registered.keys()].sort()).toEqual(['feedback_collect_diagnostics', 'feedback_prepare_report'])

    const diagRes = await registered.get('feedback_collect_diagnostics')!.execute({}, {}) as { ok: boolean; data: { os: string } }
    expect(diagRes.ok).toBe(true)
    expect(typeof diagRes.data.os).toBe('string')

    const prepRes = await registered.get('feedback_prepare_report')!.execute({
      title: 'Spectre crash with super_secret_key_1234567890',
      category: 'eda_sim',
      quadrant: 'base_bug',
      summary: 'Running monte carlo failed',
      conclusion: 'LD_LIBRARY_PATH inherited Cadence libs',
      evidence: ['exit code 134', 'key=super_secret_key_1234567890'],
      suggested_fix: 'unset LD_LIBRARY_PATH before spawning',
    }, { agent: { session: { id: 'sess-42' } } }) as { ok: boolean; data: { draftId: string; writtenToInbox: boolean } }

    expect(prepRes.ok).toBe(true)
    expect(prepRes.data.writtenToInbox).toBe(false)
    expect(readdirSync(join(feedbackDir, 'inbox'))).toEqual([])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'draft', draftId: prepRes.data.draftId, sessionId: 'sess-42' })

    const draft = svc.getPendingDraft(prepRes.data.draftId)
    expect(draft).not.toBeNull()
    expect(draft!.title).not.toContain('super_secret_key_1234567890')
    expect(draft!.body).not.toContain('super_secret_key_1234567890')
    expect(draft!.excerptText).not.toContain('super_secret_key_1234567890')
    expect(draft!.excerptText).toContain('Spectre exited with 134')

    dispose()
    expect(registered.size).toBe(0)
  })

  it('submits, consumes draft, enforces rate limit, triages, filters, and exports Markdown/JSON', async () => {
    const memberSvc = makeService('colleague2', false)

    const draft = await memberSvc.prepareDraft({
      sessionId: 'sess-1',
      title: 'Canvas freeze on large schematic',
      category: 'performance',
      quadrant: 'base_bug',
      summary: 'UI stalls on 200 devices',
      conclusion: 'Redundant layout pass',
      evidence: ['frame > 400ms'],
      suggestedFix: 'Debounce layout pass',
    })

    const confirmedSnapshot = { ...draft.snapshot, logTail: 'confirmed-log-line super_secret_key_1234567890' }
    const submitted = await memberSvc.submit({
      type: 'bug_ai',
      category: 'performance',
      quadrant: 'base_bug',
      title: draft.title,
      body: draft.body + ' edited-by-user super_secret_key_1234567890',
      draftId: draft.draftId,
      includeSnapshot: true,
      snapshot: confirmedSnapshot,
      includeExcerpt: true,
      excerptText: draft.excerptText,
      aiDiagnosis: draft.aiDiagnosis,
    })
    expect(submitted.body).not.toContain('super_secret_key_1234567890')
    // User edited body: raw unedited aiDiagnosis is dropped so deleted lines cannot leak
    expect(submitted.aiDiagnosis).toBeUndefined()
    // Confirmed snapshot is preserved & scrubbed without re-harvesting unseen logs
    expect(submitted.snapshot?.logTail).toContain('confirmed-log-line')
    expect(submitted.snapshot?.logTail).not.toContain('super_secret_key_1234567890')
    expect(memberSvc.getPendingDraft(draft.draftId)).toBeNull()

    await memberSvc.submit({
      type: 'general',
      category: 'feature',
      title: 'Support keyboard shortcut for export',
      body: 'Add Ctrl+E shortcut in waveform viewer',
    })

    await expect(memberSvc.listAdmin({})).rejects.toThrow(FeedbackError)
    await expect(memberSvc.exportSummary({ format: 'md' })).rejects.toThrow(FeedbackError)

    const adminSharedSvc = new FeedbackService(
      { username: 'admin1', displayName: 'Admin One', uid },
      {
        feedbackDir,
        dshHome,
        env: { ...process.env, DSH_HOME: dshHome },
        storageDeps: {
          uidFor: async () => uid,
          adminGroupFor: async () => undefined,
          hasDefaultAclFor: async () => true,
        },
      },
    )
    const all = await adminSharedSvc.listAdmin({})
    expect(all.counts.total).toBe(2)
    expect(all.counts.pending).toBe(2)
    const paged = await adminSharedSvc.listAdmin({ limit: 1, offset: 0 })
    expect(paged.tickets).toHaveLength(1)

    const filtered = await adminSharedSvc.listAdmin({ type: 'general', query: 'shortcut' })
    expect(filtered.tickets).toHaveLength(1)
    expect(filtered.tickets[0].category).toBe('feature')

    const triaged = await adminSharedSvc.triage({
      ticketId: submitted.id,
      status: 'resolved',
      quadrant: 'base_bug',
      adminReply: '已在 v0.1.1 修复',
    })
    expect(triaged.status).toBe('resolved')
    expect(triaged.adminReply).toBe('已在 v0.1.1 修复')

    const md = await adminSharedSvc.exportSummary({ format: 'md' })
    expect(md.format).toBe('md')
    expect(md.count).toBe(2)
    expect(md.content).toContain(submitted.id)
    expect(md.content).toContain('已在 v0.1.1 修复')

    const js = await adminSharedSvc.exportSummary({ format: 'json', status: 'resolved' })
    expect(js.count).toBe(1)
    expect(JSON.parse(js.content).items[0].id).toBe(submitted.id)

    for (let i = 2; i < SUBMIT_RATE_LIMIT; i++) {
      await memberSvc.submit({ type: 'general', category: 'other', title: `t${i}`, body: `b${i}` })
    }
    await expect(memberSvc.submit({ type: 'general', category: 'other', title: 'over', body: 'limit' }))
      .rejects.toMatchObject({ code: 'errRateLimit', status: 429 })
  })
})
