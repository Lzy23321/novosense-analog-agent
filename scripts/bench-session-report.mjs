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
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { estimateCost, TOKEN_BUCKETS as buckets } from './lib/eval-pricing.mjs'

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
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.novalab', 'dsh')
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

const root = path.resolve(import.meta.dirname, '..')

export function estimateCostUsd(tokens, model = '', prices = {}, pricingConfig = null) {
  return estimateCost(tokens, model, pricingConfig, prices).costUsd
}

export function readVersions(repo = root) {
  const file = path.join(repo, 'config/versions.lock.yaml')
  const versions = { plugins: {} }
  if (fs.existsSync(file)) {
    const yaml = fs.readFileSync(file, 'utf8')
    for (const [, indent, key, scoped, value] of yaml.matchAll(/^(  )?(?:([\w-]+)|"(@[\w-]+\/[\w-]+)"): +"([\w.+/-]+)"/gm)) {
      const section = indent ? versions.plugins : versions
      section[key ?? scoped] = value
    }
  }
  const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 3000 })
  return { versions, sha: git.status === 0 ? git.stdout.trim() : 'unknown' }
}

export const nograph = /\bvirtuoso\b[^;|&\n]*?\s-{1,2}nograph\b/i
export const readOnly = /read-only file system/i

export function evaluateRedlines(report, previous) {
  const baseline = previous?.scenario === report.scenario ? previous : null
  const increased = (current, prior) => prior > 0 && current * 100 > prior * 120
  const tokenRegression = increased(report.tokens.total, baseline?.tokens?.total)
  const timeRegression = increased(report.totalMs, baseline?.totalMs)
  const regression = tokenRegression || timeRegression
  const flags = {
    virtuosoNograph: report.virtuosoNograph,
    readOnlyFileSystem: report.readOnlyFileSystem,
    repeatedConnection: report.connectionChecks > 1,
    regression,
  }
  return {
    regression, tokenRegression, timeRegression,
    redlines: Object.keys(flags).filter(key => flags[key]),
  }
}

function toolInput(input) {
  if (typeof input !== 'string') return input ?? {}
  try {
    return JSON.parse(input)
  } catch (error) {
    if (error instanceof SyntaxError) return input
    throw error
  }
}

function resultText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(block => block?.text ?? '').join('\n')
  return JSON.stringify(content ?? {})
}

export function normalizeEvent(raw, defaultTurn = 1) {
  const event = raw.type === 'session_event' ? raw.event : raw
  const data = event.data ?? event
  const turn = data.turn ?? defaultTurn
  const time = event.time ?? Date.now()
  if (event.type === 'tool/call' || event.type === 'tool_call') {
    const name = data.name ?? data.tool
    const input = toolInput(data.arguments ?? data.input)
    const command = typeof input === 'string' ? input : input?.command ?? input?.cmd ?? input?.script ?? ''
    return { type: 'tool/call', turn, time: event.time, name, input, callId: data.callId, command: Array.isArray(command) ? command.join(' ') : String(command),
      skill: name === 'skill' && typeof input?.name === 'string' ? input.name : null }
  }
  if (event.type === 'tool/result' || event.type === 'tool_result') {
    const message = data.message ?? data
    const text = resultText(message.content ?? data.result ?? data.output)
    return { type: 'tool/result', turn, time: event.time, callId: message.toolCallId ?? data.callId,
      tool: data.tool ?? data.name, surfaceOp: event.surfaceOp,
      exitCode: data.exitCode ?? data.exit_code ?? data.meta?.exitCode ?? data.meta?.exit_code
        ?? data.result?.exitCode ?? data.result?.exit_code,
      text: data.error ? `${text}\n${resultText(data.error)}` : text,
      isError: Boolean(message.isError || data.isError || data.error || data.status === 'error') }
  }
  if (event.type === 'status') {
    return { type: event.phase.replace('_', '/'), turn, time, usage: data.usage, projected: true }
  }
  return { type: event.type, turn, time, usage: data.usage, model: data.message?.source?.model }
}

function emptyOutcomes() {
  return { toolErrors: 0, businessRejections: 0, scriptErrors: 0, simulationFailures: 0, specFailures: 0, cancellations: 0 }
}

function callError(event, receipt) {
  if (event.isError) return 'toolErrors'
  if (['read', 'skill'].includes(event.tool)) return
  if (['bash', 'pwsh', 'shell'].includes(event.tool)) {
    const exit = event.exitCode
      ?? /(?:^|\n)\[exit code: (-?\d+|null)\]\s*$/.exec(event.text)?.[1]
    if (exit !== undefined) return Number(exit) === 0 ? undefined : 'scriptErrors'
    // Older DSH results may have no exit marker. Limit this fallback to shell diagnostics.
    if (/^Traceback \(most recent call last\)|^ERROR:|Read-only file system/im.test(event.text)) return 'scriptErrors'
    return
  }
  if (receipt?.ok === false) return 'businessRejections'
}

function simulationReceipt(event, receipt) {
  if (event.isError || !['sim_job', 'spectre_run', 'spectre_batch', 'maestro_run'].includes(event.tool)) return
  if (receipt?.run_id || receipt?.batch_id || (receipt?.ok !== false && Array.isArray(receipt?.jobs))) return receipt
  // Synchronous spectre_run renders a fixed header instead of the asynchronous JSON receipt.
  if (event.tool === 'spectre_run') {
    const header = /^run_id: (\S+)\s+mode: \S+\s+status: (\S+)\s+exit: /.exec(event.text)
    if (header) return { run_id: header[1], status: header[2] }
  }
}

function runOutcome(job) {
  const execution = job.execution_outcome ?? job.result?.execution_outcome
  if (execution === 'cancelled' || job.status === 'cancelled') return 'cancellations'
  if (execution === 'failed' || ['error', 'failed', 'timed_out', 'stalled', 'interrupted'].includes(job.status)) {
    return 'simulationFailures'
  }
  if ((job.verification_state ?? job.result?.verification_state) === 'verified_fail') return 'specFailures'
}

// A batch reports cumulative totals even when only one page of jobs is returned.
// Count increases over both the totals and the distinct run IDs seen across pages.
function simulationTracker() {
  const runs = new Map()
  const observations = []
  function observeBatch(batch, turn) {
    if (!batch?.batch_id || batch.run_id) return
    for (const [outcome, total] of [['simulationFailures', batch.failed], ['cancellations', batch.cancelled]]) {
      if (Number.isSafeInteger(total) && total > 0) observations.push({ turn, batch: batch.batch_id, outcome, total })
    }
  }

  function observe(receipt, turn) {
    const jobs = Array.isArray(receipt.jobs) ? receipt.jobs : [receipt]
    for (const job of jobs) {
      if (!job?.run_id) {
        observeBatch(job, turn)
        continue
      }
      const run = runs.get(job.run_id) ?? {}
      run.batch ??= job.batch_id ?? receipt.batch_id
      runs.set(job.run_id, run)
      const outcome = runOutcome(job)
      if (outcome && !run.outcome) {
        run.outcome = outcome
        observations.push({ turn, run, outcome })
      }
    }
    if (Array.isArray(receipt.jobs)) observeBatch(receipt, turn)
  }

  function summarize(counts, turns) {
    const batches = new Map()
    for (const { turn, run, batch, outcome, total } of observations) {
      // A later list may be the first receipt to identify a run's batch.
      const id = batch ?? run?.batch
      let increment = 1
      if (id) {
        if (!batches.has(id)) batches.set(id, {})
        const group = batches.get(id)
        const state = group[outcome] ??= { seen: 0, counted: 0 }
        if (run) state.seen++
        const next = Math.max(state.counted, state.seen, total ?? 0)
        increment = next - state.counted
        state.counted = next
      }
      counts[outcome] += increment
      if (turns.has(turn)) turns.get(turn)[outcome] += increment
    }
  }
  return { observe, summarize }
}

function toolWait(intervals) {
  let end = -Infinity
  let ms = 0
  for (const [start, finish] of intervals.sort((a, b) => a[0] - b[0])) {
    ms += Math.max(0, finish - Math.max(start, end))
    end = Math.max(end, finish)
  }
  return ms
}

function emptyTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
}

export function createSessionAnalyzer({ model = '', prices = {} } = {}) {
  const turns = new Map()
  const pending = new Map()
  const finished = new Set()
  const waits = new Map()
  const simulations = simulationTracker()
  let currentTurn = 1
  const skills = new Set()
  const refs = new Set()
  const usageByModel = new Map()
  const tokens = emptyTokens()
  const counts = { ...emptyOutcomes(), steps: 0, tools: 0, peakCtx: 0, errors: 0, connectionChecks: 0,
    virtuosoNograph: false, readOnlyFileSystem: false }
  let projectedStepOpen = false

  function addUsage(event, turn) {
    const id = event.model || model
    if (!usageByModel.has(id)) usageByModel.set(id, emptyTokens())
    const usage = event.usage ?? {}
    const input = usage.inputTokens ?? 0
    const cacheRead = usage.cacheReadTokens ?? 0
    const cacheWrite = usage.cacheWriteTokens ?? usage.cacheCreationTokens ?? 0
    const output = usage.outputTokens ?? 0
    const context = input + cacheRead + cacheWrite
    const total = context + output || usage.totalTokens || 0
    for (const target of [tokens, usageByModel.get(id)]) {
      target.input += input
      target.cacheRead += cacheRead
      target.cacheWrite += cacheWrite
      target.output += output
      target.total += total
    }
    counts.peakCtx = Math.max(counts.peakCtx, context)
    if (turn) {
      turn.newIn += input
      turn.cache += cacheRead
      turn.write += cacheWrite
      turn.out += output
      turn.peak = Math.max(turn.peak, context)
    }
  }

  function push(raw) {
    const event = normalizeEvent(raw, currentTurn)
    const { type, time, input, name, skill, callId } = event
    const turn = turns.get(event.turn)
    if (type === 'turn/start') {
      currentTurn = event.turn
      turns.set(event.turn, { ...emptyOutcomes(), turn: event.turn, start: time, end: null, steps: 0, tools: 0,
        newIn: 0, cache: 0, write: 0, out: 0, peak: 0, errs: 0 })
    } else if (type === 'turn/end' && turn) {
      turn.end = time
    } else if (type === 'assistant/message' || (event.projected && ['step/start', 'step/end'].includes(type))) {
      if (type !== 'step/end' || !projectedStepOpen) {
        counts.steps++
        if (turn) turn.steps++
      }
      projectedStepOpen = type === 'step/start'
      if (!projectedStepOpen) addUsage(event, turn)
    } else if (type === 'tool/call') {
      counts.tools++
      if (turn) turn.tools++
      if (callId) {
        finished.delete(callId)
        pending.set(callId, { name, time, turn: event.turn })
      }
      if (skill) skills.add(skill)
      if (name === 'read' && typeof input?.file_path === 'string' && input.file_path.includes('/references/')) {
        refs.add(path.basename(input.file_path))
      }
      if (name === 'virtuoso_check_connection') counts.connectionChecks++
      if (nograph.test(event.command)) counts.virtuosoNograph = true
    } else if (type === 'tool/result') {
      const call = pending.get(callId)
      event.tool = call?.name ?? event.tool
      // Compaction replaces prior results without executing the tool again.
      if ((event.surfaceOp && event.surfaceOp !== 'append') || finished.has(callId)) return event
      if (callId) finished.add(callId)
      pending.delete(callId)
      if (Number.isFinite(call?.time) && Number.isFinite(time) && time >= call.time) {
        if (!waits.has(call.turn)) waits.set(call.turn, [])
        waits.get(call.turn).push([call.time, time])
      }
      const document = ['read', 'skill'].includes(event.tool) && !event.isError
      if (!document && readOnly.test(event.text)) counts.readOnlyFileSystem = true
      const receipt = !document && event.text.trimStart().startsWith('{') ? toolInput(event.text) : null
      const simulation = simulationReceipt(event, receipt)
      if (simulation) {
        simulations.observe(simulation, event.turn)
      } else {
        const kind = callError(event, receipt)
        if (kind) {
          counts[kind]++
          counts.errors++
          if (turn) {
            turn[kind]++
            turn.errs++
          }
        }
      }
    }
    return event
  }

  function report() {
    const costs = [...usageByModel].map(([id, usage]) => estimateCostUsd(usage, id, prices))
    const totalMs = [...turns.values()].reduce((sum, turn) => sum + (turn.end === null ? 0 : turn.end - turn.start), 0)
    // Missing timestamps in projected NDJSON are unknown, even on fast calls.
    const durations = new Map([...waits].map(([id, intervals]) => [id, toolWait(intervals)]))
    const timed = [...waits.values()].reduce((sum, group) => sum + group.length, 0)
    const toolWaitMs = timed === counts.tools ? [...durations.values()].reduce((sum, ms) => sum + ms, 0) : null
    const rows = new Map()
    for (const [id, turn] of turns) {
      const complete = (waits.get(id)?.length ?? 0) === turn.tools
      rows.set(id, { ...turn, toolWaitMs: complete ? durations.get(id) ?? 0 : null })
    }
    const summary = { ...counts }
    simulations.summarize(summary, rows)
    return { turns: [...rows.values()], models: [...usageByModel.keys()].filter(Boolean), skills: [...skills], refs: [...refs],
      ...summary, totalMs, toolWaitMs, tokens: { ...tokens }, costUsd: costs.includes(null) ? null : costs.reduce((sum, cost) => sum + cost, 0) }
  }
  return { push, report, counts, tokens }
}

export function analyzeSessionEvents(events, options = {}) {
  const analyzer = createSessionAnalyzer(options)
  for (const event of events) analyzer.push(event)
  const report = { scenario: options.scenario ?? 'custom', ...analyzer.report() }
  return { ...report, ...evaluateRedlines(report, options.previous) }
}

function printMarkdown(report, version) {
  const { sessionId, models, skills, refs, turns, totalMs, steps, tools, tokens, peakCtx, errors } = report
  const wait = row => row.toolWaitMs === null ? '-' : String(row.toolWaitMs) + 'ms'
  const detail = row => `工具 ${row.toolErrors} / 拒绝 ${row.businessRejections} / 脚本 ${row.scriptErrors}`
  const outcomes = row => `失败 ${row.simulationFailures} / 规格未达标 ${row.specFailures} / 取消 ${row.cancellations}`
  console.log(`Session : ${sessionId}`)
  console.log(`Models  : ${models.join(', ') || '-'}`)
  console.log(`Skills  : ${skills.join(', ') || '-'}`)
  console.log(`Refs    : ${refs.join(', ') || '-'}`)
  console.log('')
  console.log('### Per-Turn Breakdown')
  console.log('| Turn | 耗时 | 工具等待 | 步数 | 工具数 | 总 Token (新输入 / 缓存命中 / 缓存写入 / 输出) | 峰值上下文 | 调用报错数 | 调用分类 | 观测到的运行（会话内去重） |')
  console.log('|---:|---:|---:|---:|---:|---|---:|---:|---|---|')
  for (const turn of turns) {
    const sec = turn.end !== null ? `${((turn.end - turn.start) / 1000).toFixed(1)}s` : '-'
    const sum = turn.newIn + turn.cache + turn.write + turn.out
    console.log(`| Turn ${turn.turn} | ${sec} | ${wait(turn)} | ${turn.steps} | ${turn.tools} | ${fmtTokens(sum)} (${fmtTokens(turn.newIn)} / ${fmtTokens(turn.cache)} / ${fmtTokens(turn.write)} / ${fmtTokens(turn.out)}) | ${fmtTokens(turn.peak)} | ${turn.errs} | ${detail(turn)} | ${outcomes(turn)} |`)
  }
  console.log('')
  console.log('### Ready-to-Paste Benchmark Row')
  console.log(`| ${version} | ${models.join(' / ')} | ${(totalMs / 1000).toFixed(1)}s | ${steps} / ${tools} | ${fmtTokens(tokens.total)} (${fmtTokens(tokens.input)} 新 + ${fmtTokens(tokens.cacheRead)} 缓存命中 + ${fmtTokens(tokens.cacheWrite)} 缓存写入 + ${fmtTokens(tokens.output)} 输出) | ${fmtTokens(peakCtx)} | ${errors} | ${skills.join(', ') || '-'} · 工具等待 ${wait(report)} · ${detail(report)} · 观测运行 ${outcomes(report)} |`)
}

function decompressSession(data) {
  // DSH appends independent Zstd frames. Node 24 may stop after the first frame.
  const frames = []
  while (data.length) {
    const { buffer, engine } = zlib.zstdDecompressSync(data, { info: true })
    if (!engine.bytesWritten) throw new Error('Incomplete session Zstd frame')
    frames.push(buffer)
    data = data.subarray(engine.bytesWritten)
  }
  return Buffer.concat(frames)
}

function main() {
  const priceFlags = ['price-input', 'price-cache-read', 'price-cache-write', 'price-output']
  const strings = ['scenario', 'append', 'prev-ledger', 'prices-json', ...priceFlags]
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    ...Object.fromEntries(strings.map(key => [key, { type: 'string' }])),
    json: { type: 'boolean' }, 'fail-on-redline': { type: 'boolean' },
  } })
  const scenario = values.scenario ?? 'custom'
  if (!/^(B[1-6]|custom)$/.test(scenario) || positionals.length > 1) throw new Error('Expected [session] --scenario B1..B6|custom')
  const prices = JSON.parse(values['prices-json'] ?? '{}')
  if (!prices || Array.isArray(prices) || typeof prices !== 'object' || Object.keys(prices).some(key => !buckets.includes(key))) {
    throw new Error('Expected --prices-json with input/cacheRead/cacheWrite/output in USD per million tokens')
  }
  for (const [index, flag] of priceFlags.entries()) {
    if (values[flag] !== undefined) prices[buckets[index]] = Number(values[flag])
  }
  estimateCostUsd({}, '', prices)
  const file = resolveTarget(positionals[0])
  const data = fs.readFileSync(file)
  const raw = file.endsWith('.jsonl') ? data : decompressSession(data)
  const events = raw.toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const ledger = values['prev-ledger']
  const previous = ledger && fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).findLast(row => row.scenario === scenario) : null
  const report = { schemaVersion: 1, sessionId: path.basename(path.dirname(file)), recordedAt: new Date().toISOString(),
    ...readVersions(), ...analyzeSessionEvents(events, { scenario, prices, previous }) }
  if (values.append) {
    fs.mkdirSync(path.dirname(values.append), { recursive: true })
    fs.appendFileSync(values.append, `${JSON.stringify(report)}\n`, { mode: 0o600 })
  }
  if (values.json) console.log(JSON.stringify(report))
  else {
    const version = values.scenario ? `${scenario} / ${report.versions.dsh ?? 'unknown'} / ${report.sha}` : '<版本/提交>'
    printMarkdown(report, version)
    if (values.scenario && report.costUsd !== null) console.log(`Estimated USD: ${report.costUsd.toFixed(6)}`)
  }
  if (report.redlines.length) {
    if (values['fail-on-redline'] || (!values.json && (ledger || values.scenario))) console.error(`Redlines: ${report.redlines.join(', ')}`)
    if (values['fail-on-redline']) process.exitCode = 1
  }
}

if (import.meta.main) main()
