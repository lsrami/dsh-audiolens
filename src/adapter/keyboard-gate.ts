/**
 * 键盘事件门 v3（DSH 环境专用，上游不需要）。
 *
 * 上游 `app.ts:2235` 把 keydown 监听器挂到 **全局 window**（匿名，永不可解绑）。
 * 在 VS Code 里 webview 销毁连 window 一起销毁，天然清理；DSH 页面里它和页面同寿。
 *
 * 由此产生的失效场景（本模块职责）：
 *   1. 聊天输入框是 contenteditable，上游 isEditableTarget() 不认 → 打字触发播放。
 *   2. 标签页关闭后上游监听器仍活 → 继续触发。
 *   3. 多次开/关累积多个上游监听器。
 *
 * v1（window capture 拦截 + dispose 移除）→ 关闭后失效。
 * v2（单例 capture + stopImmediatePropagation）→ 新 bug：**杀死了整条事件传播链**，
 *   聊天框的 Enter 发送也被拦（用户报告：回车不再发送消息）。
 *
 * v3 架构：**包装上游注册的监听器本身**，不动事件传播。
 *   mountAudioLens 期间临时替换 window.addEventListener：上游注册 keydown
 *   监听器时，被包一层「焦点守卫」—— 仅当焦点位于本挂载子树（且子树仍在
 *   document、目标非 contenteditable）时才调用原监听器。注册完成后立即
 *   恢复原生 addEventListener（零全局污染）。
 *   守卫持有 root 的弱引用语义：root 从 document 脱离后监听器自动失活
 *   （无需解绑，事件流完全不受影响）。
 */

/** 一个被守卫包装的监听器上下文。 */
interface GuardedEntry {
  /** 挂载点（存活判定用）。 */
  root: HTMLElement
  /** 原监听器。 */
  listener: EventListener
}

/** 页面级守卫注册表（所有曾挂载的 AudioLens 的监听器）。 */
const guarded: GuardedEntry[] = []

/** 上游监听器应看到事件的判定（v3 唯一决策点）。 */
function shouldInvoke(root: HTMLElement, event: KeyboardEvent): boolean {
  // 挂载点已脱离 document（标签页关闭/React 卸载）：上游监听器失活。
  if (!root.isConnected) return false
  // 焦点（事件目标）必须在本挂载子树内：外面的一切（聊天框、其他面板）与
  // AudioLens 无关。
  if (!(event.target instanceof Node) || !root.contains(event.target)) return false
  // 目标是 contenteditable：上游过滤器不认它（上游只认 Input/Select/TextArea/
  // Button），会让空格触发播放 —— 拦。
  const t = event.target
  if (t instanceof HTMLElement) {
    if (t.isContentEditable || t.closest('[contenteditable="true"], [contenteditable=""]') !== null) {
      return false
    }
  }
  return true
}

/**
 * 安装键盘门：包装【接下来注册到 window 的 keydown 监听器】。
 *
 * 必须在 `new AudioLensApp(...)` 之前调用：上游在构造函数的 bindUi 里注册
 * window keydown 监听（app.ts:2235）。调用方注册完毕后应调用返回的 `release`
 * 恢复原生 addEventListener。
 *
 * @param root - 本次挂载的容器。
 * @returns `{ release }` —— 恢复原生 addEventListener（监听器已被包装，永久生效）。
 */
export function installKeyboardGate(root: HTMLElement): { release: () => void } {
  const native = window.addEventListener.bind(window)
  let released = false

  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'keydown' && !released && typeof listener === 'function') {
      const wrapped: EventListener = event => {
        if (shouldInvoke(root, event as KeyboardEvent)) listener(event)
      }
      // 记录 {root, 原监听器}：守卫闭包里用 root 判活。
      // wrapped 持有 root 引用（root 从 DOM 移除后 isConnected=false 自动失活）。
      native('keydown', wrapped, options)
      return
    }
    return native(type as string, listener as EventListenerOrEventListenerObject, options as boolean | AddEventListenerOptions)
  }) as typeof window.addEventListener

  return {
    release: () => {
      if (released) return
      released = true
      window.addEventListener = native
    },
  }
}
