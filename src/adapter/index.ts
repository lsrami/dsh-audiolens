/**
 * 传输适配器层：让上游 webview 渲染代码在 DSH 里不改一行地跑起来。
 *
 * 导出面：
 *   createTransport()     同页消息总线（上行 postMessage / 下行 deliver）
 *   createVsCodeApiShim() acquireVsCodeApi() 的结构替身
 *   mountAudioLens()      在 DOM 节点上挂载渲染层
 */
export { createTransport, type Transport, type TransportHandler } from './transport.ts'
export { createVsCodeApiShim, type VsCodeApi } from './vscode-api.ts'
export { mountAudioLens, type AudioLensMount } from './mount.ts'
