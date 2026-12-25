export type FeedbackErrorCode =
  | 'errBadRequest'
  | 'errForbidden'
  | 'errNotFound'
  | 'errNotConfigured'
  | 'errStorage'
  | 'errRateLimit'
  | 'errTooLarge'
  | 'errFailed'

export class FeedbackError extends Error {
  constructor(
    readonly code: FeedbackErrorCode,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'FeedbackError'
  }
}

export function codeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

export function codeIs(error: unknown, ...codes: string[]): boolean {
  const code = codeOf(error)
  return code !== undefined && codes.includes(code)
}
