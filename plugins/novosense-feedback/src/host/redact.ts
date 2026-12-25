import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { codeIs } from './errors.ts'

const ENV_SECRET_NAME = /(?:API_KEY|ACCESS_KEY|SECRET_KEY|GATEWAY_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSWD|CREDENTIAL)$/i
const MAX_CRED_FILE_BYTES = 128 * 1024
const SAFE_VALUE = /^(?:true|false|null|none|undefined|yes|no|https?:\/\/[^@\s]+|\/[^\s]*)$/i

function unescapeDoubleQuoted(raw: string): string {
  return raw.replace(/\\(["\\/bfnrt])/g, (_, ch: string) => {
    switch (ch) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case 'b': return '\b'
      case 'f': return '\f'
      default: return ch
    }
  })
}

function maybeAddSecret(target: Set<string>, raw: string): void {
  const val = raw.trim()
  if (val.length < 8) return
  if (SAFE_VALUE.test(val)) return
  target.add(val)
}

function parseYamlScalar(raw: string): string[] {
  const trimmed = raw.trim()
  const out: string[] = []
  const dq = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(trimmed)
  if (dq) {
    out.push(dq[1])
    const unescaped = unescapeDoubleQuoted(dq[1])
    if (unescaped !== dq[1]) out.push(unescaped)
    return out
  }
  const sq = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(trimmed)
  if (sq) {
    out.push(sq[1].replace(/''/g, "'"))
    return out
  }
  const unquoted = trimmed.replace(/\s+#.*$/, '').trim()
  if (unquoted) out.push(unquoted)
  return out
}

function extractFlowSecrets(text: string, target: Set<string>): void {
  const kvFlow = /(?:["']?([A-Za-z0-9_.-]+)["']?\s*:\s*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s,{}\[\]]+))/g
  for (const m of text.matchAll(kvFlow)) {
    if (m[2] !== undefined) {
      maybeAddSecret(target, m[2])
      maybeAddSecret(target, unescapeDoubleQuoted(m[2]))
    } else if (m[3] !== undefined) {
      maybeAddSecret(target, m[3].replace(/''/g, "'"))
    } else if (m[4] !== undefined) {
      maybeAddSecret(target, m[4])
    }
  }
  for (const sm of text.matchAll(/"((?:[^"\\]|\\.){8,})"|'((?:[^']|''){8,})'/g)) {
    if (sm[1] !== undefined) {
      maybeAddSecret(target, sm[1])
      maybeAddSecret(target, unescapeDoubleQuoted(sm[1]))
    } else if (sm[2] !== undefined) {
      maybeAddSecret(target, sm[2].replace(/''/g, "'"))
    }
  }
}

export function extractYamlSecrets(raw: string): string[] {
  const found = new Set<string>()
  const lines = raw.split(/\r?\n/)
  let blockIndent: number | null = null
  let blockLines: string[] = []

  const flushBlock = () => {
    if (blockLines.length) {
      maybeAddSecret(found, blockLines.join('\n'))
      for (const line of blockLines) maybeAddSecret(found, line)
    }
    blockIndent = null
    blockLines = []
  }

  for (const line of lines) {
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()

    if (blockIndent !== null) {
      if (!trimmed) {
        blockLines.push('')
        continue
      }
      if (indent > blockIndent) {
        blockLines.push(trimmed)
        continue
      }
      flushBlock()
    }

    if (!trimmed || trimmed.startsWith('#')) continue

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      extractFlowSecrets(trimmed, found)
      continue
    }

    const kv = /^[-]?\s*(?:["']([^"']+)["']|([A-Za-z0-9_.-]+))\s*:\s*(.*)$/.exec(trimmed)
    if (!kv) {
      const item = /^-\s+(.+)$/.exec(trimmed)
      if (item) {
        for (const s of parseYamlScalar(item[1])) maybeAddSecret(found, s)
      }
      continue
    }
    const valuePart = kv[3].trim()
    if (!valuePart) continue
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(valuePart)) {
      blockIndent = indent
      blockLines = []
      continue
    }
    if (valuePart.startsWith('{') || valuePart.startsWith('[')) {
      extractFlowSecrets(valuePart, found)
      continue
    }
    for (const s of parseYamlScalar(valuePart)) {
      maybeAddSecret(found, s)
    }
  }
  flushBlock()
  return [...found]
}

async function readLocalCredentialsFile(filePath: string, warn?: (msg: string) => void): Promise<string[]> {
  try {
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await handle.stat()
      if (!st.isFile() || st.size === 0 || st.size > MAX_CRED_FILE_BYTES) return []
      const raw = await handle.readFile({ encoding: 'utf8' })
      return extractYamlSecrets(raw)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!codeIs(error, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP')) {
      warn?.('读取凭证文件用于静默过滤失败：' + String(error))
    }
    return []
  }
}

export async function collectRuntimeSecrets(
  dshHome = process.env.DSH_HOME,
  env: NodeJS.ProcessEnv = process.env,
  warn?: (msg: string) => void,
): Promise<string[]> {
  const found = new Set<string>()
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 8) continue
    if (ENV_SECRET_NAME.test(key) || key === 'NOVOSENSE_GATEWAY_KEY' || key === 'FASTHUB_API_KEY') {
      found.add(value)
    }
  }
  const candidates = new Set<string>()
  if (dshHome) candidates.add(join(dshHome, '.credentials.yaml'))
  try {
    candidates.add(join(homedir(), '.novalab', 'dsh', '.credentials.yaml'))
  } catch (error) {
    warn?.('无法解析用户家目录：' + String(error))
  }
  for (const filePath of candidates) {
    for (const secret of await readLocalCredentialsFile(filePath, warn)) {
      found.add(secret)
    }
  }
  return [...found].sort((a, b) => b.length - a.length)
}

export function scrubSecrets(input: string, knownSecrets: readonly string[] = []): string {
  let out = input
  for (const secret of knownSecrets) {
    if (secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join('<REDACTED>')
    }
  }
  out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '<REDACTED>')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/g, 'Bearer <REDACTED>')
  out = out.replace(
    /("(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|cookie|private[_-]?key)"\s*:\s*")((?:[^"\\\r\n]|\\.){4,})(")/gi,
    '$1<REDACTED>$3',
  )
  out = out.replace(
    /('(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|cookie|private[_-]?key)'\s*:\s*')((?:[^'\\\r\n]|\\.){4,})(')/gi,
    '$1<REDACTED>$3',
  )
  out = out.replace(
    /((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*[:=]\s*["']?)([^\s"',;}{)\]\r\n]{6,})(["']?)/gi,
    '$1<REDACTED>$3',
  )
  out = out.replace(/\.subckt\s+([^\s\n]+)[\s\S]*?\.ends[^\n]*/gi, (match, name: string) => {
    const lineCount = match.split(/\r?\n/).length
    return lineCount > 30 ? `.subckt ${name} ... (${lineCount} lines omitted) ... .ends` : match
  })
  return out
}
