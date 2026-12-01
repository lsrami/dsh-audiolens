/**
 * `acquireVsCodeApi()` 的替身。
 *
 * 上游 `app.ts` 的构造签名是
 *   `constructor(private readonly vscode: VsCodeApi, private readonly elements: ViewElements)`
 * 其中 `VsCodeApi` 是 app.ts 内部定义的接口（app.ts:53），只有三个方法：
 *   postMessage(message: WebviewMessage): void
 *   getState(): unknown
 *   setState(state: unknown): void
 *
 * 这里的对象在**结构上**满足该接口，所以上游渲染代码一行都不用改。
 */
import type { WebviewMessage } from '../upstream/shared/protocol.ts'
import type { Transport } from './transport.ts'

/** 与上游 app.ts:53 的 `VsCodeApi` 结构一致的接口。 */
export interface VsCodeApi {
  postMessage(message: WebviewMessage): void
  getState(): unknown
  setState(state: unknown): void
}

/**
 * 把传输层包成上游认识的 `VsCodeApi`。
 *
 * `getState` / `setState` 只落在本模块闭包里：DSH 标签页里没有 webview 级的
 * 「跨销毁保留」语义，状态只活在这个页面的生命周期内即可。
 * @param transport - 该实例独享的消息总线。
 * @returns 满足上游 `VsCodeApi` 的 shim。
 */
export function createVsCodeApiShim(transport: Transport): VsCodeApi {
  let state: unknown

  return {
    postMessage(message: WebviewMessage): void {
      transport.postMessage(message)
    },
    getState(): unknown {
      return state
    },
    setState(next: unknown): void {
      state = next
    },
  }
}
