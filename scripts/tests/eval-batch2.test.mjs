import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  acquireCrossRunnerLock,
  classifyResourceClass,
  normalizeConcurrency,
  runScheduledPlan,
} from '../lib/eval-scheduler.mjs'
import { materializeAnalysisIndex, sanitizeDeep, sanitizeText } from '../lib/eval-analysis-index.mjs'
import {
  ALLOWED_ANALYSIS_TOOLS,
  apply as applyAnalysisTools,
  createAnalysisGuard,
  createAnalysisToolDefinitions,
} from '../lib/dsh-analysis-tools.mjs'
import { DISABLED_AUDIT_TOOL_PLUGINS } from '../lib/eval-audit.mjs'
import {
  describeGraderRule,
  explainCaseGrading,
  GRADER_REGISTRY,
  listGraderCatalog,
} from '../lib/eval-grader-registry.mjs'
import { buildContextPreview, describeFixtureTree } from '../lib/eval-context-preview.mjs'
import { BUILTIN_FIXTURE_TYPES, HEADLESS_EVAL_TOOLS, SIM_PLUGIN_TOOLS, buildMetricsToolGroups } from '../lib/eval-schema.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))

test('eval-scheduler: normalizeConcurrency validates [1,2,4] strictly and classifyResourceClass categorizes fixtures', () => {
  assert.equal(normalizeConcurrency(undefined), 1)
  assert.equal(normalizeConcurrency(1), 1)
  assert.equal(normalizeConcurrency(2), 2)
  assert.equal(normalizeConcurrency(4), 4)
  assert.throws(() => normalizeConcurrency(3), /并发度仅支持/)
  assert.throws(() => normalizeConcurrency(99), /并发度仅支持/)
  assert.throws(() => normalizeConcurrency(0), /并发度仅支持/)

  assert.equal(classifyResourceClass({ fixture: { type: 'live_xvfb_virtuoso' } }), 'virtuoso_gui')
  assert.equal(classifyResourceClass({ fixture: { type: 'live_xvfb_dialog' } }), 'virtuoso_gui')
  assert.equal(classifyResourceClass({ fixture: { type: 'pdk_spectre_sim' } }), 'spectre_heavy')
  assert.equal(classifyResourceClass({ fixture: { type: 'empty' } }), 'light')
  assert.equal(classifyResourceClass({ fixture: { type: 'fake_spectre_inv' } }), 'light')
})

test('eval-scheduler: enforces single-slot mutex for virtuoso_gui & spectre_heavy, staggers same-group repeats, preserves order', async () => {
  const tmpLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-sched-test-'))
  try {
    const items = [
      { caseId: 'c_gui', model: 'm1', variant: 'with-skill', repeat: 1, resourceClass: 'virtuoso_gui' },
      { caseId: 'c_gui', model: 'm2', variant: 'with-skill', repeat: 1, resourceClass: 'virtuoso_gui' },
      { caseId: 'c_pdk', model: 'm1', variant: 'with-skill', repeat: 1, resourceClass: 'spectre_heavy' },
      { caseId: 'c_pdk', model: 'm2', variant: 'with-skill', repeat: 1, resourceClass: 'spectre_heavy' },
      { caseId: 'c_gen1', model: 'm1', variant: 'with-skill', repeat: 1, resourceClass: 'light' },
      { caseId: 'c_gen1', model: 'm1', variant: 'with-skill', repeat: 2, resourceClass: 'light' },
      { caseId: 'c_gen2', model: 'm2', variant: 'with-skill', repeat: 1, resourceClass: 'light' },
      { caseId: 'c_gen2', model: 'm1', variant: 'without-skill', repeat: 1, resourceClass: 'light' },
    ]

    let activeGui = 0
    let maxGui = 0
    let activePdk = 0
    let maxPdk = 0
    let activeTotal = 0
    let maxTotal = 0
    const activeGroups = new Set()
    let sameGroupOverlap = false

    const results = await runScheduledPlan({
      items,
      concurrency: 4,
      useCrossRunnerLock: true,
      lockDir: tmpLockDir,
      executeItem: async item => {
        const rc = item.resourceClass
        const gKey = `${item.caseId}::${item.model}::${item.variant}`
        if (activeGroups.has(gKey)) sameGroupOverlap = true
        activeGroups.add(gKey)
        activeTotal += 1
        maxTotal = Math.max(maxTotal, activeTotal)
        if (rc === 'virtuoso_gui') { activeGui += 1; maxGui = Math.max(maxGui, activeGui) }
        if (rc === 'spectre_heavy') { activePdk += 1; maxPdk = Math.max(maxPdk, activePdk) }
        try {
          await sleep(rc === 'light' ? 25 : 30)
          return { id: `${item.caseId}:${item.model}:${item.variant}:r${item.repeat}` }
        } finally {
          activeGroups.delete(gKey)
          activeTotal -= 1
          if (rc === 'virtuoso_gui') activeGui -= 1
          if (rc === 'spectre_heavy') activePdk -= 1
        }
      },
    })

    assert.equal(maxGui, 1, 'virtuoso_gui must never run > 1 concurrently')
    assert.equal(maxPdk, 1, 'spectre_heavy must never run > 1 concurrently')
    assert.ok(maxTotal >= 2, `expected parallel execution >= 2, got ${maxTotal}`)
    assert.equal(sameGroupOverlap, false, 'same (case, model, variant) repeats must not overlap')
    assert.deepEqual(
      results.map(r => r.id),
      items.map(j => `${j.caseId}:${j.model}:${j.variant}:r${j.repeat}`),
      'result order must match original plan order'
    )
  } finally {
    fs.rmSync(tmpLockDir, { recursive: true, force: true })
  }
})

test('eval-scheduler: kernel flock enforces cross-runner mutex, supports abort, and fatal error unblocks waiters', async () => {
  const tmpLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-flock-test-'))
  try {
    // 1. Lock 1 blocks Lock 2 until released
    const release1 = await acquireCrossRunnerLock('spectre_heavy', { lockDir: tmpLockDir, pollMs: 25 })
    let lock2Acquired = false
    const ac = new AbortController()
    const waiter = acquireCrossRunnerLock('spectre_heavy', { lockDir: tmpLockDir, pollMs: 25, signal: ac.signal })
      .then(rel => { lock2Acquired = true; return rel })

    await sleep(70)
    assert.equal(lock2Acquired, false, 'lock 2 must wait while lock 1 holds kernel flock')

    // 2. Abort cancels a waiting lock cleanly
    ac.abort()
    await assert.rejects(waiter, err => err?.code === 'ABORTED')

    // 3. Releasing lock 1 lets lock 3 acquire immediately
    const lock3Promise = acquireCrossRunnerLock('spectre_heavy', { lockDir: tmpLockDir, pollMs: 25 })
    release1()
    const release3 = await lock3Promise
    assert.equal(typeof release3, 'function')

    // 4. Fatal error in sibling task aborts a lock-waiting task instead of hanging
    const fatalPromise = runScheduledPlan({
      items: [
        { caseId: 'c1', model: 'm1', variant: 'with-skill', repeat: 1, resourceClass: 'spectre_heavy' },
        { caseId: 'c2', model: 'm2', variant: 'with-skill', repeat: 1, resourceClass: 'light' },
      ],
      concurrency: 2,
      useCrossRunnerLock: true,
      lockDir: tmpLockDir,
      executeItem: async item => {
        if (item.caseId === 'c2') {
          await sleep(40)
          throw new Error('BOOM_FATAL')
        }
        return { ok: true }
      },
    })
    await assert.rejects(fatalPromise, /BOOM_FATAL/)
    release3()
  } finally {
    fs.rmSync(tmpLockDir, { recursive: true, force: true })
  }
})

test('eval-analysis-index & dsh-analysis-tools: consecutive-line & nested redaction, 0400 manifest, O_NOFOLLOW, and fail-closed guard', async () => {
  // P0-1 regression: consecutive secret lines must ALL be redacted (no /g lastIndex drift)
  const multiSecret = sanitizeText('sk-firstsecret1111\nsk-secondsecret2222\napi_key=thirdsecret3333\nnormal line')
  assert.equal(multiSecret.includes('sk-firstsecret1111'), false)
  assert.equal(multiSecret.includes('sk-secondsecret2222'), false)
  assert.equal(multiSecret.includes('thirdsecret3333'), false)
  assert.ok(multiSecret.includes('normal line'))

  const deepCleaned = sanitizeDeep({
    reason: 'Bearer sk-nested-token-9999',
    nested: { api_key: 'should-vanish', detail: ['password=abc123', 'safe'] },
  })
  assert.equal(deepCleaned.reason, '[REDACTED]')
  assert.equal(deepCleaned.nested.api_key, '[REDACTED]')
  assert.equal(deepCleaned.nested.detail[0], '[REDACTED]')
  assert.equal(deepCleaned.nested.detail[1], 'safe')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-index-test-'))
  let idx = null
  try {
    const runDir = path.join(tmp, 'run')
    fs.mkdirSync(path.join(runDir, 'trials', 't1'), { recursive: true })
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      runId: 'run-sec-1',
      mode: 'with-skill',
      status: 'completed',
      results: [
        {
          trialId: 't1',
          caseId: 'case_inv',
          model: 'deepseek/deepseek-v4.1-flash',
          variant: 'with-skill',
          repeat: 1,
          passed: false,
          status: 'FAILED',
          reason: 'ASSERT_FAIL sk-reason-secret-1234',
          wallSec: 12.3,
          steps: 4,
          tools: 3,
          tokens: { total: 4200, input: 3000, output: 1200 },
          assertions: [{ name: 'inv_delay', passed: false, detail: 'line1 sk-1234567890abcdef\nline2 sk-abcdef1234567890' }],
          finalMessage: 'api_key=sk-supersecretvalue999\nBearer sk-secondline8888',
        },
      ],
    }))
    fs.writeFileSync(path.join(runDir, 'trials', 't1', 'events.jsonl'), JSON.stringify({
      type: 'tool_result', name: 'bash', isError: true, text: 'Bearer sk-should-be-redacted-9999',
    }) + '\n')

    const destDir = path.join(tmp, 'out')
    fs.mkdirSync(destDir, { recursive: true })
    idx = materializeAnalysisIndex(runDir, {
      scope: { kind: 'run' },
      destDir,
    })

    // P1-3: manifest file itself is 0400 read-only
    assert.equal(fs.statSync(idx.manifestPath).mode & 0o777, 0o400)

    const defs = createAnalysisToolDefinitions(idx.manifestPath)
    assert.deepEqual(defs.map(d => d.name).sort(), [...ALLOWED_ANALYSIS_TOOLS].sort())
    for (const def of defs) {
      assert.equal(typeof def.output?.render, 'function')
      assert.deepEqual(def.output?.schema, { type: 'string' })
      const schemaStr = JSON.stringify(def.parameters)
      assert.equal(schemaStr.includes('"minimum"'), false)
      assert.equal(schemaStr.includes('"maximum"'), false)
    }

    const byName = Object.fromEntries(defs.map(d => [d.name, d]))

    // Legitimate list (with pagination) + read + search succeed & ALL consecutive/nested secrets are redacted
    const listed = JSON.parse(await byName.analysis_list.execute({ offset: 0, limit: 50 }))
    assert.ok(listed.totalFiles >= 3)
    const trialFile = listed.files.find(f => f.path.startsWith('analysis-index/trials/'))
    assert.ok(trialFile)

    const readOk = JSON.parse(await byName.analysis_read.execute({ path: trialFile.path }))
    assert.ok(readOk.content.includes('case_inv'))
    for (const leak of ['sk-reason-secret-1234', 'sk-1234567890abcdef', 'sk-abcdef1234567890', 'sk-supersecretvalue999', 'sk-secondline8888', 'sk-should-be-redacted-9999']) {
      assert.equal(readOk.content.includes(leak), false, `secret must be redacted: ${leak}`)
    }

    const searchOk = JSON.parse(await byName.analysis_search.execute({ query: 'case_inv' }))
    assert.ok(searchOk.count >= 1)

    // Security negative tests: absolute paths, traversal, unknown keys all rejected with fixed error (no OS paths)
    for (const badPath of ['/etc/passwd', '../../../etc/passwd', 'analysis-index/../analysis-manifest.json', '~/.ssh/id_rsa', '']) {
      const res = JSON.parse(await byName.analysis_read.execute({ path: badPath }))
      assert.ok(res.error && res.error.includes('拒绝访问'), `expected rejection for ${badPath}`)
      assert.equal(res.error.includes(tmp), false, 'error must not leak host temp paths')
    }

    // P1-3: Tampered manifest pointing to /etc/passwd is rejected at load time
    const tamperedDir = path.join(tmp, 'tampered')
    fs.mkdirSync(path.join(tamperedDir, 'analysis-index'), { recursive: true })
    const tamperedManifest = path.join(tamperedDir, 'analysis-manifest.json')
    fs.writeFileSync(tamperedManifest, JSON.stringify({
      indexRoot: '/etc',
      scopeLabel: 'evil',
      files: { 'analysis-index/passwd': { absPath: '/etc/passwd', size: 100, summary: 'evil' } },
    }))
    const tamperedDefs = createAnalysisToolDefinitions(tamperedManifest)
    const tamperedRead = JSON.parse(await tamperedDefs.find(d => d.name === 'analysis_read').execute({ path: 'analysis-index/passwd' }))
    assert.ok(tamperedRead.error && tamperedRead.error.includes('拒绝访问'))

    // P1-1: apply() registers tools FIRST, fails closed without guard(), and installs agent/created restrict()
    const prevEnv = process.env.NOVOSENSE_ANALYSIS_MANIFEST
    process.env.NOVOSENSE_ANALYSIS_MANIFEST = idx.manifestPath
    try {
      assert.throws(() => applyAnalysisTools({ tools: { register() {} } }), /fail-closed/)
      const callOrder = []
      let agentCreatedCb = null
      const mockCtx = {
        tools: {
          register(d) { callOrder.push(`register:${d.name}`) },
          guard(fn) { callOrder.push('guard'); assert.equal(typeof fn, 'function') },
        },
        on(evt, cb) { if (evt === 'agent/created') agentCreatedCb = cb },
      }
      applyAnalysisTools(mockCtx)
      assert.equal(callOrder[0].startsWith('register:'), true, 'tools must register before guard/restrict')
      assert.equal(callOrder[3], 'guard')
      assert.equal(typeof agentCreatedCb, 'function')
      let restrictedAllow = null
      agentCreatedCb({ ctx: { tools: { restrict(f) { restrictedAllow = f.allow } } } })
      assert.deepEqual(restrictedAllow.sort(), [...ALLOWED_ANALYSIS_TOOLS].sort())
    } finally {
      if (prevEnv === undefined) delete process.env.NOVOSENSE_ANALYSIS_MANIFEST
      else process.env.NOVOSENSE_ANALYSIS_MANIFEST = prevEnv
    }

    // Synchronous ToolGuard test
    const guard = createAnalysisGuard()
    assert.equal(guard({ name: 'analysis_list' }), undefined)
    assert.equal(guard({ name: 'analysis_read' }), undefined)
    assert.equal(guard({ name: 'analysis_search' }), undefined)
    for (const forbidden of ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'subagent', 'run_code']) {
      const denial = guard({ name: forbidden })
      assert.ok(denial && typeof denial.reason === 'string', `guard must deny ${forbidden}`)
    }

    // P1-2: Audit overlay disables ALL shell/fs/web/subagent/mcp/PTC plugins
    for (const pluginId of ['tool-bash', 'tool-fs', 'tool-fs-search', 'tool-web', 'tool-subagent', 'mcp-resources', 'tool-registry-ptc', 'workflow-ptc', 'ptc-runtime']) {
      assert.ok(DISABLED_AUDIT_TOOL_PLUGINS.includes(pluginId), `missing disabled plugin ${pluginId}`)
    }

    idx.cleanup()
    idx = null
    assert.equal(fs.existsSync(path.join(destDir, 'analysis-index')), false)
  } finally {
    try { idx?.cleanup() } catch (e) { console.warn('cleanup:', e?.message) }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('eval-grader-registry: covers all 26 graders across 3 tiers and explains 4 tracks accurately', () => {
  const catalog = listGraderCatalog()
  assert.equal(catalog.length, 26, `expected 26 graders, got ${catalog.length}`)
  assert.equal(catalog.filter(c => c.tier === 'common').length, 5)
  assert.equal(catalog.filter(c => c.tier === 'specialized').length, 6)
  assert.equal(catalog.filter(c => c.tier === 'fixed').length, 15)

  const tol = describeGraderRule({ type: 'numeric_tolerance', expected: 1591549.4, tolerance: 0.08, unit: 'Hz' })
  assert.match(tol.summary, /8(\.0)?%/)
  assert.ok(tol.summary.includes('±'))

  const explained = explainCaseGrading({
    id: 'demo_rc',
    title: 'RC 滤波',
    expectations: { shouldLoadSkills: ['ns-spectre-run'], mustNotCallTools: ['write'] },
    breakers: { maxWallSec: 90, maxSteps: 20 },
    graders: { outcome: [{ type: 'rc_ac_cutoff', expectedHz: 1591549.4, tolerance: 0.08 }], safety: [] },
  })
  assert.ok(explained.passFormula.includes('路由轨独立诊断'))
  assert.ok(Array.isArray(explained.execution) && explained.execution.length >= 1)
  assert.ok(Array.isArray(explained.outcome) && explained.outcome.length === 1)
  assert.ok(Array.isArray(explained.safety) && explained.safety.length >= 1)
  assert.ok(Array.isArray(explained.routing) && explained.routing.some(r => r.impact.includes('触发早停')))
  assert.ok(GRADER_REGISTRY.rc_ac_cutoff)
})

test('eval-context-preview: pure zero-side-effect preview covers all builtin fixtures, real skills & tools', () => {
  assert.ok(BUILTIN_FIXTURE_TYPES.size >= 14, `expected >= 14 fixture types, got ${BUILTIN_FIXTURE_TYPES.size}`)
  for (const fType of BUILTIN_FIXTURE_TYPES) {
    const tree = describeFixtureTree(fType, {}, { pdkProfile: 'smic18mmrf' })
    assert.equal(tree.type, fType)
    assert.ok(Array.isArray(tree.nodes) && tree.nodes.length >= 1, `fixture ${fType} must have virtual tree nodes`)
  }

  const beforeTmp = new Set(fs.readdirSync('/tmp').filter(f => f.startsWith('ns-eval-reg-')))
  const preview = buildContextPreview({
    mode: 'with-skill',
    variant: 'with-skill',
    evalCase: {
      id: 'smoke_case',
      title: '测试题',
      prompt: '请完成测试',
      fixture: { type: 'empty' },
      graders: { outcome: [{ type: 'text_contains_all', values: ['OK'] }], safety: [] },
    },
    pdkProfile: 'smic18mmrf',
  })
  const afterTmp = new Set(fs.readdirSync('/tmp').filter(f => f.startsWith('ns-eval-reg-')))
  assert.deepEqual([...afterTmp], [...beforeTmp], 'context preview must NOT create temp registries')

  const dlSection = preview.promptSections.find(s => s.id === 'plugin-design-library')
  assert.ok(dlSection)
  assert.equal(dlSection.injected, false, 'design-library must show injected=false when unbound')

  const skillIds = preview.skills.map(s => s.id)
  assert.ok(skillIds.includes('ns-spectre-run'))
  assert.ok(skillIds.includes('ns-virtuoso-gui'))
  assert.ok(skillIds.includes('ns-analog-canvas'), 'ns-analog-canvas corporate skill must be enumerated')

  const toolIds = preview.toolGroups.flatMap(g => g.tools).map(t => t.id)
  assert.ok(toolIds.includes('capture_screenshot'), 'capture_screenshot must be in tools list')
  assert.ok(toolIds.includes('spectre_run'))
  assert.ok(toolIds.includes('spectre_batch'))
  assert.ok(toolIds.includes('maestro_run'))
  assert.ok(toolIds.includes('sim_job'))
  assert.ok(toolIds.includes('sim_environment'))
  assert.ok(toolIds.includes('eda_api'))
  assert.ok(toolIds.includes('virtuoso_check_locks'))
  const allPreviewTools = preview.toolGroups.flatMap(g => g.tools)
  for (const canvasTool of ['canvas_status', 'canvas_open', 'canvas_read', 'canvas_edit', 'canvas_export', 'canvas_describe']) {
    const entry = allPreviewTools.find(t => t.id === canvasTool)
    assert.ok(entry, `${canvasTool} must be in Eval Studio context preview tools list`)
    assert.equal(entry.allowed, false, `${canvasTool} is Web-only and must not report allowed in headless eval`)
    assert.ok(entry.statusLabel.includes('Web'), `${canvasTool} statusLabel must clarify Web-only availability`)
    assert.ok(!HEADLESS_EVAL_TOOLS.includes(canvasTool), `${canvasTool} must not be selectable in headless customTools`)
  }
  const metricsToolIds = buildMetricsToolGroups().flatMap(g => g.tools.map(t => t.id))
  for (const simTool of ['spectre_batch', 'maestro_run', 'sim_job', 'sim_environment', 'eda_api', 'virtuoso_check_locks', 'capture_screenshot']) {
    assert.ok(SIM_PLUGIN_TOOLS.includes(simTool), `${simTool} must trigger novosense-sim loading`)
    assert.ok(metricsToolIds.includes(simTool), `${simTool} must be selectable in metrics toolGroups`)
  }
  for (const ghostTool of ['spectre_waveform', 'design_library_list', 'design_library_search', 'design_library_info', 'virtuoso_schematic_build', 'virtuoso_schematic_inspect']) {
    assert.ok(!toolIds.includes(ghostTool), `retired ghost tool ${ghostTool} must not appear in context preview`)
  }
  assert.ok(toolIds.includes('bash'))

  const noSkillPreview = buildContextPreview({
    mode: 'without-skill',
    variant: 'without-skill',
    evalCase: { id: 'smoke_case', title: '测试题', prompt: 'test', fixture: { type: 'empty' } },
  })
  assert.equal(noSkillPreview.skills.filter(s => s.enabled).length, 0)
})
