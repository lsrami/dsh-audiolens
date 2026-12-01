/**
 * 客户端半的机械验证（无需浏览器）。
 *
 * 原理：DSH 客户端 bundle 的格式是
 *   window.__ModuleLoader__.load({ id, factory })
 * 其中 factory 接收一个 require 函数并返回模块导出。浏览器侧只是一张模块表。
 * 所以可以在 Node 里复刻这张表的最小版本，捕获 load() 调用，然后真的执行
 * factory，再用一个假的 ctx 记录它注册了什么。
 *
 * 这能证明：bundle 可解析、导出正确、apply 可执行、注册调用参数正确。
 * 它不能证明：浏览器里渲染出来的样子 —— 那需要真实浏览器，另行标注。
 *
 * 用法：node test/client-harness.mjs <bundle.js>
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const bundlePath = process.argv[2]
if (!bundlePath) {
  console.error('用法: node test/client-harness.mjs <bundle.js>')
  process.exit(2)
}

const code = readFileSync(bundlePath, 'utf8')

// ── 装载捕获 ────────────────────────────────────────────────────────────────
const loaded = []
const sandboxWindow = {
  __ModuleLoader__: {
    load(entry) {
      loaded.push(entry)
    },
  },
}
sandboxWindow.window = sandboxWindow

const context = vm.createContext({
  window: sandboxWindow,
  globalThis: sandboxWindow,
  console,
  setTimeout,
  clearTimeout,
  queueMicrotask,
})

try {
  vm.runInContext(code, context, { filename: bundlePath })
} catch (error) {
  console.error(JSON.stringify({ stage: 'parse-or-load', error: String(error) }))
  process.exit(1)
}

const report = { loadedCount: loaded.length, entries: [] }

for (const entry of loaded) {
  const row = { id: entry.id, hasFactory: typeof entry.factory === 'function' }

  // ── require 门面：只放开本插件真正需要的最小集合 ────────────────────────
  const nodeRequire = createRequire(import.meta.url)
  const requiredNames = []
  const fakeRequire = name => {
    requiredNames.push(name)
    if (name === 'react') {
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
      }
    }
    try {
      return nodeRequire(name)
    } catch {
      // 浏览器专有模块（如 dsh 客户端服务）在这里不存在，返回空对象即可：
      // 它们只被用于类型/运行时取值，本测试只关心注册调用是否发生。
      return {}
    }
  }
  row.required = requiredNames

  let exportsValue
  try {
    exportsValue = entry.factory(fakeRequire)
  } catch (error) {
    row.factoryError = String(error)
    report.entries.push(row)
    continue
  }

  row.hasApply = typeof exportsValue?.apply === 'function'
  row.inject = exportsValue?.inject

  // ── 假 ctx：记录注册与 effect ───────────────────────────────────────────
  const registrations = []
  const effects = []
  const makeCtx = () => ({
    effect(fn, label) {
      effects.push(label ?? '(unlabeled)')
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    slots: {
      inject(key, cb) {
        effects.push(`slots.inject(${key})`)
        return cb()
      },
      register(target, component) {
        registrations.push({ kind: 'slot', key: target.key, name: target.name, componentType: typeof component })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(definition) {
        registrations.push({
          kind: 'tabType',
          id: definition.id,
          kindValue: definition.kind,
          patterns: definition.patterns,
          hasTitle: typeof definition.title === 'function',
        })
        return () => {}
      },
    },
  })

  try {
    exportsValue.apply(makeCtx())
  } catch (error) {
    row.applyError = String(error)
  }

  row.registrations = registrations
  row.effects = effects
  report.entries.push(row)
}

console.log(JSON.stringify(report, null, 2))
