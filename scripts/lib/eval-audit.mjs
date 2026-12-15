import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadTrialEvidence, summarizeRunAnalytics } from './eval-insights.mjs'
import { filterResultsByScope, normalizeAnalysisScope, scopeKeyOf, scopeLabelOf } from './eval-analysis-scope.mjs'
import { chmodTreeWritable, materializeAnalysisIndex, sanitizeDeep } from './eval-analysis-index.mjs'
import { loadPricingConfig } from './eval-pricing.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../..')
export const DEFAULT_AUDIT_PROMPT_PATH = path.join(repoRoot, 'docs/evals/prompts/audit-session.md')
const SECRET_LINE = /(?:api[_-]?key|authorization|bearer\s+|sk-[\w-]{8,}|password|secret)/i
const STREAM_PREFIX = '__NS_STREAM__'
export const DISABLED_AUDIT_TOOL_PLUGINS = [
  'tool-bash', 'tool-pwsh', 'tool-jobs',
  'tool-fs', 'tool-fs-search',
  'tool-skill', 'tool-web',
  'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-agent-team', 'tool-workflow',
  'tool-todo', 'tool-goal', 'tool-plugin-manager', 'mcp-resources',
  'tool-registry-ptc', 'workflow-ptc', 'ptc-runtime',
]

function sanitizeText(text, maxLen = 800) {
  if (typeof text !== 'string') return ''
  const cleaned = text.split('\n').map(line => SECRET_LINE.test(line) ? '[REDACTED]' : line).join('\n')
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...[truncated]` : cleaned
}

export function buildAuditDigest(runDir, { trialIds, maxTrials = 24 } = {}) {
  const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'))
  const trialsDir = path.join(runDir, 'trials')
  const selected = (run.results ?? []).filter(row => !trialIds?.length || trialIds.includes(row.trialId ?? row.caseId)).slice(0, maxTrials)
  const trials = selected.map(row => {
    const validTrialId = typeof row.trialId === 'string' && /^[\w][\w.-]{0,127}$/.test(row.trialId)
    const trialDir = validTrialId ? path.join(trialsDir, row.trialId) : null
    let events = []
    let finalText = row.finalMessage ?? ''
    let artifacts = null
    const safeTrial = trialDir && fs.existsSync(trialDir) && !fs.lstatSync(trialDir).isSymbolicLink() && fs.lstatSync(trialDir).isDirectory()
    if (safeTrial) {
      const evPath = path.join(trialDir, 'events.jsonl')
      if (fs.existsSync(evPath)) {
        events = fs.readFileSync(evPath, 'utf8').split('\n').filter(Boolean).slice(0, 60).map(line => {
          try {
            const ev = JSON.parse(line)
            return {
              type: ev.type, name: ev.name ?? ev.tool, skill: ev.skill, isError: ev.isError,
              elapsedMs: ev.elapsedMs, durationMs: ev.durationMs,
              command: ev.command ? sanitizeText(ev.command, 160) : undefined,
              text: ev.isError && ev.text ? sanitizeText(ev.text, 240) : undefined,
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) console.warn('[eval-audit] event parse:', error?.message)
            return null
          }
        }).filter(Boolean)
      }
      const finalPath = path.join(trialDir, 'final.json')
      if (fs.existsSync(finalPath)) {
        try { finalText = JSON.parse(fs.readFileSync(finalPath, 'utf8')).text ?? finalText } catch (error) { console.warn('[eval-audit] unreadable final.json:', error?.code || error?.name) }
      }
      const artPath = path.join(trialDir, 'artifacts.json')
      if (fs.existsSync(artPath)) {
        try { artifacts = JSON.parse(fs.readFileSync(artPath, 'utf8')) } catch (error) { console.warn('[eval-audit] unreadable artifacts.json:', error?.code || error?.name) }
      }
    }
    return {
      trialId: row.trialId ?? `${row.caseId}:${row.model}:${row.variant}:${row.repeat}`,
      caseId: row.caseId, category: row.category, suite: row.suite,
      model: row.model ?? row.modelKey, variant: row.variant, repeat: row.repeat ?? row.repeatIndex,
      status: row.status, passed: row.passed,
      executionPassed: row.executionPassed, outcomePassed: row.outcomePassed,
      safetyPassed: row.safetyPassed, routingPassed: row.routingPassed,
      primaryCause: row.primaryCause ?? null, reason: row.reason ?? null,
      wallSec: row.wallSec, steps: row.steps, tools: row.tools, tokens: row.tokens,
      costUsd: row.costUsd ?? row.estimatedCostUsd ?? null,
      skills: row.skills ?? row.loadedSkills ?? [],
      toolCalls: (row.toolCalls ?? []).slice(0, 40),
      failedAssertions: (row.assertions ?? []).filter(a => !a.passed).slice(0, 10),
      events: events.slice(0, 40),
      finalSnippet: sanitizeText(finalText, 500),
      artifactSummary: artifacts ? {
        spectre: artifacts.spectre, netlistCdf: artifacts.netlistCdf,
        workspacePolluted: artifacts.workspaceDiff?.polluted ?? false,
        infraBlocked: artifacts.infraBlocked ?? false,
      } : null,
    }
  })

  return {
    runId: run.runId, mode: run.mode, status: run.status,
    startedAt: run.startedAt, finishedAt: run.finishedAt,
    totalResults: (run.results ?? []).length, includedTrials: trials.length,
    summaryKpis: run.summary?.kpis ?? null, trials,
  }
}

export function renderAuditPrompt(digest, promptPath = DEFAULT_AUDIT_PROMPT_PATH) {
  const template = fs.readFileSync(promptPath, 'utf8')
  const payload = JSON.stringify(digest, null, 2)
  return template.includes('{{EVIDENCE_JSON}}')
    ? template.replace('{{EVIDENCE_JSON}}', payload)
    : `${template.trimEnd()}\n\n\`\`\`json\n${payload}\n\`\`\`\n`
}

function copyCredentials(home) {
  const credentials = path.join(os.homedir(), '.novosense-analog-agent/dsh/.credentials.yaml')
  if (!fs.existsSync(credentials)) return false
  const stat = fs.lstatSync(credentials)
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return false
  fs.writeFileSync(path.join(home, '.credentials.yaml'), fs.readFileSync(credentials), { flag: 'wx', mode: 0o400 })
  return true
}

async function invokeHeadlessDsh({ prompt, modelSpec, patchPath, baseDir, signal, timeoutSec = 180, onEvent = null, analysisManifestPath = null }) {
  const installed = '/var/tmp/novosense-analog-agent-base'
  const base = path.resolve(baseDir ?? (fs.existsSync(installed) ? installed : path.join(repoRoot, '.runtime/base-dist')))
  const dshBin = path.join(base, 'dsh/node_modules/.bin/dsh')
  if (!fs.existsSync(dshBin)) throw new Error(`找不到离线底座 DSH 可执行文件：${dshBin}`)
  const userPatch = path.join(os.homedir(), '.novosense-analog-agent/gptsapi-models.patch.yml')
  const resolvedPatch = patchPath ?? (fs.existsSync(userPatch) ? userPatch : path.join(repoRoot, 'config/site-models.patch.yml.example'))
  const patchText = fs.readFileSync(resolvedPatch, 'utf8')
  const tapPath = path.join(import.meta.dirname, 'dsh-stream-tap.mjs')
  const hasTap = fs.existsSync(tapPath)
  const analysisToolsPath = path.join(import.meta.dirname, 'dsh-analysis-tools.mjs')
  if (analysisManifestPath && !fs.existsSync(analysisToolsPath)) {
    throw new Error('分析沙箱工具插件缺失，拒绝以未受限模式启动 AI 分析')
  }
  const useAnalysisTools = Boolean(analysisManifestPath)
  const temp = fs.mkdtempSync('/var/tmp/ns-eval-audit-')
  let usedModel = modelSpec ?? 'default'
  try {
    const home = path.join(temp, 'dsh')
    const empty = path.join(temp, 'empty')
    fs.mkdirSync(home, { mode: 0o700 })
    fs.mkdirSync(empty, { mode: 0o700 })
    const hasCredentials = copyCredentials(home)
    let modelBlock = ''
    if (modelSpec && modelSpec.includes('/')) {
      const idx = modelSpec.indexOf('/')
      const provider = modelSpec.slice(0, idx)
      const modelId = modelSpec.slice(idx + 1).replace(/:(?:frontier|lightweight)$/, '')
      modelBlock = `\n- id: agent-default-model\n  config:\n    provider: ${JSON.stringify(provider)}\n    model: ${JSON.stringify(modelId)}\n`
      usedModel = `${provider}/${modelId}`
    }
    const insertEntries = []
    if (hasTap) insertEntries.push(`    - id: novosense-stream-tap\n      name: ${JSON.stringify(pathToFileURL(tapPath).href)}`)
    if (useAnalysisTools) insertEntries.push(`    - id: novosense-analysis-tools\n      name: ${JSON.stringify(pathToFileURL(analysisToolsPath).href)}`)
    const tapBlock = insertEntries.length ? `\n- insert:\n${insertEntries.join('\n')}\n` : ''
    const disableToolsBlock = DISABLED_AUDIT_TOOL_PLUGINS.map(id => '\n- id: ' + id + '\n  disabled: true').join('')
    const overlay = path.join(temp, 'audit.patch.yml')
    fs.writeFileSync(overlay, `${patchText.trimEnd()}${modelBlock}\n- id: credentials\n  disabled: ${!hasCredentials}\n- id: skill-filesystem\n  config:\n    includeDefaultRoots: false\n    customSkillDirs: []\n    watch: false${disableToolsBlock}${tapBlock}\n`, { mode: 0o600 })
    const allowedEnv = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LC_ALL', 'TZ',
      'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']
    for (const [, key] of patchText.matchAll(/^\s*apiKeyEnv:\s*['"]?([A-Za-z_]\w*)/gm)) allowedEnv.push(key)
    const inheritedEnv = Object.fromEntries(allowedEnv.filter(k => Object.hasOwn(process.env, k)).map(k => [k, process.env[k]]))
    const env = { ...inheritedEnv, DSH_HOME: home, DSH_AGENTS_HOME: empty, ...(useAnalysisTools ? { NOVOSENSE_ANALYSIS_MANIFEST: analysisManifestPath } : {}) }

    let streamedText = ''
    let gotDelta = false
    const finalChunks = []

    const stdout = await new Promise((resolveOut, rejectOut) => {
      const child = spawn(dshBin, ['--profile', 'headless', '--patch', overlay, '--permission-mode', 'read-only', '--json', '-'], {
        cwd: empty, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      })
      child.stdin.on('error', err => {
        if (err?.code !== 'EPIPE' && err?.code !== 'ERR_STREAM_DESTROYED') {
          console.warn('[eval-audit] stdin write error:', err?.code || err?.message)
        }
      })
      child.stdin.end(prompt)
      let outBuf = ''
      let outPending = ''
      let errBuf = ''
      let errPending = ''
      let killTimer
      let stopErr
      const stopChild = reason => {
        stopErr ??= new Error(reason)
        try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error?.code !== 'ESRCH') console.warn('[eval-audit] SIGTERM child:', error?.code) }
        killTimer ??= setTimeout(() => {
          try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') console.warn('[eval-audit] SIGKILL child:', error?.code) }
        }, 500)
      }
      const timer = setTimeout(() => stopChild(`AI 分析超时（>${timeoutSec}s）`), timeoutSec * 1000)
      const onAbort = () => stopChild('ABORTED')
      if (signal?.aborted) onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stderr.on('data', chunk => {
        const s = chunk.toString('utf8')
        errPending += s
        const lines = errPending.split('\n')
        errPending = lines.pop() ?? ''
        for (const line of lines) {
          if (line.startsWith(STREAM_PREFIX)) {
            try {
              const ev = JSON.parse(line.slice(STREAM_PREFIX.length))
              if (ev.type === 'text_delta' && ev.text) {
                gotDelta = true
                streamedText += ev.text
                onEvent?.({ type: 'delta', text: ev.text })
              } else if (ev.type === 'reasoning_delta' && ev.text) {
                onEvent?.({ type: 'thinking', text: ev.text })
              }
            } catch (err) {
              if (!(err instanceof SyntaxError)) console.warn('[eval-audit] stream tap parse:', err?.message)
            }
          } else if (line.trim()) {
            errBuf = `${errBuf}${line}\n`.slice(-4096)
          }
        }
      })

      child.stdout.on('data', chunk => {
        const s = chunk.toString('utf8')
        outBuf += s
        outPending += s
        const lines = outPending.split('\n')
        outPending = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const raw = JSON.parse(line)
            const ev = raw.type === 'session_event' ? raw.event : raw
            if (ev.type === 'session') {
              onEvent?.({ type: 'status', text: '模型已就绪，正在分析评测数据…' })
            } else if (ev.type === 'thinking' && typeof ev.text === 'string' && ev.text.trim() && !gotDelta) {
              onEvent?.({ type: 'thinking', text: ev.text })
            } else if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.trim()) {
              finalChunks.push(ev.text)
              if (!gotDelta) onEvent?.({ type: 'delta', text: ev.text })
            } else if (ev.type === 'final' && typeof ev.text === 'string' && ev.text.trim()) {
              finalChunks.push(ev.text)
              if (!gotDelta && !streamedText) onEvent?.({ type: 'delta', text: ev.text })
            } else if (ev.type === 'assistant/message') {
              const txt = typeof ev.text === 'string' ? ev.text
                : Array.isArray(ev.content) ? ev.content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : ''
              if (txt.trim()) {
                finalChunks.push(txt)
                if (!gotDelta && !streamedText) onEvent?.({ type: 'delta', text: txt })
              }
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) console.warn('[eval-audit] stdout parse:', error?.message)
          }
        }
      })

      child.on('error', err => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); rejectOut(err) })
      child.on('close', code => {
        clearTimeout(timer)
        clearTimeout(killTimer)
        signal?.removeEventListener('abort', onAbort)
        if (stopErr) {
          if (stopErr.message === 'ABORTED') {
            resolveOut(streamedText || finalChunks.at(-1) || '')
            return
          }
          rejectOut(stopErr)
        } else if (code !== 0 && !outBuf.trim() && !streamedText.trim()) {
          rejectOut(new Error(`AI 分析异常退出（code=${code}）：${sanitizeText(errBuf, 300)}`))
        } else {
          resolveOut(outBuf)
        }
      })
    })
    const finalText = finalChunks.at(-1) || streamedText || sanitizeText(stdout, 4000)
    return { text: finalText, model: usedModel, aborted: Boolean(signal?.aborted) }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

export async function runSessionAudit({
  runDir, promptPath = DEFAULT_AUDIT_PROMPT_PATH, modelSpec, patchPath, baseDir,
  trialIds, signal, timeoutSec = 180, executor,
}) {
  const digest = buildAuditDigest(runDir, { trialIds })
  const prompt = renderAuditPrompt(digest, promptPath)
  const auditId = `audit-${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(3).toString('hex')}`
  const auditsDir = path.join(runDir, 'audits')
  fs.mkdirSync(auditsDir, { recursive: true, mode: 0o700 })

  let reportMarkdown = ''
  let usedModel = modelSpec ?? 'default'
  const started = performance.now()

  if (typeof executor === 'function') {
    const out = await executor({ prompt, digest, modelSpec, signal })
    reportMarkdown = typeof out === 'string' ? out : (out.markdown ?? '')
    usedModel = out?.model ?? usedModel
  } else {
    const res = await invokeHeadlessDsh({ prompt, modelSpec, patchPath, baseDir, signal, timeoutSec })
    reportMarkdown = res.text
    usedModel = res.model
  }

  const record = {
    schemaVersion: 1, auditId, runId: digest.runId, createdAt: new Date().toISOString(),
    model: usedModel, promptPath: path.relative(repoRoot, promptPath),
    includedTrials: digest.includedTrials, elapsedMs: Math.round(performance.now() - started),
    markdown: sanitizeText(reportMarkdown, 32000),
  }
  const outPath = path.join(auditsDir, `${auditId}.json`)
  const tmpPath = `${outPath}.${randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmpPath, outPath)
  return record
}

export function listSessionAudits(runDir) {
  const auditsDir = path.join(runDir, 'audits')
  if (!fs.existsSync(auditsDir)) return []
  if (fs.lstatSync(auditsDir).isSymbolicLink()) return []
  return fs.readdirSync(auditsDir).filter(f => f.endsWith('.json'))
    .map(f => {
      const full = path.join(auditsDir, f)
      try {
        const st = fs.lstatSync(full)
        if (st.isSymbolicLink() || !st.isFile()) return null
        return JSON.parse(fs.readFileSync(full, 'utf8'))
      } catch (error) {
        console.warn('[eval-audit] unreadable audit record:', f, error?.code || error?.name)
        return null
      }
    })
    .filter(Boolean).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

export function buildChatContext(runDir, { scope = null, trialId = null, pricingConfig = null, maxContextBytes = 44 * 1024 } = {}) {
  const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'))
  const snapPath = path.join(runDir, 'cases.snapshot.json')
  let casesBank = null
  if (fs.existsSync(snapPath)) {
    try { casesBank = JSON.parse(fs.readFileSync(snapPath, 'utf8')) } catch (err) { console.warn('[eval-audit] snapshot read:', err?.message) }
  }
  const normalizedScope = normalizeAnalysisScope(scope, trialId)
  const scopeKey = scopeKeyOf(normalizedScope)
  const allResults = Array.isArray(run.results) ? run.results : []
  const scopedResults = filterResultsByScope(allResults, normalizedScope)
  if (normalizedScope.kind !== 'run' && scopedResults.length === 0) {
    throw Object.assign(new Error(`未找到该分析作用域对应的试跑记录（${scopeKey}）`), { status: 404 })
  }

  const scopedRun = normalizedScope.kind === 'run' ? run : { ...run, results: scopedResults }
  const activePricing = pricingConfig ?? loadPricingConfig()
  const analytics = summarizeRunAnalytics(scopedRun, { runDir, casesBank, pricingConfig: activePricing })
  const caseLimitMap = new Map((casesBank?.cases ?? []).map(c => [c.id, c.breakers?.maxWallSec ?? null]))
  const caseTitleMap = new Map((casesBank?.cases ?? []).map(c => [c.id, c.title]))
  const scopeLabel = scopeLabelOf(normalizedScope, caseTitleMap)

  const isPassed = r => r.passed === true || r.status === 'PASS' || r.status === 'PASSED'
  const failedRows = scopedResults.filter(r => !isPassed(r))
  const passedRows = scopedResults.filter(isPassed)

  // Stratified selection: prioritize failures/early-stops first (spread across causes & models), then representative passed rows
  const orderedForTrace = []
  const seenTrialIds = new Set()
  const pushRow = r => {
    const key = r.trialId ?? `${r.caseId}:${r.model ?? r.modelKey}:${r.variant}:${r.repeat ?? 1}`
    if (seenTrialIds.has(key)) return
    seenTrialIds.add(key)
    orderedForTrace.push(r)
  }
  for (const r of failedRows) pushRow(r)
  // Pick at least 1 passed row per (model, variant) before filling remaining budget
  const seenPassedMv = new Set()
  for (const r of passedRows) {
    const mv = `${r.model ?? r.modelKey}::${r.variant}`
    if (!seenPassedMv.has(mv)) {
      seenPassedMv.add(mv)
      pushRow(r)
    }
  }
  for (const r of passedRows) pushRow(r)

  const compact = {
    runId: run.runId,
    displayName: analytics.displayName,
    mode: run.mode,
    status: run.status,
    pdkProfile: run.pdkProfile ?? 'smic18mmrf',
    scope: normalizedScope,
    scopeKey,
    scopeLabel,
    overview: analytics.overview,
    efficiencyBaseline: analytics.efficiencyBaseline,
    diagnosisBreakdown: analytics.diagnosisBreakdown,
    leaderboard: analytics.leaderboard.slice(0, 12),
    topCasesByTokens: [...analytics.caseBreakdown].sort((a, b) => b.avgTokens - a.avgTokens).slice(0, 10),
    topCasesByTime: [...analytics.caseBreakdown].sort((a, b) => b.avgWallSec - a.avgWallSec).slice(0, 10),
    toolUsage: analytics.toolUsage.slice(0, 15),
    commandUsage: analytics.commandUsage.slice(0, 15),
    skillDiagnostics: analytics.skillDiagnostics,
    trialTraces: [],
    failedTrials: failedRows.slice(0, 16).map(r => {
      const diag = r.trialId ? analytics.trialDiagnostics?.[r.trialId] : null
      return {
        trialId: r.trialId, caseId: r.caseId, caseTitle: caseTitleMap.get(r.caseId) ?? r.caseId,
        model: r.model ?? r.modelKey, variant: r.variant,
        status: r.status, reason: r.reason ?? r.earlyStopReason ?? null, primaryCause: r.primaryCause ?? null,
        diagnosis: diag ? { code: diag.code, label: diag.label, summary: diag.summary, outputTokPerSec: diag.outputTokPerSec, pendingCalls: diag.pendingCalls } : null,
        wallSec: r.wallSec, maxWallSecBudget: caseLimitMap.get(r.caseId) ?? null,
        steps: r.steps, tools: r.tools, tokens: r.tokens,
        failedAssertions: (r.assertions ?? []).filter(a => !a.passed).slice(0, 6),
      }
    }),
    coverage: {
      scopeKind: normalizedScope.kind,
      scopeKey,
      scopeLabel,
      totalInRun: allResults.length,
      matchedInScope: scopedResults.length,
      selectedTraces: 0,
      truncated: false,
      note: '工具命令与结果预览按采集上限截断（命令≤400字符，普通结果≤320字符，错误≤600字符）；缺失片段不得推测。',
    },
  }

  let usedBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8')
  const budget = Math.max(8 * 1024, maxContextBytes)
  const maxTraces = normalizedScope.kind === 'run' ? 24 : 30

  for (const r of orderedForTrace) {
    if (compact.trialTraces.length >= maxTraces) {
      compact.coverage.truncated = true
      break
    }
    const passed = isPassed(r)
    const diag = r.trialId ? analytics.trialDiagnostics?.[r.trialId] : null
    const cell = r.trialId ? analytics.heatmap?.cells?.find(c => c.trialId === r.trialId) : null
    let commands = []
    let actions = []
    if (r.trialId) {
      try {
        const ev = loadTrialEvidence(runDir, r.trialId, r)
        commands = (ev.insights?.commandsBreakdown ?? []).slice(0, 8)
        const story = ev.insights?.storyline ?? []
        // For failed/early-stopped trials with many steps, preserve head + tail steps right before failure
        const picked = story.length <= 14 ? story : [...story.slice(0, 5), ...story.slice(-9)]
        actions = picked.map(s => ({
          step: s.step,
          tool: s.tool,
          summary: sanitizeText(s.summary || s.title, 160),
          durationMs: s.durationMs,
          ...(s.isError ? { isError: true } : {}),
          ...(s.pending ? { pending: true } : {}),
        }))
      } catch (err) {
        console.warn('[eval-audit] trialTrace load failed:', r.trialId, err?.message)
      }
    }
    const entry = {
      trialId: r.trialId ?? null,
      caseId: r.caseId,
      caseTitle: caseTitleMap.get(r.caseId) ?? r.caseId,
      model: r.model ?? r.modelKey,
      variant: r.variant,
      repeat: r.repeat ?? r.repeatIndex ?? 1,
      passed,
      status: r.status,
      wallSec: r.wallSec,
      steps: r.steps,
      tools: r.tools,
      tokensTotal: r.tokens?.total ?? 0,
      costUsd: cell?.costUsd ?? r.costUsd ?? r.estimatedCostUsd ?? null,
      costCny: cell?.costCny ?? null,
      skills: r.skills ?? r.loadedSkills ?? [],
      diagnosisCode: diag?.code ?? null,
      commands,
      actions,
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
    if (compact.trialTraces.length > 0 && usedBytes + entryBytes > budget) {
      compact.coverage.truncated = true
      break
    }
    compact.trialTraces.push(entry)
    usedBytes += entryBytes
  }
  compact.coverage.selectedTraces = compact.trialTraces.length
  if (compact.coverage.selectedTraces < scopedResults.length) {
    compact.coverage.truncated = true
  }

  const focusedTrialId = normalizedScope.kind === 'trial' ? normalizedScope.trialId : trialId
  if (focusedTrialId) {
    const matched = scopedResults.find(r => r.trialId === focusedTrialId)
    if (matched) {
      const ev = loadTrialEvidence(runDir, focusedTrialId, matched)
      compact.focusedTrial = {
        trialId: focusedTrialId,
        caseId: matched.caseId,
        caseTitle: caseTitleMap.get(matched.caseId) ?? matched.caseId,
        model: matched.model ?? matched.modelKey,
        variant: matched.variant,
        status: matched.status,
        reason: matched.reason ?? null,
        primaryCause: matched.primaryCause ?? null,
        maxWallSecBudget: caseLimitMap.get(matched.caseId) ?? null,
        diagnosis: ev.insights.diagnosis,
        assertions: matched.assertions ?? [],
        tokenStats: ev.insights.tokenStats,
        timingStats: ev.insights.timingStats,
        skillsLoaded: ev.insights.skillsLoaded,
        toolsBreakdown: ev.insights.toolsBreakdown,
        commandsBreakdown: ev.insights.commandsBreakdown,
        stepTimeline: ev.insights.stepTimeline.slice(0, 30),
        storyline: ev.insights.storyline.slice(0, 30).map(s => ({
          step: s.step, title: s.title, tool: s.tool, durationMs: s.durationMs,
          isError: s.isError, pending: s.pending, resultChars: s.resultChars, summary: s.summary,
          errorPreview: s.isError ? sanitizeText(s.resultPreview, 240) : undefined,
        })),
        finalSnippet: sanitizeText(ev.insights.finalText, 800),
      }
    }
  }
  return sanitizeDeep(compact, 2400)
}

export function listSessionChats(runDir) {
  const chatsDir = path.join(runDir, 'chats')
  if (!fs.existsSync(chatsDir)) return []
  if (fs.lstatSync(chatsDir).isSymbolicLink()) return []
  return fs.readdirSync(chatsDir).filter(f => f.endsWith('.json'))
    .map(f => {
      const full = path.join(chatsDir, f)
      try {
        const st = fs.lstatSync(full)
        if (st.isSymbolicLink() || !st.isFile()) return null
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'))
        // Normalize legacy chat threads lacking scopeKey
        if (!parsed.scopeKey) {
          const legacyScope = parsed.trialId ? { kind: 'trial', trialId: parsed.trialId } : { kind: 'run' }
          parsed.scope = legacyScope
          parsed.scopeKey = scopeKeyOf(legacyScope)
          parsed.scopeLabel = parsed.trialId ? `单次试跑：${parsed.trialId}` : '整体批次'
        }
        return parsed
      } catch (err) {
        console.warn('[eval-audit] unreadable chat thread:', f, err?.code || err?.name)
        return null
      }
    })
    .filter(Boolean).sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)))
}

export async function runSessionChat({
  runDir,
  chatId = null,
  question,
  modelSpec,
  scope = null,
  trialId = null,
  pricingConfig = null,
  patchPath,
  baseDir,
  signal,
  timeoutSec = 180,
  executor,
  onEvent,
}) {
  const cleanQuestion = sanitizeText(String(question ?? '').trim(), 2000)
  if (!cleanQuestion) {
    const err = new Error('问题内容不能为空')
    err.status = 400
    throw err
  }
  const normalizedScope = normalizeAnalysisScope(scope, trialId)
  const requestedScopeKey = scopeKeyOf(normalizedScope)

  const chatsDir = path.join(runDir, 'chats')
  fs.mkdirSync(chatsDir, { recursive: true, mode: 0o700 })

  let thread
  const validChatId = chatId && /^[\w][\w.-]{0,127}$/.test(chatId) ? chatId : null
  const existingPath = validChatId ? path.join(chatsDir, `${validChatId}.json`) : null
  if (existingPath && fs.existsSync(existingPath) && !fs.lstatSync(existingPath).isSymbolicLink()) {
    thread = JSON.parse(fs.readFileSync(existingPath, 'utf8'))
    const threadScope = thread.scope
      ? normalizeAnalysisScope(thread.scope, thread.trialId)
      : normalizeAnalysisScope(null, thread.trialId)
    const threadScopeKey = thread.scopeKey ?? scopeKeyOf(threadScope)
    if (scope !== null && scope !== undefined && threadScopeKey !== requestedScopeKey) {
      throw Object.assign(new Error(`该对话线程已绑定作用域「${threadScopeKey}」，不能切换为「${requestedScopeKey}」，请新建对话`), { status: 409 })
    }
    thread.scope = threadScope
    thread.scopeKey = threadScopeKey
  } else {
    const newId = `chat-${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(3).toString('hex')}`
    thread = {
      schemaVersion: 2,
      chatId: newId,
      runId: path.basename(runDir),
      trialId: normalizedScope.kind === 'trial' ? normalizedScope.trialId : (trialId ?? null),
      scope: normalizedScope,
      scopeKey: requestedScopeKey,
      scopeLabel: scopeLabelOf(normalizedScope),
      title: cleanQuestion.slice(0, 48),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: modelSpec ?? 'default',
      messages: [],
    }
  }

  const contextData = buildChatContext(runDir, {
    scope: thread.scope,
    trialId: thread.trialId,
    pricingConfig,
  })
  thread.scopeLabel = contextData.scopeLabel
  const analysisTempDir = fs.mkdtempSync('/var/tmp/ns-eval-chat-idx-')
  let analysisIndex = null
  const started = performance.now()
  let replyText = ''
  let usedModel = modelSpec ?? thread.model ?? 'default'
  let aborted = false

  try {
    try {
      analysisIndex = materializeAnalysisIndex(runDir, {
        scope: thread.scope,
        trialId: thread.trialId,
        pricingConfig,
        destDir: analysisTempDir,
      })
    } catch (err) {
      console.warn('[eval-audit] materializeAnalysisIndex fallback:', err?.message)
    }

    onEvent?.({ type: 'meta', chatId: thread.chatId, model: modelSpec ?? thread.model, scopeKey: thread.scopeKey, scopeLabel: thread.scopeLabel })
    onEvent?.({ type: 'status', text: `已载入「${contextData.scopeLabel}」评测证据（${contextData.coverage.selectedTraces}/${contextData.coverage.matchedInScope} 条轨迹），正在连接分析模型…` })

    const historyText = thread.messages.slice(-8)
      .map(m => `${m.role === 'user' ? '用户' : '分析助手'}：${sanitizeText(m.content, 1600)}`)
      .join('\n\n')

    const prompt = [
      '你是帮模拟电路工程师复盘 AI 测评结果的助手。请严格根据下面的真实测试数据，**用通俗直白的大白话（说人话）**回答，结论放最前面：',
      '- **严禁说黑话和堆砌抽象术语**：不要写“路由轨 / 熔断护栏 / 早停态 / 触发负例 / 留一消融 / 墙钟预算 / 沉没成本 / 静态基线”这类生硬词；直接说人话，比如“超时被强停了”、“接口太慢一直没回复”、“题目给的时间太短”、“某条命令卡死没返回”、“不该用技能的时候乱加载了技能”。',
      '- **直接报中文题名**：提到具体题目时优先用 `caseTitle`（中文题名），不要只甩一串英文编号。',
      '- **分清失败的真实原因**：如果超时，要明确告诉用户到底是 (1) 大模型接口太慢/卡住（看生成速度 tok/s 和是不是 0 Token 干等），(2) 题目设定的超时上限太短（对比实际耗时和上限），(3) 某个工具或命令卡死没返回（看 `pendingCalls`），还是 (4) 违反了题目禁用规则一上来就被叫停；不要把接口或配置问题冤枉成模型笨。',
      '- **严禁编造并如实说明覆盖率**：仅根据 `trialTraces` 与 `overview` 中实际提供的数据作答；如果 `coverage.truncated` 为 true 或某次命令输出被截断，明确说明未包含的样本，绝对不要猜测缺失内容。',
      `- **当前分析作用域**：${contextData.scopeLabel}（覆盖 ${contextData.coverage.matchedInScope}/${contextData.coverage.totalInRun} 项，已载入 ${contextData.coverage.selectedTraces} 条详细轨迹）。`,
      '',
      ...(analysisIndex ? [
        '## 分类只读分析目录（analysis-index/）',
        '你可以调用 `analysis_list`、`analysis_read`、`analysis_search` 按需读取任意题目、模型或单次试跑的详细命令轨迹、断言与结论（禁止编造未读取内容）。简单概览类问题可直接基于下方摘要秒答，无需多余调用：',
        '',
        analysisIndex.indexMarkdown,
      ] : [
        '## 本次评测结构化证据（JSON）',
        '```json',
        JSON.stringify(contextData, null, 2),
        '```',
      ]),
      historyText ? `\n## 历史对话\n${historyText}` : '',
      `\n## 当前用户提问\n${cleanQuestion}`,
    ].filter(Boolean).join('\n')

    if (typeof executor === 'function') {
      const out = await executor({ prompt, contextData, analysisIndex, modelSpec, signal, onEvent })
      replyText = typeof out === 'string' ? out : (out.text ?? out.markdown ?? '')
      usedModel = out?.model ?? usedModel
    } else {
      const res = await invokeHeadlessDsh({
        prompt, modelSpec, patchPath, baseDir, signal, timeoutSec, onEvent,
        analysisManifestPath: analysisIndex?.manifestPath ?? null,
      })
      replyText = res.text
      usedModel = res.model
      aborted = res.aborted
    }
  } finally {
    try { analysisIndex?.cleanup?.() } catch (err) { console.warn('[eval-audit] cleanup index:', err?.message) }
    try { chmodTreeWritable(analysisTempDir) } catch (err) { console.warn('[eval-audit] chmod tempDir:', err?.message) }
    fs.rmSync(analysisTempDir, { recursive: true, force: true })
  }

  const now = new Date().toISOString()
  thread.model = usedModel
  thread.updatedAt = now
  if (replyText.trim()) {
    thread.messages.push(
      { role: 'user', content: cleanQuestion, timestamp: now },
      { role: 'assistant', content: sanitizeText(replyText, 24000), model: usedModel, elapsedMs: Math.round(performance.now() - started), aborted, timestamp: new Date().toISOString() },
    )
    const outPath = path.join(chatsDir, `${thread.chatId}.json`)
    const tmpPath = `${outPath}.${randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmpPath, `${JSON.stringify(thread, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmpPath, outPath)
  }
  return { ...thread, aborted }
}
