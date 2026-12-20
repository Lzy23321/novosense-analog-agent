import { useMemo, useState } from 'react'
import { GenuiBlock } from './GenuiBlock.tsx'
import { GenuiActionContext } from './action-context.ts'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { resolveFence } from '../shared/fence-resolve.ts'
import { bridgeHostLocale, t } from './i18n/index.ts'

export const inject = ['slots', 'sessions']
const slot = 'conversation.chat.markdown.fence'
export function apply(ctx) {
  ctx.effect(() => bridgeHostLocale(ctx))
  ctx.effect(() => {
    const tags = genuiStyles.map(([id, text]) => {
      const tag = document.createElement('style')
      tag.dataset.pluginCss = id
      tag.textContent = text
      document.head.appendChild(tag)
      return tag
    })
    return () => tags.forEach(tag => tag.remove())
  })
  function Fence({ code, streaming, children, sessionId }) {
    const [failed, setFailed] = useState(false)
    const spec = useMemo(() => {
      if (streaming || code.length > 524288) return null
      try { return resolveFence(code, { settled: true }).spec }
      catch { return null }
    }, [streaming, code])
    if (!spec) return children
    async function send(action, payload) {
      try {
        const conversation = ctx.sessions.scope(sessionId)?.get('conversation')
        if (!conversation) throw Error('No active conversation')
        await conversation.send(t('action.inline', { action, payload: t('action.payload', { json: JSON.stringify(payload) }) }))
        setFailed(false)
      } catch { setFailed(true) }
    }
    return <ErrorBoundary key={code}>
      <GenuiActionContext.Provider value={send}>
        <GenuiBlock spec={spec} />
        {failed && <div role="alert">{t('offline.sendFailed')}</div>}
      </GenuiActionContext.Provider>
    </ErrorBoundary>
  }
  ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, key: 'dsh-ui', id: 'genui/fence' }, Fence)))
}
