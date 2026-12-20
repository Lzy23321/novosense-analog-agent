import type { RequestData, Result } from '../shared'
import { buildContext, type Catalog, type Route, type Session } from './context'
import { parseSuggestion, systemPrompt } from './prompt'
import { validate } from './validator'

interface Controls { temperature: number; maxTokens: number; reasoningEffort?: string }
type Chunk =
  | { type: 'block-end'; block: { type: string; text?: string } }
  | { type: 'text-delta'; text: string }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; totalTokens?: number } }
  | { type: 'finish'; reason: { kind: string } }
export interface Services {
  sessions: { get(id: string): Session | undefined }
  agents: { get(id: string): { model: { current(): Route | undefined } } | undefined }
  agentDefaultModel: { currentSelection(): Route }
  logger: { info(message: string): void }
  llm: {
    isModelInCatalog(provider: string, model: string): Promise<boolean>
    prepareCall(config: Route & Controls, signal: AbortSignal,
      configure: (controls: Controls, info: { reasoning?: { efforts: { id: string }[] } }) => Controls
    ): Promise<{ config: Controls & Route; stream(options: Record<string, unknown>): AsyncIterable<Chunk> }>
  }
}
export async function selectModel(ctx: Services, sessionId: string, signal: AbortSignal): Promise<Route> {
  const provider = 'novosense-fasthub-chat'
  for (const model of ['deepseek/deepseek-v4.1-flash', 'google/gemini-4-argon']) {
    signal.throwIfAborted()
    try {
      if (await ctx.llm.isModelInCatalog(provider, model)) return { provider, model }
    } catch {
      signal.throwIfAborted() // Profiles without fastHub may reject the lookup.
    }
  }
  const route = ctx.agents.get(sessionId)?.model.current() ??
    ctx.sessions.get(sessionId)?.requestHeader()?.config ?? ctx.agentDefaultModel.currentSelection()
  return { provider: route.provider, model: route.model }
}

export async function polish(ctx: Services, input: RequestData, signal: AbortSignal, catalog?: Catalog): Promise<Result> {
  const start = Date.now()
  const route = await selectModel(ctx, input.sessionId, signal)
  signal.throwIfAborted()
  const context = await buildContext(input, ctx.sessions.get(input.sessionId), catalog, signal)
  signal.throwIfAborted()
  let tokens: number | undefined
  try {
    const call = await ctx.llm.prepareCall({ ...route, temperature: 0.2, maxTokens: 1536 }, signal, (controls, info) => {
      const efforts = info.reasoning?.efforts ?? []
      const lowest = ['off', 'none', 'minimal', 'low'].map(id => efforts.find(e => e.id.toLowerCase() === id)?.id).find(Boolean) ?? efforts[0]?.id
      return lowest ? { ...controls, reasoningEffort: lowest } : controls
    })
    signal.throwIfAborted()
    const text = JSON.stringify({ draft: input.draft, context: context || undefined })
    let blocks = '', deltas = '', finished = false
    for await (const chunk of call.stream({
      ...call.config, purpose: 'novosense-prompt-polish', sessionId: input.sessionId, signal,
      system: systemPrompt(input.style), messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    })) {
      signal.throwIfAborted()
      if (chunk.type === 'block-end' && chunk.block.type === 'text') blocks += chunk.block.text
      if (chunk.type === 'text-delta') deltas += chunk.text
      if (chunk.type === 'usage') {
        const { inputTokens, outputTokens, totalTokens } = chunk.usage
        tokens = totalTokens ?? inputTokens + outputTokens
      }
      if (chunk.type === 'finish') finished = chunk.reason.kind === 'stop'
      if (blocks.length > 32768 || deltas.length > 32768) throw new Error('output-limit')
    }
    signal.throwIfAborted()
    if (!finished) throw new Error('incomplete-output')
    const result = validate(input, parseSuggestion(blocks || deltas), context)
    return { ...result, model: route.model, elapsedMs: Date.now() - start, tokens }
  } finally {
    ctx.logger.info('novosense-prompt-polish ' + JSON.stringify({ ...route, elapsedMs: Date.now() - start, tokens }))
  }
}
