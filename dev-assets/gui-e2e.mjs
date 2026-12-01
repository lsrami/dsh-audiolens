import { chromium } from 'playwright-core'
const exe = '/root/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell'
const fileName = process.argv[3]
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1700, height: 950 } })
const errors = []
const consoleLines = []
page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)))
page.on('console', m => consoleLines.push(m.text().slice(0, 200)))
await page.goto(process.argv[2], { waitUntil: 'networkidle', timeout: 60000 })
await page.waitForTimeout(6000)
await page.evaluate(() => {
  const dlg = document.querySelector('.qcPELW_root')
  if (dlg) { const e = [...dlg.querySelectorAll('button')].filter(b => !(b.textContent || '').trim()); if (e.length) { e[0].click(); return } }
  ;[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'Continue')?.click()
})
await page.waitForTimeout(2500)
const ns = page.getByRole('button', { name: 'New Session' })
if (await ns.count() > 0) { await ns.first().click({ timeout: 8000 }).catch(() => {}); await page.waitForTimeout(4000) }
await page.getByRole('button', { name: 'Open right sidebar' }).first().click({ timeout: 8000 }).catch(() => {})
await page.waitForTimeout(2000)
await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === 'New tab'); if (b) b.click() })
await page.waitForTimeout(2500)
await page.evaluate(() => {
  const el = [...document.querySelectorAll('*')].filter(n => (n.textContent || '').trim().startsWith('Workspace files') && n.children.length === 0)[0]
  if (!el) return
  let t = el
  for (let i = 0; i < 5 && t; i++) { if (t.tagName === 'BUTTON' || t.getAttribute('role') === 'option') break; t = t.parentElement }
  t?.click()
})
await page.waitForTimeout(5000)
async function expandViaAction(name) {
  for (let i = 0; i < 12; i++) {
    const ok = await page.evaluate(n => {
      const rows = [...document.querySelectorAll('.Lgz0XW_item')]
      const item = rows.find(r => (r.textContent || '').trim() === n)
      if (!item) return false
      item.querySelector('.Lgz0XW_action')?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))
      return true
    }, name)
    if (ok) break
    await page.waitForTimeout(700)
  }
  await page.waitForTimeout(2200)
}
await expandViaAction('audiolens-dsh')
await expandViaAction('test-fixtures')
const fileRow = page.locator('.Lgz0XW_row', { hasText: fileName }).first()
await fileRow.scrollIntoViewIfNeeded().catch(() => {})
await fileRow.dblclick({ timeout: 12000 }).catch(async () => { await fileRow.click({ timeout: 8000 }).catch(() => {}) })
// 轮询 fileMeta（含文件名）
let meta = null
for (let i = 0; i < 40; i++) {
  meta = await page.evaluate(() => document.querySelector('#fileMeta')?.textContent?.trim() ?? null)
  if (meta) break
  await page.waitForTimeout(1000)
}
await page.waitForTimeout(6000)
const out = await page.evaluate(f => {
  const cands = [...document.querySelectorAll('canvas')].filter(c => c.getBoundingClientRect().x > 400 && c.width > 200)
  const analyze = c => {
    const ctx = c.getContext('2d')
    const W = c.width, H = c.height
    const img = ctx.getImageData(0, 0, W, H).data
    const bg = [img[0], img[1], img[2]]
    const cols = []
    for (let x = 0; x < W; x += 2) {
      let top = -1, bot = -1
      for (let y = 0; y < H; y++) {
        const i = (y * W + x) * 4
        if (Math.abs(img[i] - bg[0]) + Math.abs(img[i+1] - bg[1]) + Math.abs(img[i+2] - bg[2]) > 30) {
          if (top < 0) top = y
          bot = y
        }
      }
      if (top >= 0) cols.push([top, bot])
    }
    const spans = cols.map(([t, b]) => b - t)
    const tops = cols.map(([t]) => t)
    return {
      size: `${W}x${H}`,
      cols: cols.length,
      spanMin: spans.length ? Math.min(...spans) : 0,
      spanMax: spans.length ? Math.max(...spans) : 0,
      topChanges: +new Set(tops).size,
    }
  }
  return {
    fileMeta: document.querySelector('#fileMeta')?.textContent?.trim(),
    status: document.querySelector('#status')?.textContent?.trim(),
    canvases: cands.map(analyze),
  }
}, fileName)
console.log(JSON.stringify({ fileName, meta, ...out, errors: errors.slice(0, 3) }, null, 2))
await browser.close()
