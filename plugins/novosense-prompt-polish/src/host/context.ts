import { sensitive, type RequestData } from '../shared'

export interface Route { provider: string; model: string }
interface Message { role: string; content: readonly { type: string; text?: string }[]; source?: { kind: string } }
export interface Session {
  requestHeader(): { config: Route } | undefined
  deriveMessages(): readonly Message[]
}
interface Scope { sessionId: string; signal: AbortSignal }
export interface Catalog {
  getSystemPromptSummary(scope: Scope): Promise<string>
  listViews(scope: Scope & { library: string; cell: string }): Promise<{ views: { view: string }[] }>
}

function recent(session: Session) {
  const messages = session.deriveMessages()
  const lines: string[] = []
  let turns = 0
  for (let i = messages.length - 1; i >= 0 && turns < 3 && lines.length < 6; i--) {
    const { role, content, source } = messages[i]
    if (role !== 'user' && role !== 'assistant') continue
    if (role === 'user' && source && source.kind !== 'user') continue
    if (role === 'user') turns++
    const text = content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
    if (!text || sensitive(text)) continue
    lines.unshift(role + ': ' + text.slice(-400))
  }
  return lines.join('\n').slice(-1200)
}

export async function buildContext(input: RequestData, session: Session | undefined, catalog: Catalog | undefined, signal: AbortSignal) {
  const { draft, sessionId, refs } = input
  const parts: string[] = []
  if (session && /这个|该电路|刚才|上面|上述|之前|继续|它|前面|\b(?:this circuit|it|previous|above|continue)\b/i.test(draft)) {
    parts.push(recent(session))
  }
  if (catalog && (refs.length || /设计库|原理图|网表|仿真|schematic|netlist|simulat|spectre|virtuoso|cds\.lib/i.test(draft))) {
    const scope = { sessionId, signal }
    // Project the binding to a fact only. The original summary also embeds a
    // filesystem path, unrelated library names and a tool-use instruction.
    try {
      const summary = await catalog.getSystemPromptSummary(scope)
      if (summary.trim()) parts.push('当前工作区已绑定 Virtuoso 设计库。')
    } catch {
      signal.throwIfAborted() // Unavailable catalog is optional.
    }
    for (const [i, ref] of refs.slice(0, 3).entries()) {
      signal.throwIfAborted()
      const [library, cell, selected] = ref.slice(5, -1).split('/')
      if (!cell) continue
      try {
        const { views } = await catalog.listViews({ ...scope, library, cell })
        const names = views.slice(0, 5).map(entry => entry.view.slice(0, 48))
        parts.push('[[REF_' + i + ']] ' + JSON.stringify({ selected, views: names }))
      } catch {
        signal.throwIfAborted() // A stale cell should not block a preview.
      }
    }
  }
  return parts.filter(Boolean).join('\n')
}
