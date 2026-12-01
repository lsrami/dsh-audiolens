/**
 * 语言选择器（DSH 环境注入；上游在 VS Code 里走 QuickPick 命令）。
 *
 * 上游切换语言 = 改 config.language → 下行 configChanged → applyLanguage()
 * 全界面重渲染（17 种语言 locale 全量在上游 i18n 里）。
 * 我们在 topbarTools 注入一个 <select>，选择即触发同一链路。
 *
 * 不改上游 view.ts：DOM 在 renderShell 之后追加，样式用上游已有的
 * helpMenu 附近控件风格（最小化视觉突兀）。
 */

/** 上游 SUPPORTED_LOCALES 的展示名（顺序与上游 i18n/index.ts 一致）。 */
const LANGUAGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
  { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Deutsch' },
  { value: 'ru', label: 'Русский' },
  { value: 'es', label: 'Español' },
  { value: 'it', label: 'Italiano' },
  { value: 'pt', label: 'Português' },
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'no', label: 'Norsk' },
  { value: 'nl', label: 'Nederlands' },
  { value: 'pl', label: 'Polski' },
  { value: 'tr', label: 'Türkçe' },
  { value: 'vi', label: 'Tiếng Việt' },
]

/**
 * 注入语言选择器。
 *
 * @param root - AudioLens 挂载容器（含 .topbarTools）。
 * @param current - 当前语言（select 初始值）。
 * @param onChange - 用户选择新语言时回调（value 为 LocaleCode 或 'auto'）。
 * @returns 移除函数（React 卸载时清理 DOM）。
 */
export function installLanguageSelect(
  root: HTMLElement,
  current: string,
  onChange: (value: string) => void,
): () => void {
  const tools = root.querySelector('.topbarTools')
  if (!(tools instanceof HTMLElement)) return () => {}

  const select = document.createElement('select')
  select.className = 'secondary langSelect'
  select.title = 'Interface language'
  select.setAttribute('aria-label', 'Interface language')
  for (const { value, label } of LANGUAGES) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    if (value === current) option.selected = true
    select.append(option)
  }
  select.addEventListener('change', () => {
    onChange(select.value)
  })

  // 插在帮助菜单（最后元素）之前，保持帮助 ? 始终收尾。
  const help = tools.querySelector('.helpMenu')
  if (help instanceof HTMLElement) tools.insertBefore(select, help)
  else tools.append(select)

  // 视觉：贴 topbarTools 的次级按钮风格（上游样式表已有 .secondary 类）。
  const style = document.createElement('style')
  style.textContent = `
.shell .langSelect {
  margin-right: 6px;
  padding: 2px 6px;
  font-size: 12px;
  background: transparent;
  color: var(--vscode-foreground, #fff);
  border: 1px solid var(--vscode-panel-border, #333);
  border-radius: 4px;
  cursor: pointer;
}
.shell .langSelect:focus { outline: 1px solid var(--vscode-focusBorder, #4da6ff); }
  `
  document.head.append(style)

  return () => {
    select.remove()
    style.remove()
  }
}
