export const CORE_SCHEMA: unknown
export function load(source: string, options: { schema: unknown; maxDepth: number }): unknown
export function dump(data: unknown, options: { schema: unknown; lineWidth: number }): string
