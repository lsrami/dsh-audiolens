/**
 * DSH 地址解析：`dsh-resource://file/session/<sid>/<path>`。
 *
 * 为什么内联实现而不用 `@deepseek-ai/dsh-util-workspace-path` 的 `parseFileAddress`：
 * 那个包在本项目的 `node_modules` 里不存在，作为运行期依赖会让 esbuild 的产物
 * 依赖 DSH 内部包名（external 漂移），而这里只需要 session 形态的地址，
 * 逻辑只有十几行。DSH 自己的编码规则（逐段 encodeURIComponent，再把 %3A 还原为
 * 冒号，以兼容 Windows 盘符）在这里被镜像实现。
 */

/** 会话形态的文件地址。 */
export interface SessionFileAddress {
  readonly sessionId: string
  /** 工作区路径（已解码，`/` 分隔）。 */
  readonly path: string
}

const SESSION_PREFIX = 'dsh-resource://file/session/'

/** 编码单个路径段；与 DSH 的编码器保持一致。 */
export function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/**
 * 解析会话形态的文件地址。
 * @param address - 完整的 `dsh-resource://file/session/…` 地址。
 * @returns 会话 id 与工作区路径；不是会话地址、或缺少路径段时返回 `undefined`。
 */
export function parseSessionFileAddress(address: string): SessionFileAddress | undefined {
  if (!address.startsWith(SESSION_PREFIX)) {
    return undefined
  }
  // 丢掉 query / fragment，与 DSH 的解析保持同构。
  const cut = address.search(/[?#]/)
  const body = cut === -1 ? address.slice(SESSION_PREFIX.length) : address.slice(SESSION_PREFIX.length, cut)
  const segments = body.split('/')
  const [id, ...rest] = segments
  if (id === undefined || id === '' || rest.length === 0) {
    return undefined
  }
  try {
    return {
      sessionId: decodeURIComponent(id),
      path: rest.map(segment => decodeURIComponent(segment)).join('/'),
    }
  } catch {
    // decodeURIComponent 只在畸形 %-序列上抛错：这种地址当作无法解析。
    return undefined
  }
}

/**
 * 标签页 chip 上显示的文件名。
 * @param address - 完整地址。
 * @returns 最后一个路径段的解码结果；无法解析时退化为原地址。
 */
export function fileNameOfAddress(address: string): string {
  const parsed = parseSessionFileAddress(address)
  if (parsed === undefined) {
    return address.slice(address.lastIndexOf('/') + 1)
  }
  const cut = parsed.path.lastIndexOf('/')
  return cut < 0 ? parsed.path : parsed.path.slice(cut + 1)
}
