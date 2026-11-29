/**
 * lint · wiki 页老化（C2 宿主内管线，2026-11-29）—— **确定性数学，不用 LLM**。
 *
 * 逐字实现 RUNTIME/prompts/lint.md 第 2 组（§8 衰减 / §9 TTL / §10 三阶段遗忘）：
 *
 *   §8  days   = 今天 - 最后强化
 *       factor = exp(-days / half_life[分类])
 *       新重要度 = max(0.05, 重要度 × factor)
 *       强化次数 = floor(强化次数 × 0.5)
 *   §9  剩余 = 生存天数 - (今天 - 更新)
 *       剩余>0 → active；否则 重要度≥0.3 → active；否则 dormant
 *   §10 （只作用于 dormant）
 *       重要度≥0.9 → 遗忘阶段 0（永不删）
 *       阶段0 → 1 + 遗忘起始=今天
 *       阶段1 且 今天-遗忘起始≥7 → 2
 *       阶段2 且 今天-遗忘起始≥14 → 3 + archived
 *
 *   archived 冻结（M1，对照 store.decayBatch 的 WHERE status!='archived'）：
 *       archived 页不参与老化重算（否则 §9 把它写回 dormant，而 §10 只处理
 *       阶段 0/1/2 ⇒ 永不再 archived）。回 active 由 wiki phase/用户改状态，
 *       改后下一轮正常老化；算回 active 时清遗忘阶段/起始（对照 dynamics.ageMemory）。
 *
 * ## 与 dynamics.js 的关系
 *   SQLite 事实老化走 store.decayBatch（内部 dynamics.ageMemory，Design A：importance 基底不动）。
 *   wiki 页老化是**另一套公式**（importance 随时间衰减，half_life 按分类），但共享同一组语义常量
 *   （地板 0.05 / active 阈 0.3 / 免删 0.9）—— 经 memory facade 取 dynamics 常量，避免魔数漂移。
 *
 * ## 分层
 *   纯函数、无 IO。import 本域无；跨域只经 memory facade（常量）+ core/time（日历差）。
 */

import { IMPORTANCE_FLOOR, ACTIVE_R_THRESHOLD, PROTECT_IMPORTANCE } from '../memory/index.js'
import { calendarDaysBetween } from '../core/time.js'

/** 各分类半衰期（天）—— lint.md §8 表 / WikiMeta-Schema §3 */
export const HALF_LIFE = {
  '01-IDENTITY': 180,
  '02-USER': 90,
  '03-RELATIONSHIP': 60,
  '04-INSIGHTS': 30,
  '05-PROJECTS': 30,
}

/** 各分类默认 TTL（天）—— WikiMeta-Schema §3（frontmatter 缺 `生存天数` 时回退） */
export const DEFAULT_TTL = {
  '01-IDENTITY': 730,
  '02-USER': 365,
  '03-RELATIONSHIP': 180,
  '04-INSIGHTS': 90,
  '05-PROJECTS': 60,
}

const round3 = (x) => Math.round(x * 1000) / 1000

/** 日历差（b-a，天）；非法日期 ⇒ 0（不衰减，宁可不老化也不错算） */
function daysBetween(a, b) {
  if (!a || !b) return 0
  const d = calendarDaysBetween(a, b)
  return Number.isFinite(d) ? Math.max(0, d) : 0
}

/**
 * 算一个 wiki 页的老化结果（纯函数）。
 *
 * @param {object} f - readPageFields 结果
 * @param {string} category - 分类（目录名或 frontmatter `分类`）
 * @param {string} today - 宿主本地日 YYYY-MM-DD
 * @returns {{changes:object, transitions:object, importance:{from:number,to:number}}}
 *   changes 只含白名单字段；transitions 供报告统计。
 */
export function ageWikiPage(f, category, today) {
  const cat = f.category || category
  const halfLife = HALF_LIFE[cat] ?? 60
  const importance0 = Number.isFinite(f.importance) ? f.importance : 0.5
  const count0 = Number.isFinite(f.reinforcedCount) ? f.reinforcedCount : 0

  // ── archived 冻结（M1，对照 store.decayBatch WHERE status!='archived'）──
  // archived 页跳过全部老化重算：否则 §9 按公式把状态写回 dormant，而 §10 只
  // 处理阶段 0/1/2 ⇒ 阶段 3 永不推进、永不再 archived。冻结 = 不改任何字段
  // （changes 空 ⇒ 白名单改写落盘为 no-op），文件仍在原处、不物理删除。
  if ((f.status || 'active') === 'archived') {
    return {
      changes: {},
      importance: { from: importance0, to: importance0 },
      transitions: {
        decayed: false,
        activeToDormant: false,
        dormantToArchived: false,
        stageAdvanced: false,
        protected: false,
      },
    }
  }

  // ── §8 衰减 + 强化次数折半 ──────────────────────────────────────
  const anchor = f.lastReinforced || f.updated || f.created || today
  const days = daysBetween(anchor, today)
  const factor = Math.exp(-days / halfLife)
  const importance = round3(Math.max(IMPORTANCE_FLOOR, importance0 * factor))
  const reinforcedCount = Math.floor(count0 * 0.5)

  // ── §9 TTL 到期降级 ─────────────────────────────────────────────
  const ttl = Number.isFinite(f.ttlDays) ? f.ttlDays : (DEFAULT_TTL[cat] ?? 90)
  const updAnchor = f.updated || f.created || today
  const remaining = ttl - daysBetween(updAnchor, today)
  let status = (remaining > 0 || importance >= ACTIVE_R_THRESHOLD) ? 'active' : 'dormant'

  // ── §10 三阶段遗忘（只作用于 dormant）──────────────────────────
  let forgetStage = Number.isFinite(f.forgetStage) ? f.forgetStage : 0
  let forgetSince = f.forgetSince || null
  // 回 active ⇒ 清遗忘进度（M1，对照 dynamics.ageMemory 回 active 重置
  // forget_stage=0 / forget_since=null；不把旧阶段带进 active）
  if (status === 'active') {
    forgetStage = 0
    forgetSince = null
  }
  let protectedHit = false
  const prevStatus = f.status || 'active'
  const prevStage = forgetStage
  if (status === 'dormant') {
    if (importance >= PROTECT_IMPORTANCE) {
      forgetStage = 0
      protectedHit = true
    } else {
      const elapsed = daysBetween(forgetSince, today)
      if (forgetStage === 0) {
        forgetStage = 1
        forgetSince = today
      } else if (forgetStage === 1 && elapsed >= 7) {
        forgetStage = 2
      } else if (forgetStage === 2 && elapsed >= 14) {
        forgetStage = 3
        status = 'archived'
      }
    }
  }

  // ── 白名单 changes（重要度/强化次数恒写；状态/阶段恒写；遗忘起始有值才写）──
  const changes = {
    重要度: importance,
    强化次数: reinforcedCount,
    状态: status,
    遗忘阶段: forgetStage,
  }
  if (forgetSince != null || f.forgetSincePresent) changes['遗忘起始'] = forgetSince

  return {
    changes,
    importance: { from: importance0, to: importance },
    transitions: {
      decayed: importance !== importance0 || reinforcedCount !== count0,
      activeToDormant: prevStatus === 'active' && status === 'dormant',
      dormantToArchived: prevStatus === 'dormant' && status === 'archived',
      stageAdvanced: forgetStage > prevStage,
      protected: protectedHit,
    },
  }
}