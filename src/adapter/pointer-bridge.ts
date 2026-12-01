/**
 * Pointer capture 转发器（DSH 环境专用）。
 *
 * 上游 `bindFigureInteraction`（app.ts:5425 附近）的拖选流程：
 *   canvas 上 pointerdown → canvas.setPointerCapture(id)
 *   → 后续 pointermove/pointerup **监听在 window 上**（app.ts: bindFigureInteraction）
 *
 * 在 VS Code webview 里这个组合能工作（webview 的 capture 事件仍派发到 window），
 * 但在 DSH 的普通页面里，Chromium 的 pointer capture 语义是：capture 后事件只
 * target 到 capture 元素，window 上的监听器收不到 pointermove —— 拖选因此
 * 永远无法建立（用户报告的「右键导出没反应」的根因之一：没有 selection 就没有
 * 右键菜单）。
 *
 * 解法：在 window 的 **capture** 阶段监听 pointermove/pointerup/pointercancel，
 * 当存在活动 capture（document.pointerLockElement 之外，用 hasPointerCapture
 * 检查各 canvas）时，把事件克隆派发到 window 的冒泡阶段，使上游的 window 监听器
 * 收到。更稳的做法：直接在 capture 阶段对 window 调 dispatchEvent（同 phase 递归
 * 有风险），改为向 capture 元素之外的 window 重新派发一个合成事件。
 *
 * 最简且正确：把上游绑定的 window 监听器不可改，就在 capture 阶段【先于 capture
 * 语义吞掉事件】手动重放：
 *   window(capture) pointermove → 发现 canvas 正 capture → 用 canvas.dispatchEvent
 *   再派发一个同参数事件（bubbles: true）→ 冒泡路径 canvas→…→window → 上游监听到。
 */

/**
 * 给一次挂载装 pointer 转发。
 *
 * @param root - AudioLens 挂载容器。
 * @returns 卸载函数。
 */
export function installPointerBridge(root: HTMLElement): () => void {
  const canvasOf = (target: EventTarget | null): HTMLCanvasElement | null => {
    return target instanceof HTMLCanvasElement && root.contains(target) ? target : null
  }

  /** 当前是否处于上游的拖选 capture（canvas capture 且 pointer 是主键）。 */
  const capturingCanvas = (): HTMLCanvasElement | null => {
    for (const canvas of root.querySelectorAll('canvas')) {
      const el = canvas as HTMLCanvasElement
      try {
        if (el.hasPointerCapture(1)) return el
      } catch {
        // hasPointerCapture 需要合法 pointerId；非法 id 抛错 → 忽略。
      }
    }
    // 兜底：pointerdown 后 canvas dataset 里没有标记 —— 上游无法配合，只能靠
    // 每次事件检查 target 是否 capture 元素本身。
    return null
  }

  const forward = (event: PointerEvent): void => {
    const canvas = canvasOf(event.target)
    if (canvas === null) return
    // 只在「事件 target 是 canvas 且它正处于 capture」时转发（否则重复派发）。
    try {
      if (!canvas.hasPointerCapture(event.pointerId)) return
    } catch {
      return
    }
    // 合成同参数事件，派发回 canvas，bubbles 使其冒泡到 window 上的上游监听器。
    const replay = new PointerEvent(event.type, {
      bubbles: true,
      composed: true,
      cancelable: event.cancelable,
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      button: event.button,
      buttons: event.buttons,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      isPrimary: event.isPrimary,
      pressure: event.pressure,
      movementX: event.movementX,
      movementY: event.movementY,
    })
    canvas.dispatchEvent(replay)
  }

  const types: Array<'pointermove' | 'pointerup' | 'pointercancel'> = ['pointermove', 'pointerup', 'pointercancel']
  for (const type of types) {
    window.addEventListener(type, forward, true)
  }

  return () => {
    for (const type of types) {
      window.removeEventListener(type, forward, true)
    }
  }
}
