# REMOTE_READ.md —— 客户端插件如何读取工作区文件字节（`remote.workspaceFiles`）

> 调查对象：DSH `0.2.3-alpha.2`，安装于
> `/mnt/workspace/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh`
> 下文所有路径以 `$DSH` 代指该安装目录，`$PKG` 代指 `$DSH/node_modules/@deepseek-ai`。
>
> 配套机械验证：`audiolens-dsh/test/remote-shape.test.mjs`（`node --test`，14/14 通过）
>
> 证据分级：**【真跑】** = 脚本里 `import()` 了 DSH 已编译产物并实际执行；
> **【源码】** = 读取源码/`.d.ts`/README 文本并匹配到行。
> 凡我没有验证到的，一律写「未确认」。

---

## 0. 一句话答案

**50 MB wav 可读，但必须用 `readBytes(..., { range: { offset, length } }, signal)` 分块，
每块 ≤ 2 MiB；单次整文件读取的 32 MiB 上限过不去。**
`range` 路径完全不受 `maxFileBytes` 约束（它根本不读那个配置），所以 50 MB 只要循环 25 次即可；
反过来 `range.length` 超过 2 MiB 会被**拒绝**（不是截断）。详见第 1、6 节与文末结论。

---

## 1. `readBytes` 的精确签名、返回值、失败与上限

### 1.1 宿主实现签名：4 个参数

`$PKG/dsh-api-workspace-files/src/index.ts:296-302`【源码】

```ts
  @Remote
  async readBytes(
    workspaceFileScope: WorkspaceFileScope,
    path: string,
    options: WorkspaceByteReadOptions,
    signal: AbortSignal,
  ): Promise<WorkspaceFileBytes> {
```

- **参数顺序**：`workspaceFileScope` → `path` → `options` → `signal`。
- **`signal`**：在宿主签名里是必填形参，但它在 Typert 描述符里被登记为
  `cancellation: { parameter: 'signal' }`，**不进 args**，因此**客户端侧可选**。
  `$PKG/dsh-api-workspace-files/lib/typert.remote-client.js:361` 区域的描述符里
  `parameters` 只有 3 项（`workspaceFileScopeId`/`path`/`options`）。
  【真跑】测试 1.1 断言 `WorkspaceFiles.prototype.readBytes.length === 4`；测试 1.2 断言描述符
  参数只有 3 项且 `cancellation.parameter === 'signal'`。
- **`workspaceFileScope` → 线上名 `workspaceFileScopeId`**：这是 Typert 的 lookup 改写
  （`src/index.ts:241-250` 注册 `workspaceFileScope` lookup，`wire: 'workspaceFileScopeId'`，
  `wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId'`）。
  所以**客户端调用第一个实参就是 `sessionId: SessionId`**。
  `$PKG/dsh-api-workspace-files/lib/typert.remote-client.d.ts:17`【源码】：

  ```ts
  readBytes: (workspaceFileScopeId: SessionId, path: string, options: WorkspaceByteReadOptions, signal?: AbortSignal) => Promise<RemoteResult<RemoteDecoded<WorkspaceFileBytes>>>
  ```

- **`options` 不可省略（但可以是 `{}`）**。类型上是必填参数，`range`/`baseFile` 才是 optional。
  【真跑】测试 1.2 用描述符自带的 zod codec 实测：
  - `{ sessionId, path, options: {} }` → 通过
  - `{ sessionId, path }`（省略 options）→ **拒绝**，`invalid_type:options`

  所以调用时必须写字面的 `{}`。仓库里三处真实调用全都写了 `{}`：
  `documentpreview/src/client/index.ts:108`、`file-actions/src/client/context-menus.tsx:22`、
  `documentpreview/src/client/html/index.ts:38`。

### 1.2 两个 options 字段的确切类型

`$PKG/dsh-api-workspace-files/src/types.ts:67-81`【源码】

```ts
/** The byte window one `readBytes` returns. Offsets are 0-based. */
export interface WorkspaceByteRange {
  /** First byte of the window. Defaults to 0. */
  readonly offset?: number
  /** Largest number of bytes in the window. Defaults to, and may not exceed, the configured `maxBytes`. */
  readonly length?: number
}

/** Target resolution and optional byte range for one binary file read. */
export interface WorkspaceByteReadOptions {
  /** Byte window; omit to read the complete file under the configured `maxFileBytes` cap. */
  readonly range?: WorkspaceByteRange
  /** Base file, absolute or workspace-relative; resolve the relative target from its directory. */
  readonly baseFile?: string
}
```

- `range.offset` 是 **0-based**，默认 0。
- `range.length` 默认等于 `maxBytes`，且**不得超过** `maxBytes`。
- `baseFile`：把相对 `path` 相对 `baseFile` 所在目录解析（`src/index.ts:304`、`:430-439`）。

### 1.3 返回值：`WorkspaceFileBytes` = stat 三字段 + `{ offset, data, eof }`

`$PKG/dsh-api-workspace-files/src/types.ts:83-94`【源码】

```ts
export interface WorkspaceFileBytes<Data extends Uint8Array = Uint8Array> extends WorkspaceFileStat {
  /** First byte of the window, as requested. */
  readonly offset: number
  /** Native file bytes; empty at or past EOF. */
  readonly data: Data
  /** Whether the window includes the file's last byte. */
  readonly eof: boolean
}
```

`WorkspaceFileStat`（`src/types.ts:25-33`）贡献 `absolutePath`、`version`、`bytes?`。所以完整形状是：

```
{ absolutePath: string, version: string, bytes?: number, offset: number, data: Uint8Array, eof: boolean }
```

- **`data` 的确切类型是 `Uint8Array`，不是 `ArrayBuffer`。**
  类型层：`WorkspaceFileBytes<Data extends Uint8Array = Uint8Array>`（`src/types.ts:87`）。
  线上解码后进一步收敛为 **`Uint8Array<ArrayBuffer>`**：
  `$PKG/dsh-typert-protocol/src/types.ts:336-338`【源码】

  ```ts
  export type RemoteDecoded<Value> = Value extends Uint8Array ? Uint8Array<ArrayBuffer>
  ```

  传输层无 base64：连接层 multipart 把字节还原成 native view，
  `$PKG/dsh-client-connection/src/client/rpc.ts:128`【源码】
  `value: new Uint8Array(await data.arrayBuffer())`。
  【真跑】测试 1.3 用结果 codec 实测：传 `data: new Uint8Array([...])` 通过，
  传 `data: 'AAAA'`（base64 字符串）被拒绝。
  仓库里的真实佐证：`$PKG/dsh-client-ui-file-actions/src/client/context-menus.tsx:24`【源码】

  ```ts
  return new Blob([new Uint8Array(result.value.data)], { type: mediaType })
  ```

  （外面还套一层 `new Uint8Array(...)` 是为了拿到 owned copy，因为返回值本身可能被复用。）

- `eof`：`src/index.ts:309` `const eof = info.size === undefined ? data.length < length : offset + data.length >= info.size`。
  即窗口包含文件最后一字节时为 `true`。
- `bytes` 是**完整文件**大小（`src/types.ts:31` 注释、`src/index.ts:521-527 statOf`），
  不是本次窗口长度。

### 1.4 抛错还是返回 failure frame？

**两者都有，分工明确：业务失败 → `RemoteResult` 的 `error` 分支；只有装配故障才 reject。**

- `$PKG/dsh-typert-protocol/src/types.ts:123-132`【源码】：

  ```ts
  /**
   * What every generated Remote method resolves to. The Remote face itself folds
   * carrier failures into the error branch, so no consumer wraps a call to
   * recover one; only assembly faults (arity, an unmounted method, a missing
   * Context adapter) still reject.
   */
  export type RemoteResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: RemoteFailure }
  ```

- 客户端实现把 carrier 异常与取消也折进 `ok:false`：
  `$PKG/dsh-api-gateway/src/client/index.ts:462` `if (!result.ok) return { ok: false, error: rebuiltFailure(result.error) }`；
  `:833-841` `carrierFailure` → `gateway/internal`；`:843-849` `cancelledFailure` → `gateway/cancelled`。
  只有 `invokeMethod` 在方法卸载时 `throw new Error('client api: Remote method is no longer mounted')`
  （`dsh-api-gateway/src/client/index.ts:403`），以及 arity 不匹配等装配错才真抛。
  【真跑】测试 1.4。
- 所以你的调用必须写成：

  ```ts
  const result = await ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, signal)
  if (!result.ok) { /* result.error.code / result.error.details */ }
  else { /* result.value.data */ }
  ```

### 1.5 错误码全集（`readBytes` 可能遇到的）

域错误码声明在 `$PKG/dsh-api-workspace-files/src/types.ts:206-230`【源码】：

| 错误码 | details | 何时 |
|---|---|---|
| `workspace-file/too-large` | `{ path, limit }` | 窗口或整文件超上限（唯一带 `limit` 的） |
| `workspace-file/not-found` | `{ path }` | 路径不存在 |
| `workspace-file/not-regular-file` | `{ path, kind: 'directory'\|'symlink'\|'other' }` | 目录/符号链接/其他 |
| `workspace-file/outside-workspace` | `{ path }` | 目录列举/监听越界（**不适用于 readBytes**，见下） |
| `workspace-file/not-text` | `{ path }` | 仅 `read`（文本）会出，`readBytes` 不会 |
| `workspace-file/not-directory` | `{ path, kind }` | 仅 `list` |
| `workspace-file/search-failed` | `{}` | 仅 `search` |
| `workspace-file/watch-unsupported` | `{ path }` | 仅 `changes` |

通用码在 `$PKG/dsh-typert-protocol/src/types.ts:103-110`【源码】：`gateway/bad-request`（含 `issues?`）、
`gateway/cancelled`、`gateway/internal`。
另有一条我读到但**未在本任务范围内验证**的：`gateway/lookup-not-found`
（`$PKG/dsh-api-gateway/src/remote-types.ts`/`docs/api-gateway.md` 提及），
冷 Session 无法解析 workspace root 时由 Gateway 返回（`$PKG/dsh-api-workspace-files/README.md:28`）。

注意：`readBytes` **不做工作区包含检查**。`$PKG/dsh-api-workspace-files/README.md:41`【源码】：
*"the service does not impose workspace containment on file reads"*。
它只做 `lstat` 类型闸门（拒绝末端 symlink）与 `stat` 复检（`src/index.ts:501-519 locateFile`）。
绝对路径可以读到工作区外——这一点在设计 AudioLens 时要当作已知的权限面。

### 1.6 `range.length` 超过 `maxBytes`（2 MiB）会怎样

**被拒绝，抛 `workspace-file/too-large`，不会截断。**
`$PKG/dsh-api-workspace-files/src/index.ts:451-466`【源码】：

```ts
  /** Apply the byte-window defaults and cap; a window above the cap is refused, not shortened. */
  private resolveWindow(range: WorkspaceByteRange, path: string): { offset: number; length: number } {
    const offset = range.offset === undefined ? 0 : integerAtLeast(range.offset, 0, 'offset')
    const length = range.length === undefined ? this.config.maxBytes : integerAtLeast(range.length, 1, 'length')
    if (offset + length > Number.MAX_SAFE_INTEGER) {
      throw new RemoteError('gateway/bad-request', 'offset plus length must stay a safe integer', {})
    }
    if (length > this.config.maxBytes) {
      throw new RemoteError(
        'workspace-file/too-large',
        `${length} bytes of "${path}" exceed the ${this.config.maxBytes} byte cap`,
        { path, limit: this.config.maxBytes },
      )
    }
    return { offset, length }
  }
```

要点：
- 上限判据只看 `length`，**`offset` 不参与**（`offset + length` 只用于安全整数检查）。
- 【真跑】测试 1.5 用 fake `this.config` 实跑 `resolveWindow`：
  - `{}` → `{ offset: 0, length: 2097152 }`
  - `{ offset: 100, length: 2097152 }` → 通过
  - `{ length: 2097153 }` → 抛 `workspace-file/too-large`，`details = { path:'a.wav', limit:2097152 }`
  - `{ offset: -1 }` → 抛 `gateway/bad-request`
- README 同款表述：`$PKG/dsh-api-workspace-files/README.md:49`【源码】
  *"a longer window fails with `too-large` instead of arriving shortened"*。
- 底层 fs 也是真的按窗口读，不会先把整文件读进内存：
  `$PKG/dsh-fs-local/src/fsio.ts:460-486 readByteWindow`【源码】用 `createReadStream({ start, end })`。

### 1.7 不传 `range`（读整文件）时上限是 `maxFileBytes` = 32 MB 吗？超过会怎样？

**是。**`$PKG/dsh-api-workspace-files/src/index.ts:296-320`【源码】：

```ts
    const window = options.range === undefined ? undefined : this.resolveWindow(options.range, path)
    const resolved = options.baseFile === undefined ? path : await this.relativePath(workspaceFileScope, options.baseFile, path, signal)
    const { target, info } = await this.locateFile(workspaceFileScope, resolved, signal)
    if (window !== undefined) {
      const { offset, length } = window
      const data = await this.ctx.fs.readByteRange(target, window, signal)
      const eof = info.size === undefined ? data.length < length : offset + data.length >= info.size
      return { ...this.statOf(target, info), offset, data, eof }
    }
    const limit = this.config.maxFileBytes
    const data = await this.ctx.fs.readBytes(target, signal, limit).catch((cause: unknown) => {
      if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'FS_TOO_LARGE') {
        throw new RemoteError('workspace-file/too-large', `"${path}" exceeds the ${limit} byte full-file cap`, { path, limit }, { cause })
      }
      throw cause
    })
    return { ...this.statOf(target, info), offset: 0, data, eof: true }
```

关键两点：
1. **`range` 存在时根本不会读到 `this.config.maxFileBytes`**（`window !== undefined` 分支提前 return）。
   也就是说 32 MiB 上限**只约束整文件读取**，与分块路径无关。
   `$PKG/dsh-api-workspace-files/README.md:51`【源码】明确写了这一点：
   *"`baseFile` and `range` can be combined, and windows remain independent of the complete-file cap."*
2. 超限时底层 `fs.readBytes` 报 `FS_TOO_LARGE`，被翻译成
   `workspace-file/too-large`，`details = { path, limit: maxFileBytes }`。**不是静默截断**
   （`$PKG/dsh-api-workspace-files/README.md:75`：*"larger files fail with `too-large`"*）。
   【真跑】测试 1.6 断言了两个分支的先后顺序与消息文本。

配置默认值见第 5 节。

---

## 2. `stat()` 的签名与返回——能拿到文件大小

**能。** `$PKG/dsh-api-workspace-files/src/index.ts:329-333`【源码】

```ts
  @Remote
  async stat(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<WorkspaceFileStat> {
    const { target, info } = await this.locateFile(workspaceFileScope, path, signal)
    return this.statOf(target, info)
  }
```

客户端签名（`$PKG/dsh-api-workspace-files/lib/typert.remote-client.d.ts:19`）【源码】：

```ts
stat: (workspaceFileScopeId: SessionId, path: string, signal?: AbortSignal) => Promise<RemoteResult<WorkspaceFileStat>>
```

返回 `WorkspaceFileStat`（`src/types.ts:25-33`）【源码】：

```ts
export interface WorkspaceFileStat {
  readonly absolutePath: string
  readonly version: string
  /** Byte size of the complete file, when the backend reports it. */
  readonly bytes?: number
}
```

- **文件大小 = `result.value.bytes`，但它是 optional**（后端不报就没有；本地 fs 会报，
  见 `$PKG/dsh-api-workspace-files/src/index.ts:521-527 statOf` 把 `info.size` 映射成 `bytes`）。
- `version` 是不透明新鲜度令牌，**不要解析**，只用于相等比较（`src/types.ts:29`）。
  AudioLens 应该在分块读取前后各 `stat` 一次，比对 `version` 以发现文件被改写——
  这正是 `documentpreview` 对 Office 做的事：`src/client/office/index.ts:82-92`【源码】先
  `readBytes({range:{offset:0,length:1}})` 取授权与版本，再 `stat` 比对
  `absolutePath`/`version` 不一致就报「文件已变」。
- 【真跑】测试 2 断言 `stat` 描述符参数为 `['workspaceFileScopeId','path']`，
  且结果 codec 接受 `bytes: 52_428_800`（正好 50 MiB）。

---

## 3. 客户端插件如何拿到 `sessionId`

### 3.1 结论（三条路，按推荐度排序）

1. **从标签页地址解析**（`sessionId` 就在 `dsh-resource://file/session/<sessionId>/<path>` 里）。
2. **slot 标准 props 直接给 `sessionId`**（因为 `sidebar.right.pane.tab` 的 `scope: 'session'`）。
3. 不要指望 owner props —— 这个 slot 没有 `owner` 字段。

### 3.2 `sidebar.right.pane.tab` 的确切类型定义

**文件位置**：`$PKG/dsh-client-ui-sidebar-right/src/client/contract/slots.ts:52-64`【源码】

```ts
    /**
     * One tab's body, dispatched with the `id` of the type in force for
     * `tab.kind`. A tab type registers here under its definition's `id` and
     * receives every tab of that kind, in every pane, docked or floating. A kind
     * with no type in force renders the owner's "nothing can view this" notice
     * rather than an empty pane.
     */
    'sidebar.right.pane.tab': {
      kind: 'keyed'
      scope: 'session'
      hookContext: TabHookContext
      inject: SidebarRightTabInjected
    }
```

**它没有 `owner` 字段。**这一点我做了对照验证：同文件里 `sidebar.right.tab.guide.actions`
（`:91`）、`sidebar.right.tab.guide.entry`（`:93-99`，`owner: SidebarRightGuideEntryOwnerProps`）、
`sidebar.right.tab.menu.item`（`:105`）都显式声明了 `owner:`，而 `pane.tab` 没有。
【真跑】测试 3.1 精确切出该 slot 的字面量后断言无 `owner:`，并用 guide.actions 作阳性对照。

**组件实际收到的 props 类型**由三部分拼成（`$DSH/docs/subsystems/slots.md:89-99`【源码】）：

| 来源 | 组件的类型表达式 |
|---|---|
| owner 值 + 标准作用域值 | `PropsRuntime<'sidebar.right.pane.tab'>` |
| 注册时声明的 children | `PropsRenderSlots<S>` |
| 注册 `store` | `PropsStore<H>` |
| 注册 `inject` 工厂 | `InjectFace<I>` |
| 注册 `locale` | `PropsLocale<N>` |

真实例子（最贴近 AudioLens 的写法）：
`$PKG/dsh-client-ui-sidebar-documentpreview/src/client/TextPreview.tsx:50-60`【源码】

```ts
export type TextPreviewProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<...>
  & PropsRenderFactories
  & PropsStore<TextStore>
  & InjectFace<TextPreviewInjected>
  & PropsLocale<'sidebarDocumentPreview'>
```

因为 `scope: 'session'`，`PropsRuntime<'sidebar.right.pane.tab'>` **包含 `sessionId: SessionId`**。
来源：`$PKG/dsh-client-ui-session/src/client/index.ts:148-157`【源码】

```ts
  interface SessionStandardProps {
    /** Current Session lifecycle and control state. */
    useSession: SessionSnapshotSelector
    /** Current Session identity. */
    sessionId: SessionId
    /** Host-computed projection values addressed by projection key. */
    useProjection: UseProjection
    /** Whether the current Peer may call `action` on this Session resource. */
    useAccess: (action: RemoteEndpoint) => boolean
  }
```

`$DSH/docs/subsystems/slots.md:109-121`【源码】的表格也确认：`session` 作用域额外提供
`sessionId`、`useSession`、`useProjection`、`useAccess`，owner 是 `ui-session`。
`ui-session` 通过 `ctx.slots.installScope('session', service.adapter)`
（`$PKG/dsh-client-ui-session/src/client/index.ts:633`）安装该适配器。
【真跑】测试 3.2 断言 `SessionStandardProps` 含 `sessionId`；并断言
`TextPreview` 确实把 `sessionId` 当 prop 解构出来（`TextPreview.tsx:70`）。

### 3.3 但「应该用哪个 `sessionId`」——用地址里的，不是 slot 的

`TextPreview` 虽然拿到了 prop `sessionId`，**读文件时却故意不用它**，而是：
`$PKG/dsh-client-ui-sidebar-documentpreview/src/client/TextPreview.tsx:72-77`【源码】

```ts
  const { tab, panel } = useTabInfo()
  const { getTriggerProps } = useContextMenu()
  const { navigation, signal } = tab
  const meta = useResource<'file'>(tab.contentId)
  const canRead = meta.status !== 'none'
  const file = useMemo(() => hostFileOf(tab.contentId), [tab.contentId])
```

`$PKG/dsh-client-ui-sidebar-documentpreview/src/client/rpc.ts:67-72`【源码】

```ts
export function hostFileOf(address: string): SessionFile {
  const parsed = parseFileAddress(address)
  if (parsed?.scope !== 'session') throw new Error(`ui-sidebar-documentpreview: not a session file address "${address}"`)
  // The address is a string boundary: its id segment is the Session id it names.
  return { sessionId: parsed.sessionId as SessionId, path: parsed.path }
}
```

理由写在 `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/face.ts:1-8`【源码】：

> *The session the read runs under comes from the file's address, not from the slot's
> session: the address is the read's whole authority.*

**为什么这很重要**：标签页可以被另一个 Session 的地址打开（`useTabInfo` 的 `signal`
只在记录消失或插件卸载时 abort，Session 切换不 abort —— `$DSH/docs/subsystems/sidebar-right.md:112`）。
用地址里的 sessionId 才能保证「标签显示哪个文件就读哪个文件」。

### 3.4 `useTabInfo()` 给的 `tab.contentId` 就是地址

- `tab.contentId` 是标签页打开时用的地址原文。
  `$PKG/dsh-client-ui-sidebar-right/src/client/tab-info.ts:35-52`【源码】从
  `useStore(state => state.bySession[sessionId]?.layout)` 取出 `layout.tabs[tabId]` 返回；
  该记录的构造见 `$PKG/dsh-client-ui-sidebar-right/src/client/stores.ts:76-79`【源码】：
  `return { id, kind: initial.kind, title: initial.title, contentId: pageAddress(initial.kind) }`
  （资源标签页的 `contentId` 就是资源地址原文；`$DSH/docs/subsystems/sidebar-right.md:32`：
  *"the registry's claim uses the address verbatim as the record's `contentId`"*）。
- `SidebarRightTabInfo` 的完整形状：`contract/slots.ts:184-209`【源码】（`sidebar` / `panel` / `tab`；
  `tab` = `TabRecord` + `visible`、`navigation`、`signal`、`actions`、`refreshShortcut?`）。
  `UseSidebarRightTabInfo` 类型在 `contract/slots.ts:215`。
- **它不由 `useTabInfo` 的返回值直接给出 `sessionId`**——`SidebarRightTabInfo` 里没有 `sessionId` 字段。
  `sessionId` 是本 tab body 的框架 props（3.2），或从 `tab.contentId` 解析（3.3）。
- `useTabInfo` 怎么进组件：slot 级 `inject` 声明（`contract/slots.ts:217-220`）：

  ```ts
  export interface SidebarRightTabInjected {
    hooks: { tabInfo: SlotHookFactory<'sidebar.right.pane.tab', UseSidebarRightTabInfo> }
  }
  ```

  :54 行末尾的 `inject: SidebarRightTabInjected` 把 `useTabInfo` 送给每一个该 seat 的占用者。

- `TabHookContext`（即 `hookContext`，非 props）声明在
  `$PKG/dsh-client-ui-sidebar-right/src/client/tab-info.ts:10-21`【源码】；
  `tabInfoFactory` 在 `:29-31`，其中 `:30` `const { sessionId } = standard` —— 证明
  `sessionId` 是从**标准 props** 里来的，而 `tabId` 等来自 hookContext。

### 3.5 `useResource` / `parseFileAddress` 的角色

- `useResource<'file'>(tab.contentId)` 只给**元数据**（`WorkspaceFileStat`），
  由 `dsh-api-workspace-files` 的客户端 `file` 资源提供方提供
  （`$PKG/dsh-api-workspace-files/lib/client.js` 里 `createFileResourceProvider`；`inject = ['resources','remote','remote.workspaceFiles']`）。
  它**不搬字节**，但能拿到 `bytes`（文件大小）与 `version`。
- `parseFileAddress` 是纯字符串解析，来自
  `$PKG/dsh-util-workspace-path/src/file-address.ts:89-112`【源码】，同时被
  `@deepseek-ai/dsh-util-workspace-path`（浏览器安全，无 fs 依赖）导出。
  【真跑】测试 4.1 实跑结果：
  - `dsh-resource://file/session/abc//home/x/a.wav` → `{scope:'session', sessionId:'abc', path:'/home/x/a.wav'}`
  - `dsh-resource://file/session/abc/src/notes.txt` → `{scope:'session', sessionId:'abc', path:'src/notes.txt'}`
  - `dsh-resource://file/absolute/home/x/a.wav` → `{scope:'absolute', path:'/home/x/a.wav'}`
  - `dsh-resource://file/session/abc`（无 path）→ `undefined`
  - `file:///home/x/a.wav` → `undefined`
  - `dsh-resource://file/session/abc/%ZZ`（坏转义）→ `undefined`（内部 catch 掉 `URIError`，`:108-111`）
  - 往返：`sessionFileAddress('abc','/home/x/a.wav')` → `dsh-resource://file/session/abc//home/x/a.wav`

---

## 4. `ctx.remote` 在客户端怎么注入：`'remote'` 够不够？

**不够。两个都要写：`inject: ['remote', 'remote.workspaceFiles']`。**

### 4.1 规则出处

`$DSH/docs/api-gateway.md:62`【源码】：

> Dependency declarations belong to the actual caller: only a business package that reads
> `ctx.remote.<namespace>` or `agentCtx.remote.<namespace>` declares **both** `remote` and
> `remote.<namespace>` in its own `inject`

`$DSH/docs/subsystems/typert.md:477`【源码】：

> `ctx.remote` exposes only namespaces contributed by imported `/remote` artifacts.
> `$mount()` installs generated descriptors and concrete methods as one fiber-owned operation.
> **Each namespace is a traced `remote.<namespace>` Cordis child Service** whose lifetime spans
> its mounted methods.

### 4.2 两者区别

| 声明 | 含义 | 缺了会怎样 |
|---|---|---|
| `'remote'` | 客户端 Remote **门面服务**本身（`ctx.remote`，提供 `$mount`/`$on`）。由 `@deepseek-ai/dsh-api-gateway/client` 提供。 | `ctx.remote` 是 `undefined`，整个插件不激活（Cordis inject 不满足） |
| `'remote.workspaceFiles'` | **命名空间子服务**。由 `@deepseek-ai/dsh-client-resources` 之外的那一块——`@deepseek-ai/dsh-api-workspace-files` 的客户端半——通过 `ctx.remote.$mount(...)` 挂载（见 `$PKG/dsh-api-workspace-files/lib/client.js` 的 `TYPERT_REMOTE` 挂载路径与 `docs/subsystems/typert.md:477`）。 | 用 `'remote'` 就能引用 `ctx.remote`，但 `ctx.remote.workspaceFiles` 可能**尚未挂载**；插件不会等它，调用会落到 `gateway/internal`（方法已卸载）或命名空间缺失 |

`$DSH/docs/upgrade-guide/v0.2.1-rc.2/context-menu-services/guide.md:12`【源码】也把
`remote.workspaceFiles` 当作一个需要显式注入的服务：
*"The open-in-app plugin also injects `fileActions`, `sidebarRight`, `sidebarRightTabs`, and `remote.workspaceFiles`."*

### 4.3 仓库里四个真实消费者，无一例外都写了两个

| 包 | inject 声明 | 文件:行 |
|---|---|---|
| `dsh-client-ui-sidebar-documentpreview` | `['slots','locale','sidebarRightTabs','remote','remote.workspaceFiles','configForms','resources','fileDrag']` | `src/client/index.ts:91` |
| `dsh-client-ui-sidebar-files` | `['slots','locale','sidebarRightTabs','sidebarRight','remote','remote.workspaceFiles']` | `src/client/index.ts:64` |
| `dsh-client-ui-open-in-app` | `[...'remote','remote.session','remote.workspaceFiles',...]` | `src/client/index.ts:49` |
| `dsh-client-ui-file-actions` | `ctx.inject(['contextMenus','slots','locale','remote','remote.workspaceFiles','remote.session'], …)` | `src/client/index.ts:29` |

`dsh-api-workspace-files` 自己的客户端半也是 `const inject=['resources','remote','remote.workspaceFiles']`
（`$PKG/dsh-api-workspace-files/lib/client.js`，压缩产物中的 `const inject=[...]`）——
连资源提供方都要显式声明命名空间。

【真跑】测试 6 断言了上述四处声明文本与文档规则句。

**另一个必须写进 `inject` 的**：本插件的 `dsh.client.inject`（package.json 里那个）也应当包含
`@deepseek-ai/dsh-api-workspace-files`，否则客户端加载顺序不保证命名空间已挂载。
对照 `$PKG/dsh-client-ui-sidebar-documentpreview/package.json` 的
`dsh.client.inject` 里含 `"@deepseek-ai/dsh-api-workspace-files"`【源码】。
注意：`audiolens-dsh/package.json` 当前只写了 `@deepseek-ai/dsh-client-ui-sidebar-right`，
**需要补**（这是我要报告的既有缺口，不是我改的）。

---

## 5. 默认上限的确切数字

`$PKG/dsh-api-workspace-files/src/index.ts:218-230`【源码】

```ts
  static Config: z<Config> = z.object({
    maxBytes: z.number().step(1).min(1).default(2 * 1024 * 1024),
    maxFileBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER - 1).default(32 * 1024 * 1024),
    maxLines: z.number().step(1).min(1).default(5000),
    maxEntries: z.number().step(1).min(1).default(2000),
    ...
```

【真跑】测试 5 实际执行 `WorkspaceFiles.Config({})`：

```
maxBytes      = 2097152    (2 MiB)
maxFileBytes  = 33554432   (32 MiB)
maxLines      = 5000
maxEntries    = 2000
```

README 配置表同款：`$PKG/dsh-api-workspace-files/README.md:74-75`【源码】。

**这两个值是可被部署配置改的。** 我检查了 DSH 自带的 `cordis.patch.yml` 组合文件，
`workspace-files` 条目没有带 `config:` 块（`$PKG/dsh-web-app/cordis.patch.yml:134-135`）
⇒ 走 schema 默认值。
**未确认**：我**没有**启动实例去 `dump-config` 验证运行时实际值，也没有改任何配置。
如果 AudioLens 想稳定地拿 2 MiB 块，应在代码里对 `range.length` 显式给 2 MiB 或更小，
不要假设部署值（`maxFileBytes` 的 schema 上界是 `MAX_SAFE_INTEGER-1`，说明它可以被调得很大）。

---

## 6. 现成的最小可抄实现

**`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`** 是目前唯一**同时**满足
「读工作区文件字节」+「注册 `sidebar.right.pane.tab`」的最小真实实现
（我在 `$PKG` 下机械搜过：`grep -rl 'remote\.workspaceFiles'` 得 15 个文件，其中同时
含 `sidebar.right.pane.tab` 的包只有 `dsh-client-ui-sidebar-files` 与
`dsh-client-ui-sidebar-documentpreview`；而前者只调 `list/search/changes`，**不读字节**，
所以只剩后者）。

### 6.1 文件清单

| 角色 | 路径 |
|---|---|
| 插件入口（inject + 注册 + 绑定读字节） | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/index.ts` |
| 地址 → (sessionId, path) 翻译 | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/rpc.ts` |
| 分块/整文件加载与生命周期 | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/face.ts` |
| tab body 组件 | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/TextPreview.tsx` |
| 标签类型定义（patterns / canOpen） | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/definition.ts` |
| `baseFile` 用法（读同目录相对资源） | `$PKG/dsh-client-ui-sidebar-documentpreview/src/client/html/index.ts` |
| 更短的字节读取样例（21-25 行） | `$PKG/dsh-client-ui-file-actions/src/client/context-menus.tsx` |

### 6.2 核心代码

**(a) 注入 + 绑定 + 注册** —— `src/client/index.ts:91`、`:105-127`【源码】（原文照抄）：

```ts
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles', 'configForms', 'resources', 'fileDrag']

export function apply(ctx: ClientContext, config: SyncedConfig<DocumentPreviewConfig>): void {
  ...
  const store = createTextStore()
  const face = textFace(
    createReadPage(ctx.remote),
    (file, signal) => ctx.remote.workspaceFiles.readBytes(file.sessionId, file.path, {}, signal),
    ctx.resources,
  )
  ...
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    {
      name: 'sidebar.right.pane.tab', key: TEXTPREVIEW_ID, locale: NS, store,
      children: { /* ... */ },
      inject: (sessionId, actions): TextPreviewInjected => ({
        ...face(sessionId, actions),
        hooks: { documentPreviews: source },
      }),
    },
    TextPreview,
  )), 'ui-sidebar-documentpreview: text body')
```

注意 `inject` 工厂**第一个参数就是 `sessionId`**（slots 机制对 `scope:'session'` 的约定，
`$DSH/docs/subsystems/slots.md:129`）。

**(b) 地址 → session + path** —— `src/client/rpc.ts:67-72`、`:80-82`【源码】

```ts
export function hostFileOf(address: string): SessionFile {
  const parsed = parseFileAddress(address)
  if (parsed?.scope !== 'session') throw new Error(`ui-sidebar-documentpreview: not a session file address "${address}"`)
  return { sessionId: parsed.sessionId as SessionId, path: parsed.path }
}

export function createReadPage(remote: WorkspaceFilesReadRemote): ReadWorkspaceFilePage {
  return (sessionId, path, offset, signal) => remote.workspaceFiles.read(sessionId, path, { offset }, signal)
}
```

**(c) 整文件字节读取 + 失败分支 + 版本核对** —— `src/client/face.ts:167-193`【源码】（节选）：

```ts
    const loadAll = (
      tabId: TabId, file: SessionFile, signal: AbortSignal, observedVersion?: string,
    ): void => {
      if (signal.aborted) return
      const reads = modeOf(tabId, signal, 'bytes-complete')
      reads.controller?.abort()
      const controller = new AbortController()
      reads.controller = controller
      const lifetime = AbortSignal.any([signal, controller.signal])
      actions.loading(tabId, 'bytes-complete', observedVersion)
      void readAll(file, lifetime).then((result) => {
        if (lifetime.aborted) return
        if (!result.ok) {
          actions.failed(tabId, result.error)
          return
        }
        const file = result.value
        reads.version = file.version
        actions.complete(tabId, file)
      }, (error: unknown) => { /* 把装配错折成 gateway/internal */ })
    }
```

**(d) `baseFile` 真实用法（读同目录相对文件）** —— `src/client/html/index.ts:36-39`【源码】

```ts
        readRelated: (address, relativePath, signal) => {
          const file = hostFileOf(address)
          return ctx.remote.workspaceFiles.readBytes(file.sessionId, relativePath, { baseFile: file.path }, signal)
        },
```

**(e) 你要抄的最短版本（3 行拿到字节）** —— `$PKG/dsh-client-ui-file-actions/src/client/context-menus.tsx:21-25`【源码】

```ts
  const read = (sessionId: SessionId, path: string, mediaType: string, error: string) => async (signal: AbortSignal): Promise<Blob> => {
    const result = await ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, signal)
    if (!result.ok) throw new Error(error)
    return new Blob([new Uint8Array(result.value.data)], { type: mediaType })
  }
```

限制：这条路径读**整文件**，所以只适用于 ≤ 32 MiB。50 MB 的 wav 会拿到
`result.ok === false` 且 `result.error.code === 'workspace-file/too-large'`。

**(f) 极简标签类型定义样例**（来自官方文档，`$DSH/docs/subsystems/sidebar-right.md:58-75`）【源码】：

```ts
export const inject = ['sidebarRightTabs', 'slots']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: '@acme/dsh-client-ui-image',
    kind: 'image',
    patterns: ['*.png', '*.jpg', '*.gif', '*.svg'],
    canOpen: address => address.startsWith('dsh-resource://file/'),
    title: address => address.slice(address.lastIndexOf('/') + 1),
  }), 'image type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab', key: '@acme/dsh-client-ui-image' },
    ImageBody,
  )), 'image body')
}
```

对照 `documentpreview` 的真实定义（`src/client/definition.ts:45-54`），它用
`patterns: ['dsh-resource://file/[\\s\\S]+']` + `priority: 'fallback'` +
`canOpen: address => parseFileAddress(address)?.scope === 'session'`。
**AudioLens 应该用 `priority: 'extension'` 并列出音频后缀**，才能从 `text` 兜底类型手里抢到音频地址
（优先级语义：`$DSH/docs/subsystems/sidebar-right.md:51`）。

---

## 7. 对 AudioLens 的直接结论：50 MB wav 可行吗？

**可行，但必须分块；且只能走 unary 多次请求，没有服务端字节流。**

### 7.1 正确调用路径

```ts
// 1) 拿大小与版本（可选但强烈建议）
const meta = await ctx.remote.workspaceFiles.stat(sessionId, path, signal)
if (!meta.ok) throw new Error(meta.error.code)         // workspace-file/not-found 等
const total = meta.value.bytes                          // 可能是 undefined
const version = meta.value.version

// 2) ≤ 32 MiB：整文件一次拿（也可以统一走分块，代码只有一条路径）
// 3) 任意大小：按 2 MiB 分块拼
const CHUNK = 2 * 1024 * 1024        // == maxBytes 默认值，不要超过
const parts: Uint8Array[] = []
let offset = 0
for (;;) {
  const r = await ctx.remote.workspaceFiles.readBytes(
    sessionId, path, { range: { offset, length: CHUNK } }, signal,
  )
  if (!r.ok) throw new Error(`${r.error.code}`)         // too-large / not-found / cancelled
  parts.push(new Uint8Array(r.value.data))              // 复制，避免持有被复用的 buffer
  offset += r.value.data.byteLength
  if (r.value.eof) break
  if (r.value.data.byteLength === 0) break              // 防御：空块即终止
}
```

50 MB = 52,428,800 B ÷ 2,097,152 B = **恰好 25 次调用**。

### 7.2 上限与必须绕开的东西

| 项 | 值 | 影响 | 绕法 |
|---|---|---|---|
| 单次窗口 `maxBytes` | 2 MiB | **不可绕**：`range.length > maxBytes` 直接 `too-large` 拒绝 | 每块 ≤ 2 MiB，多次调用 |
| 整文件 `maxFileBytes` | 32 MiB | 50 MB 单次读**必然失败** | 用 `range` 分块；该上限只作用于无 `range` 的整文件路径（`src/index.ts:303-319`） |
| 分块累计总量 | **无上限** | 文件本身没有大小限制（`README.md:160`：*"The file itself has no size cap: a caller pages through it"*） | — |
| 二进制流式 | **不支持** | 不能靠 `changes()` 等 stream 推字节 | 只能 unary 轮询。`$PKG/dsh-client-connection/README.md:32`【源码】：*"Binary parameters, events, and streamed binary results are unsupported."* |
| 请求体上限 | 300 MiB | 只影响 Client→Host 方向 | 与本任务无关（`$PKG/dsh-client-connection/src/http-bridge.ts:15`） |
| 响应体上限 | **未发现显式上限**（未确认） | 可能受 Node/浏览器内存约束 | 所以仍建议 2 MiB 块，不要一次要 300 MiB |

### 7.3 另一条路：`/api/file`（要权衡）

如果只需要**整个文件给浏览器 `<audio>` / `decodeAudioData`**、不需要随机定位：
`$PKG/dsh-api-session-controller/src/media-references.ts:26-67`【源码】在
`connection.fetch` 上挂了 `GET|HEAD /api/file?path=<绝对路径>&v=<version>`：
- 需要**绝对路径**（`:32` 强制 `isAbsolute`），所以要先 `stat` 拿 `absolutePath`，
  或用 `fileMediaUrl(document.baseURI, absolutePath)`（`$PKG/dsh-util-workspace-path/src/index.ts:116-120`）拼 URL。
- 上限是 `ctx.attachments.imageLimits.maxImageBytes`（`:76`），默认
  **50 MiB**（`$PKG/dsh-attachment-local/src/index.ts:36` `DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024`），
  超了返回 **413**（`:38`）。
- **忽略 `Range`**（`$PKG/dsh-api-session-controller/README.md:97`【源码】：
  *"Responses contain the complete file, ignore Range"*）⇒ **不能做波形/频谱所需的随机访问**。
- 未带正确 `v` 会先收 302（`:39-43`），浏览器自动跟随后成功。

⇒ **AudioLens 的波形/频谱主路径应当用 `readBytes` 分块**；`/api/file` 只适合「整段播放」
或作为不给随机访问的降级方案。

### 7.4 已知风险 / 未确认项

1. **`bytes` 可能缺失**（`WorkspaceFileStat.bytes?`）。若为 `undefined`，用不到 `stat` 的
   大小提示，只能靠 `eof` 循环终止——上面的循环已经这样写了。
2. **无取消式并发限流**。我没在源码里找到对 `readBytes` 的并发/速率限制；25 次串行请求的
   **实际耗时未测量**（我没有启动 DSH 实例）。建议串行 + 每块 2 MiB，并在 tab 的 `signal` 上取消。
3. **`version` 一致性**。分块期间文件被改写会导致拼接错位。仓库的做法是读取前后比对
   `version`/`absolutePath`（`documentpreview/src/client/office/index.ts:82-92`）；AudioLens 应照做。
4. **`data` 的 buffer 生命周期未确认**。类型是 `Uint8Array<ArrayBuffer>`；官方明确要求
   「借用的只读缓冲不得进入持久状态，转 Worker 前先复制」
   （`$DSH/docs/subsystems/sidebar-right.md:124`）。所以上面代码里 `new Uint8Array(r.value.data)` 的复制是必要的。
5. **`/api/file` 是否在当前实例上已挂载——未确认**（我未启动实例）。从组合配置看
   `session-controller`（`$PKG/dsh-web-app/cordis.patch.yml:117`）与
   `attachment-local`（`$PKG/dsh-base/cordis.patch.yml:150`）都在默认 bundle 里，
   按理 `/api/file` 存在，但这是**推断**，不是实测。
6. **部署是否覆盖了 `maxBytes`/`maxFileBytes`——未确认**。我检查了自带 `cordis.patch.yml`
   与 `~/.dsh/profiles/web/` 配置**（仅读取，未修改）**，未发现覆盖；但结论只对「读到的文件」成立，
   没有 `dump-config` 实测。
7. **本次工作未修改 DSH 安装目录任何文件，未启动任何 DSH 实例。**
   对 `~/.dsh` 只做了只读探测（`ls`/`grep`/`head`），没有写入。
8. `$PKG` 下**不存在** `dsh-client-ui-slots` 与 `dsh-client-ui-dockkit` 这两个包
   （已机械确认：`find` 无结果）——它们是编译期类型依赖，不在运行时产物里。
   因此 `PropsRuntime`/`PropsStore` 等类型只能从其它包的 `.d.ts` 引用处间接确认，
   **其原始定义位置未确认**。这不影响运行时结论（slot 的声明与 hook 都在
   `dsh-client-ui-sidebar-right` 里，我给了确切行号）。

---

## 8. 验证脚本

`audiolens-dsh/test/remote-shape.test.mjs`，`node --test test/remote-shape.test.mjs`。

分层说明（脚本头部也有同样注释）：
- **A 类：运行时导入**（真跑）。直接 `import()` 已编译 ESM 产物：
  - `dsh-api-workspace-files/lib/index.js` → `WorkspaceFiles` 类 + `Config`
  - `dsh-api-workspace-files/lib/typert.remote-client.js` → 生成的 Remote 描述符（含 zod codec）
  - `dsh-util-workspace-path/lib/index.js` → `parseFileAddress` / `sessionFileAddress` / `absoluteFileAddress`

  这几条 import **实测通畅**（内部依赖已随包解析），所以断言是执行结果而非文本猜测。
  **注意**：`src/*.ts` **不能**直接 `import()`——Node 26 会报
  `Stripping types is currently unsupported for files under node_modules`。
  因此 TS 签名、JSDoc 契约、错误码声明、行号证据改用 `fs.readFileSync` + 正则匹配（B 类）。
- **B 类：源码文本断言**。用途是覆盖运行时拿不到的信息，并顺带记录行号。

14 个测试覆盖：实现元数与形参顺序、`options` 不可省略、返回值字段与 `data` 类型、
`ok:false` 失败分支与错误码、`range` 超限抛 `too-large`、整文件上限分支顺序、
`stat` 签名与 `bytes`、slot 声明与 owner 缺席、`sessionId` 标准 props、地址解析六种输入、
配置默认值 2 MiB/32 MiB、`inject` 双声明、最小样例的四条关键行。
