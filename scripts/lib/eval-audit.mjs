import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dirname, '../..')
export const DEFAULT_AUDIT_PROMPT_PATH = path.join(repoRoot, 'docs/evals/prompts/audit-session.md')
const SECRET_LINE = /(?:api[_-]?key|authorization|bearer\s+|sk-[\w-]{8,}|password|secret)/i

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
              elapsedMs: ev.elapsedMs,
              command: ev.command ? sanitizeText(ev.command, 160) : undefined,
              text: ev.isError && ev.text ? sanitizeText(ev.text, 240) : undefined,
            }
          } catch { return null }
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
    const installed = '/var/tmp/novosense-analog-agent-base'
    const base = path.resolve(baseDir ?? (fs.existsSync(installed) ? installed : path.join(repoRoot, '.runtime/base-dist')))
    const dshBin = path.join(base, 'dsh/node_modules/.bin/dsh')
    if (!fs.existsSync(dshBin)) throw new Error(`找不到离线底座 DSH 可执行文件：${dshBin}`)
    const userPatch = path.join(os.homedir(), '.novosense-analog-agent/gptsapi-models.patch.yml')
    const resolvedPatch = patchPath ?? (fs.existsSync(userPatch) ? userPatch : path.join(repoRoot, 'config/site-models.patch.yml.example'))
    const patchText = fs.readFileSync(resolvedPatch, 'utf8')
    const temp = fs.mkdtempSync('/var/tmp/ns-eval-audit-')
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
      const overlay = path.join(temp, 'audit.patch.yml')
      fs.writeFileSync(overlay, `${patchText.trimEnd()}${modelBlock}\n- id: credentials\n  disabled: ${!hasCredentials}\n- id: skill-filesystem\n  config:\n    includeDefaultRoots: false\n    customSkillDirs: []\n    watch: false\n`, { mode: 0o600 })
      const env = { ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: empty }
      delete env.LD_LIBRARY_PATH
      delete env.LD_PRELOAD
      const stdout = await new Promise((resolveOut, rejectOut) => {
        const child = spawn(dshBin, ['--profile', 'headless', '--patch', overlay, '--json', prompt], {
          cwd: empty, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        })
        let buf = ''
        let errBuf = ''
        let killTimer
        let stopErr
        const stopChild = reason => {
          stopErr ??= new Error(reason)
          try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error?.code !== 'ESRCH') console.warn('[eval-audit] SIGTERM child:', error?.code) }
          killTimer ??= setTimeout(() => {
            try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') console.warn('[eval-audit] SIGKILL child:', error?.code) }
          }, 500)
        }
        const timer = setTimeout(() => stopChild(`AI 复盘超时（>${timeoutSec}s）`), timeoutSec * 1000)
        const onAbort = () => stopChild('AI 复盘已取消')
        signal?.addEventListener('abort', onAbort, { once: true })
        child.stdout.on('data', chunk => { buf += chunk.toString('utf8') })
        child.stderr.on('data', chunk => { errBuf = (errBuf + chunk.toString('utf8')).slice(-4096) })
        child.on('error', err => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); rejectOut(err) })
        child.on('close', code => {
          clearTimeout(timer)
          clearTimeout(killTimer)
          signal?.removeEventListener('abort', onAbort)
          if (stopErr) rejectOut(stopErr)
          else if (code !== 0 && !buf.trim()) rejectOut(new Error(`AI 复盘异常退出（code=${code}）：${sanitizeText(errBuf, 300)}`))
          else resolveOut(buf)
        })
      })
      const chunks = []
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue
        try {
          const raw = JSON.parse(line)
          const ev = raw.type === 'session_event' ? raw.event : raw
          if (ev.type === 'final' && typeof ev.text === 'string' && ev.text.trim()) chunks.push(ev.text)
          else if (ev.type === 'assistant/message') {
            const txt = typeof ev.text === 'string' ? ev.text
              : Array.isArray(ev.content) ? ev.content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : ''
            if (txt.trim()) chunks.push(txt)
          }
        } catch (error) { if (!(error instanceof SyntaxError)) console.warn('[eval-audit] stdout parse:', error?.message) }
      }
      reportMarkdown = chunks.at(-1) || sanitizeText(stdout, 4000)
    } finally {
      fs.rmSync(temp, { recursive: true, force: true })
    }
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
