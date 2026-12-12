#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

import { info, readTree } from '../plugins/novosense-skill-hub/src/host/files.ts'
import { parseFrontmatter } from '../plugins/novosense-skill-hub/src/host/frontmatter.ts'
import { lintTree } from '../plugins/novosense-skill-hub/src/host/linter.ts'
import { MAX_PACKAGE_BYTES } from '../plugins/novosense-skill-hub/src/shared/constants.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  let src = join(repoRoot, 'skills', 'corporate')
  let out = join(repoRoot, '.runtime', 'corporate-skills-dist')
  let checkOnly = false
  let allowWarnings = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--src' || arg === '--out') {
      const value = argv[++i]
      if (!value?.trim() || value.startsWith('-')) throw new Error(arg + ' requires a directory path')
      if (arg === '--src') src = resolve(value)
      else out = resolve(value)
    } else if (arg === '--check-only') checkOnly = true
    else if (arg === '--allow-warnings') allowWarnings = true
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: pack-corporate-skills.mjs [--src DIR] [--out DIR] [--check-only] [--allow-warnings]')
      process.exit(0)
    } else throw new Error('Unknown argument: ' + arg)
  }
  return { src, out, checkOnly, allowWarnings }
}

function contains(parent, path) {
  const rel = relative(parent, path)
  return rel !== '..' && !rel.startsWith('..' + sep)
}

async function canonicalPath(path) {
  try { return await realpath(path) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    if ((await info(path))?.isSymbolicLink())
      throw new Error('输出路径包含失效的符号链接: ' + path)
    return join(await canonicalPath(dirname(path)), basename(path))
  }
}

async function checkDestination(src, out) {
  const source = await realpath(src)
  const destination = await canonicalPath(out)
  for (const path of [out, destination]) {
    if (contains(path, repoRoot) || contains(path, process.cwd()))
      throw new Error('不能替换工作目录或仓库根目录: ' + out)
    if (dirname(path) === path || [src, source].some(s => contains(path, s) || contains(s, path)))
      throw new Error('输出目录不能为根目录，且不能与源目录重叠: ' + out)
  }
  const st = await info(out)
  if (st && !st.isDirectory()) throw new Error('输出目标必须是普通目录: ' + out)
}

async function publishTwoStep(stage, out) {
  const backup = out + '.prev.' + process.pid
  await rm(backup, { recursive: true, force: true })
  await rename(out, backup)
  try {
    await rename(stage, out)
  } catch (swapError) {
    try {
      await rename(backup, out)
    } catch (rollbackError) {
      throw new AggregateError([swapError, rollbackError],
        `发布失败：${swapError.message}；恢复旧目录失败：${rollbackError.message}。旧版备份：${backup}`)
    }
    throw swapError
  }
  await rm(backup, { recursive: true, force: true })
}

async function publish(stage, out) {
  try { await rename(stage, out); return }
  catch (error) {
    if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
  }
  // Node's rename cannot atomically replace a non-empty directory. Prefer Linux
  // RENAME_EXCHANGE on local filesystems, and fall back to a reversible
  // two-step swap when the filesystem (e.g. NFSv3) does not support renameat2.
  if (process.env.NOVOSENSE_PACK_SKIP_RENAMEAT2 === '1') {
    await publishTwoStep(stage, out)
    return
  }
  try {
    execFileSync('python3', ['-c', [
      'import ctypes, errno, os, sys',
      'libc = ctypes.CDLL(None, use_errno=True)',
      'exchange = getattr(libc, "renameat2", None)',
      'if exchange is None: sys.exit(42)',
      'AT_FDCWD, RENAME_EXCHANGE = -100, 2',
      'if exchange(AT_FDCWD, os.fsencode(sys.argv[1]), AT_FDCWD, os.fsencode(sys.argv[2]), RENAME_EXCHANGE):',
      '    err = ctypes.get_errno()',
      '    if err in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP, getattr(errno, "ENOTSUP", errno.EOPNOTSUPP)):',
      '        sys.exit(42)',
      '    raise OSError(err, os.strerror(err))',
    ].join('\n'), stage, out], { timeout: 15000 })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.status === 42) {
      await publishTwoStep(stage, out)
      return
    }
    throw error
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

async function buildSkills(src, stage, allowWarnings) {
  const entries = await readdir(src, { withFileTypes: true })
  if (entries.some(e => e.isSymbolicLink())) throw new Error('源目录不能包含符号链接')
  const dirs = entries
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort()
  if (!dirs.length) throw new Error('未在 ' + src + ' 找到任何公司 Skill 目录')

  const manifest = []
  const checksums = []
  let failed = false

  for (const name of dirs) {
    const tree = await readTree(join(src, name))
    const report = lintTree(tree, 'corporate', name)
    const errs = report.issues.filter(i => i.severity === 'error')
    const warns = report.issues.filter(i => i.severity === 'warning')
    if (errs.length || (!allowWarnings && warns.length)) {
      failed = true
      console.error(`FAIL ${name}:`, JSON.stringify(report.issues, null, 2))
      continue
    }
    const { metadata } = parseFrontmatter(tree.get('SKILL.md'))
    const scripts = report.scriptFiles.sort()
    const row = {
      name,
      title: metadata.title || name,
      category: metadata.category,
      tier: metadata.tier || 'catalog',
      descriptionChars: report.descriptionLength,
      bodyChars: report.bodyLength,
      refCount: report.referenceFiles.length,
      scriptCount: scripts.length,
      scripts,
      totalBytes: [...tree.values()].reduce((bytes, text) => bytes + Buffer.byteLength(text), 0),
    }
    if (stage) {
      const archiveName = `${name}.novosense-skill.tgz`
      const archiveBuf = packUstar(name, tree)
      await writeFile(join(stage, archiveName), archiveBuf)
      const sha256 = createHash('sha256').update(archiveBuf).digest('hex')
      row.archive = archiveName
      row.archiveBytes = archiveBuf.length
      row.sha256 = sha256
      checksums.push(`${sha256}  ${archiveName}`)
    }
    manifest.push(row)
    console.log(`OK   ${name} | ${row.title} | desc=${row.descriptionChars} body=${row.bodyChars} refs=${row.refCount} scripts=${row.scriptCount}`)
  }

  if (failed) throw new Error('公司技能校验失败')

  if (stage) {
    const manifestJson = JSON.stringify({ generatedAt: new Date().toISOString(), count: manifest.length, skills: manifest }, null, 2) + '\n'
    await writeFile(join(stage, 'manifest.json'), manifestJson)
    const manifestSha = createHash('sha256').update(manifestJson).digest('hex')
    checksums.unshift(`${manifestSha}  manifest.json`)
    await writeFile(join(stage, 'SHA256SUMS'), checksums.join('\n') + '\n')
  }
  return manifest.length
}

async function main() {
  const { src, out, checkOnly, allowWarnings } = parseArgs(process.argv.slice(2))
  await checkDestination(src, out)
  if (checkOnly) return buildSkills(src, undefined, allowWarnings)

  await mkdir(dirname(out), { recursive: true })
  const stage = out + '.tmp.' + process.pid
  await mkdir(stage)
  try {
    const count = await buildSkills(src, stage, allowWarnings)
    await publish(stage, out)
    console.log(`PACKED ${count} corporate skills -> ${out}`)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

main().catch(err => { console.error('pack-corporate-skills:', err.message); process.exit(1) })
