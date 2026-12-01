/**
 * remote-shape.test.mjs —— `remote.workspaceFiles` 读文件能力的机械验证
 *
 * 目标：在**不连 DSH、不起服务**的前提下，用 Node 直接对 DSH 安装目录里的
 * 真实产物做断言，把「客户端插件怎么读工作区文件」的形状钉死。
 *
 * 方法与分层（重要，决定这些断言有多硬）：
 *
 *  A. 【运行时导入】直接 `import()` DSH 包里**已编译的 ESM 产物**：
 *       - .../dsh-api-workspace-files/lib/index.js        → WorkspaceFiles 类 + Config
 *       - .../dsh-api-workspace-files/lib/typert.remote-client.js → 生成的 Remote 描述符
 *       - .../dsh-util-workspace-path/lib/index.js        → parseFileAddress 等
 *     这几条给出了**真实可执行的证据**：函数元数、配置默认值、窗口上限抛错行为、
 *     地址解析结果，全部是真跑出来的，不是读文本猜的。
 *     （已实测这些 lib 产物 import 通畅，内部依赖已随包解析。）
 *
 *  B. 【源码文本断言】对 `src/*.ts` 与生成的 `.d.ts` 做正则断言。用途是覆盖
 *     运行时拿不到的信息：TypeScript 签名、JSDoc 契约、错误码声明、以及
 *     "哪一行写的" 这种行号证据。
 *
 * 两项都不是「猜到 API 形状当事实」：A 是真跑，B 是原文匹配。
 *
 * 运行：node --test test/remote-shape.test.mjs
 * 可通过环境变量 DSH_ROOT 覆盖 DSH 安装目录。
 *
 * 只读：本文件不写任何 DSH 目录下的文件。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

// ── 定位 DSH 安装目录 ───────────────────────────────────────────────────────
const DSH_ROOT = process.env.DSH_ROOT
  ?? '/mnt/workspace/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh'
const PKGS = join(DSH_ROOT, 'node_modules', '@deepseek-ai')

const WS_FILES = join(PKGS, 'dsh-api-workspace-files')
const WS_PATH = join(PKGS, 'dsh-util-workspace-path')

/** 读取一个包内文件为 utf8 文本；缺文件直接失败，不静默跳过。 */
function readText(absPath) {
  return readFileSync(absPath, 'utf8')
}

/** 按 `import()` 的 file:// URL 形式加载一个编译产物；失败即测试失败。 */
async function importModule(absPath) {
  return import(pathToFileURL(absPath).href)
}

/** 断言 `text` 里存在匹配 `pattern` 的一行，并把该行号带回错误信息。 */
function assertLine(text, pattern, label) {
  const lines = text.split('\n')
  const hit = lines.findIndex(line => pattern.test(line))
  assert.notEqual(hit, -1, `${label}：源码中找不到 ${pattern}`)
  return hit + 1 // 1-based 行号
}

// ===========================================================================
// 1. readBytes 的精确签名与返回值结构
// ===========================================================================

test('1.1 readBytes 实现确实是 4 个参数（含 signal），stat 是 3 个', async () => {
  const { WorkspaceFiles } = await importModule(join(WS_FILES, 'lib', 'index.js'))
  assert.equal(typeof WorkspaceFiles, 'function', 'WorkspaceFiles 应是可导入的类')
  // 函数元数：TS 参数个数 = 运行时 .length（无默认值/无剩余参数）
  assert.equal(WorkspaceFiles.prototype.readBytes.length, 4, 'readBytes 应有 4 个参数')
  assert.equal(WorkspaceFiles.prototype.stat.length, 3, 'stat 应有 3 个参数')
  assert.equal(WorkspaceFiles.prototype.read.length, 4, 'read 应有 4 个参数')
  // 4 个参数的名字与顺序，直接从源码签名匹配
  const src = readText(join(WS_FILES, 'src', 'index.ts'))
  for (const p of ['workspaceFileScope', 'path', 'options', 'signal']) {
    assertLine(src, new RegExp(`^\\s+${p}: `), `readBytes 形参 ${p}`)
  }
  const order = ['workspaceFileScope', 'path', 'options', 'signal']
    .map(p => src.indexOf(`  ${p}: `, src.indexOf('async readBytes(')))
  assert.ok(order.every(v => v > 0), '四个形参都应出现在 readBytes 签名内')
  assert.deepEqual([...order].sort((a, b) => a - b), order, '形参顺序应为 scope, path, options, signal')
})

test('1.2 客户端读法是 3 实参 + 可选 signal；options 是必填对象（省略会失败）', async () => {
  const { TYPERT_REMOTE } = await importModule(join(WS_FILES, 'lib', 'typert.remote-client.js'))
  const m = TYPERT_REMOTE.methods['workspaceFiles/readBytes']
  assert.ok(m, '描述符里应有 workspaceFiles/readBytes')

  // 线上命名参数：workspaceFileScope 被 lookup 改名为 workspaceFileScopeId
  assert.deepEqual(
    m.parameters.map(p => [p.name, p.wire]),
    [['workspaceFileScope', 'workspaceFileScopeId'], ['path', 'path'], ['options', 'options']],
  )
  // 取消是描述符上的独立字段，不进 args
  assert.equal(m.cancellation.parameter, 'signal')

  // 用描述符自带的 zod codec 真解析一遍，确定 options 能不能省
  const schema = m.input().create()
  assert.doesNotThrow(
    () => schema.parse({ workspaceFileScopeId: 'sid', path: 'a.wav', options: {} }),
    'options: {} 必须被接受',
  )
  assert.throws(
    () => schema.parse({ workspaceFileScopeId: 'sid', path: 'a.wav' }),
    'options 省略必须被拒绝 —— 所以调用时必须显式传 {}',
  )
  // range / baseFile 都是 optional
  assert.doesNotThrow(() => schema.parse({
    workspaceFileScopeId: 'sid', path: 'a.wav', options: { range: { offset: 1 } },
  }))
  // 生成的 .d.ts 里，Client 侧签名把 signal 标为可选
  const dts = readText(join(WS_FILES, 'lib', 'typert.remote-client.d.ts'))
  assert.match(
    dts,
    /readBytes: \(workspaceFileScopeId: SessionId, path: string, options: WorkspaceByteReadOptions, signal\?: AbortSignal\) => Promise<RemoteResult<RemoteDecoded<WorkspaceFileBytes>>>/,
    '生成签名应与实现一致，且 signal 可选',
  )
})

test('1.3 返回值结构 = stat + { offset, data, eof }，data 是 Uint8Array', async () => {
  const { TYPERT_REMOTE } = await importModule(join(WS_FILES, 'lib', 'typert.remote-client.js'))
  const jsonSchema = TYPERT_REMOTE.methods['workspaceFiles/readBytes'].result.jsonSchema
  // 二进制结果没有 JSON Schema（Uint8Array 不可投影），改用运行时 zod 校验
  assert.ok(jsonSchema === undefined || jsonSchema === null, '含 Uint8Array 的结果不应有 JSON Schema')
  const schema = TYPERT_REMOTE.methods['workspaceFiles/readBytes'].result.create()
  const keys = Object.keys(schema.parse({
    absolutePath: '/w/a.wav', version: 'v1', bytes: 3, offset: 0,
    data: new Uint8Array([1, 2, 3]), eof: true,
  }))
  for (const k of ['absolutePath', 'version', 'bytes', 'offset', 'data', 'eof']) {
    assert.ok(keys.includes(k), `返回值应含字段 ${k}`)
  }
  assert.throws(
    () => schema.parse({ absolutePath: '/w/a.wav', version: 'v1', offset: 0, data: 'AAAA', eof: true }),
    'data 传 base64 字符串必须被拒绝 —— 它是原生字节不是编码字符串',
  )
  // 类型声明里 data 的确切类型
  const types = readText(join(WS_FILES, 'src', 'types.ts'))
  assertLine(types, /^export interface WorkspaceFileBytes<Data extends Uint8Array = Uint8Array> extends WorkspaceFileStat \{/, 'WorkspaceFileBytes')
  assertLine(types, /^  readonly data: Data$/, 'data 字段')
  // RemoteDecoded 把二进制收敛成 ArrayBuffer 背书的 Uint8Array
  const typh = readText(join(PKGS, 'dsh-typert-protocol', 'src', 'types.ts'))
  assertLine(typh, /^export type RemoteDecoded<Value> = Value extends Uint8Array \? Uint8Array<ArrayBuffer>$/, 'RemoteDecoded')
})

test('1.4 失败走 RemoteResult 的 error 分支（ok:false），不是 reject', async () => {
  const typh = readText(join(PKGS, 'dsh-typert-protocol', 'src', 'types.ts'))
  assertLine(typh, /^export type RemoteResult<T> =$/, 'RemoteResult')
  assertLine(typh, /readonly ok: false; readonly error: RemoteFailure/, 'error 分支')

  const types = readText(join(WS_FILES, 'src', 'types.ts'))
  // readBytes/read/list/stat 会用的全部错误码
  for (const code of [
    'workspace-file/too-large',
    'workspace-file/not-found',
    'workspace-file/not-regular-file',
    'workspace-file/outside-workspace',
    'workspace-file/search-failed',
    'workspace-file/watch-unsupported',
  ]) {
    assertLine(types, new RegExp(`'${code}'`), `错误码声明 ${code}`)
  }
  // too-large 的 details 带 path + limit
  assert.match(types, /'workspace-file\/too-large': \{ readonly path: string; readonly limit: number \}/,
    'too-large 应携带 path 与 limit')
  // 通用码在 protocol 包声明
  const protoTypes = typh
  for (const code of ['gateway/bad-request', 'gateway/cancelled', 'gateway/internal']) {
    assertLine(protoTypes, new RegExp(`'${code}'`), `通用错误码 ${code}`)
  }
  // 客户端把 carrier 异常/取消折进 ok:false，而不是向上抛
  const gw = readText(join(PKGS, 'dsh-api-gateway', 'src', 'client', 'index.ts'))
  assertLine(gw, /if \(!result\.ok\) return \{ ok: false, error: rebuiltFailure\(result\.error\) \}/, '失败折进 error 分支')
  assertLine(gw, /^export function cancelledFailure\(endpoint: string, cause: unknown\)/, 'cancelledFailure')
  assertLine(gw, /new RemoteError\('gateway\/cancelled'/, 'gateway/cancelled 构造')
})

test('1.5 range.length 超过 maxBytes(2MiB) 会抛 too-large，是拒绝而非截断', async () => {
  const { WorkspaceFiles } = await importModule(join(WS_FILES, 'lib', 'index.js'))
  // resolveWindow 是纯函数式私有方法：只读 this.config，用最小 fake 实例驱动
  const fake = { config: { maxBytes: 2 * 1024 * 1024 } }
  const resolveWindow = WorkspaceFiles.prototype.resolveWindow

  // 省略 length → 默认取满 maxBytes
  assert.deepEqual(resolveWindow.call(fake, {}, 'a.wav'), { offset: 0, length: 2097152 })
  // 正好等于上限 → 允许；offset 不参与上限
  assert.deepEqual(
    resolveWindow.call(fake, { offset: 100, length: 2097152 }, 'a.wav'),
    { offset: 100, length: 2097152 },
  )
  // 超过 1 字节 → 抛 workspace-file/too-large，携带 path/limit
  assert.throws(
    () => resolveWindow.call(fake, { length: 2097152 + 1 }, 'a.wav'),
    (e) => {
      assert.equal(e.code, 'workspace-file/too-large')
      assert.equal(e.details.limit, 2097152)
      assert.equal(e.details.path, 'a.wav')
      return true
    },
    '超上限必须是 too-large 拒绝',
  )
  // 非法 offset → gateway/bad-request
  assert.throws(
    () => resolveWindow.call(fake, { offset: -1 }, 'a.wav'),
    (e) => e.code === 'gateway/bad-request',
  )
  // 源码注释也明确写了「拒绝而非截断」
  const src = readText(join(WS_FILES, 'src', 'index.ts'))
  assertLine(src, /a window above the cap is refused, not shortened/, 'resolveWindow 契约注释')
})

test('1.6 不传 range 时走 maxFileBytes(32MiB)，超限抛 too-large', async () => {
  const src = readText(join(WS_FILES, 'src', 'index.ts'))
  const capLine = assertLine(src, /^    const limit = this\.config\.maxFileBytes$/, '完整文件上限来源')
  assertLine(src, /new RemoteError\('workspace-file\/too-large'/, 'too-large 抛出点')
  assertLine(src, /exceeds the \$\{limit\} byte full-file cap/, '完整文件超限消息')
  // 关键：带 range 的分支根本不读 maxFileBytes —— 见 readBytes 里的 if/返回顺序
  const readBytesAt = src.indexOf('async readBytes(')
  const body = src.slice(readBytesAt, src.indexOf('  /**', readBytesAt + 10))
  const windowBranch = body.indexOf('if (window !== undefined) {')
  const fullBranch = body.indexOf('const limit = this.config.maxFileBytes')
  assert.ok(windowBranch !== -1 && fullBranch !== -1, '两个分支都应存在')
  assert.ok(windowBranch < fullBranch, 'window 分支在前，且不经过 maxFileBytes')
  assert.ok(capLine > 0)
  // README 的配置表：两个默认值
  const readme = readText(join(WS_FILES, 'README.md'))
  assert.match(readme, /\| `maxBytes` \| `2097152` \(2 MiB\)/, 'README maxBytes 默认值')
  assert.match(readme, /\| `maxFileBytes` \| `33554432` \(32 MiB\) \| Inclusive complete-file cap/, 'README maxFileBytes 默认值')
})

// ===========================================================================
// 2. stat 的签名与返回
// ===========================================================================

test('2. stat(sessionId, path, signal?) 返回 { absolutePath, version, bytes? }', async () => {
  const { TYPERT_REMOTE } = await importModule(join(WS_FILES, 'lib', 'typert.remote-client.js'))
  const stat = TYPERT_REMOTE.methods['workspaceFiles/stat']
  assert.deepEqual(stat.parameters.map(p => p.wire), ['workspaceFileScopeId', 'path'])
  assert.equal(stat.cancellation.parameter, 'signal')
  const dts = readText(join(WS_FILES, 'lib', 'typert.remote-client.d.ts'))
  assert.match(dts, /stat: \(workspaceFileScopeId: SessionId, path: string, signal\?: AbortSignal\) => Promise<RemoteResult<WorkspaceFileStat>>/)

  // 能拿到文件大小
  const schema = stat.result.create()
  const parsed = schema.parse({ absolutePath: '/w/a.wav', version: 'v1', bytes: 52_428_800 })
  assert.equal(parsed.bytes, 52_428_800, 'stat 应能报出 50MB 文件的字节数')
  // bytes 是可选的（后端不报大小就没有）
  assert.doesNotThrow(() => schema.parse({ absolutePath: '/w/a.wav', version: 'v1' }))
  const types = readText(join(WS_FILES, 'src', 'types.ts'))
  assertLine(types, /^  readonly bytes\?: number$/, 'WorkspaceFileStat.bytes 可选')
  // statOf 把 fs 的 size 映射到 bytes
  const src = readText(join(WS_FILES, 'src', 'index.ts'))
  assertLine(src, /\.\.\.info\.size === undefined \? \{\} : \{ bytes: info\.size \}/, 'size → bytes')
})

// ===========================================================================
// 3. 客户端插件怎么拿到 sessionId
// ===========================================================================

test('3.1 sidebar.right.pane.tab 的 owner/标准 props 类型定义位置与内容', async () => {
  const contract = readText(join(PKGS, 'dsh-client-ui-sidebar-right', 'src', 'client', 'contract', 'slots.ts'))
  assertLine(contract, /^    'sidebar\.right\.pane\.tab': \{$/, "slot key 'sidebar.right.pane.tab'")
  assertLine(contract, /^      kind: 'keyed'$/, 'cardinality keyed')
  assertLine(contract, /^      scope: 'session'$/, 'scope session')
  assertLine(contract, /^      hookContext: TabHookContext$/, 'hookContext')
  assertLine(contract, /^      inject: SidebarRightTabInjected$/, 'slot-level inject')
  // 该 slot 没有声明 owner 字段 —— 所以没有额外的 owner props。
  // 精确切出该 slot 自己的对象字面量：从 key 到其后第一个 4 空格缩进的 `}`。
  const declStart = contract.indexOf("'sidebar.right.pane.tab': {")
  const declEnd = contract.indexOf('\n    }', declStart)
  assert.ok(declEnd > declStart, '应能切出该 slot 的声明块')
  const decl = contract.slice(declStart, declEnd)
  assert.ok(!/^\s+owner:/m.test(decl), 'sidebar.right.pane.tab 未声明 owner props')
  // 对照组：同文件里确实有声明 owner 的 slot，证明这个检测本身有效
  assert.match(contract, /'sidebar\.right\.tab\.guide\.actions': \{ kind: 'list'; scope: 'root'; owner: SidebarRightGuideActionsOwnerProps \}/,
    'guide.actions 声明了 owner —— 说明 owner 字段检测有效')

  // 传播进来的信息通过 hookContext / 框架 hook，而不是 owner props
  const tabInfo = readText(join(PKGS, 'dsh-client-ui-sidebar-right', 'src', 'client', 'tab-info.ts'))
  assertLine(tabInfo, /^  readonly tabId: TabId$/, 'TabHookContext.tabId')
  assertLine(tabInfo, /const \{ sessionId \} = standard$/, 'hookContext 从 standard 取 sessionId')
  assertLine(tabInfo, /const tab = layout\?\.tabs\[tabId\]$/, 'tab 记录来源')

  // TabRecord 的 contentId 就是标签页地址（file 地址）
  const stores = readText(join(PKGS, 'dsh-client-ui-sidebar-right', 'src', 'client', 'stores.ts'))
  assertLine(stores, /return \{ id, kind: initial\.kind, title: initial\.title, contentId: pageAddress\(initial\.kind\) \}/, 'TabRecord 含 contentId')
})

test('3.2 session 作用域标准 props 直接含 sessionId', async () => {
  const uiSession = readText(join(PKGS, 'dsh-client-ui-session', 'src', 'client', 'index.ts'))
  const declIdx = uiSession.indexOf('interface SessionStandardProps {')
  assert.notEqual(declIdx, -1, 'SessionStandardProps 应存在')
  const block = uiSession.slice(declIdx, uiSession.indexOf('}', declIdx))
  assert.match(block, /sessionId: SessionId/, 'sessionId 是标准 props')
  assert.match(block, /useSession: SessionSnapshotSelector/, 'useSession 是标准 props')

  // 真实消费者：TextPreview 就把 sessionId 当 prop 解构（但读文件时故意不用它）
  const preview = readText(join(PKGS, 'dsh-client-ui-sidebar-documentpreview', 'src', 'client', 'TextPreview.tsx'))
  assertLine(preview, /addResource, setResources, useContextMenu, sessionId,/, 'props 里解构出 sessionId')
  assertLine(preview, /const meta = useResource<'file'>\(tab\.contentId\)$/, '元数据来自 tab.contentId')
})

test('3.3 推荐做法：从 tab.contentId 用 parseFileAddress 解析出 sessionId + path', async () => {
  const preview = readText(join(PKGS, 'dsh-client-ui-sidebar-documentpreview', 'src', 'client', 'TextPreview.tsx'))
  assertLine(preview, /const file = useMemo\(\(\) => hostFileOf\(tab\.contentId\), \[tab\.contentId\]\)/, '从 tab.contentId 解析')

  const rpc = readText(join(PKGS, 'dsh-client-ui-sidebar-documentpreview', 'src', 'client', 'rpc.ts'))
  assertLine(rpc, /return \{ sessionId: parsed\.sessionId as SessionId, path: parsed\.path \}$/, 'hostFileOf 返回 {sessionId, path}')

  // face.ts 明确说明了为什么不用 slot 的 sessionId
  const face = readText(join(PKGS, 'dsh-client-ui-sidebar-documentpreview', 'src', 'client', 'face.ts'))
  assertLine(face, /The session$/, 'face.ts 顶部契约注释存在')
  assert.match(face, /the address is the read's whole authority/, '地址自身就是读取授权')
})

// ===========================================================================
// 4. parseFileAddress 的解析行为（用真实实现）
// ===========================================================================

test('4.1 parseFileAddress 解析 session 绝对/相对地址，拒绝裸地址', async () => {
  const { parseFileAddress, sessionFileAddress, absoluteFileAddress } = await importModule(
    join(WS_PATH, 'lib', 'index.js'),
  )
  assert.equal(typeof parseFileAddress, 'function')

  // 绝对路径形式：sessionId 与 / 之间是两个斜杠，path 保留前导 /
  assert.deepEqual(
    parseFileAddress('dsh-resource://file/session/abc//home/x/a.wav'),
    { scope: 'session', sessionId: 'abc', path: '/home/x/a.wav' },
  )
  // 相对工作区根形式
  assert.deepEqual(
    parseFileAddress('dsh-resource://file/session/abc/src/notes.txt'),
    { scope: 'session', sessionId: 'abc', path: 'src/notes.txt' },
  )
  // absolute 作用域没有 sessionId
  assert.deepEqual(
    parseFileAddress('dsh-resource://file/absolute/home/x/a.wav'),
    { scope: 'absolute', path: '/home/x/a.wav' },
  )
  // 只有 sessionId、没有 path → undefined
  assert.equal(parseFileAddress('dsh-resource://file/session/abc'), undefined)
  // 非 file 协议 → undefined
  assert.equal(parseFileAddress('file:///home/x/a.wav'), undefined)
  // 非法百分号转义 → undefined（decodeURIComponent 抛 URIError 被吞）
  assert.equal(parseFileAddress('dsh-resource://file/session/abc/%ZZ'), undefined)

  // 往返：构造器与解析器互为逆
  const addr = sessionFileAddress('abc', '/home/x/a.wav')
  assert.equal(addr, 'dsh-resource://file/session/abc//home/x/a.wav')
  assert.deepEqual(parseFileAddress(addr), { scope: 'session', sessionId: 'abc', path: '/home/x/a.wav' })
  assert.equal(absoluteFileAddress('/home/x/a.wav'), 'dsh-resource://file/absolute/home/x/a.wav')

  // 源码位置证据
  const fa = readText(join(WS_PATH, 'src', 'file-address.ts'))
  assertLine(fa, /^export function parseFileAddress\(address: string\): FileAddress \| undefined \{$/, 'parseFileAddress 行号')
  assertLine(fa, /scope === 'session'/, 'session 分支')
  assertLine(fa, /scope === 'absolute'/, 'absolute 分支')
})

// ===========================================================================
// 5. 配置默认值 = 2MiB / 32MiB
// ===========================================================================

test('5. 默认配置 maxBytes=2MiB、maxFileBytes=32MiB（真跑 schema 默认值）', async () => {
  const { WorkspaceFiles } = await importModule(join(WS_FILES, 'lib', 'index.js'))
  const config = WorkspaceFiles.Config({})
  assert.equal(config.maxBytes, 2 * 1024 * 1024, 'maxBytes 默认 2MiB')
  assert.equal(config.maxFileBytes, 32 * 1024 * 1024, 'maxFileBytes 默认 32MiB')
  assert.equal(config.maxBytes, 2_097_152)
  assert.equal(config.maxFileBytes, 33_554_432)
  // 顺带钉住另外两个会影响调用的默认值
  assert.equal(config.maxLines, 5000)
  assert.equal(config.maxEntries, 2000)
  // maxFileBytes 的上界是 MAX_SAFE_INTEGER-1，说明它是可被部署配置放大的
  assert.doesNotThrow(() => WorkspaceFiles.Config({ maxFileBytes: 512 * 1024 * 1024 }))
  assert.throws(() => WorkspaceFiles.Config({ maxBytes: 0 }), 'maxBytes 至少为 1')
})

// ===========================================================================
// 6. inject 依赖：remote 与 remote.workspaceFiles 各自的作用
// ===========================================================================

test('6. inject 必须同时列 remote 与 remote.workspaceFiles', async () => {
  // 文档给出规则：读 ctx.remote.<ns> 的调用方必须两个都声明
  const gw = readText(join(DSH_ROOT, 'docs', 'api-gateway.md'))
  assertLine(gw, /declares both `remote` and `remote\.<namespace>` in its own `inject`/, 'api-gateway 依赖规则')

  // 三个真实插件都同时列了两个
  const consumers = [
    ['dsh-client-ui-sidebar-files', "export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'remote', 'remote.workspaceFiles']"],
    ['dsh-client-ui-open-in-app', "export const inject = ['contextMenus', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'slots', 'locale', 'remote', 'remote.session', 'remote.workspaceFiles', 'shortcuts', 'layout']"],
  ]
  for (const [pkg, expected] of consumers) {
    const text = readText(join(PKGS, pkg, 'src', 'client', 'index.ts'))
    assert.ok(text.includes(expected), `${pkg} 的 inject 行应与预期一致`)
  }
  // 另一个真实消费者用 ctx.inject 子作用域列同一对
  const fileActions = readText(join(PKGS, 'dsh-client-ui-file-actions', 'src', 'client', 'index.ts'))
  assert.match(fileActions, /ctx\.inject\(\['contextMenus', 'slots', 'locale', 'remote', 'remote\.workspaceFiles', 'remote\.session'\]/)
  // workspaceFiles 命名空间是 remote 的子服务
  const typh = readText(join(DSH_ROOT, 'docs', 'subsystems', 'typert.md'))
  assertLine(typh, /Each namespace is a traced `remote\.<namespace>` Cordis child Service/, '命名空间是 remote 的子服务')
  // 客户端资源提供方自己的 inject 也证明这一点
  const wsClient = readText(join(WS_FILES, 'lib', 'client.js'))
  assert.match(wsClient, /const inject=\[`resources`,`remote`,`remote\.workspaceFiles`\]/, 'workspace-files 客户端半的 inject')
})

// ===========================================================================
// 7. 最小可抄样例：documentpreview 的核心读文件路径
// ===========================================================================

test('7. 存在「既注册 sidebar.right.pane.tab 又用 readBytes」的最小真实实现', async () => {
  const base = join(PKGS, 'dsh-client-ui-sidebar-documentpreview', 'src', 'client')
  const index = readText(join(base, 'index.ts'))
  // ① 依赖声明里同时有 remote 与 remote.workspaceFiles
  assertLine(index, /^export const inject = \['slots', 'locale', 'sidebarRightTabs', 'remote', 'remote\.workspaceFiles', 'configForms', 'resources', 'fileDrag'\]$/, 'index.ts inject')
  // ② 绑定整文件字节读取（就是这 1 行）
  assertLine(index, /\(file, signal\) => ctx\.remote\.workspaceFiles\.readBytes\(file\.sessionId, file\.path, \{\}, signal\),/, 'readBytes 绑定行')
  // ③ 把 body 注册进 keyed seat
  assertLine(index, /ctx\.effect\(\(\) => ctx\.slots\.inject\('sidebar\.right\.pane\.tab', \(\) => ctx\.slots\.register\(/, 'tab body 注册')
  // ④ hostFileOf 把地址翻成 (sessionId, path)
  const rpc = readText(join(base, 'rpc.ts'))
  assertLine(rpc, /^export function hostFileOf\(address: string\): SessionFile \{$/, 'hostFileOf')
  assertLine(rpc, /^  return \(sessionId, path, offset, signal\) => remote\.workspaceFiles\.read\(sessionId, path, \{ offset \}, signal\)$/, '分页读绑定')
  // ⑤ baseFile 的真实用法（HTML 相对资源）
  const html = readText(join(base, 'html', 'index.ts'))
  assertLine(html, /return ctx\.remote\.workspaceFiles\.readBytes\(file\.sessionId, relativePath, \{ baseFile: file\.path \}, signal\)/, 'baseFile 用法')
  // ⑥ 另一个短小消费者，读字节的 3 行就是全部
  const fa = readText(join(PKGS, 'dsh-client-ui-file-actions', 'src', 'client', 'context-menus.tsx'))
  assertLine(fa, /const result = await ctx\.remote\.workspaceFiles\.readBytes\(sessionId, path, \{\}, signal\)/, 'file-actions 读字节')
  assertLine(fa, /return new Blob\(\[new Uint8Array\(result\.value\.data\)\], \{ type: mediaType \}\)/, 'result.value.data 用法证明是 Uint8Array')
})
