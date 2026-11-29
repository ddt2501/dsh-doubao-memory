/**
 * 记忆导出（v1.1.0 · P3）—— SQLite → wiki 抽象的候选选择 + 设置页视图。
 *
 * ## 固化（solidified）判据
 *
 * 不是所有记忆都值得抽象成人格材料。**反复被用到、且沉淀了一段时间的**才值得：
 *
 *   importance ≥ minImportance 且 recall_count ≥ minRecall 且 年龄 ≥ minAgeDays
 *
 * 库级默认 0.6 / 2 次 / 7 天——保守起步，防"刚抽出来就上升为人格"。
 * 手工/早期抽象可用 CLI 参数放宽（显式行为，不改库级默认）。
 *
 * ## 可配闸门 + 降级（2026-11-28 · P2-F3）
 *
 * 严格默认在活库上恒 0 产出（recall_count 全 0、库龄不足 7 天）⇒ wiki 从未拿到材料。
 * 现在闸门可配：Config `factMemory.solidify`（默认 SOLIDIFY_CONFIG_DEFAULTS =
 * 0.6 / 0 次 / 3 天）由宿主写 `state/fact-memory.config.json`，导出脚本无 CLI 旗标时读它；
 * CLI 旗标仍最高优先。严格闸门 0 候选时**降级**按重要度取 top-N（≤20），
 * 输出 `degraded:true`、每条 `solidified:false`——degraded 候选只进 02-USER/04-INSIGHTS，
 * 不进 01-IDENTITY 人格断言（见 RUNTIME/prompts/wiki.md）。
 *
 * ## 出处链
 *
 * 导出带 `id` 与 `source_ref`：wiki 断言的 `来源` 写
 * `"memory#<id> · <source_ref>"` ⇒ 对话 → 记忆 → 人格材料 全程可追溯。
 */

const DAY_MS = 86_400_000

export const SOLIDIFIED_DEFAULTS = { minImportance: 0.6, minRecall: 2, minAgeDays: 7 }

/**
 * 配置层闸门默认（Config `factMemory.solidify` 与宿主写标志文件的回落值）。
 * minRecall 起步必须 0：活库 recall_count 全 0，设 1 仍是 0 产出。
 * 2026-11-28 · P2 分层解耦：常量下沉 core/solidify.js（config.js 不再跨域直取本文件），
 * 这里保留 re-export，导出形状不变。
 */
export { SOLIDIFY_CONFIG_DEFAULTS } from '../core/solidify.js'

/** 降级出口最多给多少条（防把整个库灌进 wiki） */
export const DEGRADED_LIMIT = 20

/**
 * 合并闸门参数（纯函数）：后面的来源覆盖前面的；只认有限且 ≥0 的数。
 * 用法：resolveSolidify(配置文件.solidify, CLI 旗标) —— CLI 最高优先；
 * 都没有 ⇒ 回落库级严格默认 SOLIDIFIED_DEFAULTS（保持旧行为）。
 */
export function resolveSolidify(...sources) {
  const out = { ...SOLIDIFIED_DEFAULTS }
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue
    for (const k of ['minImportance', 'minRecall', 'minAgeDays']) {
      const n = Number(src[k])
      if (Number.isFinite(n) && n >= 0) out[k] = n
    }
  }
  return out
}

/** 从当前有效记忆里选固化候选（纯函数，不修改输入）。 */
export function selectSolidified(facts, opts = {}, now = Date.now()) {
  const { minImportance, minRecall, minAgeDays } = { ...SOLIDIFIED_DEFAULTS, ...opts }
  return (facts ?? []).filter((m) => {
    if (m.status !== 'active' || m.valid_to != null) return false
    if (Number(m.importance) < minImportance) return false
    if ((m.recall_count || 0) < minRecall) return false
    const born = Date.parse(m.created_at ?? '')
    if (!Number.isFinite(born)) return false
    return (now - born) / DAY_MS >= minAgeDays
  })
}

/**
 * 降级候选（纯函数，不修改输入）：固化闸门 0 产出时的出口——
 * 当前有效记忆里按重要度取 top-N（≤ DEGRADED_LIMIT）。
 * 这些记忆**未固化**（调用方标 `solidified:false`），只够进 02-USER/04-INSIGHTS，
 * 不够进 01-IDENTITY 人格断言。
 */
export function selectDegraded(facts, { limit = DEGRADED_LIMIT } = {}) {
  const n = Math.max(0, Math.min(DEGRADED_LIMIT, Number(limit) || 0))
  return (facts ?? [])
    .filter((m) => m.status === 'active' && m.valid_to == null)
    .sort((a, b) => Number(b.importance) - Number(a.importance))
    .slice(0, n)
}

/** 导出行（给 wiki LLM 读：带 id 供引用，带 quote 供核对，不带内部衰减字段）。 */
export function exportRow(m) {
  return {
    id: m.id,
    subject: m.subject,
    predicate: m.predicate,
    object: m.object,
    type: m.type,
    source_ref: m.source_ref,
    quote: m.quote,
    importance: m.importance,
    recall_count: m.recall_count,
    created_at: m.created_at,
  }
}

/**
 * 设置页浏览视图（Host 写 `<stateDir>/views/facts.json`，client 经 DSH home 的
 * 指针索引 + workspaceFiles.read 读；2026-11-28 · P1-1 起不再写工作区）。
 * 只读摘要：计数 + 按重要度排序的 top-N 当前有效记忆。
 * `solidify`/`solidifiedCount`（2026-11-28 · P2-F3）：当前闸门参数 + 固化候选数，
 * 让"wiki 能不能拿到材料"在设置页视图里可见（宿主传配置值；不传 ⇒ 库级严格默认）。
 */
export function buildFactView(store, { limit = 30, now = Date.now(), solidify } = {}) {
  const facts = store.list({ status: 'active' })
  const sorted = [...facts].sort((a, b) => Number(b.importance) - Number(a.importance))
  const gate = resolveSolidify(solidify)
  return {
    generatedAt: new Date(now).toISOString(),
    count: facts.length,
    total: store.count(),
    solidify: gate,
    solidifiedCount: selectSolidified(facts, gate, now).length,
    facts: sorted.slice(0, limit).map((m) => ({
      id: m.id,
      subject: m.subject,
      predicate: m.predicate,
      object: m.object,
      type: m.type,
      importance: m.importance,
      recallCount: m.recall_count,
      pinned: m.pinned === 1,
      createdAt: m.created_at,
    })),
  }
}