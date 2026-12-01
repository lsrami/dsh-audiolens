/**
 * dsh-audiolens — 宿主半（Host face）。
 *
 * 宿主半的职责（随移植层级推进逐步补齐）：
 *   · 为音频标签页提供分块随机读取（workspaceFiles.readBytes 的 range 参数）
 *   · 用外部 ffmpeg 把 mp3/flac/ogg 等压缩格式解码为 PCM
 *
 * 当前为熔断关卡（spike）阶段：宿主半只做一次加载日志，用来证明
 * 「包能被 DSH 载入」这一半链路成立。真正的音频服务在后续步骤加入。
 *
 * 说明：客户端的音频查看器 UI 不在这个文件里，它在 ./client（lib/client.js）。
 */

export const name = 'dsh-audiolens'

export function apply(ctx) {
  // 熔断关卡证据：这一行出现在启动日志里，才说明宿主半被 Cordis 激活了。
  console.log('[audiolens] host face loaded')

  ctx.effect(() => {
    return () => {
      console.log('[audiolens] host face disposed')
    }
  })
}
