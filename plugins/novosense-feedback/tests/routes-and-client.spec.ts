import { Readable } from 'node:stream'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '../src/client/client-context.ts'
import { buildDiagnosePrompt, insertTextIntoSession, startIsolatedDiagnosis } from '../src/client/composer.ts'
import { categoryCopyKey, createFeedbackStore, quadrantCopyKey, statusCopyKey, typeCopyKey } from '../src/client/store.ts'
import { registerRoutes, type Admission, type WebServer } from '../src/host/routes.ts'
import { FeedbackService } from '../src/host/service.ts'
import { API_PREFIX } from '../src/shared/constants.ts'

function makeMockReq(method: string, url: string, body?: string, contentType = 'application/json'): IncomingMessage {
  const stream = Readable.from(body !== undefined ? [Buffer.from(body, 'utf8')] : [])
  const req = Object.assign(stream, {
    method,
    url,
    headers: contentType ? { 'content-type': contentType } : {},
  })
  return req as unknown as IncomingMessage
}

class MockRes {
  statusCode = 200
  headersSent = false
  writableEnded = false
  destroyed = false
  headers = new Map<string, string>()
  chunks: string[] = []
  setHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value)
  }
  writeHead(status: number, headers?: Record<string, string>) {
    this.statusCode = status
    this.headersSent = true
    if (headers) {
      for (const [k, v] of Object.entries(headers)) this.setHeader(k, v)
    }
  }
  write(chunk: string) {
    this.headersSent = true
    this.chunks.push(chunk)
    return true
  }
  end(chunk?: string) {
    if (chunk !== undefined) this.chunks.push(chunk)
    this.headersSent = true
    this.writableEnded = true
  }
  json() {
    return JSON.parse(this.chunks.join(''))
  }
}

function makeClientCtx(get: (key: string) => unknown): ClientContext {
  return {
    slots: { register: () => () => undefined, inject: () => () => undefined },
    locale: {
      register: () => () => undefined,
      getSnapshot: () => ({ active: 'zh' }),
      subscribe: () => () => undefined,
      bind: () => () => '',
    },
    effect: () => () => undefined,
    on: () => () => undefined,
    get,
  }
}

describe('HTTP routes, SSE push, composer helpers, and client store', () => {
  let root: string
  let feedbackDir: string
  const uid = process.getuid?.() ?? 1000
  const savedAdmins = process.env.NOVOSENSE_ADMIN_USERS
  const savedGroup = process.env.NOVOSENSE_ADMIN_GROUP

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nfb-routes-'))
    feedbackDir = join(root, 'feedback')
    mkdirSync(feedbackDir, { recursive: true, mode: 0o755 })
    mkdirSync(join(feedbackDir, 'inbox'), { recursive: true })
    chmodSync(join(feedbackDir, 'inbox'), 0o1777)
    mkdirSync(join(feedbackDir, 'triage'), { recursive: true })
    chmodSync(join(feedbackDir, 'triage'), 0o755)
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

  it('guards routes by owner admission, handles RPC endpoints, and streams SSE events', async () => {
    const svc = new FeedbackService(
      { username: 'colleague2', displayName: 'Colleague Two', uid },
      {
        feedbackDir,
        storageDeps: { uidFor: async () => uid, adminGroupFor: async () => undefined, hasDefaultAclFor: async () => true },
      },
    )
    let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
    const web: WebServer = {
      register(entry) {
        handler = entry.handler
        return () => { handler = undefined }
      },
    }
    let admission: Admission = { peer: { principal: { kind: 'owner' } } }
    const dispose = registerRoutes(web, svc, () => admission)

    const call = async (method: string, path: string, body?: unknown, contentType = 'application/json') => {
      const req = makeMockReq(method, API_PREFIX + path, body !== undefined ? JSON.stringify(body) : undefined, contentType)
      const res = new MockRes()
      await handler!(req, res as unknown as ServerResponse)
      return res
    }

    admission = { rejection: 401 }
    expect((await call('POST', 'getStatus', {})).statusCode).toBe(401)
    admission = { peer: { principal: { kind: 'guest' } } }
    expect((await call('POST', 'getStatus', {})).statusCode).toBe(403)
    admission = { peer: { principal: { kind: 'owner' } } }

    expect((await call('GET', 'getStatus')).statusCode).toBe(405)
    expect((await call('POST', 'getStatus', {}, 'text/plain')).statusCode).toBe(415)
    expect((await call('POST', 'doesNotExist', {})).statusCode).toBe(404)

    const statusRes = await call('POST', 'getStatus', {})
    expect(statusRes.statusCode).toBe(200)
    expect(statusRes.json().data).toMatchObject({ username: 'colleague2', isAdmin: false, configured: true })

    expect((await call('POST', 'admin/list', {})).statusCode).toBe(403)

    const abort = new AbortController()
    admission = { peer: { principal: { kind: 'owner' }, signal: abort.signal } }
    const sseReq = makeMockReq('GET', API_PREFIX + 'events', undefined, '')
    const sseRes = new MockRes()
    await handler!(sseReq, sseRes as unknown as ServerResponse)
    expect(sseRes.statusCode).toBe(200)
    expect(sseRes.chunks[0]).toContain(': connected')

    const draft = await svc.prepareDraft({
      title: 'SSE test',
      category: 'ui_ux',
      quadrant: 'base_bug',
      summary: 'sum',
      conclusion: 'con',
      evidence: [],
      suggestedFix: '',
    })
    expect(sseRes.chunks.join('')).toContain(draft.draftId)

    const pendingRes = await call('POST', 'getPendingDraft', { draftId: draft.draftId })
    expect(pendingRes.json().data.draft.draftId).toBe(draft.draftId)

    const submitRes = await call('POST', 'submit', {
      type: 'general',
      category: 'suggestion',
      title: 'Improve filter bar',
      body: 'Remember last filter selection',
    })
    expect(submitRes.statusCode).toBe(200)
    expect(sseRes.chunks.join('')).toContain('"type":"changed"')

    const mineRes = await call('POST', 'listMine', {})
    expect(mineRes.json().data.tickets).toHaveLength(1)

    abort.abort()
    expect(sseRes.writableEnded).toBe(true)
    dispose()
    expect(handler).toBeUndefined()
  })

  it('builds diagnose prompts and inserts into plain or claimed composers and isolated sessions', () => {
    expect(buildDiagnosePrompt('工具/命令报错', 'spectre 报错 134')).toBe('/ns-bug-diagnose [工具/命令报错] spectre 报错 134')
    expect(buildDiagnosePrompt('其他', '   ')).toContain('/ns-bug-diagnose [其他]')

    let draftText = 'hello'
    const focus = vi.fn()
    const ctxPlain = makeClientCtx(key => {
      if (key === 'sessions') return { scope: () => ({}) }
      if (key === 'conversation') {
        return {
          input: {
            for: () => ({
              state: { getSnapshot: () => ({ phase: 'idle', draft: draftText }) },
              setDraft: (v: string) => { draftText = v },
              focus,
            }),
          },
        }
      }
      return undefined
    })
    expect(insertTextIntoSession(ctxPlain, 's1', '/ns-bug-diagnose [其他] test')).toBe(true)
    expect(draftText).toBe('hello /ns-bug-diagnose [其他] test')
    expect(focus).toHaveBeenCalledTimes(1)

    const bail = vi.fn(() => true)
    const ctxClaimed = makeClientCtx(key => {
      if (key === 'sessions') return { scope: () => ({ bail }) }
      if (key === 'conversation') {
        return {
          input: {
            for: () => ({
              state: {
                getSnapshot: () => ({
                  phase: 'claimed',
                  draft: '/skill foo',
                  draftRev: 3,
                  claim: { token: '/skill ' },
                }),
              },
              focus,
            }),
          },
        }
      }
      return undefined
    })
    expect(insertTextIntoSession(ctxClaimed, 's1', '/ns-bug-diagnose [其他] test')).toBe(true)
    expect(bail).toHaveBeenCalledTimes(1)

    const startSession = vi.fn()
    const ctxWorkspace = makeClientCtx(key => (key === 'uiWorkspace' ? { startSession } : undefined))
    expect(startIsolatedDiagnosis(ctxWorkspace, 'Virtuoso/仿真异常', '报错 134', 'eda_sim')).toBe(true)
    expect(startSession).toHaveBeenCalledWith(undefined, {
      prompt: '/ns-bug-diagnose [Virtuoso/仿真异常] 报错 134',
      whenDraftExists: 'replace',
    })
  })

  it('manages client store modal transitions, toasts, and copy key mappings', () => {
    const store = createFeedbackStore()
    expect(store.getSnapshot().modal).toBeNull()
    store.openGeneral()
    expect(store.getSnapshot().modal).toEqual({ kind: 'general' })
    store.openBugEntry('s-99')
    expect(store.getSnapshot().modal).toEqual({ kind: 'bug-entry', sessionId: 's-99' })
    store.openMyReports()
    expect(store.getSnapshot().modal).toEqual({ kind: 'my-reports' })
    store.showToast('已提交')
    expect(store.getSnapshot().toast?.text).toBe('已提交')
    store.closeModal()
    expect(store.getSnapshot().modal).toBeNull()

    expect(categoryCopyKey('eda_sim')).toBe('bugCatEda')
    expect(categoryCopyKey('feature')).toBe('catFeature')
    expect(quadrantCopyKey('base_bug')).toBe('quadBaseBug')
    expect(statusCopyKey('resolved')).toBe('statusResolved')
    expect(typeCopyKey('bug_ai')).toBe('typeBugAi')
    store.dispose()
  })
})
