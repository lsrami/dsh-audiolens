/**
 * dsh-audiolens 客户端半的入口（最终被打包成 `lib/client.js`）。
 *
 * 三件事：
 *   1. 注册 `kind = 'audio'` 的右侧边栏标签类型（地址匹配 + chip 标题）
 *   2. 往 `sidebar.right.pane.tab` 座位注册 body 组件
 *   3. body 组件里把上游 AudioLens 渲染层挂到 ref 节点上，并把 adapter 的传输层
 *      接到 bridge（应答器）上
 *
 * 与 PM 简报的偏差（都基于从 DSH 源码读到的实际契约，见各处注释）：
 *   · `slots.register` 的完整形式是 `ctx.slots.inject(key, () => ctx.slots.register(definition, Component))`，
 *     且注册必须在 `ctx.effect` 内（座位注册绑定到贡献它的插件生命周期）。
 *   · **建桥顺序**：必须先 `createBridge`（订阅上行）再 `mountAudioLens`（发 ready），
 *     否则 ready 广播时没有订阅者，bootstrap 永远不会下发，UI 停在 "Initializing"。
 *   · 上游渲染层通过本模块的 esbuild 打包进同一份产物（`lib/client.js`），
 *     不做第二个 chunk —— 因为它本来就是一个纯浏览器模块图。
 */
import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { createTransport, mountAudioLens, type AudioLensMount, type Transport } from './adapter/index.ts'
import { createBridge, type Bridge, type ByteSource } from './bridge/index.ts'
import { createDshByteSource, type WorkspaceFilesRemote } from './client/byte-source.ts'
import { fileNameOfAddress, parseSessionFileAddress } from './client/file-address.ts'

/** 标签类型与座位 key 共用的实现身份（= 包名）。 */
const AUDIO_ID = 'dsh-audiolens'

/** 本插件依赖的客户端服务。 */
export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles']

/** `kind` 匹配的音频后缀；默认 `priority: 'extension'` 让外部类型优先于内置查看器。 */
const AUDIO_PATTERNS = ['*.wav', '*.wave', '*.mp3', '*.flac', '*.ogg', '*.opus', '*.m4a', '*.aac', '*.pcm', '*.raw'] as const

/**
 * 本插件对 `ctx` 的最小结构化要求。
 *
 * 不 import `@deepseek-ai/cordis` 与各客户端的类型：那是仅类型的依赖，
 * 但本项目内没有对应包可解析，写 `import type` 会把 esbuild 引向不存在的说明符。
 */
interface ClientContext {
  readonly effect: (fn: () => (() => void) | void, label?: string) => unknown
  readonly slots: {
    inject: (key: string, cb: () => unknown) => unknown
    register: (definition: Record<string, unknown>, component: unknown) => () => void
  }
  readonly sidebarRightTabs: {
    register: (definition: Record<string, unknown>) => () => void
  }
  readonly remote: WorkspaceFilesRemote
}

/** `sidebar.right.pane.tab` 座位注入给 body 的属性。 */
interface AudioBodyProps {
  /** 框架 standard props：本座位是 session 作用域，所以带会话 id。 */
  readonly sessionId: string
  /** 座位 `hookContext: TabHookContext` 提供的读取器（属性名由框架按 hook 名生成）。 */
  readonly useTabInfo: () => {
    readonly tab: { readonly contentId: string; readonly signal: AbortSignal }
  }
  /** 注册时通过 `inject` 注入的 workspace 文件面。 */
  readonly files: WorkspaceFilesRemote['workspaceFiles']
}

/** 文件大小查询的状态机。 */
type SizeState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'ready'; readonly size: number }
  | { readonly kind: 'failed'; readonly message: string }

/** 从 Remote 的失败分支取出可读消息。 */
function failureText(error: { readonly code: string; readonly message: string }): string {
  return `${error.code}: ${error.message}`
}

/**
 * 标签页 body：`stat` 取文件大小 → 建 ByteSource → 挂载 AudioLens。
 *
 * 为什么需要 `stat`：bridge 的 `ByteSource.size()` 是同步的，而上游 app 用
 * `metadata.size` 预分配 `new Uint8Array(size)` 并核对分块（app.ts:3485），
 * 所以大小必须在挂载前拿到。
 * @param props - 座位框架注入的属性。
 * @returns 承载 AudioLens 外壳的 div，或一条失败提示。
 */
function AudioBody({ useTabInfo, files }: AudioBodyProps): ReactNode {
  const { tab } = useTabInfo()
  const address = tab.contentId
  const signal = tab.signal
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [state, setState] = useState<SizeState>({ kind: 'pending' })

  // 地址变化（同一标签页导航到另一个文件）时重新 stat。
  useEffect(() => {
    const parsed = parseSessionFileAddress(address)
    if (parsed === undefined) {
      setState({ kind: 'failed', message: `Not a session file address: ${address}` })
      return
    }
    let cancelled = false
    setState({ kind: 'pending' })
    // 用地址里的 sessionId，不是 body 自己的 sessionId：标签页可以指向另一个会话的文件。
    void files.stat(parsed.sessionId, parsed.path, signal).then(
      result => {
        if (cancelled) return
        if (!result.ok) {
          setState({ kind: 'failed', message: failureText(result.error) })
          return
        }
        const size = result.value.bytes
        if (typeof size !== 'number') {
          setState({ kind: 'failed', message: `Host reported no size for ${parsed.path}` })
          return
        }
        setState({ kind: 'ready', size })
      },
      (error: unknown) => {
        if (cancelled) return
        setState({ kind: 'failed', message: error instanceof Error ? error.message : String(error) })
      },
    )
    return () => { cancelled = true }
  }, [address, files, signal])

  // 大小就绪后挂载渲染层；卸载时先停应答器再拆渲染层。
  useEffect(() => {
    const host = hostRef.current
    if (host === null || state.kind !== 'ready') return
    const parsed = parseSessionFileAddress(address)
    if (parsed === undefined) return

    const source: ByteSource = createDshByteSource(files, parsed.sessionId, parsed.path, state.size, signal)
    const transport: Transport = createTransport()
    // 顺序要紧：先建桥（订阅上行），再挂载（挂载末尾会发 ready）。
    const bridge: Bridge = createBridge({ source, transport })

    let mounted: AudioLensMount
    try {
      mounted = mountAudioLens(host, transport, {
        // 默认英文（用户决定；language=auto 时上游用 vscodeLanguage，bridge 下发 'en'）。
        language: bridge.getConfig().language,
        onLanguageChange: value => bridge.setLanguage(value),
      })
    } catch (error) {
      // 渲染层初始化失败：把原因写进挂载点，别让整个侧栏白屏。
      const message = error instanceof Error ? error.message : String(error)
      host.textContent = `AudioLens mount failed: ${message}`
      console.error('[audiolens] mount failed:', error)
      bridge.dispose()
      return
    }

    return () => {
      bridge.dispose()
      mounted.dispose()
    }
  }, [address, files, signal, state])

  if (state.kind === 'failed') {
    return createElement('p', { role: 'alert', style: { padding: 16, fontSize: 13, margin: 0 } }, state.message)
  }
  if (state.kind === 'pending') {
    return createElement('p', { role: 'status', style: { padding: 16, fontSize: 13, margin: 0 } }, 'Reading audio file…')
  }
  // 挂载点在 effect 里使用；AudioLens 自己管内部布局，这里只给一个铺满的宿主。
  return createElement('div', {
    ref: hostRef,
    style: { position: 'relative', height: '100%', minHeight: 0, overflow: 'hidden' },
  })
}

/**
 * 插件体。
 *
 * 两阶段注册，与 DSH 自己的标签类型一致：
 *   阶段一 `sidebarRightTabs.register` 说明「这个类型是什么」；
 *   阶段二 `slots.register` 在同一个 `id` 下提供 body。
 * @param ctx - DSH 客户端根上下文。
 */
export function apply(ctx: ClientContext): void {
  console.log('[audiolens] client face loaded')

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: AUDIO_ID,
        kind: 'audio',
        patterns: [...AUDIO_PATTERNS],
        canOpen: (address: string) => parseSessionFileAddress(address) !== undefined,
        title: (address: string) => fileNameOfAddress(address),
      }),
    'audiolens: tab type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: AUDIO_ID,
            // 座位声明里 hooks.tabInfo 会把 `useTabInfo` 作为 props 交给 body。
            inject: () => ({ files: ctx.remote.workspaceFiles }),
          },
          AudioBody,
        ),
      ),
    'audiolens: tab body',
  )
}
