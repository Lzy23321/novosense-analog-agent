export const name = 'novosense-stream-tap'
export const inject = []

const PREFIX = '__NS_STREAM__'

function emit(payload) {
  try {
    process.stderr.write(`${PREFIX}${JSON.stringify(payload)}\n`)
  } catch (err) {
    // Ignore broken pipe when parent process terminates early
    if (err?.code !== 'EPIPE') process.stderr.write('')
  }
}

export function apply(ctx) {
  const started = performance.now()
  let firstDeltaSent = false
  const emitDelta = (kind, text) => {
    if (!text) return
    const elapsedMs = Math.max(0, Math.round(performance.now() - started))
    if (!firstDeltaSent) {
      firstDeltaSent = true
      emit({ type: 'first_delta', kind, elapsedMs })
    }
    emit({ type: kind, text, elapsedMs })
  }

  ctx.on('agent/assistant-stream', payload => {
    const frame = payload?.frame ?? payload
    const chunk = frame?.chunk ?? frame
    if (!chunk || typeof chunk !== 'object') return
    const kind = chunk.type ?? ''
    if (kind === 'text-delta' || kind === 'text_delta') {
      emitDelta('text_delta', String(chunk.delta ?? chunk.text ?? ''))
    } else if (kind === 'reasoning-delta' || kind === 'reasoning_delta') {
      emitDelta('reasoning_delta', String(chunk.delta ?? chunk.text ?? ''))
    } else if (kind === 'tool-call-delta' || kind === 'tool_call_delta' || kind === 'tool-input-start') {
      if (!firstDeltaSent) {
        firstDeltaSent = true
        emit({ type: 'first_delta', kind: 'tool_call', elapsedMs: Math.max(0, Math.round(performance.now() - started)) })
      }
    } else if (kind === 'usage' || chunk.usage) {
      const u = chunk.usage ?? chunk
      emit({
        type: 'usage',
        elapsedMs: Math.max(0, Math.round(performance.now() - started)),
        usage: {
          inputTokens: Number(u.inputTokens ?? u.prompt_tokens ?? 0) || 0,
          cacheReadTokens: Number(u.cacheReadTokens ?? 0) || 0,
          cacheWriteTokens: Number(u.cacheWriteTokens ?? u.cacheCreationTokens ?? 0) || 0,
          outputTokens: Number(u.outputTokens ?? u.completion_tokens ?? 0) || 0,
        },
      })
    }
  })
}
