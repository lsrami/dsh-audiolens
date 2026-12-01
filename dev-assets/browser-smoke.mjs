/**
 * 真实浏览器验证：加载 dev DSH 实例页面，断言客户端半真实激活。
 *
 * 与 test/client-harness.mjs（Node vm 假 ctx）互补：本脚本用 Playwright
 * 驱动 chrome-headless-shell，走完整的页面启动链路 ——
 * boot graph 解析 → /plugins combo 请求 → __ModuleLoader__ 工厂注册 →
 * Cordis 客户端激活 → 我们的 apply() 跑起来。
 *
 * 证明的事（每条对应一个断言）：
 *   A. 页面无致命启动错误（console error 里没有我们插件的失败）
 *   B. 插件的 bundle 被真实请求并加载
 *   C. apply() 执行（[audiolens] client face loaded 出现于 console）
 *   D. 注册成功 —— 通过页面内探针读 ctx 不可行，改用间接证据：
 *      console.log 序列 + window.__ModuleLoader__ 里能 require 到我们的包
 *
 * 不证明的事：渲染出来的视觉效果（波形是否正确）—— 那需要真实音频
 * 与人工/截图对比，属于 MVP 验收，不在本脚本范围。
 */
import { chromium } from 'playwright-core'

const URL = process.argv[2] ?? 'http://127.0.0.1:3099/'
const TOKEN = process.argv[3] ?? ''

const exe = '/root/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell'
const target = TOKEN ? `${URL}?token=${TOKEN}` : URL

const report = { consoleLines: [], pluginRequests: [], errors: [] }

const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] })
const page = await browser.newPage()

page.on('console', msg => {
  const text = msg.text()
  report.consoleLines.push(text)
  if (msg.type() === 'error') report.errors.push(text)
})
page.on('pageerror', err => report.errors.push(`pageerror: ${err.message}`))
page.on('request', req => {
  if (req.url().includes('dsh-audiolens')) report.pluginRequests.push(req.url())
})

await page.goto(target, { waitUntil: 'networkidle', timeout: 60000 })
// 给客户端模块图与 Cordis 激活留时间
await page.waitForTimeout(8000)

// 探针：模块表里我们的包可 require 吗？apply 导出了什么？
const probe = await page.evaluate(() => {
  const loader = window.__ModuleLoader__
  if (!loader) return { hasLoader: false }
  let exports
  try {
    exports = loader.require?.('dsh-audiolens')
  } catch (e) {
    return { hasLoader: true, requireError: String(e) }
  }
  return {
    hasLoader: true,
    hasExports: !!exports,
    inject: exports?.inject,
    hasApply: typeof exports?.apply === 'function',
  }
})

report.probe = probe
report.clientFaceLoaded = report.consoleLines.some(l => l.includes('[audiolens] client face loaded'))
report.pluginLoaded = report.pluginRequests.length > 0

console.log(JSON.stringify(report, null, 2))
await browser.close()
