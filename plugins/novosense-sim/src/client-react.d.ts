declare module 'react' {
  export type ReactNode = unknown
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactNode
  export function useEffect(effect: () => void | (() => void), deps: readonly unknown[]): void
  export function useRef<T>(initial: T): { current: T }
  export function useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T): T
  export function useState<T>(initialState: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
}
