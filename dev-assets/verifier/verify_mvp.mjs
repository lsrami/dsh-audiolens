#!/usr/bin/env node
/**
 * 独立 verifier：复算 AudioLens DSH 插件 MVP 的关键声明。
 *
 * 这个脚本被设计为「不信任执行者产物」：
 *   1. 不读 mvp-summary.json（那是执行者的自报）——它重新跑全部机械检查
 *   2. 每项检查独立可失败，输出一个 JSON 判定
 *
 * 检查项（每项独立取证）：
 *   A. upstream 34 个源文件 sha256 与冻结基线一致（未改上游）
 *   B. lib/client.js 构建产物存在且可被 __ModuleLoader__ harness 执行
 *      （捕获到 tabType(audio) + slot(sidebar.right.pane.tab) 注册）
 *   C. 单元测试 12/12 通过（adapter+bridge 协议闭环）
 *   D. 真实 GUI e2e：wav/mp3/flac/6ch/41.3MB 五个文件全部打开渲染
 *      （需要 dev 实例活着；不活着时此判为 INSUFFICIENT 而非 FAIL）
 *   E. 真值对照：夹具文件的 ffprobe 元数据与 GUI fileMeta 一致性已在
 *      e2e 输出中体现（fileMeta 与 GROUND_TRUTH.json 的 channels/sampleRate）
 *
 * 输出：单行 JSON（证据盒硬要求：绝不能 indent —— 已踩坑）
 *   {"result":"通过"|"不通过"|"证据不足", "checks":{...}}
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const checks = {}
let insufficient = []

function record(name, ok, detail) {
  checks[name] = { ok, ...(detail ? { detail } : {}) }
}

// ── A. upstream 基线 ────────────────────────────────────────────────────────
try {
  const base = JSON.parse(readFileSync(join(root, 'spec/UPSTREAM_BASELINE.json'), 'utf8'))
  const bad = []
  for (const row of base.files) {
    const actual = createHash('sha256').update(readFileSync(join(root, row.path))).digest('hex')
    if (actual !== row.sha256) bad.push(row.path)
  }
  record('upstream_baseline', bad.length === 0, `${base.files.length} files, changed: ${bad.length ? bad.join(',') : 'none'}`)
} catch (e) {
  record('upstream_baseline', false, String(e).slice(0, 100))
}

// ── B. 客户端 bundle 可执行（Node harness 复算注册）────────────────────────
try {
  const out = execFileSync('node', [join(root, 'test/client-harness.mjs'), join(root, 'lib/client.js')], {
    encoding: 'utf8', timeout: 30000,
  })
  const j = JSON.parse(out.slice(out.indexOf('{')))
  const e = j.entries[0]
  const tabType = e.registrations.find(r => r.kind === 'tabType')
  const slot = e.registrations.find(r => r.kind === 'slot')
  const ok = tabType?.kindValue === 'audio' && slot?.name === 'sidebar.right.pane.tab' && e.hasApply
  record('bundle_registers', ok, `tabType=${tabType?.kindValue}, slot=${slot?.name}, inject=${(e.inject || []).length} deps`)
} catch (e) {
  record('bundle_registers', false, String(e).slice(0, 120))
}

// ── C. 单元测试 ─────────────────────────────────────────────────────────────
try {
  const out = execFileSync('node', ['--test', join(root, 'test/adapter.test.mjs')], {
    encoding: 'utf8', timeout: 60000,
  })
  const pass = /# pass (\d+)/.exec(out)?.[1] ?? /ℹ pass (\d+)/.exec(out)?.[1]
  const fail = /# fail (\d+)/.exec(out)?.[1] ?? /ℹ fail (\d+)/.exec(out)?.[1]
  record('unit_tests', Number(fail) === 0 && Number(pass) >= 12, `pass=${pass} fail=${fail}`)
} catch (e) {
  const out = String(e.stdout || '') + String(e.stderr || '')
  const pass = /ℹ pass (\d+)/.exec(out)?.[1] ?? '0'
  const fail = /ℹ fail (\d+)/.exec(out)?.[1] ?? '?'
  record('unit_tests', Number(fail) === 0 && Number(pass) >= 12, `pass=${pass} fail=${fail}`)
}

// ── D. GUI e2e（dev 实例必须活着；死了判证据不足）─────────────────────────
const targets = ['small_mono_s16.wav', 'small_mono.mp3', 'real.flac', 'six_channel_f32.wav', 'large_over_32mb.wav']
const expected = {
  'small_mono_s16.wav': /1ch · 16000 Hz/,
  'small_mono.mp3': /1ch · 44100 Hz/,
  'real.flac': /1ch · 16000 Hz/,
  'six_channel_f32.wav': /6ch · 16000 Hz/,
  'large_over_32mb.wav': /1ch · 16000 Hz/,
}
const e2eResults = {}
try {
  // dev 实例存活探测
  const bootLog = readFileSync(join(root, '.devhome/boot.log'), 'utf8')
  const tok = /token=([A-Za-z0-9_-]+)/.exec(bootLog)?.[1]
  if (!tok) throw new Error('no-token')
  for (const f of targets) {
    try {
      const out = execFileSync('node', [
        join(root, 'test/gui-e2e.mjs'), `http://127.0.0.1:3099/?token=${tok}`, f,
      ], { encoding: 'utf8', timeout: 200000 })
      const j = JSON.parse(out.slice(out.indexOf('{')))
      const meta = j.fileMeta ?? ''
      const canvases = j.canvases?.length ?? 0
      const metaOk = expected[f].test(meta)
      const renderOk = canvases >= 3 && (j.canvases ?? []).every(c => c.cols > 100)
      e2eResults[f] = { metaOk, renderOk, canvases, meta: meta.slice(0, 40) }
    } catch (err) {
      e2eResults[f] = { error: String(err).slice(0, 80) }
    }
  }
  const allOk = Object.values(e2eResults).every(r => r.metaOk && r.renderOk)
  record('gui_e2e_all_formats', allOk, JSON.stringify(e2eResults).slice(0, 300))
} catch (e) {
  insufficient.push(`dev-instance: ${String(e).slice(0, 80)}`)
}

// ── 判定 ───────────────────────────────────────────────────────────────────
const allOk = Object.values(checks).every(c => c.ok)
const result = insufficient.length > 0 && Object.values(checks).filter(c => !c.ok).length === 0
  ? '证据不足'
  : allOk ? '通过' : '不通过'

// 证据盒硬要求：单行 JSON，绝不 indent
console.log(JSON.stringify({ result, checks, ...(insufficient.length ? { insufficient } : {}) }))
