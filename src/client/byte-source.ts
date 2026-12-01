/**
 * DSH 侧的 `ByteSource` 实现：把 `remote.workspaceFiles` 包成 bridge 认识的最小接口。
 *
 * ⚠️ 归属说明：bridge 只依赖 `ByteSource` 接口，接口本身在 `src/bridge/index.ts`。
 * 这是**本任务提供的一个默认实现**，目的是让客户端入口能真正跑起来；
 * PM 的另一个任务如果写了正式的分块读文件实现，直接替换这个模块即可，
 * bridge 与 adapter 都不需要改。
 */
import type { ByteSource } from '../bridge/index.ts'

/**
 * `remote.workspaceFiles` 的**调用面**（结构化声明，不 import DSH 类型）。
 *
 * 只声明本模块真正用到的方法，所以这份代码不依赖 DSH 包能否被解析。
 */
export interface WorkspaceFilesRemote {
  stat(
    sessionId: string,
    path: string,
    signal: AbortSignal,
  ): Promise<WorkspaceFilesResult<{ readonly bytes?: number }>>
  readBytes(
    sessionId: string,
    path: string,
    options: { readonly range?: { readonly offset?: number; readonly length?: number } },
    signal: AbortSignal,
  ): Promise<WorkspaceFilesResult<{ readonly data: Uint8Array }>>
}

/** `RemoteResult<T>` 的结构（`@deepseek-ai/dsh-typert-protocol` 定义）。 */
export type WorkspaceFilesResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/**
 * 分块读取的窗口大小。
 *
 * `readBytes` 的 `range.length` 上限是宿主配置的 `maxBytes`，其默认值为 2 MB
 * （`dsh-api-workspace-files` → `maxBytes: z.number().default(2 * 1024 * 1024)`）。
 * 取 1 MB 是为了在宿主把该值调低时**仍然成立**；代价是一次全文件读取的 RPC 次数变多，
 * 而 `readAll()` 在 bridge 里只被调用一次（结果被缓存），所以这个代价只付一次。
 */
const RANGE_CHUNK_BYTES = 1024 * 1024

/** 把 Remote 的失败分支转成异常，让 bridge 的 `chunkError` 带上真实原因。 */
function unwrap<T>(result: WorkspaceFilesResult<T>, what: string): T {
  if (result.ok) return result.value
  throw new Error(`${what} failed: ${result.error.code}: ${result.error.message}`)
}

/**
 * 建一个基于 DSH workspace 文件服务的 `ByteSource`。
 *
 * `size()` 是同步的，所以文件大小必须在建对象**之前**由调用方 `stat()` 拿到并传进来。
 *
 * @param remote - `ctx.remote`（只需 `workspaceFiles` 命名空间）。
 * @param sessionId - 标签页地址里的会话 id。
 * @param path - 标签页地址里的工作区路径。
 * @param size - 已 `stat()` 到的文件字节数。
 * @param signal - 标签页生命周期；标签页关闭即取消读。
 * @returns bridge 可用的字节来源。
 */
export function createDshByteSource(
  remote: WorkspaceFilesRemote,
  sessionId: string,
  path: string,
  size: number,
  signal: AbortSignal,
): ByteSource {
  return {
    name: () => path.slice(path.lastIndexOf('/') + 1),
    size: () => size,
    async readAll(): Promise<Uint8Array> {
      if (size <= 0) {
        return new Uint8Array(0)
      }
      // 先按「整文件一次读」试：文件小于宿主 maxFileBytes（默认 32 MB）时只需一次 RPC。
      // 若宿主把上限调低，这次会以 workspace-file/too-large 失败，再退回分块读。
      const whole = await remote.readBytes(sessionId, path, {}, signal)
      if (whole.ok) {
        return whole.value.data
      }
      const target = new Uint8Array(size)
      let offset = 0
      while (offset < size) {
        const length = Math.min(RANGE_CHUNK_BYTES, size - offset)
        const window = unwrap(
          await remote.readBytes(sessionId, path, { range: { offset, length } }, signal),
          `readBytes(${offset}, ${length})`,
        )
        const bytes = window.data
        if (bytes.byteLength === 0) {
          throw new Error(`workspace file read at offset ${offset} returned 0 bytes`)
        }
        const take = Math.min(bytes.byteLength, size - offset)
        target.set(bytes.subarray(0, take), offset)
        offset += take
      }
      return target
    },
  }
}
