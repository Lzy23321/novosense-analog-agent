import { join, dirname } from 'node:path'
import { readdir, rm } from 'node:fs/promises'
import { AUTHOR_SKILL_NAME, CATEGORY_SET, INDEX_SKILL_NAME, MAX_BODY_CHARS, SKILL_CATEGORIES, SKILL_NAME_RE, type SkillCategoryId } from '../shared/constants'
import type { CorporateTier, PersonalScope, PublicationState, SharedTargetScope, SkillDetail, SkillScope, SkillSummary } from '../shared/types'
import { atomicText, codeIs, directoryEntries, failMissing, HubError, info, MAX_ENTRIES, pinnedDir, readJson, readText, readTree, type Tree } from './files'
import { formatFrontmatter, parseFrontmatter, scalar } from './frontmatter'
import { fileEntries, lengthOf, lintTree, scriptPath } from './linter'
import { journalDir } from './publication'
import type { Paths } from './paths'

export interface RegistryRow {
  name: string; title?: string; category: SkillCategoryId; tier: CorporateTier | 'direct'; version: string
  author: string; reviewedBy?: string; updatedAt?: string
}
export type Registry = Record<string, RegistryRow>
export async function registry(paths: Paths, scope: SharedTargetScope): Promise<Registry> {
  const root = paths.shared(scope)
  if (!root) return Object.create(null)
  let rows: RegistryRow[]
  try { rows = await readJson<RegistryRow[]>(join(root, 'registry.json'), []) }
  catch (e) { if (codeIs(e, 'EACCES', 'EPERM')) return Object.create(null); throw e }
  if (!Array.isArray(rows)) throw new HubError('共享清单格式无效')
  const result: Registry = Object.create(null)
  for (const row of rows) if (row && SKILL_NAME_RE.test(row.name)) result[row.name] = row
  return result
}
export type Prefs = { disabled: string[] }
export async function preferences(paths: Paths) {
  const prefs = await readJson<Prefs>(paths.prefs, { disabled: [] })
  if (!Array.isArray(prefs?.disabled) || !prefs.disabled.every(item => typeof item === 'string')) throw new HubError('个人启停配置格式无效')
  return prefs
}
export const prefKey = (p: Paths, s: SharedTargetScope, n: string) => s === 'corporate' ? s + ':' + n : 'project:' + p.project + ':' + n
export const personalScope = (s: SkillScope): s is PersonalScope => s === 'global-personal' || s === 'workspace-personal'
const alwaysCore = (name: string) => name === INDEX_SKILL_NAME || name === AUTHOR_SKILL_NAME
export function category(value: unknown): SkillCategoryId {
  return typeof value === 'string' && CATEGORY_SET.has(value) ? value as SkillCategoryId : 'other'
}
async function counts(path: string) {
  let refs = 0, scripts = 0, scanned = 0
  async function walk(at: string, prefix: string) {
    for (const e of await readdir(at, { withFileTypes: true })) {
      if (++scanned > MAX_ENTRIES) throw new HubError('技能文件过多')
      const rel = prefix + e.name
      if (e.isDirectory()) await pinnedDir(join(at, e.name), sub => walk(sub, rel + '/'))
      else if (e.isFile() && rel !== 'SKILL.md') {
        if (scriptPath(rel)) scripts++
        else if (rel.startsWith('references/')) refs++
      }
    }
  }
  await walk(path, '')
  return { refCount: refs, scriptCount: scripts, hasScripts: scripts > 0 }
}
// Only an enumerated live directory can prove absence. A hidden, broken or
// unreadable entry is still present, even if scan() omits it from the catalog.
const publicationId = (id: unknown) => typeof id === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : undefined

export class PublicationIndex {
  readable = false
  readonly ids = new Map<string, string | undefined>()
  state(name: string, receiptId?: string): PublicationState {
    if (!this.readable || !publicationId(receiptId)) return 'unknown'
    if (!this.ids.has(name)) return 'removed'
    const current = this.ids.get(name)
    if (!current) return 'unknown'
    return receiptId === current ? 'published' : 'superseded'
  }
}

async function scan(root: string | undefined, scope: SkillScope, enabled: boolean, rows: Registry, count: boolean, builtin = false, live?: PublicationIndex) {
  const result: SkillSummary[] = []
  if (!root) return result
  const items = await directoryEntries(root)
  if (!items) return result
  if (live) live.readable = true
  for (const item of items) {
    const name = item.name
    live?.ids.set(name, undefined)
    if (!item.isDirectory() || !SKILL_NAME_RE.test(name) || name.length > 200) continue
    if (!personalScope(scope) && (name === INDEX_SKILL_NAME || (scope === 'corporate') !== name.startsWith('ns-'))) continue
    const path = join(root, name), sourcePath = join(path, 'SKILL.md')
    try {
      const record = Object.hasOwn(rows, name) ? rows[name] : undefined
      const entry = await pinnedDir(path, async pinned => {
        const raw = await readText(join(pinned, 'SKILL.md'))
        let data: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}
        try { ({ data, metadata } = parseFrontmatter(raw)) }
        catch (e) { if (!personalScope(scope) || !(e instanceof HubError)) throw e }
        const description = typeof data.description === 'string' ? data.description : ''
        if (!personalScope(scope) && (data.name !== name || !description.trim())) return
        live?.ids.set(name, publicationId(metadata.novosensePublicationId))
        return { name, id: scope + ':' + name, scope, enabled, builtin, description, sourcePath, hasBackup: false,
          tier: scope !== 'corporate' ? 'direct' : alwaysCore(name) || (record?.tier || metadata.tier) === 'core' ? 'core' : 'catalog',
          category: category(record?.category || metadata.category), title: record?.title || scalar(metadata.title) || undefined,
          version: record?.version || scalar(metadata.version) || '1', author: record?.author || scalar(metadata.author),
          reviewedBy: record?.reviewedBy, updatedAt: record?.updatedAt,
          ...(count ? await counts(pinned) : { refCount: 0, scriptCount: 0, hasScripts: false }),
        } satisfies SkillSummary
      })
      if (entry) result.push(entry)
    } catch (e) {
      // One incomplete, unreadable or concurrently removed local skill cannot hide the others.
      if (!(e instanceof HubError) && !codeIs(e, 'ELOOP', 'ENOENT', 'ENOTDIR', 'EACCES')) throw e
    }
  }
  return result
}

export function indexDocument(items: SkillSummary[], disk = true) {
  const description = '公司共享技能总目录（按模拟 IC 领域分类，收录未直接列在常驻菜单中的按需/专项技能，如深度技能评测 ns-skill-creator 及各团队沉淀的设计、仿真、版图、脚本与报告规范）。当当前任务未命中常驻核心技能，或用户想查找/复用公司已有经验与规范时，先加载本目录，再用 read() 按条目绝对路径读取目标技能。'
  const lines = ['# 公司技能总目录', '', description]
  const concise = (text: string) => text.replace(/\s+/g, ' ').trim()
  for (const c of SKILL_CATEGORIES) {
    lines.push('', '## ' + c.zh)
    const group = items.filter(s => s.tier === 'catalog' && s.category === c.id && (disk || s.enabled)).sort((a,b) => a.name.localeCompare(b.name))
    for (const s of group) lines.push('- /' + s.name + (s.title ? ' · ' + concise(s.title) : '') + ' — ' + concise(s.description) + '\n  ' + s.sourcePath)
    if (!group.length) lines.push('暂无')
  }
  const metadata = { title: '公司技能总目录', category: 'script-util', tier: 'core', author: 'Novosense' }
  const body = lines.join('\n') + '\n'
  // The managed index can grow independently of a single skill body. Keep the entry
  // under the DSH body budget and put the complete listing alongside it if necessary.
  const overflow = lengthOf(body) > MAX_BODY_CHARS
  return { raw: formatFrontmatter({ name: INDEX_SKILL_NAME, description, metadata }, overflow
    ? '# 公司技能总目录\n\n' + description + '\n完整分类目录见 references/catalog.md。\n' : body), body, overflow, description }
}
export async function sharedCatalog(paths: Paths, scope: SharedTargetScope, prefs: Prefs, count = true, live?: PublicationIndex) {
  // Keep the package baseline and individually readable entries available while
  // an administrator repairs an invalid registry. Publication still reads strictly.
  let rows: Registry
  try { rows = await registry(paths, scope) }
  catch (e) {
    if (!(e instanceof HubError) && !codeIs(e, 'EACCES', 'ENOTDIR', 'ELOOP')) throw e
    rows = Object.create(null)
  }
  const items = new Map<string, SkillSummary>()
  if (scope === 'corporate') for (const s of await scan(paths.builtinDir, scope, true, {}, count, true)) items.set(s.name, s)
  const root = paths.shared(scope)
  const busy = async () => {
    if (!root) return true
    try { return !!await info(join(root, journalDir)) }
    catch (e) { if (codeIs(e, 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP')) return true; throw e }
  }
  const index = live && !await busy() ? live : undefined
  for (const s of await scan(paths.current(scope), scope, true, rows, count, false, index)) items.set(s.name, s)
  if (index && await busy()) index.readable = false
  const result = [...items.values()]
  for (const s of result) {
    s.enabled = !prefs.disabled.includes(prefKey(paths, scope, s.name))
    const backup = paths.backup(scope)
    if (count && backup) {
      try { s.hasBackup = !!(await info(join(backup, s.name + '.prev')))?.isDirectory() }
      catch (e) { if (!codeIs(e, 'EACCES', 'ENOTDIR', 'ELOOP')) throw e }
    }
  }
  if (scope === 'corporate') {
    const index = indexDocument(result, false)
    const root = paths.current(scope) || paths.builtinDir
    result.unshift({ id: 'corporate:' + INDEX_SKILL_NAME, name: INDEX_SKILL_NAME, scope, title: '公司技能总目录', description: index.description,
      enabled: true, locked: true, builtin: true, autoGenerated: true, category: 'script-util', tier: 'core', hasBackup: false, author: 'Novosense',
      version: '1', sourcePath: join(root, INDEX_SKILL_NAME, 'SKILL.md'), refCount: index.overflow ? 1 : 0, scriptCount: 0, hasScripts: false })
  }
  return result
}
export async function personalCatalog(paths: Paths, scope: PersonalScope) {
  return [...await scan(paths.personal(scope), scope, true, {}, true), ...await scan(paths.personal(scope, false), scope, false, {}, true)]
}
export async function findSkill(paths: Paths, scope: SkillScope, name: string) {
  const list = personalScope(scope) ? await personalCatalog(paths, scope) : await sharedCatalog(paths, scope, await preferences(paths))
  const summary = list.find(s => s.name === name)
  if (!summary) throw failMissing()
  return { list, summary }
}
export async function skillTree(paths: Paths, summary: SkillSummary, list?: SkillSummary[], report?: (file: string, message: string) => void): Promise<Tree> {
  if (summary.autoGenerated) {
    const index = indexDocument(list || await sharedCatalog(paths, 'corporate', await preferences(paths), false), false)
    const tree: Tree = new Map([['SKILL.md', index.raw]])
    if (index.overflow) tree.set('references/catalog.md', index.body)
    return tree
  }
  return readTree(dirname(summary.sourcePath), undefined, report)
}
export function detail(summary: SkillSummary, tree: Tree): SkillDetail {
  const rawMarkdown = tree.get('SKILL.md') || ''
  const files = fileEntries(tree)
  const lint = lintTree(tree, summary.scope, summary.name)
  const body = lint.issues.some(i => i.code === 'frontmatter') ? rawMarkdown : parseFrontmatter(rawMarkdown).body
  return { summary, rawMarkdown, body, lint,
    references: files.filter(f => f.kind !== 'script'), scripts: files.filter(f => f.kind === 'script') }
}
export async function writeIndex(paths: Paths) {
  const current = paths.current('corporate')
  if (!current) return
  const root = join(current, INDEX_SKILL_NAME)
  const mode = process.env.NOVOSENSE_ADMIN_GROUP ? 0o664 : 0o644
  await paths.sharedDir('corporate', root)
  const index = indexDocument(await sharedCatalog(paths, 'corporate', { disabled: [] }, false))
  const refs = join(root, 'references')
  if (index.overflow) {
    await paths.sharedDir('corporate', refs)
    await atomicText(join(refs, 'catalog.md'), index.body, mode)
  }
  await atomicText(join(root, 'SKILL.md'), index.raw, mode)
  // A smaller catalog no longer needs the previously generated overflow file.
  if (!index.overflow && (await info(refs))?.isDirectory()) {
    await pinnedDir(refs, at => rm(join(at, 'catalog.md'), { force: true }))
  }
}

