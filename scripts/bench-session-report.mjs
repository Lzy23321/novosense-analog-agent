#!/usr/bin/env node
/**
 * Summarize a DSH Web UI session (session.v4.jsonl.zstd) into a Markdown
 * benchmark row for docs/engineering/release-benchmark.md.
 *
 * Usage:
 *   node scripts/bench-session-report.mjs [session-dir-or-file]
 *   (omit argument to automatically pick the most recently modified session)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

function findLatestSessionFile(sessionsRoot) {
  let latest = null
  const walk = (dir, depth = 0) => {
    if (depth > 3 || !fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.name === 'session.v4.jsonl.zstd') {
        const stat = fs.statSync(full)
        if (!latest || stat.mtimeMs > latest.mtimeMs) {
          latest = { file: full, mtimeMs: stat.mtimeMs }
        }
      }
    }
  }
  walk(sessionsRoot)
  return latest?.file ?? null
}

function resolveTarget(arg) {
  if (!arg) {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.novosense-analog-agent', 'dsh')
    const found = findLatestSessionFile(path.join(dshHome, 'sessions'))
    if (!found) throw new Error(`No session.v4.jsonl.zstd found under ${path.join(dshHome, 'sessions')}`)
    return found
  }
  const abs = path.resolve(arg)
  if (fs.statSync(abs).isDirectory()) return path.join(abs, 'session.v4.jsonl.zstd')
  return abs
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

const file = resolveTarget(process.argv[2])
const sessionId = path.basename(path.dirname(file))
const raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
const events = raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

const turns = new Map()
const readCalls = new Set()
const skills = new Set()
const refs = new Set()
const models = new Set()
let totalNewIn = 0
let totalCacheRead = 0
let totalCacheWrite = 0
let totalOut = 0
let peakCtx = 0
let totalSteps = 0
let totalTools = 0
let errorCount = 0

for (const e of events) {
  if (e.type === 'turn/start') {
    turns.set(e.data.turn, { turn: e.data.turn, start: e.time, end: null, steps: 0, tools: 0, newIn: 0, cache: 0, write: 0, out: 0, peak: 0, errs: 0 })
  } else if (e.type === 'turn/end') {
    const t = turns.get(e.data.turn)
    if (t) t.end = e.time
  } else if (e.type === 'assistant/message') {
    totalSteps += 1
    const t = turns.get(e.data.turn)
    if (t) t.steps += 1
    const model = e.data.message?.source?.model
    if (model) models.add(model)
    const u = e.data.usage || {}
    const newIn = u.inputTokens || 0
    const cache = u.cacheReadTokens || 0
    const out = u.outputTokens || 0
    const write = u.cacheWriteTokens ?? u.cacheCreationTokens ?? 0
    const ctx = newIn + cache + write
    totalCacheWrite += write
    totalNewIn += newIn
    totalCacheRead += cache
    totalOut += out
    if (ctx > peakCtx) peakCtx = ctx
    if (t) {
      t.newIn += newIn
      t.cache += cache
      t.write += write
      t.out += out
      if (ctx > t.peak) t.peak = ctx
    }
  } else if (e.type === 'tool/call') {
    totalTools += 1
    const t = turns.get(e.data.turn)
    if (t) t.tools += 1
    if (e.data.name === 'read' && e.data.callId) readCalls.add(e.data.callId)
    let args = e.data.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        // The call has already been counted. Malformed arguments cannot identify a skill or reference.
        continue
      }
    }
    if (e.data.name === 'skill' && typeof args?.name === 'string' && args.name) skills.add(args.name)
    if (e.data.name === 'read' && typeof args?.file_path === 'string' && args.file_path.includes('/references/')) {
      refs.add(path.basename(args.file_path))
    }
  } else if (e.type === 'tool/result') {
    const msg = e.data.message || {}
    const txt = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join(' ')
    const fileView = readCalls.delete(msg.toolCallId)
    const isErr = msg.isError || e.data.error || (!fileView && /Traceback|Error:|FAILED|Read-only file system/i.test(txt))
    if (isErr) {
      errorCount += 1
      const t = turns.get(e.data.turn)
      if (t) t.errs += 1
    }
  }
}

const totalMs = [...turns.values()].reduce((acc, t) => acc + (t.end && t.start ? t.end - t.start : 0), 0)
const totalTokens = totalNewIn + totalCacheRead + totalCacheWrite + totalOut

console.log(`Session : ${sessionId}`)
console.log(`Models  : ${[...models].join(', ') || '-'}`)
console.log(`Skills  : ${[...skills].join(', ') || '-'}`)
console.log(`Refs    : ${[...refs].join(', ') || '-'}`)
console.log('')
console.log('### Per-Turn Breakdown')
console.log('| Turn | 耗时 | 步数 | 工具数 | 总 Token (新输入 / 缓存命中 / 缓存写入 / 输出) | 峰值上下文 | 报错数 |')
console.log('|---:|---:|---:|---:|---|---:|---:|')
for (const t of turns.values()) {
  const sec = t.end && t.start ? `${((t.end - t.start) / 1000).toFixed(1)}s` : '-'
  const sum = t.newIn + t.cache + t.write + t.out
  console.log(`| Turn ${t.turn} | ${sec} | ${t.steps} | ${t.tools} | ${fmtTokens(sum)} (${fmtTokens(t.newIn)} / ${fmtTokens(t.cache)} / ${fmtTokens(t.write)} / ${fmtTokens(t.out)}) | ${fmtTokens(t.peak)} | ${t.errs} |`)
}
console.log('')
console.log('### Ready-to-Paste Benchmark Row')
console.log(`| <版本/提交> | ${[...models].join(' / ')} | ${(totalMs / 1000).toFixed(1)}s | ${totalSteps} / ${totalTools} | ${fmtTokens(totalTokens)} (${fmtTokens(totalNewIn)} 新 + ${fmtTokens(totalCacheRead)} 缓存命中 + ${fmtTokens(totalCacheWrite)} 缓存写入 + ${fmtTokens(totalOut)} 输出) | ${fmtTokens(peakCtx)} | ${errorCount} | ${[...skills].join(', ') || '-'} |`)
