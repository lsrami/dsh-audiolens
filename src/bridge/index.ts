/**
 * 应答器（bridge）：实现上游 webview 期望的**宿主半**行为。
 *
 * 上游 VS Code 扩展宿主负责：读文件字节、把压缩格式解码成 PCM、弹保存框。
 * 在 DSH 里这些职责被拆开了 —— 本文件只做 **MVP 必需的那几条**，
 * 并且把「读字节」抽象成注入依赖 `ByteSource`，所以本模块不 import 任何 DSH API，
 * 可以用假 ByteSource 独立测试（见 `test/adapter.test.mjs`）。
 *
 * 协议依据：`src/upstream/shared/protocol.ts`（115 行）。
 */

import { DEFAULT_CHUNK_SIZE } from '../upstream/shared/protocol.ts'
import type {
  AudioLensConfig,
  AudioLensPreferences,
  AudioMetadata,
  ExtensionMessage,
  WebviewMessage,
} from '../upstream/shared/protocol.ts'
import type { Transport } from '../adapter/transport.ts'

/**
 * 字节来源：bridge 对「文件」的全部认知。
 *
 * 真正读文件的代码由宿主侧（DSH 客户端，`remote.workspaceFiles`）实现并注入；
 * bridge 只调这三个方法，所以它能脱离 DSH 被测试。
 */
export interface ByteSource {
  /** 读整个文件，返回字节；实现方负责分块。 */
  readAll(): Promise<Uint8Array>
  /** 文件总字节数。 */
  size(): number
  /** 文件名。 */
  name(): string
}

/** 建应答器时的可选项；除 `source` / `transport` 外都有默认值。 */
export interface BridgeOptions {
  /** 字节来源（必需）。 */
  readonly source: ByteSource
  /** 与 webview 共享的消息总线（必需）。 */
  readonly transport: Transport
  /** 覆盖默认 config；未给的字段用默认值补齐。 */
  readonly config?: Partial<AudioLensConfig>
  /** 初始 preferences。 */
  readonly preferences?: AudioLensPreferences
  /** 覆盖默认 metadata；未给的字段由 `source` 推导。 */
  readonly metadata?: Partial<AudioMetadata>
  /**
   * 每次 webview 发 `updatePreferences` 时回调。
   * bridge 自己只把 preferences 存在内存里（契约允许：状态可只存在于页面生命周期内）；
   * 需要持久化的话由调用方在这个回调里做。
   */
  /**
   * 语言切换回调（语言选择器触发）：value 为 LocaleCode 或 'auto'。
   */
  readonly onLanguageChange?: (value: string) => void
  readonly onPreferences?: (preferences: AudioLensPreferences) => void
  /** 日志出口，默认 `console`。测试可注入一个收集器。 */
  readonly logger?: Pick<Console, 'error' | 'warn' | 'log'>
}

/** 应答器句柄。 */
export interface Bridge {
  /** 当前内存里的 preferences。 */
  getPreferences(): AudioLensPreferences
  /** 当前生效的 config。 */
  getConfig(): AudioLensConfig
  /**
   * 切换界面语言：更新 config.language 并下行 configChanged，
   * 上游 applyLanguage 将全界面重渲染。
   * @param value - LocaleCode（如 zh-CN）或 'auto'。
   */
  setLanguage(value: string): void
  /** 当前下发的 metadata。 */
  getMetadata(): AudioMetadata
  /** 解绑上行订阅；之后不再应答任何消息。 */
  dispose(): void
}

/** MVP 默认 config；上游宿主半的默认值未被复制到 `src/upstream/`，这里是显式选择。 */
const DEFAULT_CONFIG: AudioLensConfig = {
  autoAnalyze: true,
  // 上游策略：超过该值直接拒绝，不尝试载入内存（见 spec/SPEC.md §6）。
  maxFileSizeMB: 512,
  language: 'auto',
  // 语言回退值，由调用方按 DSH 当前 locale 覆盖。
  vscodeLanguage: 'en',
  profileSpectrogram: false,
  analysis: {
    windowFunction: 'hamming',
    fftSize: 512,
    zeroPaddingFactor: 2,
  },
}

/**
 * 取文件后缀（不含点，小写）。
 * @param name - 文件名。
 * @returns 后缀；没有点时返回空串。
 */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 || dot === name.length - 1 ? '' : name.slice(dot + 1).toLowerCase()
}

/** 构造一条「该功能本范围不做」的下行错误说明。 */
function unsupported(method: string): string {
  return `${method} is not implemented in the DSH client face yet (MVP scope).`
}

/**
 * 把一段已就绪的字节作为浏览器下载吐出去（downloadAudio 与选区导出共用）。
 *
 * 上游语义：VS Code `showSaveDialog` + `workspace.fs.writeFile`（用户选位置，宿主写盘）。
 * DSH 客户端半的对等物：`URL.createObjectURL(Blob)` + `<a download>` —— 浏览器
 * 自己弹保存流程，数据经客户端内存。
 *
 * @param bytes - 要下载的完整字节。
 * @param fileName - 下载保存名（含后缀）。
 * @param transport - 用于失败时下行 error 消息。
 * @param logger - 日志出口。
 */
function triggerBrowserDownload(
  bytes: Uint8Array,
  fileName: string,
  transport: Transport,
  logger: Pick<Console, 'error' | 'warn' | 'log'>,
): void {
  try {
    const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'application/octet-stream' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    // 释放 object URL：留一小段延迟确保下载已启动。
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
    logger.log(`[audiolens] download started: ${fileName} (${bytes.byteLength} bytes)`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`[audiolens] download failed: ${message}`)
    transport.deliver({ type: 'error', message: `Download failed: ${message}` })
  }
}

/**
 * downloadAudio 的包装：先从 ByteSource 取字节（readAll 已缓存），再触发下载。
 *
 * @param source - 字节来源（readAll 已被缓存，重复点击不重复读）。
 * @param fileName - 下载保存名（含后缀）。
 * @param transport - 用于失败时下行 error 消息。
 * @param logger - 日志出口。
 */
async function downloadViaBrowser(
  source: ByteSource,
  fileName: string,
  transport: Transport,
  logger: Pick<Console, 'error' | 'warn' | 'log'>,
): Promise<void> {
  try {
    const bytes = await source.readAll()
    triggerBrowserDownload(bytes, fileName, transport, logger)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`[audiolens] download failed: ${message}`)
    transport.deliver({ type: 'error', message: `Download failed: ${message}` })
  }
}

/** 一次选区导出会话：webview 分块上传（writeSelectionWavChunk）期间的累积状态。 */
interface SelectionWavSession {
  /** webview 给出的目标文件名（形如 base_selection_0.00s-1.50s.wav）。 */
  fileName: string
  /** 依序累积的 chunk。 */
  chunks: Uint8Array[]
  /** 下一个期望的 chunkIndex（顺序校验）。 */
  nextIndex: number
  /** 已累积字节数（成品长度）。 */
  totalBytes: number
}

/**
 * 建一个应答器：订阅 webview 上行消息，按协议回下行消息。
 *
 * 支持的：
 *   ready            → bootstrap{config,preferences,metadata}
 *   readChunk        → chunk{requestId,offset,total,bytes} / chunkError
 *   updatePreferences→ 记进内存 + onPreferences 回调
 *   showError        → logger.error
 *   downloadAudio    → 浏览器下载（Blob + <a download>）
 *   requestSelectionWavSave → 直接回 selectionWavSaveReady（无保存框）
 *   writeSelectionWavChunk  → 攒齐全部 chunk 后浏览器下载选区 WAV
 *
 * 仍不支持（发错误/取消消息，保证 webview 里的 Promise 不悬挂）：
 *   prepareStreamedAudio / readStreamedAudioPeaks|Samples|Windows → streamedAudioError
 *     （MVP 走浏览器原生 decodeAudioData，压缩格式全部能解；
 *       m4a/mp4/aac 的 ffmpeg fallback 与大文件流式路径不在客户端半。）
 *   saveStreamedSelectionWav → streamedSelectionWavError
 *     （仅无 audioBuffer 的 streamed 场景会发；见上一条。）
 *
 * 关于 `requestId`：上游 app 在每个 `readStreamedAudio*` 调用点写的是
 * `requestId: 0`，但 `requestStreamedAudio()`（app.ts:3498）在真正 `postMessage`
 * 前会用 `this.requestSeq` **覆盖**它。所以下行必须回**收到的那个 requestId**，
 * 否则 app 的 `pendingStreamedAudioRequests` 查不到条目，Promise 会一直等到
 * 6 分钟超时（`STREAMED_AUDIO_REQUEST_TIMEOUT_MS`）—— 也就是「UI 卡住」。
 *
 * @param options - 字节来源、传输层与可选覆盖。
 * @returns 应答器句柄。
 */
export function createBridge(options: BridgeOptions): Bridge {
  const { source, transport } = options
  const logger = options.logger ?? console

  const config: AudioLensConfig = {
    ...DEFAULT_CONFIG,
    ...options.config,
    analysis: { ...DEFAULT_CONFIG.analysis, ...options.config?.analysis },
  }
  let preferences: AudioLensPreferences = { ...options.preferences }
  const metadata: AudioMetadata = {
    fileName: source.name(),
    uri: '',
    size: source.size(),
    // DSH 的工作区由 DSH 授权，所以恒真（spec/SPEC.md §1：vscode.workspace.isTrusted → 恒真）。
    trusted: true,
    extension: extensionOf(source.name()),
    kind: 'encoded',
    ...options.metadata,
  }

  /**
   * `readAll()` 的缓存。
   *
   * app 的 `readAll()`（app.ts:3469）按 4 MB 分块循环调 `readChunk`，每块都会走到这里；
   * 不缓存的话一个 43 MB 文件会被整读 11 次。缓存的是 Promise 本身，所以并发请求也只读一次。
   */
  let allBytes: Promise<Uint8Array> | undefined
  const readAllOnce = (): Promise<Uint8Array> => {
    allBytes ??= source.readAll()
    return allBytes
  }

  /** 选区导出会话（requestId → 累积状态）。dispose 时整体清空。 */
  const selectionWavSessions = new Map<number, SelectionWavSession>()

  /** 处理 `readChunk`：读字节、切片、回 `chunk`；任何失败都回 `chunkError`。 */
  const handleReadChunk = async (
    message: Extract<WebviewMessage, { type: 'readChunk' }>,
  ): Promise<void> => {
    const { requestId, offset, length } = message
    try {
      const total = source.size()
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
        throw new Error(`Invalid chunk request at offset ${offset} length ${length}.`)
      }
      // app 自己会拒收长度 0 的块（app.ts:3488），所以这里必须先一步报错，
      // 否则它会一直重试到 30 秒超时。
      if (length === 0) {
        throw new Error(`Audio chunk request at offset ${offset} asked for 0 bytes.`)
      }
      if (offset >= total) {
        throw new Error(`Audio chunk request at offset ${offset} is past the end of a ${total}-byte file.`)
      }
      const bytes = await readAllOnce()
      // 夹紧到协议上限与文件尾；app 只要求 bytes.length > 0 且 offset+len <= total。
      const wanted = Math.min(length, DEFAULT_CHUNK_SIZE, total - offset)
      // 必须 copy：subarray 会共享底层 ArrayBuffer，postMessage 出去的是整块的 buffer。
      const slice = bytes.slice(offset, offset + wanted)
      if (slice.byteLength === 0) {
        throw new Error(`Audio chunk request at offset ${offset} produced 0 bytes.`)
      }
      transport.deliver({
        type: 'chunk',
        requestId,
        // app 会核对 chunk.offset === 请求的 offset 且 chunk.total === metadata.size
        // （app.ts:3485），不一致就抛 "file changed"。
        offset,
        total,
        bytes: slice.buffer as ArrayBuffer,
      })
    } catch (error) {
      transport.deliver({
        type: 'chunkError',
        requestId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const handleMessage = (message: WebviewMessage): void => {
    switch (message.type) {
      case 'ready':
        transport.deliver({ type: 'bootstrap', config, preferences, metadata })
        return

      case 'readChunk':
        void handleReadChunk(message)
        return

      case 'updatePreferences':
        preferences = { ...preferences, ...message.preferences }
        options.onPreferences?.(preferences)
        return

      case 'showError':
        logger.error('[audiolens]', message.message)
        return

      case 'prepareStreamedAudio':
      case 'readStreamedAudioPeaks':
      case 'readStreamedAudioSamples':
      case 'readStreamedAudioWindows':
        transport.deliver({
          type: 'streamedAudioError',
          requestId: message.requestId,
          message: unsupported(message.type),
        })
        return

      case 'saveStreamedSelectionWav':
        transport.deliver({
          type: 'streamedSelectionWavError',
          requestId: message.requestId,
          message: unsupported(message.type),
        })
        return

      case 'requestSelectionWavSave':
        // DSH 语义：上游宿主在此弹保存框，确定→Ready / 取消→Canceled。
        // 我们没有保存框：直接回 Ready，让 webview 开始编码并分块发 chunk
        // （chunk 由 writeSelectionWavSave 分支攒齐后浏览器下载）。
        // webview 发来的 fileName（形如 <base>_selection_<start>s-<end>s.wav）
        // 记到会话里供 chunk 阶段使用。
        selectionWavSessions.set(message.requestId, {
          fileName: message.fileName,
          chunks: [],
          nextIndex: 0,
          totalBytes: 0,
        })
        transport.deliver({ type: 'selectionWavSaveReady', requestId: message.requestId })
        return

      case 'downloadAudio':
        // DSH 语义：上游在 VS Code 里弹保存对话框写文件；DSH 客户端半
        // 等价物是浏览器下载。数据已在内存（readAll 缓存），Blob 下载最直接。
        void downloadViaBrowser(source, metadata.fileName, transport, logger)
        return

      case 'writeSelectionWavChunk': {
        // webview 已在客户端完成 WAV 编码（encodeWavAsync），按 SELECTION_WAV_CHUNK_SIZE
        // 分块上传（协议无应答）。我们攒齐全部 chunk 后触发浏览器下载。
        // 乱序/重复 chunk 忽略（上游按 chunkIndex 顺序发，此处防御式处理）。
        const session = selectionWavSessions.get(message.requestId)
        if (session === undefined) {
          // 没有对应会话（Ready 未发过或已被清理）：静默忽略，别让上游卡分块循环。
          logger.warn(`[audiolens] orphan selection chunk for request ${message.requestId}`)
          return
        }
        if (message.chunkIndex !== session.nextIndex) {
          logger.warn(`[audiolens] selection chunk out of order (${message.chunkIndex} != ${session.nextIndex})`)
          selectionWavSessions.delete(message.requestId)
          transport.deliver({
            type: 'error',
            message: 'Selection export failed: chunk stream out of order.',
          })
          return
        }
        const binary = atob(message.bytesBase64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        session.chunks.push(bytes)
        session.totalBytes += bytes.byteLength
        session.nextIndex += 1
        if (message.isLast) {
          selectionWavSessions.delete(message.requestId)
          const complete = new Uint8Array(session.totalBytes)
          let offset = 0
          for (const chunk of session.chunks) {
            complete.set(chunk, offset)
            offset += chunk.byteLength
          }
          triggerBrowserDownload(complete, session.fileName, transport, logger)
        }
        return
      }

      default: {
        // 穷举保护：新增协议消息时会在这里被看见，而不是静默吞掉。
        const unknown = message as { type?: unknown }
        logger.warn(`[audiolens] unhandled webview message: ${String(unknown.type)}`)
      }
    }
  }

  const unsubscribe = transport.onPostMessage(handleMessage)

  return {
    getPreferences: () => preferences,
    getConfig: () => config,
    setLanguage: (value: string) => {
      config.language = value
      options.onLanguageChange?.(value)
      transport.deliver({ type: 'configChanged', config })
    },
    getMetadata: () => metadata,
    dispose: () => {
      selectionWavSessions.clear()
      unsubscribe()
      transport.dispose()
    },
  }
}
