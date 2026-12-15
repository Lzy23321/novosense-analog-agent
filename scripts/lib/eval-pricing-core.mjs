export const TOKEN_BUCKETS = ['input', 'cacheRead', 'cacheWrite', 'output']
export const VALID_CURRENCIES = new Set(['USD', 'CNY'])

export const BUILTIN_FAMILY_DEFAULTS = {
  deepseek: { currency: 'USD', input: 0.28, cacheRead: 0.028, cacheWrite: 0.28, output: 0.42, source: 'DeepSeek 默认兜底' },
  'claude-opus': { currency: 'USD', input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 25.0, source: 'Claude Opus 默认兜底' },
  claude: { currency: 'USD', input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, source: 'Claude 默认兜底' },
  gemini: { currency: 'USD', input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, source: 'Gemini 默认兜底' },
  gpt: { currency: 'USD', input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, source: 'GPT 默认兜底' },
}

export function getBuiltinPricingConfig() {
  return {
    schemaVersion: 1,
    usdToCny: 7.2,
    engineerWaitRateCnyPerMin: 1.5,
    updatedAt: null,
    familyDefaults: structuredClone(BUILTIN_FAMILY_DEFAULTS),
    models: {},
  }
}

function validateRateRule(rule, label) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw Object.assign(new Error(`${label} 价格项必须是对象`), { status: 400 })
  }
  const currency = String(rule.currency ?? 'USD').toUpperCase()
  if (!VALID_CURRENCIES.has(currency)) {
    throw Object.assign(new Error(`${label} 货币仅支持 USD 或 CNY`), { status: 400 })
  }
  const normalized = { currency }
  for (const key of TOKEN_BUCKETS) {
    const val = Number(rule[key])
    if (!Number.isFinite(val) || val < 0 || val > 100000) {
      throw Object.assign(new Error(`${label}.${key} 必须是 0–100000 的有效数字`), { status: 400 })
    }
    normalized[key] = Number(val.toFixed(6))
  }
  const source = typeof rule.source === 'string'
    ? rule.source.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120)
    : ''
  if (source) normalized.source = source
  return normalized
}

export function validatePricingConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('价目表配置必须是 JSON 对象'), { status: 400 })
  }
  const usdToCny = Number(raw.usdToCny ?? 7.2)
  if (!Number.isFinite(usdToCny) || usdToCny <= 0 || usdToCny > 100) {
    throw Object.assign(new Error('美元兑人民币汇率 (usdToCny) 必须在 0–100 之间'), { status: 400 })
  }
  const engineerWaitRateCnyPerMin = Number(raw.engineerWaitRateCnyPerMin ?? 1.5)
  if (!Number.isFinite(engineerWaitRateCnyPerMin) || engineerWaitRateCnyPerMin < 0 || engineerWaitRateCnyPerMin > 1000) {
    throw Object.assign(new Error('工程师等待折算 (engineerWaitRateCnyPerMin) 必须在 0–1000 之间'), { status: 400 })
  }

  const familyDefaults = {}
  const rawFamilies = raw.familyDefaults && typeof raw.familyDefaults === 'object' && !Array.isArray(raw.familyDefaults)
    ? raw.familyDefaults
    : BUILTIN_FAMILY_DEFAULTS
  for (const [k, v] of Object.entries(rawFamilies)) {
    const key = String(k).trim().toLowerCase()
    if (!key || key.length > 64) {
      throw Object.assign(new Error('家族名称不合法'), { status: 400 })
    }
    familyDefaults[key] = validateRateRule(v, `familyDefaults.${key}`)
  }
  if (Object.keys(familyDefaults).length === 0) {
    Object.assign(familyDefaults, structuredClone(BUILTIN_FAMILY_DEFAULTS))
  }

  const models = {}
  const rawModels = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? raw.models : {}
  for (const [k, v] of Object.entries(rawModels)) {
    const key = String(k).replace(/[\x00-\x1f\x7f]/g, '').trim()
    if (!key || key.length > 160) {
      throw Object.assign(new Error(`模型定价键名不合法：${k}`), { status: 400 })
    }
    models[key] = validateRateRule(v, `models[${key}]`)
  }

  return {
    schemaVersion: 1,
    usdToCny: Number(usdToCny.toFixed(4)),
    engineerWaitRateCnyPerMin: Number(engineerWaitRateCnyPerMin.toFixed(4)),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    familyDefaults,
    models,
  }
}

export function toUsdRates(rule, usdToCny = 7.2) {
  const factor = rule.currency === 'CNY' ? 1 / (usdToCny || 7.2) : 1
  return {
    input: rule.input * factor,
    cacheRead: rule.cacheRead * factor,
    cacheWrite: rule.cacheWrite * factor,
    output: rule.output * factor,
  }
}

export function toCnyRates(rule, usdToCny = 7.2) {
  const factor = rule.currency === 'USD' ? (usdToCny || 7.2) : 1
  return {
    input: rule.input * factor,
    cacheRead: rule.cacheRead * factor,
    cacheWrite: rule.cacheWrite * factor,
    output: rule.output * factor,
  }
}

export function resolveModelPricing(model = '', config = null) {
  const cfg = config ?? getBuiltinPricingConfig()
  const raw = String(model ?? '').trim().replace(/:(?:frontier|lightweight)$/i, '')
  if (!raw) return null
  const lower = raw.toLowerCase()

  const candidates = new Set([lower])
  const firstSlash = lower.indexOf('/')
  if (firstSlash >= 0) {
    const afterFirst = lower.slice(firstSlash + 1)
    if (afterFirst) candidates.add(afterFirst)
    const lastSlash = lower.lastIndexOf('/')
    if (lastSlash > firstSlash) {
      const afterLast = lower.slice(lastSlash + 1)
      if (afterLast) candidates.add(afterLast)
    }
  }

  const modelEntries = Object.entries(cfg.models ?? {})
  for (const [key, rule] of modelEntries) {
    if (key.toLowerCase() === lower) {
      return {
        matchedKey: key,
        matchType: 'exact',
        rule,
        usdPerMillion: toUsdRates(rule, cfg.usdToCny),
        cnyPerMillion: toCnyRates(rule, cfg.usdToCny),
      }
    }
  }
  const sortedCandidates = [...candidates].filter(c => c !== lower).sort((a, b) => b.length - a.length)
  for (const cand of sortedCandidates) {
    for (const [key, rule] of modelEntries) {
      const keyLower = key.toLowerCase()
      const keyBare = keyLower.includes('/') ? keyLower.slice(keyLower.lastIndexOf('/') + 1) : keyLower
      if (keyLower === cand || keyBare === cand) {
        return {
          matchedKey: key,
          matchType: 'model',
          rule,
          usdPerMillion: toUsdRates(rule, cfg.usdToCny),
          cnyPerMillion: toCnyRates(rule, cfg.usdToCny),
        }
      }
    }
  }
  const byLen = [...modelEntries].sort((a, b) => b[0].length - a[0].length)
  for (const [key, rule] of byLen) {
    const keyLower = key.toLowerCase()
    if (keyLower.length >= 4 && (lower.endsWith('/' + keyLower) || [...candidates].some(c => c.startsWith(keyLower)))) {
      return {
        matchedKey: key,
        matchType: 'prefix',
        rule,
        usdPerMillion: toUsdRates(rule, cfg.usdToCny),
        cnyPerMillion: toCnyRates(rule, cfg.usdToCny),
      }
    }
  }
  const familyEntries = Object.entries(cfg.familyDefaults ?? {}).sort((a, b) => b[0].length - a[0].length)
  for (const [family, rule] of familyEntries) {
    if (lower.includes(family.toLowerCase())) {
      return {
        matchedKey: family,
        matchType: 'family',
        rule,
        usdPerMillion: toUsdRates(rule, cfg.usdToCny),
        cnyPerMillion: toCnyRates(rule, cfg.usdToCny),
      }
    }
  }
  return null
}

export function estimateCostFromConfig(tokens = {}, model = '', config = null, pricesOverride = {}) {
  if (!tokens || typeof tokens !== 'object') return { costUsd: null, costCny: null, pricing: null }
  if (tokens.total && !TOKEN_BUCKETS.some(key => tokens[key])) {
    return { costUsd: null, costCny: null, pricing: null }
  }
  const cfg = config ?? getBuiltinPricingConfig()
  const resolved = resolveModelPricing(model, cfg)
  let costUsdRaw = 0
  for (const key of TOKEN_BUCKETS) {
    const rate = pricesOverride[key] ?? resolved?.usdPerMillion?.[key]
    if (rate === undefined && !tokens[key]) continue
    if (rate === undefined) return { costUsd: null, costCny: null, pricing: resolved }
    if (!Number.isFinite(rate) || rate < 0) throw new Error(`Invalid price for ${key}`)
    costUsdRaw += (tokens[key] ?? 0) * rate
  }
  const costUsd = costUsdRaw / 1_000_000
  const costCny = costUsd * (cfg.usdToCny || 7.2)
  return { costUsd, costCny, pricing: resolved }
}
