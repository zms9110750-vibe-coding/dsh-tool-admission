/**
 * 客户端用的最小 React 类型声明。
 *
 * 这个包没有 `react` / `@types/react` 依赖：运行时由宿主的模块表提供 React，
 * 类型检查用 `tsconfig.client.json` 单独跑。所以这里只声明本项目用到的面，
 * 既不为多一个类型包去改依赖，也不让宿主端的 `tsc` 看见 DOM。
 */

declare module 'react' {
  export function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): any
  export function useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  export function useRef<T>(initial: T): { current: T }
  export function useCallback<T extends (...args: any[]) => unknown>(callback: T, deps: readonly unknown[]): T
  export function useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T): T
}

declare module 'react-dom' {
  export function createPortal(node: unknown, container: Element): any
}

declare namespace JSX {
  interface Element {}
  interface ElementChildrenAttribute {
    children: {}
  }
  interface IntrinsicElements {
    [name: string]: any
  }
}
