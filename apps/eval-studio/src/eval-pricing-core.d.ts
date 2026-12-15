declare module '@pricing-core' {
  import type { PricingConfig, PricingRateRule, ResolvedModelPrice } from './types'
  export const TOKEN_BUCKETS: readonly ['input', 'cacheRead', 'cacheWrite', 'output']
  export function toUsdRates(rule: PricingRateRule, usdToCny?: number): { input: number; cacheRead: number; cacheWrite: number; output: number }
  export function toCnyRates(rule: PricingRateRule, usdToCny?: number): { input: number; cacheRead: number; cacheWrite: number; output: number }
  export function resolveModelPricing(model: string, config: PricingConfig | null): ResolvedModelPrice['resolved']
  export function estimateCostFromConfig(
    tokens: Record<string, number>,
    model: string,
    config: PricingConfig | null,
  ): { costUsd: number | null; costCny: number | null; pricing: ResolvedModelPrice['resolved'] }
}
