/**
 * VS Code → 纯深色主题桥（v2，按用户要求改为固定黑底白字）。
 *
 * v1（映射 --dsw-* 变量）遗留两个问题：
 *   1. 上游 canvas 绘制色经 `cssColor()`（app.ts:6439）从
 *      **getComputedStyle(document.body)** 读取变量 —— 挂载点注入它读不到，
 *      只能落到代码内 fallback（碰巧也是深色，但不受我们控制）。
 *   2. 浮层（settings/headerInfo/pcm/tooltip 等 12 处）用
 *      `color-mix(... 90%, transparent)` + `backdrop-filter: blur` ——
 *      10% 透明会透出底下的频谱图，即用户看到的「透明底色」。
 *
 * v2 策略（用户指定：背景纯黑、字纯白）：
 *   · 变量**同时注入 document.body 与挂载点**（CSS 层叠 + cssColor() 都覆盖）
 *   · 全部用固定深色值（不再跟随 DSH 主题 —— 用户明确要黑）
 *   · 追加一段覆盖 CSS：把 12 个浮层选择器的半透明混合背景
 *     改为不透明纯黑，字号对比度全部拉满
 *
 * 覆盖 CSS 用专门的 `<style id>` 注入且只注一次（与上游 injectStyles 同层的
 * head 末尾，晚于上游样式 → 同名规则胜出）。
 */
/** 覆盖样式只注入一次的标记（head 上的 id）。 */
const OVERRIDE_STYLE_ID = 'audiolens-dsh-override'

/** 覆盖样式：不透明浮层 + 高对比文字。 */
const OVERRIDE_CSS = `
/* ── 浮层不透明化（上游 12 处 color-mix(...,transparent) → 纯黑）────────── */
.shell .secondaryIcon[data-tooltip]::after,
.shell .topPcmPanel #pcmStatus::after,
.shell .wavPcmPanel,
.shell .headerInfoPanel,
.shell .selectionAnalysisPane,
.shell .metricHelp,
.shell .floatingTooltip {
  background: #000000 !important;
  backdrop-filter: none !important;
}
.shell .headerInfoTable tr[data-kind="box"] td {
  background: #0a0a0a !important;
}
.shell .headerInfoTable td {
  border-bottom-color: #333333 !important;
}
.shell .analysisTable td {
  border-top-color: #333333 !important;
}
.shell .helpSection {
  border-bottom-color: #333333 !important;
}

/* ── 字色统一提亮（白/浅灰高对比）──────────────────────────────────────── */
.shell,
.shell .headerInfoPanel,
.shell .wavPcmPanel,
.shell .selectionAnalysisPane,
.shell .metricHelp,
.shell .floatingTooltip,
.shell .secondaryIcon[data-tooltip]::after,
.shell .topPcmPanel #pcmStatus::after {
  color: #ffffff;
}
.shell .headerInfoTable td,
.shell .analysisTable td {
  color: #e8e8e8;
}
.shell .muted,
.shell .headerInfoHeader,
.shell .paneTitle,
.shell .fieldLabel {
  color: #cccccc !important;
}
`

/** v2 固定色板（黑底白字）。 */
const PALETTE = {
  font: 'system-ui, sans-serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fg: '#ffffff',
  fgMuted: '#cccccc',
  fgFaint: '#999999',
  editorBg: '#000000',
  sideBarBg: '#0a0a0a',
  border: '#333333',
  focus: '#4da6ff',
  inputBg: '#111111',
  inputBorder: '#3a3a3a',
  btnBg: '#1f6feb',
  btnFg: '#ffffff',
  btnHover: '#388bfd',
  btn2Bg: '#21262d',
  btn2Fg: '#e6edf3',
  menuBg: '#010409',
  menuSelBg: '#1f6feb',
  chartBlue: '#4da6ff',
  chartOrange: '#f0883e',
  chartGreen: '#3fb950',
  chartRed: '#f85149',
  chartYellow: '#d29922',
  chartPurple: '#bc8cff',
  chartCyan: '#39c5cf',
  chartGray: '#8b949e',
  chartLines: '#e6edf3',
}

/**
 * 安装 v2 主题桥。
 *
 * @param root - AudioLens 挂载容器。
 */
export function installThemeBridge(root: HTMLElement): void {
  // 1) 变量注入两处：body（canvas cssColor() 读这里）+ root（CSS 继承层）
  for (const target of [document.body, root]) {
    const s = target.style
    s.setProperty('--vscode-font-family', PALETTE.font)
    s.setProperty('--vscode-font-size', '13px')
    s.setProperty('--vscode-editor-font-family', PALETTE.mono)
    s.setProperty('--vscode-foreground', PALETTE.fg)
    s.setProperty('--vscode-descriptionForeground', PALETTE.fgMuted)
    s.setProperty('--vscode-editor-background', PALETTE.editorBg)
    s.setProperty('--vscode-sideBar-background', PALETTE.sideBarBg)
    s.setProperty('--vscode-panel-border', PALETTE.border)
    s.setProperty('--vscode-focusBorder', PALETTE.focus)
    s.setProperty('--vscode-input-foreground', PALETTE.fg)
    s.setProperty('--vscode-input-background', PALETTE.inputBg)
    s.setProperty('--vscode-input-border', PALETTE.inputBorder)
    s.setProperty('--vscode-button-foreground', PALETTE.btnFg)
    s.setProperty('--vscode-button-background', PALETTE.btnBg)
    s.setProperty('--vscode-button-hoverBackground', PALETTE.btnHover)
    s.setProperty('--vscode-button-border', 'transparent')
    s.setProperty('--vscode-button-secondaryForeground', PALETTE.btn2Fg)
    s.setProperty('--vscode-button-secondaryBackground', PALETTE.btn2Bg)
    s.setProperty('--vscode-menu-foreground', PALETTE.fg)
    s.setProperty('--vscode-menu-background', PALETTE.menuBg)
    s.setProperty('--vscode-menu-border', PALETTE.border)
    s.setProperty('--vscode-menu-selectionForeground', '#ffffff')
    s.setProperty('--vscode-menu-selectionBackground', PALETTE.menuSelBg)
    s.setProperty('--vscode-list-activeSelectionForeground', '#ffffff')
    s.setProperty('--vscode-list-activeSelectionBackground', PALETTE.menuSelBg)
    s.setProperty('--vscode-notificationsInfoIcon-foreground', PALETTE.chartBlue)
    s.setProperty('--vscode-notificationsWarningIcon-foreground', PALETTE.chartYellow)
    s.setProperty('--vscode-notificationsErrorIcon-foreground', PALETTE.chartRed)
    s.setProperty('--vscode-errorForeground', PALETTE.chartRed)
    s.setProperty('--vscode-editorWarning-foreground', PALETTE.chartYellow)
    s.setProperty('--vscode-testing-iconPassed', PALETTE.chartGreen)
    s.setProperty('--vscode-charts-blue', PALETTE.chartBlue)
    s.setProperty('--vscode-charts-orange', PALETTE.chartOrange)
    s.setProperty('--vscode-charts-green', PALETTE.chartGreen)
    s.setProperty('--vscode-charts-red', PALETTE.chartRed)
    s.setProperty('--vscode-charts-yellow', PALETTE.chartYellow)
    s.setProperty('--vscode-charts-purple', PALETTE.chartPurple)
    s.setProperty('--vscode-charts-cyan', PALETTE.chartCyan)
    s.setProperty('--vscode-charts-gray', PALETTE.chartGray)
    s.setProperty('--vscode-charts-lines', PALETTE.chartLines)
    s.setProperty('--vscode-editorHover-foreground', PALETTE.fg)
    s.setProperty('--vscode-editorWidget-background', PALETTE.menuBg)
    s.setProperty('--vscode-editorWidget-border', PALETTE.border)
    s.setProperty('--vscode-widget-shadow', 'rgba(0, 0, 0, 0.6)')
    s.setProperty('--vscode-editorGutter-background', PALETTE.editorBg)
  }

  // 2) 覆盖 CSS：只注一次，且必须晚于上游样式（head 末尾）
  if (!document.getElementById(OVERRIDE_STYLE_ID)) {
    const style = document.createElement('style')
    style.id = OVERRIDE_STYLE_ID
    style.textContent = OVERRIDE_CSS
    document.head.appendChild(style)
  }
}
