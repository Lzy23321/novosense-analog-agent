export const count = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
export const modelId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][\w.:/@+-]{0,159}$/.test(v)
  && !Object.hasOwn(Object.prototype, v) && !/(^|\/)sk-/i.test(v)
export const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
