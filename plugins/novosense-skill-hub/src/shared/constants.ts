export const PLUGIN_ID = 'novosense-skill-hub'
export const ROUTE_PREFIX = 'api/novosense-skill-hub'
export const SKILL_HUB_TAB_ID = 'novosense-skill-hub'

export const CORPORATE_PREFIX = 'ns-'
export const INDEX_SKILL_NAME = 'ns-index'
export const AUTHOR_SKILL_NAME = 'ns-skill-creator-lite'

export const MAX_DESCRIPTION_CHARS = 450
export const MAX_BODY_CHARS = 6000
export const SOFT_REF_WARN_CHARS = 8000
export const MAX_NOTE_CHARS = 300
export const MAX_PACKAGE_BYTES = 2 * 1024 * 1024

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const ALLOWED_SCRIPT_EXTENSIONS = [
  '.py',
  '.sh',
  '.bash',
  '.il',
  '.ils',
  '.tcl',
  '.ocn',
  '.js',
  '.mjs',
  '.cjs',
] as const

export const SKILL_CATEGORIES = [
  { id: 'sim-verify', zh: '仿真与验证', en: 'Simulation & Verification' },
  { id: 'circuit-design', zh: '电路设计', en: 'Circuit Design' },
  { id: 'eda-tool', zh: 'EDA 工具', en: 'EDA Tools' },
  { id: 'layout-phys', zh: '版图物理', en: 'Layout & Physical' },
  { id: 'report-flow', zh: '报告规范', en: 'Reports & Flows' },
  { id: 'script-util', zh: '脚本效率', en: 'Scripts & Utilities' },
] as const

export type SkillCategoryId = (typeof SKILL_CATEGORIES)[number]['id']

export const CATEGORY_SET = new Set<string>(SKILL_CATEGORIES.map(c => c.id))
