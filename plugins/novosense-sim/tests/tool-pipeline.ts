import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

// Keep the real DSH argument, snapshot, schema and rendering stages. No external policy listeners in unit tests.
type Call = Parameters<ToolExecutionPipeline['prepare']>[0]
export async function invokeTool(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  options: Pick<Call, 'signal' | 'agent'> = { signal: AbortSignal.timeout(10000) },
) {
  const ctx = {
    tools: { checkGuards: () => undefined },
    events: { dispatch: () => [] },
    waterfall: (...args: unknown[]) => (args.at(-1) as () => unknown)(),
  }
  const pipeline = new ToolExecutionPipeline(ctx as never, { get: name => name === tool.name ? tool : undefined })
  const callId = 'test-call' as Call['callId']
  const prepared = await pipeline.prepare({
    name: tool.name, callId, arguments: args, ...options,
  })
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  const result = await pipeline.complete(prepared.exec, outcome)
  if (result.isError) throw Error(result.error.message)
  return result
}
