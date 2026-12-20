/**
 * Prefix-safe resolution of this plugin's HTTP routes against the page's own base.
 * Mirrors DSH-better-sidebar's `hostRouteUrl` so reverse-proxy directory prefixes
 * and the Electron desktop shell (`dsh-app://app/`) both resolve same-origin.
 */

const PLACEHOLDER_ORIGIN = 'http://dsh.internal/'

function hostTransportBase(): string {
  const transport = (globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__
  const base = transport?.streamBaseUrl
  if (typeof base === 'string' && base !== '') return base
  return typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : ''
}

/** Base URL for same-origin HTTP calls to Host plugin routes. */
export function hostHttpBase(): string {
  const base = typeof document !== 'undefined' ? document.baseURI : undefined
  if (typeof base === 'string' && base !== '') return base
  return hostTransportBase()
}

function directoryBase(baseUrl: string): string {
  const url = new URL(baseUrl === '' ? PLACEHOLDER_ORIGIN : baseUrl, PLACEHOLDER_ORIGIN)
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/**
 * Resolve a plugin Host route while preserving any reverse-proxy path prefix.
 * Leading slashes are stripped intentionally so resolution stays relative to the page base.
 */
export function hostRouteUrl(path: string, baseUrl: string = hostHttpBase()): URL {
  return new URL(path.replace(/^\/+/, ''), directoryBase(baseUrl))
}

export function hostWebSocketUrl(path: string): URL {
  const base = (globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__?.streamBaseUrl
  const url = hostRouteUrl(path, base || globalThis.document?.baseURI)
  url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:'
  return url
}
