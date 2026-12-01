# AudioLens → DSH 插件：移植规格

> 上游：`https://github.com/SimZhou/vscode-audiolens`，commit `40b4e211920dcb8479c1dd5995b009bcacca1560`（Release 1.12.0），Apache-2.0
> 目标：在 DSH Web GUI 的右侧边栏里查看工作区音频（波形 / 频谱 / 播放 / 选区分析）
> 确认范围（用户 2026-11-29 决定）：**MVP + 第二层；Kaldi wav ark 不做**

---

## 0. 一句话架构

AudioLens 的 **webview 半（6872 行的渲染代码）零框架依赖、零 vscode 导入**，
唯一与 VS Code 耦合的是 `main.ts` 里约 15 行的 `acquireVsCodeApi()` 传输层。
所以移植策略是 **换传输层，不碰渲染层**：

```
上游：  webview(app.ts)  ──postMessage──▶  VS Code 扩展宿主 ──▶ 磁盘
我方：  webview(app.ts)  ──适配器────▶  DSH 客户端 half ──remote.workspaceFiles──▶ 磁盘
                ▲ 原样复用                    ▲ 只写这一层
```

---

## 1. vscode API → DSH 对应物（逐条映射）

映射依据：对上游宿主半实际 grep 出的全部 `vscode.*` 用法（60+ 处）。

| 上游 vscode 用法 | 出现次数 | DSH 对应物 | 处置 |
|---|---|---|---|
| `vscode.Uri` / `Uri.file` / `Uri.parse` / `Uri.joinPath` | 31+13+6+2 | `dsh-resource://file/session/<sid>/<path>` 地址 + `parseFileAddress()` | ✅ 映射 |
| `vscode.workspace.fs` | 9 | `remote.workspaceFiles.readBytes/stat/list` | ✅ 映射 |
| `vscode.workspace.getConfiguration` | 8 | DSH 插件 `Config`（schemastery）+ 客户端 `ctx.config` | ✅ 映射 |
| `vscode.Disposable` | 8 | `ctx.effect(() => disposer)` | ✅ 映射 |
| `vscode.window.showInformationMessage/Warning/Error` | 6+5+3 | 标签页内状态栏（上游 webview 已有 setStatus） | ✅ 映射 |
| `vscode.commands.registerCommand` | 6 | 侧边栏标签类型 + 指南（guide）入口 | ✅ 映射 |
| `vscode.window.registerCustomEditorProvider` | 1 | `ctx.sidebarRightTabs.register()` | ✅ 映射（核心） |
| `vscode.Webview` / `WebviewPanel` | 14+1 | 标签页 body 组件（React 挂载） | ✅ 映射 |
| `vscode.workspace.isTrusted` | 5 | DSH 无对应信任模型 | ⚠️ 恒真（工作区由 DSH 授权） |
| `vscode.window.showSaveDialog` | 3 | 无（DSH 无原生保存对话框插件面） | ❌ 本范围不做 |
| `vscode.window.createStatusBarItem` | 1 | 无全局状态栏插件面 | ❌ 不做 |
| `vscode.languages.registerHoverProvider` | 1 | 无 hover 插件面 | ❌ 不做 |
| `vscode.window.createTerminal` | 1 | 已有 `dsh-tool-terminal` | ❌ 不做 |
| `vscode.env.language` | 3 | `ctx.locale` | ✅ 映射 |
| `vscode.env.openExternal` | 3 | 浏览器链接（Markdown 链接走 browser 标签） | ✅ 映射 |
| Remote SSH 支持 | — | DSH 本身即远程（浏览器↔宿主） | ✅ 天然具备 |

---

## 2. 能力缺口与处置

| # | 缺口 | 事实依据 | 处置 |
|---|---|---|---|
| G1 | **单文件读取上限 32 MB** | `dsh-api-workspace-files` 的 `maxFileBytes` 默认 `32 * 1024 * 1024`；`readBytes` 的 `range` 分块上限 `maxBytes` 默认 2 MB | MVP 靠 `readBytes({range})` 分块拼接，突破 32 MB 上限；≤32 MB 走单次读取 |
| G2 | **压缩格式解码** | 上游对 wav/mp3/flac/ogg 走浏览器原生 `decodeAudioData`（Chromium）；仅 m4a/mp4/aac 及失败时走 ffmpeg | MVP 直接复用浏览器原生解码 → **不需要宿主半 ffmpeg**；m4a 降级为「本范围不支持」 |
| G3 | **raw PCM 参数** | 上游 `protocol.ts` 已定义完整类型（采样率/声道/位深/符号/字节序/起始偏移），解析为纯前端 | ✅ 第二层做，纯前端 |
| G4 | **多通道** | 上游 `numberOfChannels`、逐通道 peaks 均已就绪 | ✅ 第二层做，纯前端 |
| G5 | **Kaldi wav ark** | 上游 `sourceKind: "ark"`、`sourceOffset` | ❌ **用户已明确不做** |
| G6 | **选区导出 WAV** | 上游 `saveStreamedSelectionWav` 等 3 条消息 | ❌ 本范围不做 |
| G7 | **文本内音频路径可点击** | 上游 `audioPathLinks.ts`（460 行 hover/状态栏/解析） | ❌ 本范围不做（DSH 无 hover 插件面） |
| G8 | **开发期 `pnpm add` 报 EPERM** | 实测 `dsh plugin --profile web add file:...` → `Operation not permitted (os error 1)`；硬链接测试正常，属 pnpm 安装链路在 yrfs 上的问题 | 开发用 `--patch` 覆盖层按绝对路径加载（已验证可用）；交付给出安装脚本 |

---

## 3. 明确「不做」清单

- Kaldi wav ark（用户决定）
- 选区导出 WAV / 下载音频
- 文本文件内的音频路径 hover 与链接
- 全局状态栏、hover provider、终端命令
- 17 语言全量（保留上游 i18n 结构，仅按 DSH 语言给 zh-CN / en）
- Remote SSH 专用逻辑（DSH 天然远程）
- `crates/audiolens-core`（上游死代码：TS/构建/发布均未引用，`.vscodeignore` 排除）

---

## 4. 入口与身份（已定）

- **入口**：右侧边栏标签页，`kind = 'audio'`（复用 `ctx.sidebarRightTabs`）
- **kind 匹配**：`*.wav *.mp3 *.flac *.ogg *.opus *.m4a *.aac *.pcm *.raw`
- **priority**：`extension`（默认，外部类型优先于内置查看器）
- **地址**：`dsh-resource://file/session/<sid>/<path>`，用 `parseFileAddress()` 拆出 sessionId 与 path
- **标签 id**：`dsh-audiolens`

---

## 5. 分层与验收

| 层 | 内容 | 验收方式（机械取证） |
|---|---|---|
| L0 熔断关卡 | 客户端 half 能在 GUI 加载 | ✅ 已过：boot graph 有条目、bundle HTTP 200、harness 捕获到 2 个注册 |
| L1 MVP | 波形 + 频谱 + 播放，wav/mp3/flac | ffprobe 交叉核对 + 峰值独立复算 + 真实渲染断言 |
| L2 | raw PCM 参数化 + 多通道分轨 | 与 ffmpeg 同参数转换逐样本比对（容差 0）+ 4 通道不串轨 |
| 验收 | 证据盒三态 + 冻结上游 commit 与源文件哈希 | verifier 独立复算 |

---

## 6. 诚实边界（必须随交付物一并给出）

- **无第三方复现**：证据盒「通过」只等于我写的 verifier 通过。
- **上游是第三方来源**，可作为外部锚点登记；但「上游代码能跑」**不等于**「移植后行为对等」，
  行为对等只能靠逐样本对比取证，不能外推。
- **DSH 当前是 npm 安装而非源码 checkout**：客户端插件热更新（HMR）不可用
  （已核实本机没有 `dev:web` watcher），每次改动需重建 + 刷新页面。
- **安装后需重启 DSH 才生效**，而重启会终断当前会话 —— 时机由用户决定。
- **G1 的 32 MB 上限**：分块可绕过，但超长音频的内存占用是浏览器侧约束，
  超大文件（>512 MB）仍会按上游策略拒绝。
