import { ApiError, bootstrapUrl, post, type Target } from './api.ts'

async function cancel(target: Target, requestId?: string) {
  if (requestId) await post('handoff.cancel', { ...target, requestId, reason: 'open-failed' })
}

export function listenForReturn(frame: Window, url: string, reclaim: () => void) {
  const origin = new URL(url).origin
  const receive = (event: MessageEvent) => {
    if (event.source === frame && event.origin === origin && event.data === 'novosense-analog-canvas:return-to-sidebar') reclaim()
  }
  window.addEventListener('message', receive)
  return () => window.removeEventListener('message', receive)
}

export async function openStandalone(target: Target, signal?: AbortSignal) {
  const popup = window.open('about:blank', '_blank')
  if (!popup || popup.closed) throw new ApiError('POPUP_BLOCKED')
  let requestId: string | undefined
  try {
    popup.opener = null
    if (popup.opener != null) throw new ApiError('POPUP_BLOCKED')
    const result = await post('handoff.start', target, signal)
    requestId = result.requestId
    signal?.throwIfAborted()
    if (!requestId || popup.closed) throw new ApiError('HANDOFF_OPEN_FAILED')
    popup.location.replace(bootstrapUrl(result))
  } catch (error) {
    try {
      popup.close()
    } finally {
      await cancel(target, requestId)
    }
    throw error
  }
}

export async function returnToSidebar(target: Target, signal?: AbortSignal) {
  const result = await post('handoff.return', target, signal)
  try {
    signal?.throwIfAborted()
    return bootstrapUrl(result)
  } catch (error) {
    await cancel(target, result.requestId)
    throw error
  }
}
