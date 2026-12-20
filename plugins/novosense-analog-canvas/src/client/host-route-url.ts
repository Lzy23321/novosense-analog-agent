const placeholder = 'http://dsh.internal/'

export function hostHttpBase(): string {
  const transport = (globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__
  return globalThis.document?.baseURI || transport?.streamBaseUrl || placeholder
}

export function hostRouteUrl(path: string, baseUrl = hostHttpBase()): URL {
  const base = new URL(baseUrl || placeholder, placeholder)
  base.search = ''
  base.hash = ''
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  return new URL(path.replace(/^\/+/, ''), base)
}

export function hostWebSocketUrl(path: string): URL {
  const base = (globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__?.streamBaseUrl
  const url = hostRouteUrl(path, base || globalThis.document?.baseURI)
  url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:'
  return url
}
