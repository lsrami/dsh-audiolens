/**
 * Canvas 尺寸观察器（DSH 环境专用）。
 *
 * 症状：布局变化（拖侧栏分栏、拖波形/频谱高度、拖行高）后 canvas 的
 * 【位图尺寸】仍是旧值，而 CSS 尺寸（100%×100% 跟随父容器）已变 →
 * 位图被非等比拉伸 → 轴刻度字体变形。Ctrl+滚轮触发 window resize →
 * 上游 redrawVisuals 重设位图 → 恢复（这就是用户看到的「缩放一下就正常」）。
 *
 * 上游依赖 VS Code webview 的 resize 路径全覆盖布局变化；DSH 页面里
 * 侧栏 dock 布局、CSS grid 分栏等变化不产生 window resize —— 需要补
 * ResizeObserver：任何 canvas 显示尺寸变化都触发一次 redraw。
 *
 * 实现要点：
 *   · 观察挂载子树里【所有】canvas 的父容器（wrap），尺寸变化 → 回调
 *   · 回调里只做「调度」而非直接重绘（避免 observe 循环：重绘不改 CSS
 *     尺寸，安全；但 rAF 合并能防抖）
 *   · 上游已有 resizeCanvas（位图=CSS×DPR）—— 我们只需保证变化后
 *     重绘函数被调用
 */

/**
 * 安装 canvas 尺寸观察器。
 *
 * @param root - AudioLens 挂载容器。
 * @param onResize - 任一画布显示尺寸变化后的回调（应触发上游重绘）。
 * @returns 卸载函数。
 */
export function installCanvasResizeObserver(
  root: HTMLElement,
  onResize: () => void,
): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {}

  const observer = new ResizeObserver(entries => {
    // 过滤掉尺寸为 0 的（隐藏中的 tab）：避免无谓重绘。
    const meaningful = entries.some(e => e.contentRect.width > 0 && e.contentRect.height > 0)
    if (!meaningful) return
    onResize()
  })

  // 观察 canvas 的父容器（trackCanvasWrap / plot 容器）：canvas 本身是
  // absolute inset 0，尺寸跟随父容器 —— 观察父容器比观察 canvas 更稳
  // （避免 canvas 位图变化触发 observer 的回环）。
  const observed: HTMLElement[] = []
  const observeAll = () => {
    for (const el of root.querySelectorAll('canvas')) {
      const host = el.parentElement
      if (host instanceof HTMLElement && !observed.includes(host)) {
        observer.observe(host)
        observed.push(host)
      }
    }
  }
  observeAll()

  // 标签页关闭（root 脱离 document）时自动断开。
  const mo = new MutationObserver(() => {
    if (!root.isConnected) {
      observer.disconnect()
      mo.disconnect()
    }
  })
  mo.observe(document.documentElement, { childList: true, subtree: true })

  return () => {
    observer.disconnect()
    mo.disconnect()
  }
}
