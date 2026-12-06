/**
 * core/snapshot-digest —— SNAPSHOT_LATEST.md（末那识周期总结）的共享解析
 * （2026-11-28 · F5 方案 A）。
 *
 * 原在 proactive/themes.js 的 readSnapshotDigest，只取六问摘要 + 演化锚点。
 * 现在主对话 persona section 也要读这份文件（住相块 + 六问摘要的有界节选）
 * ⇒ 共享工具下沉 core；themes.js 保留 re-export 兼容（旧入口形状不变）。
 *
 * ⚠️ 术语：SNAPSHOT_LATEST.md 是**末那识周期总结**（5 天一次，reflect phase 覆盖），
 *    **不是** per-turn 住相（每轮生成、走 lib/snapshot/* 注入）。本模块只读前者。
 *
 * 纯函数、无缓存、无状态：
 *   - parseSnapshotDigest(content) —— 文本 → {dwelling, questions, anchor} | null
 *   - readSnapshotDigest(file)     —— 读文件再解析；缺失/读失败/空模板 ⇒ null
 *
 * 六问与锚点的解析逻辑自 themes.js **逐字搬迁**（行为零变化）；
 * 新增 dwelling（「## 住相」下围栏代码块正文）。首期空模板（六问无内容、
 * 无演化锚点）仍返回 null —— 与旧版一致，消费端据此优雅退空。
 */

import { readFileSync } from 'node:fs'

/**
 * 解析 SNAPSHOT_LATEST.md 的文本内容（纯函数）。
 *
 * @param {string} content - 文件全文
 * @returns {{dwelling: string, questions: {key: string, label: string, text: string}[], anchor: string}|null}
 *   缺失内容 / 首期空模板（无六问且无锚点）⇒ null
 */
export function parseSnapshotDigest(content) {
  const text = String(content ?? '')
  if (!text.trim()) return null

  // 住相块：「## 住相」到下一个二级标题之间的围栏代码块正文
  let dwelling = ''
  const d = text.match(/## 住相\r?\n([\s\S]*?)(?=\r?\n## |\s*$)/)
  if (d) {
    const fence = d[1].match(/```[^\n]*\r?\n([\s\S]*?)\r?\n```/)
    if (fence) dwelling = fence[1].trim()
  }
  // 首期模板的占位句不算住相内容
  if (/^（还没有生成过/.test(dwelling)) dwelling = ''

  const questions = []
  // 「## 六问摘要」到「## 元信息」之间
  const m = text.match(/## 六问摘要\r?\n([\s\S]*?)(?=\r?\n## |\s*$)/)
  if (m) {
    for (const line of m[1].split('\n')) {
      const q = line.match(/^\s*-\s*\*\*(Q\d)\s*([^：*]+)\*\*\s*[：:]\s*(.+)$/)
      if (q) questions.push({ key: q[1], label: q[2].trim(), text: q[3].trim() })
    }
  }
  // 演化锚点在「## 元信息」里
  let anchor = ''
  const a = text.match(/演化锚点[:：]\s*(.+)/)
  if (a) anchor = a[1].trim()
  if (!questions.length && !anchor) return null
  return { dwelling, questions, anchor }
}

/**
 * 读 SNAPSHOT_LATEST.md 并解析。文件缺失 / 读失败 / 空模板 ⇒ null（不抛错）。
 *
 * @param {string} file - SNAPSHOT_LATEST.md 路径
 * @returns {{dwelling: string, questions: object[], anchor: string}|null}
 */
export function readSnapshotDigest(file) {
  let content = ''
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  return parseSnapshotDigest(content)
}