export const CURRENT_SCHEMA_VERSION = 2

export const CORPORATE_SKILLS = ['ns-spectre-run', 'ns-virtuoso-gui']
export const BUILTIN_IGNORED_SKILLS = new Set(['dsh-builtin', 'skill-creator', 'find-skills', 'ns-analog-canvas'])

export const KNOWN_TOOLS = [
  'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'skill', 'present', 'read_image',
  'spectre_run', 'pdk_netlist_gen', 'virtuoso_design_library',
  'virtuoso_check_connection', 'virtuoso_dismiss_dialog', 'virtuoso_list_instances',
  'virtuoso_ensure_session', 'virtuoso_preflight_cellview',
]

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
        if (!Array.isArray(rc.customTools) || !rc.customTools.every(t => KNOWN_TOOLS.includes(t))) {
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
