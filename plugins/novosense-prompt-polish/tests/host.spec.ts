import { describe, expect, it, vi } from 'vitest'
import { buildContext, type Catalog, type Session } from '../src/host/context'
import { polish, selectModel, type Services } from '../src/host/polish'
import { protect, type RequestData } from '../src/shared'

const input = (text: string): RequestData => ({ sessionId: 'session', style: 'concise', ...protect(text) })
const signal = new AbortController().signal
const route = (model: string) => ({ provider: 'provider', model })
function fixture() {
  const header = vi.fn(() => ({ config: route('header') }))
  const messages = vi.fn<Session['deriveMessages']>(() => [])
  const session = { requestHeader: header, deriveMessages: messages }
  const catalog: Catalog = {
    getSystemPromptSummary: vi.fn(async () => '已绑定 /private/path; 设计库：SecretLib'),
    listViews: vi.fn(async () => ({ views: [{ view: 'schematic', path: '/private/path' }] })),
  }
  const output = JSON.stringify({ intent: '解释', enhanced_prompt: '请解释增益', missing_specs: [], changed: true })
  const stream = vi.fn(async function* (_options: Record<string, unknown>) {
    yield { type: 'text-delta' as const, text: output }
    yield { type: 'block-end' as const, block: { type: 'reasoning', text: 'hidden' } }
    yield { type: 'block-end' as const, block: { type: 'text', text: output } }
    yield { type: 'usage' as const, usage: { inputTokens: 31, outputTokens: 12 } }
    yield { type: 'finish' as const, reason: { kind: 'stop' } }
  })
  const ctx: Services = {
    sessions: { get: () => session },
    agents: { get: () => ({ model: { current: () => route('active') } }) },
    agentDefaultModel: { currentSelection: () => route('default') },
    logger: { info: vi.fn() },
    llm: {
      isModelInCatalog: vi.fn(async () => true),
      prepareCall: vi.fn(async (config, _signal, configure) => ({
        config: { ...config, ...configure(config, { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }) }, stream,
      })),
    },
  }
  return { ctx, session, catalog, messages, stream }
}

describe('on-demand context', () => {
  it('does not read history or catalog by default', async () => {
    const { session, catalog, messages } = fixture()
    expect(await buildContext(input('解释增益'), session, catalog, signal)).toBe('')
    expect(messages).not.toHaveBeenCalled()
    expect(catalog.getSystemPromptSummary).not.toHaveBeenCalled()
  })
  it('selects recent plain user/assistant blocks only and caps total length', async () => {
    const { session, messages } = fixture()
    const message = (role: string, text: string) => ({ role, content: [
      { type: 'text', text }, { type: 'reasoning', text: 'hidden' }, { type: 'tool_result', text: 'hidden' },
    ] })
    messages.mockReturnValue([message('user', 'obsolete'), message('user', '老'.repeat(600)), message('assistant', '乙'.repeat(600)),
      message('user', '丙'.repeat(600)), message('assistant', '最近的回答'), message('user', '最近的问题'),
      message('tool', 'hidden'), message('system', 'hidden'), message('user', 'password=hidden')])
    const context = await buildContext(input('继续看这个电路'), session, undefined, signal)
    expect(context.length).toBeLessThanOrEqual(1200)
    expect(context).toContain('最近的回答')
    expect(context).toContain('最近的问题')
    expect(context).not.toMatch(/obsolete|hidden/)
  })
  it('queries the named cell without leaking paths or the library list', async () => {
    const { session, catalog, messages } = fixture()
    const result = await buildContext(input('看@clv[abc/ota/schematic]'), session, catalog, signal)
    expect(result).toContain('schematic')
    expect(result).not.toMatch(/private|SecretLib/)
    expect(catalog.listViews).toHaveBeenCalledWith({ sessionId: 'session', signal, library: 'abc', cell: 'ota' })
    expect(messages).not.toHaveBeenCalled()
  })
  it('supports design keywords and an absent or unavailable catalog', async () => {
    const { session, catalog } = fixture()
    expect(await buildContext(input('仿真电路'), session, catalog, signal)).toContain('已绑定')
    expect(catalog.listViews).not.toHaveBeenCalled()
    catalog.listViews = async () => { throw new Error('missing') }
    catalog.getSystemPromptSummary = async () => { throw new Error('unavailable') }
    expect(await buildContext(input('@clv[a/b]'), session, catalog, signal)).toBe('')
    expect(await buildContext(input('网表'), session, undefined, signal)).toBe('')
  })
})
describe('model routes and streaming', () => {
  it('prefers Flash, then Argon', async () => {
    const { ctx } = fixture()
    expect(await selectModel(ctx, 's', signal)).toEqual({ provider: 'novosense-fasthub-chat', model: 'deepseek/deepseek-v4.1-flash' })
    ctx.llm.isModelInCatalog = async (_, model) => model.startsWith('google/')
    expect((await selectModel(ctx, 's', signal)).model).toBe('google/gemini-4-argon')
  })
  it('falls back to the active, logged, then default model', async () => {
    const { ctx } = fixture()
    ctx.llm.isModelInCatalog = async () => { throw new Error('unavailable') }
    expect(await selectModel(ctx, 's', signal)).toEqual(route('active'))
    ctx.agents.get = () => undefined
    expect(await selectModel(ctx, 's', signal)).toEqual(route('header'))
    ctx.sessions.get = () => undefined
    expect(await selectModel(ctx, 's', signal)).toEqual(route('default'))
  })
  it('uses a single auxiliary call and logs metadata only', async () => {
    const { ctx, stream } = fixture()
    const result = await polish(ctx, input('解释增益'), signal)
    expect(result).toMatchObject({ validation: { ok: true }, tokens: 43, enhanced_prompt: '请解释增益' })
    expect(stream).toHaveBeenCalledOnce()
    expect(stream.mock.calls[0][0]).toMatchObject({ reasoningEffort: 'off', maxTokens: 1536, temperature: 0.2, signal })
    expect(stream.mock.calls[0][0].messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '{"draft":"解释增益"}' }] }])
    expect(ctx.logger.info).toHaveBeenCalledWith(expect.stringContaining('"tokens":43'))
    expect(ctx.logger.info).not.toHaveBeenCalledWith(expect.stringContaining('增益'))
  })
  it('does not dispatch after cancellation, including during model lookup', async () => {
    const { ctx } = fixture()
    const controller = new AbortController()
    ctx.llm.isModelInCatalog = async () => { controller.abort(); return true }
    await expect(polish(ctx, input('解释增益'), controller.signal)).rejects.toThrow()
    expect(ctx.llm.prepareCall).not.toHaveBeenCalled()
  })
})
