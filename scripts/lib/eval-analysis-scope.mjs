export function normalizeVariantKey(variant) {
  return String(variant ?? 'with_skill').trim().replaceAll('-', '_')
}

function cleanField(val, label, maxLen = 160) {
  if (typeof val !== 'string') {
    throw Object.assign(new Error(`${label} 必须是非空字符串`), { status: 400 })
  }
  const clean = val.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!clean || clean.length > maxLen) {
    throw Object.assign(new Error(`${label} 不能为空且长度不超过 ${maxLen}`), { status: 400 })
  }
  return clean
}

/**
 * Normalize & strictly validate AnalysisScope.
 * Never silently falls back to 'run' when an invalid scope is passed!
 */
export function normalizeAnalysisScope(rawScope = null, legacyTrialId = null) {
  if (rawScope === null || rawScope === undefined) {
    if (legacyTrialId) {
      return { kind: 'trial', trialId: cleanField(String(legacyTrialId), 'trialId', 128) }
    }
    return { kind: 'run' }
  }
  if (typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    throw Object.assign(new Error('分析作用域 (scope) 格式不合法'), { status: 400 })
  }
  const kind = String(rawScope.kind ?? rawScope.type ?? '').trim()
  switch (kind) {
    case 'run':
      return { kind: 'run' }
    case 'case':
      return { kind: 'case', caseId: cleanField(rawScope.caseId, 'scope.caseId', 128) }
    case 'model': {
      const out = { kind: 'model', model: cleanField(rawScope.model, 'scope.model', 160) }
      if (rawScope.variant !== undefined && rawScope.variant !== null && String(rawScope.variant).trim()) {
        out.variant = normalizeVariantKey(cleanField(String(rawScope.variant), 'scope.variant', 64))
      }
      return out
    }
    case 'group':
      return {
        kind: 'group',
        caseId: cleanField(rawScope.caseId, 'scope.caseId', 128),
        model: cleanField(rawScope.model, 'scope.model', 160),
        variant: normalizeVariantKey(cleanField(rawScope.variant, 'scope.variant', 64)),
      }
    case 'trial':
      return { kind: 'trial', trialId: cleanField(rawScope.trialId, 'scope.trialId', 128) }
    default:
      throw Object.assign(new Error(`不支持的分析作用域类型：${kind || '(空)'}`), { status: 400 })
  }
}

export function scopeKeyOf(scope) {
  const s = normalizeAnalysisScope(scope)
  switch (s.kind) {
    case 'run': return 'run'
    case 'case': return `case:${s.caseId}`
    case 'model': return s.variant ? `model:${s.model}::${s.variant}` : `model:${s.model}`
    case 'group': return `group:${s.caseId}::${s.model}::${s.variant}`
    case 'trial': return `trial:${s.trialId}`
  }
}

export function scopeLabelOf(scope, caseTitleMap = null) {
  const s = normalizeAnalysisScope(scope)
  const title = id => (caseTitleMap?.get?.(id) ?? id)
  const shortM = m => {
    const idx = m.indexOf('/')
    return idx >= 0 ? m.slice(idx + 1) : m
  }
  switch (s.kind) {
    case 'run': return '整体批次'
    case 'case': return `题目：${title(s.caseId)}`
    case 'model': return s.variant ? `模型：${shortM(s.model)} (${s.variant})` : `模型：${shortM(s.model)}`
    case 'group': return `分组：${title(s.caseId)} × ${shortM(s.model)} (${s.variant})`
    case 'trial': return `单次试跑：${s.trialId}`
  }
}

export function filterResultsByScope(results = [], scope) {
  const s = normalizeAnalysisScope(scope)
  const rows = Array.isArray(results) ? results : []
  if (s.kind === 'run') return rows
  return rows.filter(r => {
    const model = r.model ?? r.modelKey ?? ''
    const variant = normalizeVariantKey(r.variant)
    if (s.kind === 'case') return r.caseId === s.caseId
    if (s.kind === 'model') return model === s.model && (!s.variant || variant === s.variant)
    if (s.kind === 'group') return r.caseId === s.caseId && model === s.model && variant === s.variant
    if (s.kind === 'trial') return r.trialId === s.trialId
    return false
  })
}
