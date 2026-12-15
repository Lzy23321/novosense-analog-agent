import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  BUILTIN_FAMILY_DEFAULTS,
  TOKEN_BUCKETS,
  VALID_CURRENCIES,
  estimateCostFromConfig,
  getBuiltinPricingConfig,
  resolveModelPricing as resolveModelPricingCore,
  toCnyRates,
  toUsdRates,
  validatePricingConfig,
} from './eval-pricing-core.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../..')
export const DEFAULT_PRICING_PATH = path.join(repoRoot, 'config/eval-pricing.json')
export {
  BUILTIN_FAMILY_DEFAULTS,
  TOKEN_BUCKETS,
  VALID_CURRENCIES,
  getBuiltinPricingConfig,
  toCnyRates,
  toUsdRates,
  validatePricingConfig,
}

export function loadPricingConfig(pricingPath = DEFAULT_PRICING_PATH) {
  if (!pricingPath || !fs.existsSync(pricingPath)) {
    return getBuiltinPricingConfig()
  }
  try {
    const stat = fs.lstatSync(pricingPath)
    if (stat.isSymbolicLink() || !stat.isFile()) return getBuiltinPricingConfig()
    const raw = JSON.parse(fs.readFileSync(pricingPath, 'utf8'))
    return validatePricingConfig(raw)
  } catch (err) {
    console.warn('[eval-pricing] fallback to builtin pricing:', err?.message)
    return getBuiltinPricingConfig()
  }
}

export function savePricingConfig(raw, pricingPath = DEFAULT_PRICING_PATH) {
  const normalized = validatePricingConfig(raw)
  normalized.updatedAt = new Date().toISOString()
  fs.mkdirSync(path.dirname(pricingPath), { recursive: true })
  const tmp = `${pricingPath}.${randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o644 })
  fs.renameSync(tmp, pricingPath)
  return normalized
}

export function resolveModelPricing(model = '', config = null) {
  return resolveModelPricingCore(model, config ?? loadPricingConfig())
}

export function estimateCost(tokens = {}, model = '', config = null, pricesOverride = {}) {
  return estimateCostFromConfig(tokens, model, config ?? loadPricingConfig(), pricesOverride)
}
