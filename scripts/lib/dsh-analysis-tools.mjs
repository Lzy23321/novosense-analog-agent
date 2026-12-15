import fs from 'node:fs'
import path from 'node:path'

export const name = 'novosense-analysis-tools'
export const inject = ['tools']

export const ALLOWED_ANALYSIS_TOOLS = new Set(['analysis_list', 'analysis_read', 'analysis_search'])
const MAX_READ_CHARS = 16000
const MAX_LIST_LIMIT = 300
const MAX_SEARCH_HITS = 40

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render(_args, value) {
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  },
}

function loadManifest(manifestPath = process.env.NOVOSENSE_ANALYSIS_MANIFEST) {
  if (!manifestPath || typeof manifestPath !== 'string' || !fs.existsSync(manifestPath)) {
    throw new Error('Analysis manifest missing or unreadable')
  }
  const mStat = fs.lstatSync(manifestPath)
  if (mStat.isSymbolicLink() || !mStat.isFile()) {
    throw new Error('Analysis manifest must be a regular file')
  }
  const realManifestPath = fs.realpathSync(manifestPath)
  // Derive trusted index root strictly from the manifest parent directory (never trust arbitrary manifest.indexRoot)
  const expectedIndexDir = path.join(path.dirname(realManifestPath), 'analysis-index')
  const rootStat = fs.lstatSync(expectedIndexDir)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Analysis index root must be a regular directory')
  }
  const realRoot = fs.realpathSync(expectedIndexDir)
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep
  const parsed = JSON.parse(fs.readFileSync(realManifestPath, 'utf8'))
  if (!parsed || typeof parsed.files !== 'object') {
    throw new Error('Invalid analysis manifest format')
  }
  const fileMap = new Map()
  for (const [vpath, meta] of Object.entries(parsed.files)) {
    if (typeof vpath !== 'string' || !vpath.startsWith('analysis-index/') || vpath.includes('..')) continue
    if (!meta || typeof meta.absPath !== 'string') continue
    const relFromVirtual = vpath.slice('analysis-index/'.length)
    const derivedAbs = path.resolve(realRoot, relFromVirtual)
    if (!derivedAbs.startsWith(rootPrefix)) continue
    // Require manifest absPath to match the trusted derived path inside realRoot
    if (path.resolve(meta.absPath) !== derivedAbs) continue
    fileMap.set(vpath, { absPath: derivedAbs, size: meta.size, summary: meta.summary })
  }
  return { manifest: parsed, realRoot, rootPrefix, fileMap }
}

function readContainedFile(absPath, rootPrefix) {
  const realTarget = fs.realpathSync(absPath)
  if (!realTarget.startsWith(rootPrefix)) {
    throw new Error('拒绝访问：目标文件不在受信任分析目录内')
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(realTarget, flags)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) {
      throw new Error('拒绝访问：目标不是普通只读文件')
    }
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

export function createAnalysisGuard() {
  return function analysisToolGuard(execution) {
    const toolName = execution?.name
    if (!ALLOWED_ANALYSIS_TOOLS.has(toolName)) {
      return {
        reason: '分析模式仅允许只读分析工具（' + [...ALLOWED_ANALYSIS_TOOLS].join(', ') + '），已禁止调用 ' + String(toolName ?? 'unknown'),
      }
    }
    return undefined
  }
}

export function createAnalysisToolDefinitions(manifestPath = process.env.NOVOSENSE_ANALYSIS_MANIFEST) {
  const { manifest, rootPrefix, fileMap } = loadManifest(manifestPath)
  const entries = [...fileMap.entries()]

  return [
    {
      name: 'analysis_list',
      description: '列出当前评测作用域内所有脱敏分析文件（按题目、按模型、按分组、按单次试跑分类），支持 prefix 与 offset/limit 分页。',
      parameters: {
        type: 'object',
        properties: {
          prefix: { type: 'string', description: '可选路径前缀过滤，如 analysis-index/by-case/ 或 analysis-index/trials/' },
          offset: { type: 'integer', description: '分页起始位置（默认 0）' },
          limit: { type: 'integer', description: '单次最多返回条数（默认 120，上限 300）' },
        },
        additionalProperties: false,
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const prefix = typeof args?.prefix === 'string' ? args.prefix.trim() : ''
        const matched = entries.filter(([vpath]) => !prefix || vpath.startsWith(prefix))
        const offset = Math.max(0, Math.floor(Number(args?.offset) || 0))
        const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(Number(args?.limit) || 120)))
        const list = matched.slice(offset, offset + limit).map(([vpath, meta]) => ({
          path: vpath, size: meta.size, summary: meta.summary,
        }))
        return JSON.stringify({
          scope: manifest.scopeLabel,
          totalFiles: entries.length,
          matchedFiles: matched.length,
          offset,
          shown: list.length,
          hasMore: offset + list.length < matched.length,
          files: list,
        }, null, 2)
      },
    },
    {
      name: 'analysis_read',
      description: '读取 analysis_list 返回的某个脱敏分析文件内容（支持分段 offset/limit）。严禁读取清单以外的任何路径。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '必须是 analysis_list 中的完整虚拟路径，例如 analysis-index/trials/xxx.json' },
          offset: { type: 'integer', description: '起始字符偏移（默认 0）' },
          limit: { type: 'integer', description: '最大返回字符数（默认 8000，上限 16000）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const vpath = typeof args?.path === 'string' ? args.path.trim() : ''
        const meta = fileMap.get(vpath)
        if (!meta) {
          return JSON.stringify({ error: '拒绝访问：请求的虚拟路径不在本次分析白名单中' })
        }
        try {
          const raw = readContainedFile(meta.absPath, rootPrefix)
          const offset = Math.max(0, Math.floor(Number(args?.offset) || 0))
          const limit = Math.min(MAX_READ_CHARS, Math.max(100, Math.floor(Number(args?.limit) || 8000)))
          const slice = raw.slice(offset, offset + limit)
          return JSON.stringify({
            path: vpath,
            offset,
            totalChars: raw.length,
            hasMore: offset + limit < raw.length,
            content: slice,
          })
        } catch {
          return JSON.stringify({ error: '拒绝访问：目标文件不可读或校验未通过' })
        }
      },
    },
    {
      name: 'analysis_search',
      description: '在本次作用域脱敏分析文件清单中按关键词检索匹配的题目、命令、报错或断言。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的关键词（不区分大小写）' },
          prefix: { type: 'string', description: '可选路径前缀，如 analysis-index/trials/' },
          maxHits: { type: 'integer', description: '最大命中条数（默认 20，上限 40）' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const query = typeof args?.query === 'string' ? args.query.trim() : ''
        if (!query) return JSON.stringify({ error: 'query 不能为空' })
        const needle = query.toLowerCase()
        const prefix = typeof args?.prefix === 'string' ? args.prefix.trim() : ''
        const maxHits = Math.min(MAX_SEARCH_HITS, Math.max(1, Math.floor(Number(args?.maxHits) || 20)))
        const hits = []
        for (const [vpath, meta] of entries) {
          if (prefix && !vpath.startsWith(prefix)) continue
          let raw = ''
          try {
            raw = readContainedFile(meta.absPath, rootPrefix)
          } catch (err) {
            console.warn('[novosense-analysis-tools] skip unreadable virtual file:', vpath, err?.code || 'ERR')
            continue
          }
          const lower = raw.toLowerCase()
          let idx = lower.indexOf(needle)
          while (idx !== -1 && hits.length < maxHits) {
            const start = Math.max(0, idx - 80)
            const end = Math.min(raw.length, idx + query.length + 140)
            hits.push({
              path: vpath,
              offset: idx,
              snippet: raw.slice(start, end).replace(/\s+/g, ' ').trim(),
            })
            idx = lower.indexOf(needle, idx + Math.max(1, query.length))
          }
          if (hits.length >= maxHits) break
        }
        return JSON.stringify({ query, prefix: prefix || null, count: hits.length, hits }, null, 2)
      },
    },
  ]
}

export function apply(ctx) {
  if (typeof ctx.tools?.guard !== 'function' || typeof ctx.tools?.register !== 'function') {
    throw new Error('[novosense-analysis-tools] fail-closed: ctx.tools.guard/register unavailable')
  }
  const defs = createAnalysisToolDefinitions()
  const guard = createAnalysisGuard()

  // Layer 1: Register our 3 closed-manifest read-only analysis tools FIRST so inherited tool names exist
  for (const def of defs) {
    ctx.tools.register(def)
  }

  // Layer 2: Synchronous fail-closed execution guard — denies ANY tool outside ALLOWED_ANALYSIS_TOOLS
  ctx.tools.guard(guard)

  // Layer 3: Restrict each created agent scoped context to ONLY the 3 registered analysis tools
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', agent => {
      if (typeof agent?.ctx?.tools?.restrict === 'function') {
        agent.ctx.tools.restrict({ allow: [...ALLOWED_ANALYSIS_TOOLS] })
      }
    })
  }
}
