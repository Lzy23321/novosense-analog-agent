declare module 'react' {
  export type ReactNode = unknown
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactNode
  export function useState<T>(initialState: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
}
