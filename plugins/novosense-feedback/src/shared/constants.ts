export const PLUGIN_ID = 'novosense-feedback'
export const API_PREFIX = '/api/novosense-feedback/'
export const DIAGNOSE_SKILL_NAME = 'ns-bug-diagnose'
export const FEEDBACK_COMMAND_NAME = 'feedback'

export const GENERAL_CATEGORIES = ['suggestion', 'feature', 'ux', 'other'] as const
export const BUG_CATEGORIES = ['tool_error', 'eda_sim', 'ai_reasoning', 'skill_prompt', 'ui_ux', 'performance', 'other'] as const
export const QUADRANTS = ['base_bug', 'skill_prompt', 'env_config', 'external_eda', 'none'] as const
export const AI_QUADRANTS = ['base_bug', 'skill_prompt', 'env_config', 'external_eda'] as const
export const TICKET_STATUSES = ['pending', 'confirmed', 'in_progress', 'resolved', 'closed'] as const
export const TICKET_TYPES = ['general', 'bug_ai', 'bug_direct'] as const

export const MAX_TITLE_CHARS = 200
export const MAX_BODY_CHARS = 24_000
export const MAX_EXCERPT_CHARS = 12_000
export const MAX_LOG_TAIL_CHARS = 12_000
export const MAX_REPLY_CHARS = 4_000
export const MAX_TICKET_BYTES = 128 * 1024
export const MAX_TRIAGE_BYTES = 16 * 1024
export const MAX_REQUEST_BYTES = 96 * 1024
export const DRAFT_TTL_MS = 30 * 60 * 1000
export const MAX_PENDING_DRAFTS = 24
export const SUBMIT_RATE_WINDOW_MS = 60_000
export const SUBMIT_RATE_LIMIT = 12

export const TICKET_ID_PATTERN = /^FB-\d{8}-[0-9A-Z]{6,16}$/
