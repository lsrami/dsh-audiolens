/**
 * 传输适配器：把 AudioLens webview 的 postMessage 协议搬到 DSH 的同一页面内。
 *
 * 上游 webview（`src/upstream/webview/app.ts`）只认两条通道：
 *   · 上行：`vscode.postMessage(msg: WebviewMessage)`
 *   · 下行：`window.addEventListener("message", e => app.handleMessage(e.data))`
 *
 * DSH 客户端插件没有 webview，渲染代码和宿主侧代码同处一个页面，
 * 所以这里不做任何跨进程/跨帧投递，只做一个**同页消息总线**：
 *
 *   webview 侧               本模块                  宿主侧（bridge）
 *   postMessage  ───────▶  postMessage()  ──▶ onPostMessage 订阅者（应答器）
 *   app.handleMessage ◀───  onMessage 订阅者  ◀──  deliver()
 *
 * 关键点：`postMessage` 只做「广播给订阅者」，不经手应答逻辑；
 * `deliver` 只做「广播给订阅者（webview）」，不知道消息从哪来。
 * 应答逻辑全部在 `src/bridge/` 里，因此传输层可以独立测试。
 */
import type { ExtensionMessage, WebviewMessage } from '../upstream/shared/protocol.ts'

/** 消息处理函数；允许返回 Promise（应答器是异步的），返回值本身不被使用。 */
export type TransportHandler<T> = (message: T) => void | Promise<void>

/** 同页消息总线。 */
export interface Transport {
  /** webview 上行：把 webview 发出的消息广播给宿主侧订阅者。 */
  postMessage(message: WebviewMessage): void
  /** 宿主下行：把宿主侧构造的消息广播给 webview 订阅者（即 app.handleMessage）。 */
  deliver(message: ExtensionMessage): void
  /**
   * 订阅**下行**消息（webview 侧调用）。
   * @param handler - 收到 ExtensionMessage 时同步调用。
   * @returns 取消订阅函数。
   */
  onMessage(handler: TransportHandler<ExtensionMessage>): () => void
  /**
   * 订阅**上行**消息（宿主侧/应答器调用）。
   *
   * 说明：PM 的任务描述只列了 postMessage / deliver / onMessage 三个方法。
   * 应答器要「监听 webview 说了什么」，在只用那三个方法的接口下没有入口，
   * 因此这里补了第四个方法 onPostMessage。它不改变前三个方法的语义。
   * @param handler - 收到 WebviewMessage 时同步调用。
   * @returns 取消订阅函数。
   */
  onPostMessage(handler: TransportHandler<WebviewMessage>): () => void
  /** 解除全部订阅；之后 postMessage / deliver 变成空操作。 */
  dispose(): void
}

/** 把处理函数的异常收敛到 console，避免一个订阅者打断其余订阅者。 */
function invoke<T>(handler: TransportHandler<T>, message: T, channel: string): void {
  try {
    const result = handler(message)
    if (result && typeof (result as Promise<void>).then === 'function') {
      void (result as Promise<void>).catch((error: unknown) => {
        console.error(`[audiolens] ${channel} handler rejected:`, error)
      })
    }
  } catch (error) {
    console.error(`[audiolens] ${channel} handler threw:`, error)
  }
}

/**
 * 建一个同页消息总线。
 * @returns 新建的传输对象；每个挂载的 AudioLens 实例应当独享一个。
 */
export function createTransport(): Transport {
  const inbound = new Set<TransportHandler<ExtensionMessage>>()
  const outbound = new Set<TransportHandler<WebviewMessage>>()
  let disposed = false

  return {
    postMessage(message: WebviewMessage): void {
      if (disposed) return
      // 复制一份再遍历：处理函数可能在回调里取消订阅。
      for (const handler of [...outbound]) invoke(handler, message, 'outbound')
    },
    deliver(message: ExtensionMessage): void {
      if (disposed) return
      for (const handler of [...inbound]) invoke(handler, message, 'inbound')
    },
    onMessage(handler: TransportHandler<ExtensionMessage>): () => void {
      inbound.add(handler)
      return () => inbound.delete(handler)
    },
    onPostMessage(handler: TransportHandler<WebviewMessage>): () => void {
      outbound.add(handler)
      return () => outbound.delete(handler)
    },
    dispose(): void {
      disposed = true
      inbound.clear()
      outbound.clear()
    },
  }
}
