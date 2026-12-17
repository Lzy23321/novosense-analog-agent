import { dirname, extname, posix } from 'node:path'
import { ALLOWED_SCRIPT_EXTENSIONS, CATEGORY_SET, CORPORATE_PREFIX, MAX_BODY_CHARS, MAX_DESCRIPTION_CHARS, SKILL_NAME_RE, SOFT_REF_WARN_CHARS } from '../shared/constants.ts'
import type { LintReport, SkillFileEntry, SkillScope } from '../shared/types'
import { HubError, readTree, type Tree } from './files.ts'
import { parseFrontmatter } from './frontmatter.ts'
import pattern from '../../skills-builtin/ns-skill-creator/assets/secret-pattern.json' with { type: 'json' }

const secretPattern = new RegExp(pattern, 'i')
export const lengthOf = (s: string) => Array.from(s).length
export function scriptPath(path: string, content = '') {
  return path.startsWith('scripts/') || (ALLOWED_SCRIPT_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase()) || content.startsWith('#!')
}
export function fileEntries(tree: Tree, full = false): SkillFileEntry[] {
  return [...tree].filter(([path]) => path !== 'SKILL.md').map(([relPath, content]): SkillFileEntry => ({
    relPath, kind: scriptPath(relPath, content) ? 'script' : relPath.startsWith('references/') ? 'reference' : 'asset',
    charCount: lengthOf(content), bytes: Buffer.byteLength(content), ...(full ? { content } : {}),
  })).sort((a, b) => a.relPath.localeCompare(b.relPath))
}
export function lintTree(tree: Tree, scope: SkillScope, expectedName?: string): LintReport {
  const report: LintReport = { ok: true, descriptionLength: 0, bodyLength: 0, hasScripts: false, scriptFiles: [], referenceFiles: [], issues: [] }
  function issue(code: string, message: string, file = 'SKILL.md', severity: 'error' | 'warning' = 'error') {
    report.issues.push({ code, message, file, severity })
    if (severity === 'error') report.ok = false
  }
  try {
    const { data, metadata, body } = parseFrontmatter(tree.get('SKILL.md') || '')
    const name = data.name
    if (typeof name !== 'string' || !SKILL_NAME_RE.test(name) || name.length > 200 || (expectedName && expectedName !== name))
      issue('name', '文件头必须使用有效的技能目录名')
    else if ((scope === 'corporate') !== name.startsWith(CORPORATE_PREFIX)) issue('namespace', '公司技能专用 ns- 前缀，个人与项目技能须使用其他名称')
    const desc = typeof data.description === 'string' ? data.description : ''
    report.descriptionLength = lengthOf(desc)
    report.bodyLength = lengthOf(body)
    if (!desc.trim() || report.descriptionLength > MAX_DESCRIPTION_CHARS) issue('description', '简介不能为空且最多 450 个字符')
    if (report.bodyLength > MAX_BODY_CHARS) issue('body', '正文最多 6000 个字符，详细内容可放入 references/')
    if (metadata.category !== undefined && !CATEGORY_SET.has(String(metadata.category))) issue('category', '未识别的分类将归入其他', 'SKILL.md', 'warning')
    if (metadata.tier !== undefined && !['core', 'catalog', 'direct'].includes(String(metadata.tier))) issue('tier', '技能层级无效')
  } catch (e) { issue('frontmatter', e instanceof HubError ? e.message : '文件头无效') }
  for (const [path, content] of tree) {
    if (content.includes('\0')) issue('binary', '禁止二进制文件', path)
    if (/\.(?:exe|dll|so|bin|elf|com|class|wasm)$/i.test(path)) issue('executable', '禁止二进制可执行文件', path)
    if (scriptPath(path, content)) {
      report.hasScripts = true
      report.scriptFiles.push(path)
      if (!(ALLOWED_SCRIPT_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase())) issue('script-extension', '脚本后缀不在允许列表中', path)
    }
    if (path.startsWith('references/')) {
      report.referenceFiles.push(path)
      if (lengthOf(content) > SOFT_REF_WARN_CHARS) issue('long-reference', '参考文件较长，建议拆分或分段阅读', path, 'warning')
    }
    if (content.includes('../')) {
      for (const [reference] of content.matchAll(/[\p{L}\p{N}_./%+~-]+/gu)) {
        if (!reference.includes('../') || reference === '../' || !reference.split('/').includes('..')) continue
        const dest = posix.normalize(posix.join(dirname(path), reference))
        if (dest === '..' || dest.startsWith('../')) { issue('external-reference', '引用指向技能目录外', path); break }
      }
    }
    if (/\/home\/ns\d+\b/i.test(content)) issue('personal-path', '建议把个人家目录替换为工作区占位符', path, 'warning')
    if (secretPattern.test(content))
      issue('secret', '疑似密钥或密码，请脱敏后再提交', path)
  }
  return report
}
export async function lintDirectory(path: string, scope: SkillScope, name?: string) {
  try { return lintTree(await readTree(path), scope, name) }
  catch (err) {
    if (!(err instanceof HubError)) throw err
    const report = lintTree(new Map(), scope)
    report.issues = [{ severity: 'error', code: 'unsafe-tree', message: err.message }]
    return report
  }
}
export function requireClean(tree: Tree, scope: SkillScope, name: string) {
  const report = lintTree(tree, scope, name)
  if (!report.ok) throw new HubError(report.issues.filter(i => i.severity === 'error').map(i => (i.file || '') + ' ' + i.message).join('；'), 422)
  return report
}

