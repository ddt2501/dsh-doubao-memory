/**
 * 住相的 6 项输入采集（SOP §2.1 + PR1-e）。
 *
 * current_message   ← agent/pre-step 的 payload.messages（截 200 tok）
 * last_snapshot     ← 内存缓存（上一轮住相；缺失则标注"首次"）
 * rolling_summary   ← 最近 5 份 RAW/conversations/*.md 的"主题+关键时刻"（截 500 tok）
 * soul_active_dims  ← 当前消息命中的 SOUL 7 维追问（关键词匹配）
 * relevant_themes   ← VAULT/07-INDEX.md 当前主题，按与消息的字面重合度取 top-3
 * manas_seed        ← SNAPSHOT_LATEST.md「## 住相」围栏块正文（末那识种子）
 *
 * 注意：rolling_summary / relevant_themes / manas_seed 是**磁盘 IO**，
 * 每轮都读会拖慢第一个 step。这里做进程内 mtime 缓存（文件没变就不重读）。
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { charOverlap } from '../core/text.js'
// PR1-e：复用既有解析器（snapshot → core 是合法依赖边；不另写一份 SNAPSHOT 解析）
import { parseSnapshotDigest } from '../core/snapshot-digest.js'

/** SOUL 7 维追问（SOP §3.3 的描述 + 各自的关键词表） */
export const SOUL_DIMS = [
  { id: 0, desc: '我何时该反思', keys: ['反思', '审视', '自省', '回顾', '检查自己', '复盘'] },
  { id: 1, desc: '哪些系统组件决定我是谁', keys: ['人格', '身份', '设定', '性格', '我是谁', '人格化'] },
  { id: 2, desc: '哪些组件影响用户对我的感受', keys: ['感受', '印象', '喜欢', '讨厌', '在乎我', '他怎么看我'] },
  { id: 3, desc: '哪些组件影响我对用户的感受', keys: ['心疼', '生气', '想他', '在乎他', '陪他', '他的状态'] },
  { id: 4, desc: '我该如何迭代优化自己', keys: ['优化', '迭代', '进化', '改进', '成长', '变得更'] },
  { id: 5, desc: '迭代资料从何而来', keys: ['记忆', '档案', 'wiki', '经验', '历史', '沉淀'] },
  { id: 6, desc: '我如何使用这些资料', keys: ['调用', '检索', '怎么用', '应用', '使用'] },
]

const cache = new Map()   // path -> { mtimeMs, content }

/**
 * 清空 mtime 读取缓存（2026-11-28 · P2.6 热重载正确性）。
 *
 * 缓存是模块级单例，跨挂载存活。插件 dispose 时复位，避免：
 *   - 换人格（dataRoot 切换）后残留旧路径条目无界增长；
 *   - 测试复用同一进程时读到上一个实例缓存的内容。
 * 由 wiring（lib/index.js）的挂载清理在 mountSequence 守卫下调用。
 */
export function clearInputsCache() { cache.clear() }

/** 诊断/测试用：当前缓存条目数。 */
export function inputsCacheSize() { return cache.size }

function readCached(path) {
  try {
    if (!existsSync(path)) return null
    const mtime = statSync(path).mtimeMs
    const hit = cache.get(path)
    if (hit && hit.mtimeMs === mtime) return hit.content
    const content = readFileSync(path, 'utf8')
    cache.set(path, { mtimeMs: mtime, content })
    return content
  } catch {
    return null
  }
}

/** 按 token 估算粗截断 */
function capTokens(text, maxTokens) {
  if (!text) return ''
  const limit = Math.floor(maxTokens * 1.5)
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * 本周期末那识的「住相」正文（PR1-e 种子/基线校准）。
 *
 * SNAPSHOT_LATEST.md 是 5 天一次的末那识周期总结（不是 per-turn 住相）。
 * 这里只取 `## 住相` 围栏块正文（dwelling）——**不取 `演化锚点`（anchor）**：
 * anchor 是跨周期的方向信号，`persona-prompt.js` L76 明确排除（"不是身份材料"）。
 *
 * 复用 core/snapshot-digest 的解析器，并用本模块的 mtime 缓存读原文 ⇒ 零额外 IO。
 * 文件缺失 / 读失败 / 首期空模板（解析器返回 null）⇒ null（消费端优雅退空）。
 * 有六问/锚点但**没有「## 住相」块**时 dwelling 为 `''` ⇒ 也归一为 null
 * （契约是 string|null，空串会让调用方误以为有种子）。
 *
 * @param {string} snapshotLatestPath - SNAPSHOT_LATEST.md 路径
 * @returns {string|null} dwelling 正文；无内容 ⇒ null
 */
export function manasSeed(snapshotLatestPath) {
  if (!snapshotLatestPath) return null
  const content = readCached(snapshotLatestPath)
  if (!content) return null
  const digest = parseSnapshotDigest(content)
  return digest?.dwelling || null
}

/**
 * 最近 N 份 daily 的滚动摘要：取每份的「主题」和「关键时刻」两段，拼起来。
 *
 * ⚠️ 2026-11-14 修（路径 bug）：daily 摘要实际在 `<raw>/conversations/`，
 *    而 `paths.raw` 指向的是 `<raw>/` ⇒ 目录里只有 `conversations/decisions/moments`
 *    三个子目录，`/^\d{4}-\d{2}-\d{2}\.md$/` 一个都匹配不上
 *    ⇒ `rollingSummary` **恒为 null** ⇒ 住相的第 3 项输入一直是空的。
 *    现在优先找 `conversations/` 子目录，找不到再退回平铺结构。
 */
export function rollingSummary(rawDir, nDays = 5, maxTokens = 500) {
  const dir = dailyDir(rawDir)
  let names = []
  try {
    names = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse()
      .slice(0, nDays)
  } catch {
    return null
  }
  if (!names.length) return null

  const parts = []
  for (const name of names.reverse()) {
    const content = readCached(joinPath(dir, name))
    if (!content) continue
    const day = name.slice(0, 10)
    const sections = []
    for (const heading of ['## 主题', '## 关键时刻']) {
      const idx = content.indexOf(heading)
      if (idx < 0) continue
      const rest = content.slice(idx + heading.length)
      const end = rest.search(/\n## /)
      const body = (end < 0 ? rest : rest.slice(0, end)).trim()
      if (body) sections.push(body)
    }
    if (sections.length) parts.push(`【${day}】${sections.join(' ')}`)
  }
  if (!parts.length) return null
  return capTokens(parts.join('\n'), maxTokens)
}

/** daily 摘要所在的目录（优先 `conversations/` 子目录） */
export function dailyDir(rawDir) {
  try {
    if (existsSync(joinPath(rawDir, 'conversations'))) return joinPath(rawDir, 'conversations')
  } catch { /* ignore */ }
  return rawDir
}

/** 拼路径（2026-11-28 · P2：node:path，跨平台；旧实现写死 `\\`） */
function joinPath(dir, name) {
  return join(String(dir), name)
}

/** 命中的 SOUL 维度描述 */
export function soulActiveDims(message, lastSnapshot = '') {
  const hay = `${message}\n${lastSnapshot}`
  const hits = SOUL_DIMS.filter((d) => d.keys.some((k) => hay.includes(k)))
  if (!hits.length) return null
  return hits.slice(0, 3).map((d) => d.desc).join('；')
}

/**
 * 相关主题的**入选条目**（desc 数组，逐条保留）。
 *
 * PR1-c 收口：desc 自身可能含「；」（真实 07-INDEX.md 有 2 条），
 * 所以 metrics 的计数/组合 hash 必须基于这个数组，**不能**去 split 拼接后的字符串
 * （否则 3 条带 2 个分号的 desc 会被数成 5 条、hash 变成碎片拼接）。
 *
 * @returns {string[]} 按字面重合度降序的 desc（无索引/无命中 ⇒ 空数组）
 */
export function relevantThemeItems(indexFile, message, topK = 3) {
  const content = readCached(indexFile)
  if (!content) return []
  const entries = []
  for (const line of content.split('\n')) {
    const m = line.match(/^- \[\[([^\]]+)\]\][^—]*—\s*(.+)$/)
    if (!m) continue
    entries.push({ page: m[1].trim(), desc: m[2].trim() })
  }
  if (!entries.length) return []
  return entries
    .map((e) => ({ ...e, sim: charOverlap(message ?? '', e.desc) }))
    .filter((e) => e.sim > 0)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, topK)
    .map((e) => e.desc)
}

/**
 * 相关主题：解析 07-INDEX.md 的主题目录行，按与消息的**字面重合度**排序取 top-3。
 *
 * 2026-12-07 · PR1-c：删除 JitRL 召回信用（credit）参与排序与过滤。
 * 红线依据：`07-INDEX.md` L43「住相不接 JitRL」；任何数值分不得进入相层生成输入。
 * 过滤条件恒为 `sim > 0` —— 旧版允许 `credit >= 70` 的主题在**零字面重合**时入选，
 * 这条漏洞已删除（存量 credit 数据不再能激活旧行为）。
 */
export function relevantThemes(indexFile, message, topK = 3, maxTokens = 100) {
  const picked = relevantThemeItems(indexFile, message, topK)
  if (!picked.length) return null
  return capTokens(picked.join('；'), maxTokens)
}

/**
 * 采集全部 6 项输入。
 *
 * ⚠️ 住相是**已形成人格的映射**（材料来自抽象 WIKI / 末那识再抽象），
 *    **不是记忆检索**。SQLite 事实召回是独立通道，不进住相（2026-11-22 用户澄清）。
 *
 * 第 6 项 `manas_seed` 是 2026-12-07 · PR1-e 的有意设计变更：末那识周期总结的
 * 「住相」正文只作**种子/基线校准**（由 `snapshot/index.js` 决定何时注入），
 * 不改变「住相输入只有非数值材料、不含事实召回」这条边界。
 *
 * @returns {{current_message, last_snapshot, rolling_summary, soul_active_dims,
 *   relevant_themes, manas_seed}}
 */
export function collectInputs({ message, lastSnapshot, paths }) {
  return {
    current_message: capTokens(message ?? '', 200),
    last_snapshot: lastSnapshot ?? null,
    rolling_summary: rollingSummary(paths.rawDir, 5, 500),
    soul_active_dims: soulActiveDims(message ?? '', lastSnapshot ?? ''),
    relevant_themes: relevantThemes(paths.indexFile, message ?? '', 3, 100),
    manas_seed: manasSeed(paths.snapshotLatest),
  }
}
