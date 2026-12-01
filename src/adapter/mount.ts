/**
 * 把上游 AudioLens 的渲染层挂到一个已有的 DOM 节点上。
 *
 * 这是 `src/upstream/webview/main.ts` 的等价物（main.ts 是唯一与 vscode 耦合的文件，
 * 我们**不动它**，而是在这里重写同样的四步）：
 *   1. injectStyles()
 *   2. const elements = renderShell(root)
 *   3. new AudioLensApp(shim, elements)
 *   4. 接下行消息 + 发 ready
 *
 * 上游 main.ts 从 `#app` 取根节点并 `throw` 如果不存在；这里改成由调用方传入节点，
 * 因为 DSH 标签页的根节点是 React 渲染出来的，不由 webview HTML 预先写好。
 */
import { AudioLensApp } from '../upstream/webview/app.ts'
import { injectStyles } from '../upstream/webview/styles.ts'
import { renderShell } from '../upstream/webview/view.ts'
import { createTransport, type Transport } from './transport.ts'
import { createVsCodeApiShim } from './vscode-api.ts'
import { installThemeBridge } from './theme-bridge.ts'
import { installKeyboardGate } from './keyboard-gate.ts'
import { installPointerBridge } from './pointer-bridge.ts'
import { installLanguageSelect } from './lang-select.ts'
import { installCanvasResizeObserver } from './canvas-observer.ts'


/**
 * 样式只注入一次。
 *
 * 上游 `injectStyles()` 每次都往 `document.head` 追加一个 `<style>`，在 webview 里
 * 一个页面只跑一次所以无所谓；但 DSH 里同一个标签页被反复打开/关闭会重复追加，
 * 于是在这里加一个模块级开关（不改上游文件）。
 */
let stylesInjected = false

/** 一次挂载的句柄。 */
export interface AudioLensMount {
  /** 上游应用实例，供测试/调试取用。 */
  readonly app: AudioLensApp
  /** 本次挂载使用的传输层。 */
  readonly transport: Transport
  /** 解绑消息订阅并清空挂载点内容；对同一个句柄重复调用是安全的。 */
  dispose(): void
}

/**
 * 在 `root` 内渲染 AudioLens 并接上传输层。
 *
 * 前置条件：`root` **必须已经在 document 里**。上游 `renderShell` 用
 * `query(selector, ctor)`（`src/upstream/webview/dom.ts`）从**全局 document** 取元素，
 * 所以节点没进文档就会抛 `Missing element: #fileMeta`。
 *
 * @param root - 挂载点，通常是 React 组件 ref 拿到的 `<div>`。
 * @param transport - 可选，注入已有传输层（测试用）；不传则新建一个。
 * @returns 挂载句柄。
 */
export function mountAudioLens(
  root: HTMLElement,
  transport: Transport = createTransport(),
  options: { language?: string; onLanguageChange?: (value: string) => void } = {},
): AudioLensMount {
  if (!stylesInjected) {
    injectStyles()
    stylesInjected = true
  }

  // DSH 环境：注入 VS Code → DSH 主题变量映射（bug 1：白底覆盖的修复）。
  installThemeBridge(root)

  const elements = renderShell(root as HTMLDivElement)
  const shim = createVsCodeApiShim(transport)

  // DSH 环境：键盘事件门 v3（包装上游监听器，不动事件传播 —— v2 的
  // stopImmediatePropagation 会连聊天框 Enter 发送一起杀死）。
  // 必须在 new AudioLensApp 【之前】安装：上游在构造函数里注册 window keydown。
  const keyboardGate = installKeyboardGate(root)

  const app = new AudioLensApp(shim, elements)
  // 上游监听器已注册（被守卫包装）：立即恢复原生 addEventListener。
  keyboardGate.release()

  // DSH 环境：语言选择器（上游在 VS Code 里走 QuickPick 命令；这里注入
  // 顶栏 <select>，选择即 onLanguageChange → bridge.setLanguage → configChanged）。
  const removeLangSelect = installLanguageSelect(
    root,
    options.language ?? 'en',
    value => options.onLanguageChange?.(value),
  )

  // DSH 环境：画布尺寸观察器（bug：拖分栏/调高度后 canvas 位图不跟随 →
  // 轴刻度字体拉伸变形；Ctrl+滚轮触发 window resize 才恢复）。
  // 处理：任何画布容器尺寸变化 → 派发 window resize 事件 → 上游自己的
  // resize 处理器跑全套重绘（redrawVisuals + scheduleAnalyze），零私有 API。
  const removeCanvasObserver = installCanvasResizeObserver(root, () => {
    window.dispatchEvent(new Event('resize'))
  })

  // DSH 环境：pointer capture 转发（bug 3：拖选区无法建立 —— Chromium capture
  // 语义下 window 收不到 pointermove，上游拖选依赖 window 监听）。
  const removePointerBridge = installPointerBridge(root)

  const unsubscribe = transport.onMessage(message => {
    void app.handleMessage(message)
  })

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    // 先停音频再拆其余：dispose 时标签页正在播的话必须停（上游监听器
    // 无法解绑，但音频元素随 DOM 移除后 play() 不再有声）。
    pauseAllAudio(root)
    removeLangSelect()
    removeCanvasObserver()
    removePointerBridge()
    unsubscribe()
    transport.dispose()
  }

  try {
    // 上行 ready：宿主侧（bridge）收到后才回 bootstrap。
    transport.postMessage({ type: 'ready' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    root.textContent = `AudioLens initialization failed: ${message}`
    dispose()
    throw error
  }

  return { app, transport, dispose }
}

/**
 * 停掉挂载子树里的全部音频元素。
 *
 * 上游播放经 `elements.audio`（`<audio>`）或 AudioContext 调度；标签页关闭时
 * React 只移除 DOM，音频元素若在播会继续出声（用户报告的 bug 2 后半段）。
 * 这里在 dispose 时对子树内所有 audio/video 调 pause() 并清 src。
 */
function pauseAllAudio(root: HTMLElement): void {
  for (const media of root.querySelectorAll('audio, video')) {
    if (!(media instanceof HTMLMediaElement)) continue
    try {
      media.pause()
      media.removeAttribute('src')
      media.load()
    } catch {
      // 忽略单个元素失败：dispose 不应因媒体状态抛错。
    }
  }
}
