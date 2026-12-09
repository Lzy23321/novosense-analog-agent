#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const CORPORATE_PREFIX = 'ns-'
const MAX_DESCRIPTION_CHARS = 450
const MAX_BODY_CHARS = 6000
const SOFT_REF_WARN_CHARS = 8000
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024
const MAX_ENTRIES = 500
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ALLOWED_SCRIPT_EXTENSIONS = new Set([
  '.py', '.sh', '.bash', '.il', '.ils', '.tcl', '.ocn', '.js', '.mjs', '.cjs',
])
const CATEGORY_SET = new Set([
  'sim-verify', 'circuit-design', 'eda-tool', 'layout-phys', 'report-flow', 'script-util',
])

const len = s => Array.from(s).length
const scriptPath = (rel, content = '') =>
  rel.startsWith('scripts/') || ALLOWED_SCRIPT_EXTENSIONS.has(extname(rel).toLowerCase()) || content.startsWith('#!')

function parseArgs(argv) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let src = join(repoRoot, 'skills', 'corporate')
  let out = join(repoRoot, '.runtime', 'corporate-skills-dist')
  let checkOnly = false
  let allowWarnings = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--src') src = resolve(argv[++i])
    else if (arg === '--out') out = resolve(argv[++i])
    else if (arg === '--check-only') checkOnly = true
    else if (arg === '--allow-warnings') allowWarnings = true
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: pack-corporate-skills.mjs [--src DIR] [--out DIR] [--check-only] [--allow-warnings]')
      process.exit(0)
    } else throw new Error('Unknown argument: ' + arg)
  }
  return { src, out, checkOnly, allowWarnings }
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) throw new Error('缺少合法的 YAML Frontmatter 文件头')
  const fm = m[1]
  const body = m[2]
  const data = {}
  const metadata = {}
  let inMeta = false
  for (const line of fm.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    if (/^metadata:\s*$/.test(line)) { inMeta = true; continue }
    const sub = inMeta && line.match(/^\s{2,}([a-zA-Z0-9_-]+):\s*(.*)$/)
    if (sub) {
      metadata[sub[1]] = sub[2].trim().replace(/^["']|["']$/g, '')
      continue
    }
    inMeta = false
    const top = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
    if (top) data[top[1]] = top[2].trim().replace(/^["']|["']$/g, '')
  }
  return { data, metadata, body }
}

async function readTree(root) {
  const tree = new Map()
  async function walk(cur) {
    const entries = await readdir(join(root, cur), { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const rel = cur ? cur + '/' + e.name : e.name
      const full = join(root, rel)
      const st = await lstat(full)
      if (st.isSymbolicLink()) throw new Error('禁止软链接: ' + rel)
      if (st.isDirectory()) await walk(rel)
      else if (st.isFile()) {
        if (tree.size >= MAX_ENTRIES) throw new Error('文件数量超过上限')
        const buf = await readFile(full)
        tree.set(rel, buf.toString('utf8'))
      } else throw new Error('禁止特殊文件: ' + rel)
    }
  }
  await walk('')
  return tree
}

function lintCorporate(tree, expectedName) {
  const issues = []
  const add = (severity, code, message, file = 'SKILL.md') => issues.push({ severity, code, message, file })
  const raw = tree.get('SKILL.md')
  if (!raw) { add('error', 'missing-entry', '缺少 SKILL.md'); return { ok: false, issues } }
  let parsed
  try { parsed = parseFrontmatter(raw) }
  catch (e) { add('error', 'frontmatter', e.message); return { ok: false, issues } }
  const { data, metadata, body } = parsed
  if (!SKILL_NAME_RE.test(data.name || '') || data.name !== expectedName || !data.name.startsWith(CORPORATE_PREFIX))
    add('error', 'namespace', 'name 须为 ns- 前缀且与目录名一致')
  const descLen = len(data.description || '')
  const bodyLen = len(body || '')
  if (!descLen || descLen > MAX_DESCRIPTION_CHARS) add('error', 'description', `description 长度 ${descLen} 超出 1..${MAX_DESCRIPTION_CHARS}`)
  if (bodyLen > MAX_BODY_CHARS) add('error', 'body', `正文长度 ${bodyLen} 超出 ${MAX_BODY_CHARS}`)
  if (!metadata.title) add('warning', 'title', '建议提供中文 metadata.title')
  if (!CATEGORY_SET.has(metadata.category)) add('error', 'category', 'metadata.category 无效: ' + metadata.category)
  if (!['core', 'catalog'].includes(metadata.tier || 'catalog')) add('error', 'tier', 'metadata.tier 无效: ' + metadata.tier)

  const scripts = []
  const refs = []
  let totalBytes = 0
  for (const [rel, content] of tree) {
    totalBytes += Buffer.byteLength(content, 'utf8')
    if (content.includes('\0')) add('error', 'binary', '禁止二进制文件', rel)
    if (/\.(?:exe|dll|so|bin|elf|com|class|wasm)$/i.test(rel)) add('error', 'executable', '禁止可执行二进制', rel)
    if (scriptPath(rel, content)) {
      scripts.push(rel)
      if (!ALLOWED_SCRIPT_EXTENSIONS.has(extname(rel).toLowerCase())) add('error', 'script-extension', '脚本后缀不在白名单', rel)
    }
    if (rel.startsWith('references/')) {
      refs.push(rel)
      if (len(content) > SOFT_REF_WARN_CHARS) add('warning', 'long-reference', `参考文件长度 ${len(content)} 超过 ${SOFT_REF_WARN_CHARS}`, rel)
    }
    if (content.includes('../')) {
      for (const [ref] of content.matchAll(/[\p{L}\p{N}_./%+~-]+/gu)) {
        if (!ref.includes('../') || ref === '../' || !ref.split('/').includes('..')) continue
        const dest = posix.normalize(posix.join(posix.dirname(rel), ref))
        if (dest === '..' || dest.startsWith('../')) { add('error', 'external-reference', '存在越界引用: ' + ref, rel); break }
      }
    }
    if (/\/home\/ns\d+\b/i.test(content)) add('warning', 'personal-path', '包含个人家目录路径', rel)
    if (/(?:\b(?:sk-(?:fh-oat-)?[\w-]{14,}|gh[pousr]_[\w]{20,}|AKIA[A-Z\d]{16})\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_-]?key|password|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z\d_+/=-]{12,})/i.test(content))
      add('error', 'secret', '疑似敏感密钥', rel)
  }
  if (totalBytes > MAX_PACKAGE_BYTES) add('error', 'size', '包体积超过 2 MB')
  return {
    ok: !issues.some(i => i.severity === 'error'),
    issues,
    meta: {
      name: data.name,
      title: metadata.title || data.name,
      category: metadata.category,
      tier: metadata.tier || 'catalog',
      descriptionChars: descLen,
      bodyChars: bodyLen,
      refCount: refs.length,
      scriptCount: scripts.length,
      scripts,
      totalBytes,
    },
  }
}

function packUstar(skillName, tree) {
  const block = 512
  const padded = n => Math.ceil(n / block) * block
  const checksum = h => {
    let sum = 0
    for (let i = 0; i < block; i++) sum += (i >= 148 && i < 156) ? 32 : h[i]
    return sum
  }
  const splitName = full => {
    if (Buffer.byteLength(full) <= 100) return ['', full]
    for (let at = full.lastIndexOf('/'); at > 0; at = full.lastIndexOf('/', at - 1)) {
      const prefix = full.slice(0, at), name = full.slice(at + 1)
      if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return [prefix, name]
    }
    throw new Error('路径过长无法写入 ustar: ' + full)
  }
  const chunks = []
  let total = 0
  for (const [rel, text] of [...tree.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const full = skillName + '/' + rel
    const [prefix, name] = splitName(full)
    const data = Buffer.from(text, 'utf8')
    total += data.length
    if (total > MAX_PACKAGE_BYTES) throw new Error('打包体积超过上限')
    const h = Buffer.alloc(block)
    h.write(name)
    h.write('0000644\0', 100)
    h.write('0000000\0', 108)
    h.write('0000000\0', 116)
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
    h.write('00000000000\0', 136)
    h.write('0', 156)
    h.write('ustar\0' + '00', 257)
    h.write(prefix, 345)
    h.write(checksum(h).toString(8).padStart(6, '0') + '\0 ', 148)
    chunks.push(h, data, Buffer.alloc(padded(data.length) - data.length))
  }
  chunks.push(Buffer.alloc(2 * block))
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 })
  if (gz.length > MAX_PACKAGE_BYTES) throw new Error('压缩包体积超过上限')
  return gz
}

async function main() {
  const { src, out, checkOnly, allowWarnings } = parseArgs(process.argv.slice(2))
  const dirs = (await readdir(src, { withFileTypes: true }))
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort()
  if (!dirs.length) throw new Error('未在 ' + src + ' 找到任何公司 Skill 目录')

  if (!checkOnly) {
    await rm(out, { recursive: true, force: true })
    await mkdir(out, { recursive: true })
  }

  const manifest = []
  const checksums = []
  let failed = false

  for (const name of dirs) {
    const tree = await readTree(join(src, name))
    const report = lintCorporate(tree, name)
    const errs = report.issues.filter(i => i.severity === 'error')
    const warns = report.issues.filter(i => i.severity === 'warning')
    if (errs.length || (!allowWarnings && warns.length)) {
      failed = true
      console.error(`FAIL ${name}:`, JSON.stringify(report.issues, null, 2))
      continue
    }
    const row = { ...report.meta }
    if (!checkOnly) {
      const archiveName = `${name}.novosense-skill.tgz`
      const archiveBuf = packUstar(name, tree)
      await writeFile(join(out, archiveName), archiveBuf)
      const sha256 = createHash('sha256').update(archiveBuf).digest('hex')
      row.archive = archiveName
      row.archiveBytes = archiveBuf.length
      row.sha256 = sha256
      checksums.push(`${sha256}  ${archiveName}`)
    }
    manifest.push(row)
    console.log(`OK   ${name} | ${row.title} | desc=${row.descriptionChars} body=${row.bodyChars} refs=${row.refCount} scripts=${row.scriptCount}`)
  }

  if (failed) process.exit(1)

  if (!checkOnly) {
    const manifestJson = JSON.stringify({ generatedAt: new Date().toISOString(), count: manifest.length, skills: manifest }, null, 2) + '\n'
    await writeFile(join(out, 'manifest.json'), manifestJson)
    const manifestSha = createHash('sha256').update(manifestJson).digest('hex')
    checksums.unshift(`${manifestSha}  manifest.json`)
    await writeFile(join(out, 'SHA256SUMS'), checksums.join('\n') + '\n')
    console.log(`PACKED ${manifest.length} corporate skills -> ${out}`)
  }
}

main().catch(err => { console.error('pack-corporate-skills:', err.message); process.exit(1) })
