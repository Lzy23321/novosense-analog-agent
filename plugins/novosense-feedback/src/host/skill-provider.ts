import { lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIAGNOSE_SKILL_NAME, PLUGIN_ID } from '../shared/constants.ts'
import { codeIs } from './errors.ts'

export interface SkillCandidate {
  name: string
  description: string
  source: string
  provider: string
  rank: number
  locator: string
  path: string
  resourceBase: { kind: 'directory'; path: string }
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}

export interface SkillProvider {
  name: string
  list(options: { signal?: AbortSignal }): Promise<SkillCandidate[]>
  get(skill: SkillCandidate, options: { signal?: AbortSignal }): Promise<(SkillCandidate & { content: string; metadata: Record<string, unknown> }) | undefined>
}

export interface SkillRegistry {
  registerProvider(factory: (control: { signal: AbortSignal; invalidate(): void }) => SkillProvider): () => void
}

function parseFrontmatter(raw: string): { description: string; body: string; metadata: Record<string, unknown> } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) return { description: '', body: raw.trim(), metadata: {} }
  const metadata: Record<string, unknown> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim())
    if (!kv) continue
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    metadata[kv[1]] = val
  }
  const description = typeof metadata.description === 'string' ? metadata.description : ''
  return { description, body: match[2].trim(), metadata }
}

async function resolveSkillFile(customDir?: string): Promise<string | undefined> {
  const candidates = customDir
    ? [join(customDir, DIAGNOSE_SKILL_NAME, 'SKILL.md')]
    : [
        fileURLToPath(new URL('../skills-builtin/' + DIAGNOSE_SKILL_NAME + '/SKILL.md', import.meta.url)),
        fileURLToPath(new URL('../../skills-builtin/' + DIAGNOSE_SKILL_NAME + '/SKILL.md', import.meta.url)),
      ]
  for (const filePath of candidates) {
    try {
      const st = await lstat(filePath)
      if (st.isFile()) return filePath
    } catch (error) {
      if (!codeIs(error, 'ENOENT', 'ENOTDIR')) throw error
    }
  }
  return undefined
}

export function registerDiagnoseSkillProvider(
  registry: SkillRegistry,
  warn: (msg: string) => void,
  customDir?: string,
): () => void {
  const providerName = PLUGIN_ID + '-builtin'
  return registry.registerProvider(() => ({
    name: providerName,
    async list(options) {
      options.signal?.throwIfAborted()
      const filePath = await resolveSkillFile(customDir)
      if (!filePath) {
        warn('未找到内置技能 ' + DIAGNOSE_SKILL_NAME + '/SKILL.md')
        return []
      }
      const raw = await readFile(filePath, 'utf8')
      const { description } = parseFrontmatter(raw)
      return [{
        name: DIAGNOSE_SKILL_NAME,
        description: description || '按第一性原理诊断当前会话 BUG 并生成待确认的报告草稿。',
        source: PLUGIN_ID,
        provider: providerName,
        rank: 60,
        locator: DIAGNOSE_SKILL_NAME,
        path: filePath,
        resourceBase: { kind: 'directory', path: dirname(filePath) },
        invocation: { modelInvocable: false, userInvocable: true },
      }]
    },
    async get(skill, options) {
      options.signal?.throwIfAborted()
      if (skill.locator !== DIAGNOSE_SKILL_NAME) return undefined
      const filePath = await resolveSkillFile(customDir)
      if (!filePath) return undefined
      const raw = await readFile(filePath, 'utf8')
      const { description, body, metadata } = parseFrontmatter(raw)
      return {
        ...skill,
        path: filePath,
        description: description || skill.description,
        resourceBase: { kind: 'directory', path: dirname(filePath) },
        invocation: { modelInvocable: false, userInvocable: true },
        content: body,
        metadata,
      }
    },
  }))
}
