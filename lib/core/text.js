/**
 * core/text —— 跨域共享的文本纯函数（2026-11-28 · P2 分层解耦）。
 *
 * charOverlap 原在 jitrl/recall.js，被 memory/retrieval.js 跨域直取
 * ⇒ 下沉到 core（jitrl/recall.js 保留 re-export 兼容）。逻辑逐字搬迁。
 */

/** 字符集重合度（0-1），与现有 relevantThemes 的算法一致。 */
export function charOverlap(text, desc) {
  const a = new Set(String(text ?? ''))
  const b = new Set(String(desc ?? ''))
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const ch of b) if (a.has(ch)) inter++
  return inter / b.size
}