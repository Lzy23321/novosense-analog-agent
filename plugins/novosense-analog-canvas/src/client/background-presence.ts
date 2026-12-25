export const MAX_BACKGROUND_CANVASES = 6
export const DIRTY_BACKGROUND_PROMPT_THRESHOLD = 5
export const STUCK_LOADING_TIMEOUT_MS = 30_000
const PRESENCE_CHANNEL = 'novosense-analog-canvas:presence:v1'
const PEER_TTL_MS = 120_000
const HEARTBEAT_INTERVAL_MS = 30_000

export interface PeerCandidate {
  editorInstanceId: string
  sessionId: string
  lastActiveAt: number
}

interface PeerSnapshot {
  foregroundSessionId: string | null
  candidates: PeerCandidate[]
  updatedAt: number
}

type PresenceMessage =
  | { type: 'hello'; pageId: string }
  | { type: 'presence'; pageId: string; foregroundSessionId: string | null; candidates: PeerCandidate[] }
  | { type: 'closed'; pageId: string; sessionId: string; editorInstanceId: string }
  | { type: 'bye'; pageId: string }

function parsePresenceMessage(data: unknown): PresenceMessage | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const record = data as Record<string, unknown>
  if (typeof record.pageId !== 'string' || !record.pageId) return null
  if (record.type === 'hello' || record.type === 'bye') {
    return { type: record.type, pageId: record.pageId }
  }
  if (record.type === 'closed' && typeof record.sessionId === 'string' && typeof record.editorInstanceId === 'string') {
    return { type: 'closed', pageId: record.pageId, sessionId: record.sessionId, editorInstanceId: record.editorInstanceId }
  }
  if (record.type === 'presence' &&
      (record.foregroundSessionId === null || typeof record.foregroundSessionId === 'string') &&
      Array.isArray(record.candidates)) {
    const candidates: PeerCandidate[] = []
    for (const item of record.candidates) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entry = item as Record<string, unknown>
        if (typeof entry.editorInstanceId === 'string' && typeof entry.sessionId === 'string' &&
            typeof entry.lastActiveAt === 'number' && Number.isFinite(entry.lastActiveAt)) {
          candidates.push({ editorInstanceId: entry.editorInstanceId, sessionId: entry.sessionId, lastActiveAt: entry.lastActiveAt })
        }
      }
    }
    return { type: 'presence', pageId: record.pageId, foregroundSessionId: record.foregroundSessionId, candidates }
  }
  return null
}

export interface PresenceCallbacks {
  onPeersChanged(): void
  onRemoteClosed(sessionId: string, editorInstanceId: string): void
  getSnapshot(): { foregroundSessionId: string | null; candidates: PeerCandidate[] }
}

export class BackgroundPresence {
  readonly pageId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `page-${Math.random().toString(36).slice(2)}`
  private channel: BroadcastChannel | null = null
  private peers = new Map<string, PeerSnapshot>()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private stopWindowListeners?: () => void
  private disposed = false

  constructor(private callbacks: PresenceCallbacks) {
    if (typeof BroadcastChannel !== 'function') return
    try {
      const channel = new BroadcastChannel(PRESENCE_CHANNEL)
      channel.onmessage = (event: MessageEvent) => {
        if (this.disposed) return
        const msg = parsePresenceMessage(event.data)
        if (!msg || msg.pageId === this.pageId) return
        if (msg.type === 'hello') {
          this.publish()
          return
        }
        if (msg.type === 'bye') {
          this.peers.delete(msg.pageId)
          this.callbacks.onPeersChanged()
          return
        }
        if (msg.type === 'closed') {
          this.callbacks.onRemoteClosed(msg.sessionId, msg.editorInstanceId)
          return
        }
        this.peers.set(msg.pageId, {
          foregroundSessionId: msg.foregroundSessionId,
          candidates: msg.candidates,
          updatedAt: Date.now(),
        })
        this.callbacks.onPeersChanged()
      }
      this.channel = channel
      this.post({ type: 'hello', pageId: this.pageId })
      this.heartbeatTimer = setInterval(() => this.publish(), HEARTBEAT_INTERVAL_MS)
      if (typeof window !== 'undefined') {
        const sendBye = () => this.post({ type: 'bye', pageId: this.pageId })
        const refresh = () => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') this.publish()
        }
        window.addEventListener('pagehide', sendBye)
        window.addEventListener('beforeunload', sendBye)
        window.addEventListener('focus', refresh)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh)
        this.stopWindowListeners = () => {
          window.removeEventListener('pagehide', sendBye)
          window.removeEventListener('beforeunload', sendBye)
          window.removeEventListener('focus', refresh)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh)
        }
      }
    } catch (error) {
      console.warn('novosense-analog-canvas', 'presence.init', error)
    }
  }

  private post(message: PresenceMessage) {
    if (!this.channel || this.disposed) return
    try {
      this.channel.postMessage(message)
    } catch (error) {
      console.warn('novosense-analog-canvas', 'presence.post', error)
    }
  }

  publish() {
    if (!this.channel || this.disposed) return
    const { foregroundSessionId, candidates } = this.callbacks.getSnapshot()
    this.post({ type: 'presence', pageId: this.pageId, foregroundSessionId, candidates })
  }

  broadcastClosed(sessionId: string, editorInstanceId: string) {
    this.post({ type: 'closed', pageId: this.pageId, sessionId, editorInstanceId })
  }

  liveForegroundSessions(localForeground: string | null, now = Date.now()): Set<string> {
    const set = new Set<string>()
    if (localForeground) set.add(localForeground)
    for (const [peerId, peer] of this.peers) {
      if (now - peer.updatedAt > PEER_TTL_MS) {
        this.peers.delete(peerId)
        continue
      }
      if (peer.foregroundSessionId) set.add(peer.foregroundSessionId)
    }
    return set
  }

  overflowCandidates(localCandidates: PeerCandidate[], foregroundSet: ReadonlySet<string>, limit = MAX_BACKGROUND_CANVASES): PeerCandidate[] {
    const merged = new Map<string, PeerCandidate>()
    for (const item of localCandidates) merged.set(item.editorInstanceId, item)
    for (const peer of this.peers.values()) {
      for (const item of peer.candidates) {
        if (foregroundSet.has(item.sessionId)) continue
        const existing = merged.get(item.editorInstanceId)
        if (!existing || item.lastActiveAt > existing.lastActiveAt) {
          merged.set(item.editorInstanceId, item)
        }
      }
    }
    const sorted = [...merged.values()].sort((a, b) =>
      b.lastActiveAt - a.lastActiveAt || a.editorInstanceId.localeCompare(b.editorInstanceId),
    )
    return sorted.slice(limit)
  }

  dispose() {
    if (!this.disposed) this.post({ type: 'bye', pageId: this.pageId })
    this.disposed = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.stopWindowListeners?.()
    this.stopWindowListeners = undefined
    try {
      this.channel?.close()
    } catch (error) {
      console.warn('novosense-analog-canvas', 'presence.close', error)
    }
    this.channel = null
    this.peers.clear()
  }
}
