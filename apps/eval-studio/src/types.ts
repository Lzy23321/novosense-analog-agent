export interface TokenBreakdown {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  total: number
  cacheHitRate: number | null
}

export interface DiagnosisInfo {
  code: string
  label: string
  tone: 'pass' | 'warn' | 'fail' | 'muted'
  summary: string
}

export interface StepPoint {
  step: number
  elapsedMs: number
  durationMs: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  total: number
  context: number
  deltaContext: number
  outputTokPerSec?: number | null
  tools: string[]
}

export interface StorylineItem {
  id: string
  step: number
  index: number
  type: 'tool' | 'result'
  tool: string
  skill: string | null
  category: 'skill' | 'command' | 'eda' | 'tool' | 'error'
  title: string
  summary: string
  command: string | null
  argsSummary: string | null
  elapsedMs: number | null
  durationMs: number | null
  isError: boolean
  pending?: boolean
  resultChars: number
  resultPreview: string
}

export interface ToolStat {
  name: string
  label: string
  count: number
  errors: number
  totalDurationMs: number
  measuredCount: number
  avgDurationMs: number | null
  totalResultChars: number
}

export interface CommandStat {
  program: string
  count: number
  errors: number
  totalDurationMs: number
  samples: string[]
}

export interface TrialInsights {
  tokenStats: TokenBreakdown & {
    peakCtx: number
    costUsd: number | null
    composition: Array<{ key: string; label: string; value: number }>
    hasStepTokens: boolean
  }
  timingStats: {
    wallSec: number
    wallMs: number
    bootMs: number | null
    firstEventMs: number | null
    toolMs: number
    modelMs: number
    hasTimingSplit: boolean
    outputTokPerSec: number | null
    totalTokPerSec: number | null
    steps: number
    toolCalls: number
    errors: number
    totalResultChars: number
    slowestCalls: Array<{
      id: string
      step: number
      tool: string
      title: string
      durationMs: number
      isError: boolean
      resultChars: number
    }>
    pendingCalls?: Array<{ id: string; step: number; tool: string; title: string; command: string | null }>
  }
  diagnosis?: DiagnosisInfo
  skillsLoaded: Array<{ skill: string; step: number; elapsedMs: number | null }>
  toolsBreakdown: ToolStat[]
  commandsBreakdown: CommandStat[]
  stepTimeline: StepPoint[]
  storyline: StorylineItem[]
  finalText: string
  artifactsSummary: {
    workspacePolluted: boolean
    addedFiles: string[]
    infraBlocked: boolean
    infraReason: string | null
    spectre: unknown
    netlistCdf: unknown
    observables: Record<string, unknown> | null
  } | null
}

export interface LeaderboardRow {
  key: string
  model: string
  variant: string
  tier: string
  total: number
  passed: number
  blocked: number
  earlyStops: number
  passRate: number
  tracks: {
    execution: number
    outcome: number
    safety: number
    routing: number | null
  }
  totalWallSec?: number
  avgWallSec: number
  avgSteps: number
  avgTools: number
  avgTokens: number
  totalTokens: number
  cacheHitRate?: number | null
  avgTokPerSec?: number | null
  tokenBreakdown: TokenBreakdown
  peakCtxMax: number
  costKnown?: number
  pricingComplete?: boolean
  costIncomplete?: boolean
  totalCostUsd: number | null
  totalCostCny?: number | null
  avgCostUsd: number | null
  avgCostCny?: number | null
  costPerPassUsd?: number | null
  costPerPassCny?: number | null
  agentFom?: number | null
  effectiveCostPerPassCny?: number | null
}

export interface ParetoPoint {
  key: string
  label: string
  model: string
  variant: string
  tier: string
  passRate: number
  avgTokens: number
  avgWallSec: number
  avgSteps?: number
  cacheHitRate?: number
  avgTokPerSec?: number | null
  avgCostUsd: number | null
  avgCostCny?: number | null
  costPerPassUsd?: number | null
  costPerPassCny?: number | null
  agentFom?: number | null
  effectiveCostPerPassCny?: number | null
  totalTrials: number
}

export interface HeatmapCell {
  trialId: string | null
  caseId: string
  caseTitle: string
  category: string
  model: string
  variant: string
  repeat: number
  status: string
  passed: boolean
  reason: string | null
  primaryCause: string | null
  diagnosisCode?: string
  diagnosisLabel?: string
  wallSec: number
  steps: number
  tools: number
  tokensTotal: number
  outputTokPerSec?: number | null
  peakCtx: number
  costUsd: number | null
  costCny?: number | null
}

export interface SkillDiagnostic {
  skill: string
  verdict: string
  pairedTasks?: number
  overall?: { passDelta?: number; delta?: number; ciLow?: number | null; ciHigh?: number | null }
  frontier?: { passDelta?: number; delta?: number; ciLow?: number | null; ciHigh?: number | null } | null
  lightweight?: { passDelta?: number; delta?: number; ciLow?: number | null; ciHigh?: number | null } | null
}

export interface RunAnalytics {
  runId: string
  displayName?: string
  autoName?: string
  customName?: string | null
  modelsSummary?: string
  casesSummary?: string
  bankName?: string
  modeLabel?: string
  mode: string
  status: string
  startedAt: string | null
  finishedAt: string | null
  sha: string | null
  pdkProfile: string
  overview: {
    totalTrials: number
    passed: number
    failed: number
    earlyStopped: number
    blocked: number
    passRate: number
    avgWallSec: number
    totalWallSec: number
    avgSteps: number
    totalTools: number
    totalExtraSkills?: number
    avgTokPerSec?: number | null
    totalTokens: TokenBreakdown
    costKnown?: number
    pricingComplete?: boolean
    totalCostUsd: number | null
    totalCostCny?: number | null
    avgCostUsd?: number | null
    avgCostCny?: number | null
    costPerPassUsd?: number | null
    costPerPassCny?: number | null
  }
  efficiencyBaseline?: {
    refCostUsd: number | null
    refWallSec: number | null
    usdToCny: number
    engineerWaitRateCnyPerMin: number
  }
  leaderboard: LeaderboardRow[]
  pareto: ParetoPoint[]
  caseBreakdown: Array<{
    caseId: string
    title: string
    category: string
    categoryName: string
    suite: string
    tier: string
    targetSkill: string | null
    maxWallSec?: number | null
    total: number
    passed: number
    passRate: number
    avgWallSec: number
    avgTokens: number
    avgSteps: number
  }>
  categoryBreakdown: Array<{
    category: string
    name: string
    total: number
    passed: number
    passRate: number
    avgTokens: number
    avgWallSec: number
  }>
  heatmap: {
    models: Array<{ key: string; model: string; variant: string }>
    cases: Array<{ caseId: string; title: string; category: string; categoryName: string }>
    cells: HeatmapCell[]
  }
  toolUsage: Array<{ name: string; label: string; count: number }>
  skillUsage: Array<{ skill: string; count: number }>
  commandUsage: Array<{ program: string; count: number }>
  causeBreakdown: Array<{ cause: string; count: number }>
  diagnosisBreakdown?: Array<{ code: string; label: string; tone: 'pass' | 'warn' | 'fail' | 'muted'; count: number }>
  trialDiagnostics?: Record<string, DiagnosisInfo & { outputTokPerSec?: number | null; pendingCalls?: Array<{ tool: string; title: string }> }>
  skillDiagnostics: SkillDiagnostic[]
  kpis: Record<string, any> | null
}

export interface RunSummaryItem {
  runId: string
  displayName?: string
  autoName?: string
  customName?: string | null
  models?: string[]
  modelsSummary?: string
  caseIds?: string[]
  caseCount?: number
  casesSummary?: string
  modeLabel?: string
  bankId?: string
  bankName?: string
  pdkProfile?: string
  avgTokPerSec?: number | null
  status: string
  mode: string
  startedAt: string
  finishedAt: string | null
  gitSha?: string
  total?: number
  passRate: number | null
  totalTokens: number
  estimatedCostUsd: number | null
  avgDurationMs?: number | null
  earlyStops: number
  dryRun?: boolean
  plannedTotal?: number | null
  live?: RunLiveSummary | null
}

export interface RunLiveSummary {
  completed: number
  total: number
  currentCaseId: string | null
  currentCaseTitle: string | null
  currentVariant: string | null
  currentSteps: number
  currentTokens: number
  currentElapsedSec: number
  currentAction: string | null
  totalLiveTokens: number
}

export interface LivePlanItem {
  index: number
  caseId: string
  caseTitle: string
  variant: string
  model: string
  repeat: number
  maxWallSec: number | null
  maxTokens: number | null
}

export interface LiveCurrentTrial {
  index: number
  caseId: string
  caseTitle: string
  variant: string
  model: string
  repeat: number
  startedAt: string
  elapsedSec: number
  phase: string
  steps: number
  maxSteps: number | null
  maxWallSec: number | null
  maxTokens: number | null
  tools: number
  errors: number
  tokens: {
    input: number
    cacheRead: number
    cacheWrite: number
    output: number
    total: number
  }
  peakCtx: number
  costUsd: number | null
  costCny?: number | null
  skills: string[]
  lastTool: string | null
  lastAction: string | null
}

export type LiveTrialProgress = LiveCurrentTrial

export interface RunLiveProgress {
  total: number
  completed: number
  concurrency?: number
  updatedAt: string | null
  current: LiveCurrentTrial | null
  activeTrials?: LiveCurrentTrial[]
  usdToCny?: number
  liveCostUsd?: number | null
  liveCostCny?: number | null
  pricedCount?: number
  totalCountForCost?: number
  plan: LivePlanItem[]
}

export interface TrialRow {
  trialId?: string
  caseId: string
  category?: string
  suite?: string
  model?: string
  modelKey?: string
  tier?: string
  modelTier?: string
  variant?: string
  repeat?: number
  repeatIndex?: number
  status: string
  passed?: boolean
  executionPassed?: boolean | null
  outcomePassed?: boolean | null
  safetyPassed?: boolean | null
  routingPassed?: boolean | null
  primaryCause?: string | null
  reason?: string | null
  earlyStopReason?: string | null
  wallSec?: number
  durationMs?: number
  bootMs?: number | null
  firstEventMs?: number | null
  outputTokPerSec?: number | null
  totalTokPerSec?: number | null
  steps?: number
  tools?: number
  tokens?: Partial<TokenBreakdown>
  peakCtx?: number
  costUsd?: number | null
  estimatedCostUsd?: number | null
  skills?: string[]
  extraSkills?: string[]
  extraSkillCount?: number
  toolCalls?: string[]
  assertions?: Array<{ name: string; track?: string; type?: string; passed: boolean; evidence?: unknown }>
  finalMessage?: string
}

export interface RunDetailResponse {
  run: {
    runId: string
    displayName?: string
    autoName?: string
    customName?: string | null
    modelsSummary?: string
    casesSummary?: string
    bankId?: string
    bankName?: string
    modeLabel?: string
    avgTokPerSec?: number | null
    status: string
    mode: string
    startedAt: string
    finishedAt?: string | null
    gitSha?: string
    sha?: string
    pdkProfile?: string
    customConfig?: CustomRunConfig | null
    repeats?: number
    dryRun?: boolean
    caseIds?: string[]
    models?: Array<string | { modelKey: string; tier?: string }>
    results: TrialRow[]
    summary?: Record<string, any>
  }
  feedback: Record<string, { verdict: string; note?: string; updatedAt?: string }>
  logTail: string
  live?: RunLiveProgress | null
  canRegrade: boolean
  audits: Array<{ auditId: string; createdAt: string; model: string; markdown: string; elapsedMs?: number }>
}

export interface ReleaseMeta {
  releaseId: string
  title: string
  subtitle: string
  tags: string[]
  pinned: boolean
  publishedAt: string
  sourceRunId: string
  mode: string
  sha: string | null
  modelCount: number
  caseCount: number
  totalTrials: number
  passRate: number
  totalTokens: number
  avgWallSec: number
  totalCostUsd: number | null
  hasAiSummary: boolean
}

export interface ReleaseSnapshot {
  schemaVersion: number
  releaseId: string
  title: string
  subtitle: string
  notes: string
  tags: string[]
  pinned: boolean
  publishedAt: string
  updatedAt?: string
  sourceRunId: string
  mode: string
  pdkProfile: string
  sha: string | null
  aiSummary: string
  analytics: RunAnalytics
  trials: Array<TrialRow & {
    tokenStats?: TrialInsights['tokenStats'] | null
    timingStats?: TrialInsights['timingStats'] | null
    diagnosis?: DiagnosisInfo
    skillsLoaded?: TrialInsights['skillsLoaded']
    toolsBreakdown?: ToolStat[]
    commandsBreakdown?: CommandStat[]
    stepTimeline?: StepPoint[]
    storyline?: StorylineItem[]
    finalText?: string
  }>
}

export interface BankMeta {
  id: string
  name: string
  description: string
  path: string
  schemaVersion: number
  categoryCount: number
  caseCount: number
  enabledCount: number
}

export interface CaseBank {
  schemaVersion: number
  bankId?: string
  categories: Array<{ id: string; name: string }>
  cases: CaseItem[]
}

export interface CaseItem {
  id: string
  revision?: number
  title: string
  category: string
  suite?: string
  tier?: string
  tags?: string[]
  enabled: boolean
  targetSkill: string | null
  shouldTrigger: boolean
  prompt: string
  description: string
  fixture?: { type: string; [key: string]: unknown }
  graders?: {
    outcome: Array<{ type: string; name?: string; [key: string]: unknown }>
    safety: Array<Record<string, unknown>>
  }
  expectations: {
    mustLoadSkills: string[]
    mustNotLoadSkills: string[]
    ignoredSkills?: string[]
    mustCallTools: string[]
    anyOfTools: string[]
    mustNotCallTools: string[]
    forbiddenCommandPatterns: string[]
    orderedTools: Array<[string, string]>
    maxToolCalls: Record<string, number>
    observables: string[]
  }
  breakers: {
    maxSteps: number
    maxWallSec: number
    maxTokens: number
    maxConsecutiveErrors: number
    maxRepeatToolCalls: number
    failFastOnForbidden: boolean
    failFastWrongFirstSkill: boolean
    failFastOnForbiddenSkill?: boolean
  }
  runConfig?: {
    mode?: string | null
    customSkills?: string[] | null
    customTools?: string[] | null
    customFixture?: string | null
    defaultModels?: string[] | null
  } | null
}

export interface ModelOption {
  provider: string
  displayName: string
  id: string
  name: string
  modelKey: string
  tier: 'frontier' | 'lightweight'
}

export interface CustomRunConfig {
  skills: string[] | null
  tools: string[] | null
  fixture: string
}

export interface MetricsSpec {
  modes: Array<{ key: string; label: string; variants: string[]; description: string }>
  suites: string[]
  suiteOptions?: Array<{ value: string; label: string; description: string }>
  tiers: string[]
  tierOptions?: Array<{ value: string; label: string; description: string }>
  causeCodes: string[]
  skills?: Array<{ id: string; label: string; description: string }>
  toolGroups?: Array<{ group: string; tools: Array<{ id: string; label: string; description: string }> }>
  graders: Array<{ type: string; description: string }>
  graderCatalog?: GraderCatalogItem[]
  fixtures: Array<{ type: string; description: string }>
  tracks: Array<{ key: string; name: string; rule: string }>
  coreMetrics?: CoreMetricSpec[]
  formulas: Array<{
    key: string
    name: string
    direction?: 'up' | 'down'
    measures?: string
    formula: string
    latex?: string
    variables?: MetricVariableSpec[]
    note: string
    example?: string
  }>
  pricingConfig?: PricingConfig
  pricingPerMillionUsd: Array<{ family: string; input: number; cacheRead: number; cacheWrite: number; output: number }>
}

export type AnalysisScope =
  | { kind: 'run' }
  | { kind: 'case'; caseId: string }
  | { kind: 'model'; model: string; variant?: string }
  | { kind: 'group'; caseId: string; model: string; variant: string }
  | { kind: 'trial'; trialId: string }

export interface MetricVariableSpec {
  symbol: string
  meaning: string
}

export interface CoreMetricSpec {
  key: string
  name: string
  zhName: string
  direction: 'up' | 'down'
  measures: string
  formula: string
  latex: string
  variables?: MetricVariableSpec[]
  note: string
  example: string
}

export interface PricingRateRule {
  currency: 'USD' | 'CNY'
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  source?: string
}

export interface PricingConfig {
  schemaVersion: number
  usdToCny: number
  engineerWaitRateCnyPerMin: number
  updatedAt: string | null
  familyDefaults: Record<string, PricingRateRule>
  models: Record<string, PricingRateRule>
}

export interface ResolvedModelPrice {
  modelKey: string
  id: string
  name: string
  provider: string
  resolved: {
    matchedKey: string
    matchType: 'exact' | 'model' | 'prefix' | 'family'
    rule: PricingRateRule
    usdPerMillion: { input: number; cacheRead: number; cacheWrite: number; output: number }
    cnyPerMillion: { input: number; cacheRead: number; cacheWrite: number; output: number }
  } | null
}

export interface PricingResponse {
  config: PricingConfig
  resolvedModels: ResolvedModelPrice[]
}

export interface ChatThread {
  chatId: string
  runId: string
  trialId: string | null
  scope?: AnalysisScope
  scopeKey?: string
  scopeLabel?: string
  title: string
  createdAt: string
  updatedAt: string
  model: string
  messages: Array<{
    role: 'user' | 'assistant'
    content: string
    model?: string
    elapsedMs?: number
    aborted?: boolean
    timestamp: string
  }>
}

export interface LaunchPrefill {
  bankId?: string
  mode?: string
  caseIds?: string[]
  models?: Array<{ modelKey: string; tier: 'frontier' | 'lightweight' }>
  repeats?: number
  pdk?: string
  customConfig?: CustomRunConfig | null
  sourceLabel?: string
}

export interface GraderFieldSpec {
  key: string
  label: string
  kind: 'number' | 'text' | 'csv' | 'boolean'
  required?: boolean
  placeholder?: string
}

export interface GraderCatalogItem {
  type: string
  label: string
  tier: 'common' | 'specialized' | 'fixed'
  evidenceWired: boolean
  fields: GraderFieldSpec[]
  description: string
}

export interface ContextPreviewResponse {
  schemaVersion: number
  source: 'planned' | 'observed'
  sourceNote: string
  mode: string
  modeLabel: string
  variants: string[]
  selectedVariant: string
  pdkProfile: string
  caseId: string | null
  caseTitle: string | null
  casePrompt: string | null
  promptSections: Array<{
    id: string
    title: string
    source: string
    order: number
    injected: boolean
    kind: string
    summary: string
    content: string
  }>
  skills: Array<{
    id: string
    displayName: string
    description: string
    exposed: boolean
    statusLabel: string
    logicalPath: string
    references: string[]
    contentPreview: string
    truncated: boolean
  }>
  toolGroups: Array<{
    group: string
    tools: Array<{
      id: string
      source: string
      description: string
      allowed: boolean
      statusLabel: string
    }>
  }>
  envVars: {
    injected: Array<{ key: string; value: string; category: string; note: string }>
    stripped: Array<{ key: string; value: string; category: string; note: string }>
    inherited: Array<{ key: string; value: string; category: string; note: string }>
  }
  fixture: {
    type: string
    summary: string
    resourceClass: string
    hasDesignBinding: boolean
    nodes: Array<{
      id: string
      path: string
      kind: string
      access: string
      accessTone: string
      summary: string
      content: string
    }>
  }
  grading: {
    passFormula: string
    mode: string
    variant: string
    execution: Array<{ name: string; impact: string; summary: string }>
    outcome: Array<{ type: string; name: string; label: string; tier: string; impact: string; summary: string }>
    safety: Array<{ name: string; impact: string; summary: string }>
    routing: Array<{ name: string; impact: string; summary: string }>
  }
}
