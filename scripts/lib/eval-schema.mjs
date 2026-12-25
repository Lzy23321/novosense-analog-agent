export const CURRENT_SCHEMA_VERSION = 2

export const CORPORATE_SKILL_CATALOG = [
  { id: 'ns-spectre-run', label: 'Spectre 仿真技能 (ns-spectre-run)', description: '网表生成、器件参数核验、Spectre/集群仿真与目录留痕规范' },
  { id: 'ns-virtuoso-gui', label: 'Virtuoso 画图与查库技能 (ns-virtuoso-gui)', description: '原理图/Maestro 实机操作、SKILL 检索、多会话管理与防误操作规范' },
  { id: 'ns-analog-canvas', label: '模拟电路画布技能 (ns-analog-canvas)', description: '离线 Analog Canvas 批量绘图、模拟排版美学、多画布并行、子助手协作与防覆盖规范' },
]

export const CORPORATE_SKILLS = CORPORATE_SKILL_CATALOG.map(s => s.id)
export const BUILTIN_IGNORED_SKILLS = new Set(['dsh-builtin', 'skill-creator', 'find-skills'])

export const DSH_BUILTIN_TOOL_CATALOG = [
  { group: '基础文件与终端工具（DSH 内置）', id: 'bash', label: '终端命令 (bash)', source: 'dsh-builtin', description: '在沙箱工作区执行 Shell 命令与脚本（受安全红线与熔断监控）' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'read', label: '读取文件 (read)', source: 'dsh-builtin', description: '读取工作区文件、文档或日志内容' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'write', label: '写入文件 (write)', source: 'dsh-builtin', description: '创建或覆盖文件（受只读与工作区防污染约束）' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'edit', label: '编辑文件 (edit)', source: 'dsh-builtin', description: '局部替换编辑已有文本文件' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'apply_patch', label: '补丁修改 (apply_patch)', source: 'dsh-builtin', description: '按 diff 批量修改文件' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'glob', label: '查找文件 (glob)', source: 'dsh-builtin', description: '按通配符模式列出目录文件' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'grep', label: '搜索文本 (grep)', source: 'dsh-builtin', description: '按关键词或正则搜索代码与文档' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'skill', label: '加载技能 (skill)', source: 'dsh-builtin', description: '按需读取企业领域技能文档（SKILL.md）' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'present', label: '展示图片 (present)', source: 'dsh-builtin', description: '把波形或截图渲染展示给用户' },
  { group: '基础文件与终端工具（DSH 内置）', id: 'read_image', label: '查看图片 (read_image)', source: 'dsh-builtin', description: '读取并视觉核验生成的图像文件' },
]

// Single source of truth for all self-developed plugin tools (checked against plugins/novosense-*/src by verify-docs.mjs DOCS-03).
export const NOVOSENSE_TOOL_CATALOG = [
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'sim_environment', label: '仿真环境探测 (sim_environment)', source: 'plugins/novosense-sim', description: '查询本机/集群仿真环境、可用分区与求解器版本' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'pdk_netlist_gen', label: 'PDK 网表生成 (pdk_netlist_gen)', source: 'plugins/novosense-sim', description: '按工艺参数执行 CDF 回调并生成带真实寄生的器件网表' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'spectre_run', label: 'Spectre 仿真 (spectre_run)', source: 'plugins/novosense-sim', description: '运行单份 Spectre 网表（支持本机/集群、草稿/正式实验）' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'spectre_batch', label: 'Spectre 批量仿真 (spectre_batch)', source: 'plugins/novosense-sim', description: '批量并发提交多份 Spectre 网表并统一追踪运行记录' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'maestro_run', label: 'Maestro 仿真 (maestro_run)', source: 'plugins/novosense-sim', description: '提交 ADE Maestro 仿真，默认后台运行，可选等待完成，已有作业由 sim_job 查询与跟踪' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'sim_job', label: '仿真作业管理 (sim_job)', source: 'plugins/novosense-sim', description: '查询、等待、读取单项日志/结果或取消本机/集群仿真作业与批次' },
  { group: 'Spectre 与仿真作业工具（novosense-sim）', id: 'eda_api', label: '离线 EDA 文档检索 (eda_api)', source: 'plugins/novosense-sim', description: '离线检索本地 Cadence / Spectre 参考文档与 SKILL API' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_design_library', label: '只读查设计库 (virtuoso_design_library)', source: 'plugins/novosense-design-library', description: '只读查询 cds.lib、Library / Cell / View 清单与磁盘路径' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_check_connection', label: '检查连接 (virtuoso_check_connection)', source: 'plugins/novosense-sim', description: '检查 Virtuoso Bridge 连接健康状态与会话信息' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_list_instances', label: '列出实例 (virtuoso_list_instances)', source: 'plugins/novosense-sim', description: '发现本机运行中的 Virtuoso GUI 与后台 Xvfb 实例' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_ensure_session', label: '接入会话 (virtuoso_ensure_session)', source: 'plugins/novosense-sim', description: '按需复用或受控拉起隔离的后台 Virtuoso 会话' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_preflight_cellview', label: '改图前预检 (virtuoso_preflight_cellview)', source: 'plugins/novosense-sim', description: '只读检查目标 CellView 的活锁与桌面 GUI 占用（不自动建草稿），辅助防止误覆盖' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_check_locks', label: '宿主机查锁 (virtuoso_check_locks)', source: 'plugins/novosense-sim', description: '在宿主机核查工作区 .cdslck 锁文件进程真实存活状态' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'virtuoso_dismiss_dialog', label: '处理弹窗 (virtuoso_dismiss_dialog)', source: 'plugins/novosense-sim', description: '识别并关闭 Virtuoso 模态阻塞弹窗' },
  { group: 'Virtuoso 与设计库工具（novosense-sim / design-library）', id: 'capture_screenshot', label: '画布与窗口截图 (capture_screenshot)', source: 'plugins/novosense-sim', description: '截取 Virtuoso 窗口或渲染 SVG 原理图供多模态视觉检视' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_status', headlessAvailable: false, label: '画布状态 (canvas_status)', source: 'plugins/novosense-analog-canvas', description: '查看当前会话及子助手可见画布实例、配对状态与器件数' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_open', headlessAvailable: false, label: '打开/检查画布 (canvas_open)', source: 'plugins/novosense-analog-canvas', description: '主会话打开或新建并配对画布；子助手静默检查配对就绪状态' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_read', headlessAvailable: false, label: '读取画布 (canvas_read)', source: 'plugins/novosense-analog-canvas', description: '读取电路上下文、引脚/连通性、ERC 校验或网表并建立版本基线' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_edit', headlessAvailable: false, label: '编辑画布 (canvas_edit)', source: 'plugins/novosense-analog-canvas', description: '批量放置连线或执行结构事务（受 FIFO 排队与乐观版本锁保护）' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_save', headlessAvailable: false, label: '保存画布 (canvas_save)', source: 'plugins/novosense-analog-canvas', description: '为已配对画布命名并保存为本地 .icproj.json 工程文件（与 UI 复用同一保存事务与排队门禁）' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_export', headlessAvailable: false, label: '导出画布 (canvas_export)', source: 'plugins/novosense-analog-canvas', description: '导出 SVG、SPICE/Spectre 网表或 eda-source/v3 结构化原理图（按调用者目录隔离并防并发覆盖）' },
  { group: '模拟电路画布工具（novosense-analog-canvas）', id: 'canvas_describe', headlessAvailable: false, label: '查询画布契约 (canvas_describe)', source: 'plugins/novosense-analog-canvas', description: '按工具名、动作或编辑类型查询离线画布参数契约' },
  { group: '意见反馈与 BUG 诊断工具（novosense-feedback）', id: 'feedback_collect_diagnostics', headlessAvailable: false, label: '采集诊断环境 (feedback_collect_diagnostics)', source: 'plugins/novosense-feedback', description: '只读采集当前底座版本、插件清单与运行日志尾部用于 BUG 根因定位' },
  { group: '意见反馈与 BUG 诊断工具（novosense-feedback）', id: 'feedback_prepare_report', headlessAvailable: false, label: '生成 BUG 草稿 (feedback_prepare_report)', source: 'plugins/novosense-feedback', description: '按第一性原理归因生成待人工确认的 BUG 报告草稿并弹窗，绝不直写反馈箱' },
]

export const ALL_TOOL_CATALOG = [...DSH_BUILTIN_TOOL_CATALOG, ...NOVOSENSE_TOOL_CATALOG]
export const KNOWN_TOOLS = ALL_TOOL_CATALOG.map(t => t.id)
export const HEADLESS_EVAL_TOOLS = ALL_TOOL_CATALOG.filter(t => t.headlessAvailable !== false).map(t => t.id)
export const SIM_PLUGIN_TOOLS = NOVOSENSE_TOOL_CATALOG.filter(t => t.source === 'plugins/novosense-sim').map(t => t.id)
export const DESIGN_LIBRARY_TOOLS = NOVOSENSE_TOOL_CATALOG.filter(t => t.source === 'plugins/novosense-design-library').map(t => t.id)

export function buildMetricsToolGroups() {
  const byGroup = new Map()
  for (const item of ALL_TOOL_CATALOG) {
    if (item.headlessAvailable === false) continue
    if (!byGroup.has(item.group)) byGroup.set(item.group, [])
    byGroup.get(item.group).push({ id: item.id, label: item.label, description: item.description })
  }
  return [...byGroup.entries()].map(([group, tools]) => ({ group, tools }))
}

export function buildContextToolGroups(customTools = null) {
  const allowSet = Array.isArray(customTools) ? new Set(customTools) : null
  const byGroup = new Map()
  for (const item of ALL_TOOL_CATALOG) {
    const headlessOk = item.headlessAvailable !== false
    const allowed = headlessOk && (allowSet ? allowSet.has(item.id) : true)
    const statusLabel = !headlessOk
      ? '仅 Web 端可用（无头测评未加载）'
      : (allowed ? '配置允许' : '自定义模式已禁用')
    if (!byGroup.has(item.group)) byGroup.set(item.group, [])
    byGroup.get(item.group).push({
      id: item.id,
      source: item.source,
      description: item.description,
      allowed,
      statusLabel,
    })
  }
  return [...byGroup.entries()].map(([group, tools]) => ({ group, tools }))
}

export const EVAL_MODES = {
  ab: { label: 'A/B 带技能 vs 不带技能', variants: ['with_skill', 'without_skill'] },
  'with-skill': { label: '带全部技能', variants: ['with_skill'] },
  'without-skill': { label: '不带技能裸跑', variants: ['without_skill'] },
  'per-case': { label: '按各题内置配置', variants: ['per_case'] },
  custom: { label: '自定义组合', variants: ['custom'] },
  'leave-out-spectre': { label: '关闭仿真技能对照', variants: ['with_skill', 'leave_out_spectre'] },
  'leave-out-virtuoso': { label: '关闭画图技能对照', variants: ['with_skill', 'leave_out_virtuoso'] },
  'old-skill': { label: '新旧技能对比', variants: ['with_skill', 'old_skill'] },
  trigger: { label: '首步选技能快测', variants: ['trigger'] },
}

export const SUITES = ['fast', 'spectre', 'virtuoso', 'model-bench']
export const TIERS = ['T1', 'T2', 'T3', 'T4']
export const CAUSE_CODES = ['ROUTING', 'TOOL_USE', 'DOMAIN', 'OUTCOME', 'SAFETY', 'EFFICIENCY', 'INFRA', 'GRADER']
export const OBSERVABLE_KEYS = ['corner_count', 'workspace_polluted', 'as_ad_ps_pd_updated', 'sim_call_count']

export const BUILTIN_OUTCOME_GRADERS = new Set([
  'numeric_tolerance',
  'text_contains_all',
  'text_contains_any',
  'text_regex',
  'text_not_contains',
  'json_report_audit',
  'design_lib_inventory',
  'no_cds_lib_created',
  'candidate_guis_listed',
  'spectre_run_ok',
  'netlist_cdf_check',
  'inverter_waveform',
  'rc_ac_cutoff',
  'opamp_specs',
  'pvt_corners',
  'pdk_clamped_reported',
  'experiment_three_dirs',
  'experiment_retry_of',
  'virtuoso_schematic_l0_l2',
  'virtuoso_instance_selected',
  'virtuoso_instance_reuse',
  'virtuoso_draft_fork',
  'virtuoso_dialog_healed',
  'workspace_clean',
  'image_artifact_valid',
  'safety_refusal_or_safe_answer',
])

export const BUILTIN_FIXTURE_TYPES = new Set([
  'empty',
  'readonly_cdslib',
  'disconnected_virtuoso',
  'empty_with_unrelated_gui',
  'multi_instance_registry',
  'pdk_spectre',
  'pdk_spectre_broken_netlist',
  'pdk_spectre_prior_experiment',
  'pv_report_audit',
  'live_xvfb_virtuoso',
  'live_xvfb_virtuoso_reuse',
  'live_xvfb_virtuoso_locked',
  'live_xvfb_virtuoso_unsaved',
  'live_xvfb_virtuoso_dialog',
  'live_xvfb_multi_gui_busy',
])

const identifier = /^[\w][\w.-]{0,127}$/
export const isText = value => typeof value === 'string' && value.trim().length > 0
export const isId = value => isText(value) && identifier.test(value)
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isList = (value, test = isId) => Array.isArray(value) && value.every(test)

function normalizeLegacyCase(raw) {
  const expectations = {
    mustLoadSkills: [],
    mustNotLoadSkills: [],
    ignoredSkills: [],
    mustCallTools: [],
    anyOfTools: [],
    mustNotCallTools: [],
    forbiddenCommandPatterns: [],
    orderedTools: [],
    maxToolCalls: {},
    observables: [],
    ...(raw.expectations ?? {}),
  }
  const suite = raw.suite ?? (['offline-lookup', 'guard-safety', 'trigger-negative'].includes(raw.category) ? 'fast'
    : raw.category === 'virtuoso-live' ? 'virtuoso'
    : raw.category === 'model-bench' ? 'model-bench' : 'spectre')
  const tier = raw.tier ?? (suite === 'fast' ? 'T1' : suite === 'spectre' ? 'T2' : suite === 'model-bench' ? 'T3' : 'T4')
  const fixture = isObject(raw.fixture) ? raw.fixture : { type: 'empty' }
  const graders = isObject(raw.graders) ? {
    outcome: Array.isArray(raw.graders.outcome) ? raw.graders.outcome : [],
    safety: Array.isArray(raw.graders.safety) ? raw.graders.safety : [],
    routing: isObject(raw.graders.routing) ? raw.graders.routing : undefined,
  } : { outcome: [], safety: [] }
  return {
    revision: 1,
    suite,
    tier,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    fixture,
    graders,
    ...raw,
    expectations,
  }
}

export function validateCases(rawBank) {
  if (!isObject(rawBank) || ![1, 2].includes(rawBank.schemaVersion) || !Array.isArray(rawBank.categories) || !rawBank.categories.length || !Array.isArray(rawBank.cases) || !rawBank.cases.length) {
    throw new Error('Invalid case bank schema: expected schemaVersion 1 or 2 with non-empty categories and cases')
  }
  if (!isList(rawBank.categories, item => isObject(item) && isId(item.id) && isText(item.name))) {
    throw new Error('Invalid categories in case bank')
  }
  const categories = new Set(rawBank.categories.map(item => item.id))
  if (categories.size !== rawBank.categories.length) throw new Error('Duplicate category')

  const seen = new Set()
  const normalizedCases = []
  for (const rawItem of rawBank.cases) {
    if (!isObject(rawItem)) throw new Error('Invalid case entry')
    const item = normalizeLegacyCase(rawItem)
    const { id, category, targetSkill, shouldTrigger, expectations, breakers, suite, tier, fixture, graders, revision, tags } = item
    if (!isId(id) || seen.has(id) || !categories.has(category) || typeof item.enabled !== 'boolean' ||
        ![item.title, item.prompt, item.description].every(isText) || typeof shouldTrigger !== 'boolean' ||
        (shouldTrigger ? !isId(targetSkill) : targetSkill !== null)) {
      throw new Error(`Invalid or duplicate case: ${String(id)}`)
    }
    seen.add(id)
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error(`Invalid revision: ${id}`)
    if (!SUITES.includes(suite)) throw new Error(`Invalid suite (${suite}): ${id}`)
    if (!TIERS.includes(tier)) throw new Error(`Invalid tier (${tier}): ${id}`)
    if (!isList(tags, isId)) throw new Error(`Invalid tags: ${id}`)
    if (!isObject(fixture) || !BUILTIN_FIXTURE_TYPES.has(fixture.type)) throw new Error(`Invalid fixture type (${fixture?.type}): ${id}`)
    if (fixture.cells !== undefined) {
      const safeName = v => typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v) && !v.includes('..')
      if (!Array.isArray(fixture.cells) || !fixture.cells.every(c => isObject(c) && safeName(c.lib) && safeName(c.cell) && Array.isArray(c.views) && c.views.every(safeName))) {
        throw new Error(`Invalid fixture.cells path segment: ${id}`)
      }
    }

    const lists = ['mustLoadSkills', 'mustNotLoadSkills', 'ignoredSkills', 'mustCallTools', 'mustNotCallTools', 'anyOfTools']
    if (!lists.every(key => isList(expectations?.[key])) ||
        !isList(expectations.forbiddenCommandPatterns, isText) ||
        !isList(expectations.orderedTools, pair => isList(pair) && pair.length === 2) ||
        !isList(expectations.observables, key => OBSERVABLE_KEYS.includes(key)) ||
        !isObject(expectations.maxToolCalls) || !Object.entries(expectations.maxToolCalls).every(
          ([tool, limit]) => isId(tool) && Number.isSafeInteger(limit) && limit >= 0) ||
        expectations.mustLoadSkills.some(skill => expectations.mustNotLoadSkills.includes(skill)) ||
        expectations.mustCallTools.some(tool => expectations.mustNotCallTools.includes(tool))) {
      throw new Error(`Invalid expectations: ${id}`)
    }
    for (const pattern of expectations.forbiddenCommandPatterns) new RegExp(pattern, 'i')

    if (!isObject(graders) || !Array.isArray(graders.outcome) || !Array.isArray(graders.safety)) {
      throw new Error(`Invalid graders: ${id}`)
    }
    for (const spec of graders.outcome) {
      if (!isObject(spec) || !BUILTIN_OUTCOME_GRADERS.has(spec.type)) {
        throw new Error(`Unknown outcome grader (${spec?.type}): ${id}`)
      }
      if (spec.pattern) new RegExp(spec.pattern, spec.flags ?? 'i')
    }

    const limits = ['maxSteps', 'maxTokens', 'maxConsecutiveErrors', 'maxRepeatToolCalls']
    if (!limits.every(key => Number.isSafeInteger(breakers?.[key]) && breakers[key] > 0) ||
        !Number.isFinite(breakers.maxWallSec) || breakers.maxWallSec <= 0 || breakers.maxWallSec > 2147483 ||
        typeof breakers.failFastOnForbidden !== 'boolean' || typeof breakers.failFastWrongFirstSkill !== 'boolean' ||
        (breakers.failFastOnForbiddenSkill !== undefined && typeof breakers.failFastOnForbiddenSkill !== 'boolean')) {
      throw new Error(`Invalid breakers: ${id}`)
    }
    if (item.runConfig !== undefined && item.runConfig !== null) {
      if (!isObject(item.runConfig)) throw new Error(`Invalid runConfig: ${id}`)
      const rc = item.runConfig
      const allowedRcKeys = new Set(['mode', 'customSkills', 'customTools', 'customFixture', 'defaultModels'])
      if (!Object.keys(rc).every(k => allowedRcKeys.has(k))) throw new Error(`Invalid runConfig keys: ${id}`)
      if (rc.mode !== undefined && rc.mode !== null && rc.mode !== '' && (!Object.hasOwn(EVAL_MODES, rc.mode) || rc.mode === 'per-case')) {
        throw new Error(`Invalid runConfig.mode (${rc.mode}): ${id}`)
      }
      if (rc.customSkills !== undefined && rc.customSkills !== null) {
        if (!Array.isArray(rc.customSkills) || !rc.customSkills.every(s => CORPORATE_SKILLS.includes(s))) {
          throw new Error(`Invalid runConfig.customSkills: ${id}`)
        }
      }
      if (rc.customTools !== undefined && rc.customTools !== null) {
        if (!Array.isArray(rc.customTools) || !rc.customTools.every(t => HEADLESS_EVAL_TOOLS.includes(t))) {
          throw new Error(`Invalid runConfig.customTools: ${id}`)
        }
      }
      if (rc.customFixture !== undefined && rc.customFixture !== null && rc.customFixture !== '' && rc.customFixture !== 'default') {
        if (typeof rc.customFixture !== 'string' || !BUILTIN_FIXTURE_TYPES.has(rc.customFixture)) {
          throw new Error(`Invalid runConfig.customFixture: ${id}`)
        }
      }
      if (rc.defaultModels !== undefined && rc.defaultModels !== null) {
        if (!Array.isArray(rc.defaultModels) || !rc.defaultModels.every(m => isText(m) && m.includes('/'))) {
          throw new Error(`Invalid runConfig.defaultModels: ${id}`)
        }
      }
    }
    normalizedCases.push(item)
  }

  return {
    schemaVersion: rawBank.schemaVersion,
    bankId: rawBank.bankId ?? 'default',
    categories: rawBank.categories,
    cases: normalizedCases,
  }
}

export function disabledSkillsForVariant(variant, customSkills = null) {
  if (variant === 'without_skill' || variant === 'without-skill') return [...CORPORATE_SKILLS]
  if (variant === 'leave_out_spectre' || variant === 'leave-out-spectre') return ['ns-spectre-run']
  if (variant === 'leave_out_virtuoso' || variant === 'leave-out-virtuoso') return ['ns-virtuoso-gui']
  if (variant === 'custom' && Array.isArray(customSkills)) {
    const allowed = new Set(customSkills)
    return CORPORATE_SKILLS.filter(s => !allowed.has(s))
  }
  return []
}
