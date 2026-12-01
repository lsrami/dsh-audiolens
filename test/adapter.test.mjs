/**
 * adapter + bridge 的端到端单元测试（不需要 DSH、不需要浏览器 DOM）。
 *
 * 测的是「消息协议闭环」：
 *   模拟 webview 行为 → postMessage(readChunk) → bridge 应答 → 断言收到的 chunk。
 * 上游 app.ts 本体不在测试范围（它是渲染层，用 harness 与真实 GUI 验证）。
 *
 * 运行：node --test test/adapter.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRequire } from 'node:module'
import { stripTypeScriptTypes } from 'node:module'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, normalize } from 'node:path'

/** 把 TS 源文件剥成 JS 并 import。
 *
 * 剥离类型后，源文件里的相对 import 仍是 `./x.ts` 形态（Node 无法解析
 * `.ts` 说明符）；这里把它们重写成同目录的 `.mjs`，一并落进同一个
 * 临时目录，保持相对位置不变。
 */
async function importTs(relPath, done = new Set()) {
  const srcRoot = new URL('../src/', import.meta.url).pathname
  const tmpRoot = mkdtempSync(join(tmpdir(), 'al-test-'))
  const walk = async (rel) => {
    const srcPath = join(srcRoot, rel)
    if (done.has(srcPath)) return
    done.add(srcPath)
    const raw = readFileSync(srcPath, 'utf8')
    const stripped = stripTypeScriptTypes(raw, { mode: 'strip' })
    const js = stripped.replace(
      /(\bfrom\s+|import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\.ts\2/g,
      (_m, pre, q, p) => `${pre}${q}${p}.mjs${q}`,
    )
    const out = join(tmpRoot, rel.replace(/\.ts$/, '.mjs'))
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, js)
    // 递归处理该文件 import 的相对 TS 模块
    for (const m of stripped.matchAll(/from\s+['"](\.\.?\/[^'"]+)\.ts['"]/g)) {
      const target = normalize(join(dirname(rel), m[1]) + '.ts')
      if (!done.has(join(srcRoot, target))) await walk(target)
    }
    for (const m of stripped.matchAll(/import\s*\(\s*['"](\.\.?\/[^'"]+)\.ts['"]\s*\)/g)) {
      const target = normalize(join(dirname(rel), m[1]) + '.ts')
      if (!done.has(join(srcRoot, target))) await walk(target)
    }
  }
  await walk(relPath)
  try {
    return await import(`file://${join(tmpRoot, relPath.replace(/\.ts$/, '.mjs'))}`)
  } finally {
    // ESM 模块图已加载完成后再删临时目录
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

/** 测试用假 ByteSource：返回固定字节。 */
class FakeSource {
  constructor(bytes, { failOn = null } = {}) {
    this.bytes = bytes
    this.failOn = failOn
    this.readAllCalls = 0
  }
  name() { return 'test.wav' }
  size() { return this.bytes.length }
  async readAll() {
    this.readAllCalls += 1
    if (this.failOn === 'readAll') throw new Error('boom-readAll')
    return this.bytes
  }
}

/** 挂一个捕获下行消息的探针。 */
function probe(transport) {
  const received = []
  const off = transport.onMessage(m => received.push(m))
  return { received, off }
}

// ── 加载被测模块 ────────────────────────────────────────────────────────────
const { createTransport } = await importTs('adapter/transport.ts')
const { createVsCodeApiShim } = await importTs('adapter/vscode-api.ts')
const { createBridge } = await importTs('bridge/index.ts')
const { parseSessionFileAddress, fileNameOfAddress } = await importTs('client/file-address.ts')

test('transport: postMessage 广播给宿主侧订阅者，deliver 广播给 webview 侧', () => {
  const t = createTransport()
  const up = []
  const down = []
  t.onPostMessage(m => up.push(m))
  t.onMessage(m => down.push(m))
  t.postMessage({ type: 'ready' })
  t.deliver({ type: 'error', message: 'x' })
  assert.equal(up.length, 1)
  assert.equal(down.length, 1)
  t.dispose()
  t.postMessage({ type: 'ready' })
  assert.equal(up.length, 1, 'dispose 后不再投递')
})

test('transport: 多订阅者互不打扰，一个抛异常不阻断其余', () => {
  const t = createTransport()
  const got = []
  t.onMessage(() => { throw new Error('subscriber explodes') })
  t.onMessage(m => got.push(m))
  t.deliver({ type: 'error', message: 'x' })
  assert.equal(got.length, 1, '第二个订阅者仍收到')
  t.dispose()
})

test('vscode shim: postMessage 走 transport，getState/setState 往返', () => {
  const t = createTransport()
  const seen = []
  t.onPostMessage(m => seen.push(m))
  const shim = createVsCodeApiShim(t)
  shim.postMessage({ type: 'showError', message: 'e' })
  assert.equal(seen.length, 1)
  assert.equal(shim.getState(), undefined)
  shim.setState({ a: 1 })
  assert.deepEqual(shim.getState(), { a: 1 })
})

test('bridge: ready → bootstrap 下发 config/preferences/metadata', () => {
  const t = createTransport()
  const source = new FakeSource(new Uint8Array([1, 2, 3, 4, 5]))
  const bridge = createBridge({ source, transport: t })
  const { received } = probe(t)
  t.postMessage({ type: 'ready' })
  const boot = received.find(m => m.type === 'bootstrap')
  assert.ok(boot, 'bootstrap 已下发')
  assert.equal(boot.metadata.size, 5)
  assert.equal(boot.metadata.fileName, 'test.wav')
  assert.equal(boot.metadata.trusted, true)
  assert.equal(boot.metadata.extension, 'wav')
  assert.equal(boot.config.maxFileSizeMB, 512)
  bridge.dispose()
})

test('bridge: readChunk 回正确 offset/total/bytes，且多块可拼接', async () => {
  const t = createTransport()
  const payload = new Uint8Array(10 * 1024).map((_, i) => i % 251)
  const source = new FakeSource(payload)
  const bridge = createBridge({ source, transport: t })
  const { received } = probe(t)

  t.postMessage({ type: 'readChunk', requestId: 7, offset: 0, length: 4 * 1024 })
  await new Promise(r => setTimeout(r, 20))
  const c1 = received.find(m => m.type === 'chunk')
  assert.equal(c1.requestId, 7)
  assert.equal(c1.offset, 0)
  assert.equal(c1.total, payload.length)
  assert.equal(new Uint8Array(c1.bytes).byteLength, 4 * 1024)
  assert.equal(new Uint8Array(c1.bytes)[0], 0)
  assert.equal(new Uint8Array(c1.bytes)[4095], 4095 % 251)

  t.postMessage({ type: 'readChunk', requestId: 8, offset: 8 * 1024, length: 4 * 1024 })
  await new Promise(r => setTimeout(r, 20))
  const c2 = received.filter(m => m.type === 'chunk').pop()
  assert.equal(c2.requestId, 8)
  assert.equal(c2.offset, 8 * 1024)
  assert.equal(new Uint8Array(c2.bytes)[0], (8 * 1024) % 251)

  // readAll 缓存：两次 chunk 只读一次底层
  assert.equal(source.readAllCalls, 1)
  bridge.dispose()
})

test('bridge: readChunk 出界/零长 → chunkError 而不是挂起', async () => {
  const t = createTransport()
  const source = new FakeSource(new Uint8Array(16))
  const bridge = createBridge({ source, transport: t })
  const { received } = probe(t)

  t.postMessage({ type: 'readChunk', requestId: 1, offset: 999, length: 10 })
  t.postMessage({ type: 'readChunk', requestId: 2, offset: 0, length: 0 })
  await new Promise(r => setTimeout(r, 20))
  const errors = received.filter(m => m.type === 'chunkError')
  assert.equal(errors.length, 2, '两条都收到错误应答')
  assert.equal(errors[0].requestId, 1)
  assert.match(errors[0].message, /past the end/)
  bridge.dispose()
})

test('bridge: 底层 readAll 失败 → chunkError 带真实原因', async () => {
  const t = createTransport()
  const source = new FakeSource(new Uint8Array(4), { failOn: 'readAll' })
  const bridge = createBridge({ source, transport: t })
  const { received } = probe(t)
  t.postMessage({ type: 'readChunk', requestId: 9, offset: 0, length: 4 })
  await new Promise(r => setTimeout(r, 20))
  const err = received.find(m => m.type === 'chunkError')
  assert.ok(err, '有错误应答')
  assert.match(err.message, /boom-readAll/)
  bridge.dispose()
})

test('bridge: updatePreferences 合并进内存并触发回调', () => {
  const t = createTransport()
  const seen = []
  const bridge = createBridge({
    source: new FakeSource(new Uint8Array(2)),
    transport: t,
    onPreferences: p => seen.push(p),
  })
  t.postMessage({ type: 'updatePreferences', preferences: { gainDb: -3, palette: 'magma' } })
  assert.equal(bridge.getPreferences().gainDb, -3)
  assert.equal(seen.length, 1)
  t.postMessage({ type: 'updatePreferences', preferences: { palette: 'inferno' } })
  assert.equal(bridge.getPreferences().palette, 'inferno')
  assert.equal(bridge.getPreferences().gainDb, -3, '先前字段保留')
  bridge.dispose()
})

test('bridge: prepareStreamedAudio → streamedAudioError（MVP 不支持但不悬挂）', () => {
  const t = createTransport()
  const bridge = createBridge({ source: new FakeSource(new Uint8Array(2)), transport: t })
  const { received } = probe(t)
  t.postMessage({ type: 'prepareStreamedAudio', requestId: 42 })
  const err = received.find(m => m.type === 'streamedAudioError')
  assert.ok(err, '有错误应答')
  assert.equal(err.requestId, 42, '回同样的 requestId')
  bridge.dispose()
})

test('bridge: 选区导出全链路：Ready → 分块 chunk → 浏览器下载（字节级一致）', () => {
  // document/Blob/URL stub（downloadAudio 用例同款）
  const downloads = []
  globalThis.document = {
    createElement: () => ({ href: '', download: '', rel: '', click() { downloads.push(this) }, remove() {} }),
    body: { appendChild() {} },
  }
  globalThis.Blob = class Blob { constructor(parts) { this.bytes = new Uint8Array(parts[0]) } }
  let objectUrlCount = 0
  globalThis.URL = { createObjectURL: b => { globalThis.__lastSelectionBlob = b; return `blob:mock-${objectUrlCount++}` }, revokeObjectURL() {} }
  globalThis.window = { setTimeout: () => 1 }

  const t = createTransport()
  const bridge = createBridge({ source: new FakeSource(new Uint8Array(2)), transport: t })
  const { received } = probe(t)

  // 1) 发起选区保存 → 应回 selectionWavSaveReady
  t.postMessage({ type: 'requestSelectionWavSave', requestId: 9, fileName: 'sel_0.00s-1.00s.wav' })
  const ready = received.find(m => m.type === 'selectionWavSaveReady')
  assert.ok(ready, '回 Ready')
  assert.equal(ready.requestId, 9)

  // 2) 模拟 webview 分块上传（两块 base64 + isLast）
  const payload = new Uint8Array(600)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 256
  const b64 = Buffer.from(payload).toString('base64')
  // 模拟 SELECTION_WAV_CHUNK_SIZE 分块：这里拆两段
  const half = Math.floor(b64.length / 2)
  // 注意：真实编码器按字节分块再各自 base64；这里直接按 base64 拆（等价于 2 个 chunk 的字节级拼装）
  const payloadA = payload.slice(0, 300)
  const payloadB = payload.slice(300)
  t.postMessage({ type: 'writeSelectionWavChunk', requestId: 9, fileName: 'sel.wav', chunkIndex: 0, bytesBase64: Buffer.from(payloadA).toString('base64'), isLast: false })
  t.postMessage({ type: 'writeSelectionWavChunk', requestId: 9, fileName: 'sel.wav', chunkIndex: 1, bytesBase64: Buffer.from(payloadB).toString('base64'), isLast: true })

  // 3) isLast 触发下载：anchor.click 已被调，文件名正确
  assert.equal(downloads.length, 1, '触发一次下载')
  assert.equal(downloads[0].download, 'sel_0.00s-1.00s.wav', '文件名来自 requestSelectionWavSave')
  // Blob 内容 == payload（Blob stub 记录了 bytes；URL stub 记录了 blob 引用）
  const got = globalThis.__lastSelectionBlob?.bytes
  assert.ok(got, 'Blob 已创建')
  assert.equal(got.length, payload.length, '总字节数一致')
  for (let i = 0; i < payload.length; i += 37) {
    assert.equal(got[i], payload[i], `byte ${i} 一致`)
  }
  bridge.dispose()
  delete globalThis.document
  delete globalThis.Blob
  delete globalThis.URL
  delete globalThis.window
})

test('file-address: session 地址解析（含编码段与 query 截断）', () => {
  const a = parseSessionFileAddress('dsh-resource://file/session/abc123/test-fixtures/small_mono_s16.wav')
  assert.deepEqual(a, { sessionId: 'abc123', path: 'test-fixtures/small_mono_s16.wav' })
  // 带编码字符的段
  const b = parseSessionFileAddress('dsh-resource://file/session/s1/dir%20name/f%20ile.wav')
  assert.equal(b.path, 'dir name/f ile.wav')
  // query 截断
  const c = parseSessionFileAddress('dsh-resource://file/session/s2/x.wav?rev=1')
  assert.equal(c.path, 'x.wav')
  // 非法
  assert.equal(parseSessionFileAddress('dsh-resource://file/absolute/home/x.wav'), undefined)
  assert.equal(parseSessionFileAddress('sidebar://guide'), undefined)
  assert.equal(parseSessionFileAddress('dsh-resource://file/session/onlyid'), undefined)
})

test('file-address: fileNameOfAddress', () => {
  assert.equal(fileNameOfAddress('dsh-resource://file/session/abc/a/b/c.wav'), 'c.wav')
  assert.equal(fileNameOfAddress('not-a-url.wav'), 'not-a-url.wav')
})

test('bridge: downloadAudio 触发浏览器下载（Blob + anchor）', async () => {
  // 测试环境无 document —— 注入最小 stub
  const downloads = []
  const anchors = []
  globalThis.document = {
    createElement: tag => {
      const a = { tag, href: '', download: '', rel: '', click() { downloads.push(this) }, remove() {} }
      anchors.push(a)
      return a
    },
    body: { appendChild() {} },
  }
  globalThis.Blob = class Blob {
    constructor(parts) { this.parts = parts }
  }
  const urls = []
  globalThis.URL = { createObjectURL: b => { const u = 'blob:mock-' + urls.length; urls.push({ u, b }); return u }, revokeObjectURL() {} }
  const revoked = []
  const origRevoke = globalThis.URL.revokeObjectURL
  globalThis.URL.revokeObjectURL = u => revoked.push(u)
  const timeouts = []
  globalThis.window = { setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length } }

  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const t = createTransport()
  const bridge = createBridge({ source: new FakeSource(payload), transport: t })
  t.postMessage({ type: 'downloadAudio' })
  // 处理是 async 的（readAll promise）
  await new Promise(r => setTimeout(r, 20))

  assert.equal(downloads.length, 1, 'anchor.click 被调用')
  assert.equal(anchors[0].download, 'test.wav', '下载文件名正确')
  assert.match(anchors[0].href, /^blob:mock-/, 'href 指向 object URL')
  assert.equal(urls.length, 1, '创建了一个 object URL')
  // 30s 后 revoke
  assert.equal(timeouts[0]?.ms, 30000)
  timeouts[0].fn()
  assert.equal(revoked.length, 1, 'URL 已释放')
  bridge.dispose()

  // 清理 stub
  delete globalThis.document
  delete globalThis.Blob
  delete globalThis.URL
  delete globalThis.window
})

test('bridge: setLanguage 更新 config 并下行 configChanged', () => {
  const t = createTransport()
  const seen = []
  const bridge = createBridge({
    source: new FakeSource(new Uint8Array(2)),
    transport: t,
    onLanguageChange: v => seen.push(v),
  })
  const { received } = probe(t)
  bridge.setLanguage('zh-CN')
  const msg = received.find(m => m.type === 'configChanged')
  assert.ok(msg, 'configChanged 已下发')
  assert.equal(msg.config.language, 'zh-CN')
  assert.equal(bridge.getConfig().language, 'zh-CN')
  assert.deepEqual(seen, ['zh-CN'])
  bridge.dispose()
})
