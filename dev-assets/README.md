# 开发期验证资产

这些文件在开发机上验证移植正确性，依赖本机环境（DSH 安装路径、无头浏览器、
dev 实例），不适合在任意机器上直接运行：

- `remote-shape.test.mjs` —— 从本机 DSH 安装读取 workspaceFiles API 断言（路径 fallback 是开发机的）
- `client-harness.mjs` —— Node vm 里执行客户端 bundle，捕获注册调用
- `gui-e2e.mjs` —— Playwright + chrome-headless 驱动真实 GUI 的端到端验证
- `verifier/` —— 证据盒 verifier（四项机械检查：upstream 哈希/bundle 执行/单测/GUI e2e）

公开 CI 请只跑 `node --test test/adapter.test.mjs`（自包含，14 用例）。
