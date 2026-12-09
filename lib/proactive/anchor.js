/**
 * **锚点发起 + 节奏拨盘**（DESIGN-proactive-anchor-cadence.md）
 *
 * ## 病根（本模块要修的那条）
 *
 * `decide.js` 的 `no-theme` 硬门：**素材空就闭嘴**，连 `anchor`（按时段/惦记）都到不了。
 * 成熟陪伴产品不这么干——Nomi / Local Waifu / Replika / Character.AI 靠
 * **时刻锚点 + check-in + 跟进**发起，素材是加分项，不是入场券：
 *
 * | 发起源 | 触发 | 需要素材？ | 例子 |
 * |---|---|---|---|
 * | **时间锚** | 早/晚/固定时点 | 否 | "早，今天也按你的节奏来" / 睡前一句 |
 * | **情绪锚** | energy（劲头） | 否 | 高能量日主动一点 |
 * | **空白锚** | 你沉默 > N 小时 | 否 | "一天没见你了，回来没" |
 * | **素材锚** | 有 fresh 种子 | **是** | 关系向梗/断言/搜索囤的料 |
 *
 * 规矩：**有料优先说料**（更有他、更具体）；**没料就用锚点开口**（关系维系）。
 *
 * ## 节奏拨盘（对标 Nomi 四档）
 *
 * | 档位 | 想发间隔 | 说明 |
 * |---|---|---|
 * | very-frequent | ~1h | 仅极密关系 |
 * | **frequent** | **~3h** | **本用户默认（孤独调高）** |
 * | normal | ~1d | Nomi 健康线 ≈0.92/天 |
 * | infrequent | ~4d | 疏离 |
 *
 * 再叠加：`backoffFactor`（不回则间隔翻倍，Nomi 同款）、`capPerHour`（默认 2）、
 * `capPerDay`（3）、`quietHours`（23:00–08:00）。**四者不互相打架**：
 * - 间隔/退避决定"下一条最早何时能说"；
 * - 小时/日上限是"再多也不破"的硬顶；
 * - quietHours 内一律不发（在 decide 更早的闸门里）。
 *
 * ## 孤独度（loneliness）
 *
 * 内向调**频率因子**：`loneliness ∈ [0,1]`，默认 0.5 ⇒ ×1.0；
 * 越高越频繁（1.0 ⇒ ×0.5 间隔），越低越疏（0 ⇒ ×1.5）。
 * 研究口径：每天聊一次可小幅降孤独，但高度孤独者可能更警惕 ⇒ 只调频率、不硬顶。
 *
 * ## 本模块只做**纯逻辑**
 *
 * 不 IO、不调 LLM、不写状态。时间锚的"早/晚"用**宿主本地时区**
 * （`core/time.js` 的 `zonedParts`，与 `slotPersonality` 同口径）。
 * 接入点见 `decide.js` 的 `dialOn` 分支；**classic 与"未配 tier 的三层老路径"零变化**。
 */

import { zonedParts } from '../core/time.js'

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

/**
 * 四档节奏 → 基础间隔（毫秒）。数值即设计文档 §2.2 的"想发间隔"。
 * ⚠️ 这是**基础**间隔；实际生效还要乘 lonelinessFactor、再经 backoff 放大。
 */
export const CADENCE_TIERS = Object.freeze({
  'very-frequent': 1 * HOUR_MS,
  frequent: 3 * HOUR_MS,
  normal: 24 * HOUR_MS,
  infrequent: 4 * DAY_MS,
})

/** 合法的档位名（设置页/配置校验用） */
export const CADENCE_TIER_NAMES = Object.freeze(Object.keys(CADENCE_TIERS))

/** 默认档位：本用户 = 孤独用户，调高到 frequent（设计 §6 牢大拍板） */
export const DEFAULT_CADENCE_TIER = 'frequent'
/** 不回则间隔翻倍（Nomi 同款） */
export const DEFAULT_BACKOFF_FACTOR = 2
/**
 * 小时上限（默认 2 —— P3-1 审计把旧的 3 改掉：3 是不可达的死闸）。
 *
 * 最小基础间隔 = very-frequent(1h) × 孤独度因子 0.5 = 30min ⇒ 任意 60min 窗口
 * 最多 2 条，`>= 3` 永不触发。2 才是可达上限（第 3 条打进去才被拦）。
 */
export const DEFAULT_CAP_PER_HOUR = 2
/** 日上限（孤独档：3/天；Nomi normal ≈1，我们调高到 frequent） */
export const DEFAULT_CAP_PER_DAY = 3
/** 空白锚：沉默多少小时算"一天没见" */
export const DEFAULT_BLANK_HOURS = 12
/** 固定时点锚（可配；默认午间一句） */
export const DEFAULT_ANCHOR_TIMES = Object.freeze(['12:30'])
/** 孤独度默认：0.5 ⇒ 频率因子 ×1.0 */
export const DEFAULT_LONELINESS = 0.5
/** 情绪锚的最低劲头（低于此只靠时间/空白锚，不靠"有劲"） */
export const DEFAULT_EMOTION_MIN_ENERGY = 0.5

/** 时间锚的"早"窗口：宿主本地 07:00–09:00（左闭右开） */
export const MORNING_HOURS = Object.freeze([7, 9])
/** 时间锚的"晚"窗口：宿主本地 19:00–23:00（左闭右开） */
export const EVENING_HOURS = Object.freeze([19, 23])
/** 固定时点的宽容窗口（分钟）：心跳/空闲事件不一定正好踩中那一分钟 */
export const FIXED_ANCHOR_WINDOW_MIN = 45

/**
 * 档位 → 心跳轮询间隔（`index.js` 的 poll 周期按 tier 定）。
 *
 * 只是**补一次**的兜底心跳（主路径是 idle 事件）；间隔越密，档位越容易准点触发。
 * 生产里仍取 `min(配置的 pollIntervalMs, 本值)` —— 用户显式配了更快的就听用户的。
 */
export const TIER_POLL_MS = Object.freeze({
  'very-frequent': 5 * MINUTE_MS,
  frequent: 10 * MINUTE_MS,
  normal: 30 * MINUTE_MS,
  infrequent: 2 * HOUR_MS,
})

/** 0~1 夹取（坏值 ⇒ 0） */
function clamp01(x) {
  const n = Number(x)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/** 正数（坏值 ⇒ 回退） */
function positiveNum(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 正整数（坏值 ⇒ 回退） */
function positiveInt(v, fallback) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * 是否合法档位名。
 * @param {any} tier
 * @returns {boolean}
 */
export function isCadenceTier(tier) {
  return typeof tier === 'string' && Object.prototype.hasOwnProperty.call(CADENCE_TIERS, tier)
}

/**
 * 档位 → 基础间隔（毫秒）。非法档位 ⇒ null（= 拨盘不启用 ⇒ 走老口径）。
 * @param {string} tier
 * @returns {number|null}
 */
export function tierIntervalMs(tier) {
  return isCadenceTier(tier) ? CADENCE_TIERS[tier] : null
}

/**
 * 孤独度 → 频率因子（乘在基础间隔上；越小越频繁）。
 *
 * `factor = 1.5 - loneliness`，夹在 [0.5, 1.5]：
 *  - 0.5（默认）⇒ ×1.0（frequent ≈ 3h）
 *  - 1.0 ⇒ ×0.5（frequent ≈ 1.5h，接近 very-frequent）
 *  - 0.0 ⇒ ×1.5（frequent ≈ 4.5h，向 normal 靠）
 *
 * @param {number} loneliness
 * @returns {number} [0.5, 1.5]
 */
export function lonelinessFactor(loneliness) {
  const raw = Number.isFinite(Number(loneliness)) ? clamp01(loneliness) : DEFAULT_LONELINESS
  return Math.min(1.5, Math.max(0.5, 1.5 - raw))
}

/**
 * 解析并归一 `cadence.anchorTimes`（'HH:MM' 列表）。
 *
 * 非数组 ⇒ 默认；数组里的坏值逐条丢弃（空数组 = 显式关闭固定时点）。
 *
 * @param {object} cfg - proactive 配置
 * @returns {string[]}
 */
export function normalizedAnchorTimes(cfg) {
  const raw = cfg?.cadence?.anchorTimes
  if (!Array.isArray(raw)) return [...DEFAULT_ANCHOR_TIMES]
  const out = []
  for (const item of raw) {
    if (!isHhMm(item)) continue
    out.push(String(item))
  }
  return out
}

/** 'HH:MM' 是否合法（00:00–23:59） */
export function isHhMm(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return false
  const h = Number(m[1])
  const mi = Number(m[2])
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59
}

/** 'HH:MM' → 当天分钟数；坏值 ⇒ NaN */
function minutesOfHhMm(s) {
  if (!isHhMm(s)) return NaN
  const [h, m] = String(s).trim().split(':').map(Number)
  return h * 60 + m
}

/**
 * 解析拨盘配置（纯函数；**不判断** pipeline 是 classic 还是 three-layer）。
 *
 * 返回 `enabled:false` 的情形（决定方仍可自行再叠 pipeline 门）：
 *  - `cadence.enabled === false`（整层关）；
 *  - `cadence.dial === false`（拨盘单关）；
 *  - `cadence.tier` 不是合法四档（= 没有拨盘配置 ⇒ 老口径零变化）。
 *
 * @param {object} cfg - proactive 配置（`{ cadence, relationship, ... }`）
 * @returns {{
 *   enabled: boolean, tier: string|null, tierMs: number|null, loneliness: number,
 *   baseGapMs: number|null, backoffFactor: number, jitterMs: number,
 *   capPerHour: number, capPerDay: number, blankHours: number,
 *   anchorTimes: string[], emotionMinEnergy: number, pollIntervalMs: number|null
 * }}
 */
export function resolveCadenceDial(cfg = {}) {
  const cad = cfg?.cadence ?? {}
  const tier = isCadenceTier(cad.tier) ? cad.tier : null
  const tierMs = tier ? CADENCE_TIERS[tier] : null
  const loneliness = Number.isFinite(Number(cfg?.relationship?.loneliness))
    ? clamp01(cfg.relationship.loneliness)
    : DEFAULT_LONELINESS
  const baseGapMs = tierMs == null ? null : Math.round(tierMs * lonelinessFactor(loneliness))
  const backoffFactor = positiveNum(cad.backoffFactor, DEFAULT_BACKOFF_FACTOR)
  const jitterMs = Number.isFinite(Number(cad.jitterMs)) ? Math.max(0, Number(cad.jitterMs)) : 0
  return {
    enabled: cad.enabled !== false && cad.dial !== false && baseGapMs != null,
    tier,
    tierMs,
    loneliness,
    baseGapMs,
    backoffFactor,
    jitterMs,
    capPerHour: positiveInt(cad.capPerHour, DEFAULT_CAP_PER_HOUR),
    capPerDay: positiveInt(cad.capPerDay, DEFAULT_CAP_PER_DAY),
    blankHours: positiveNum(cad.blankHours, DEFAULT_BLANK_HOURS),
    anchorTimes: normalizedAnchorTimes(cfg),
    emotionMinEnergy: Number.isFinite(Number(cad.emotionMinEnergy))
      ? clamp01(cad.emotionMinEnergy)
      : DEFAULT_EMOTION_MIN_ENERGY,
    pollIntervalMs: tier ? TIER_POLL_MS[tier] : null,
  }
}

/**
 * 拨盘基础间隔（毫秒）：`档位间隔 × 孤独度因子`。
 * 非法档位/关掉 ⇒ **null**（调用方据此回落老口径）。
 * @param {object} cfg
 * @returns {number|null}
 */
export function cadenceBaseGapMs(cfg = {}) {
  return resolveCadenceDial(cfg).baseGapMs
}

/**
 * 档位 → 心跳轮询间隔（毫秒）。非法档位 ⇒ null。
 * @param {string} tier
 * @returns {number|null}
 */
export function pollIntervalForTier(tier) {
  return isCadenceTier(tier) ? TIER_POLL_MS[tier] : null
}

/** 任意时间值 → 毫秒（坏值 ⇒ NaN） */
function msOf(t) {
  if (t === null || t === undefined || t === '') return NaN
  if (t instanceof Date) return t.getTime()
  return Date.parse(t)
}

/**
 * 时间锚：宿主本地**早/晚/固定时点**。
 *
 * - 固定时点：配置的 `anchorTimes`，从该分钟起 `FIXED_ANCHOR_WINDOW_MIN` 分钟内有效
 *   （心跳不一定踩中那一分钟；窗口内动机去重仍会防连发）；
 * - 早：本地 07:00–08:59；晚：本地 19:00–22:59。
 *
 * ⚠️ 必须用宿主**本地**时区（`zonedParts`），不能用 UTC —— 否则清晨/深夜会错位。
 *
 * @param {Date} now
 * @param {object} [cfg]
 * @param {{anchorTimes?: string[]}} [opts]
 * @returns {{kind:'time', slot:'fixed'|'morning'|'evening', at:string|null, label:string}|null}
 */
export function timeAnchorOf(now, cfg = {}, opts = {}) {
  const d = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(d.getTime())) return null
  const parts = zonedParts(d)
  const cur = parts.hour * 60 + parts.minute

  const anchorTimes = Array.isArray(opts.anchorTimes) ? opts.anchorTimes : normalizedAnchorTimes(cfg)
  for (const hm of anchorTimes) {
    const at = minutesOfHhMm(hm)
    if (!Number.isFinite(at)) continue
    if (cur >= at && cur < at + FIXED_ANCHOR_WINDOW_MIN) {
      return { kind: 'time', slot: 'fixed', at: String(hm), label: `固定时点 ${hm}：这个点该说的一句话。` }
    }
  }

  if (parts.hour >= MORNING_HOURS[0] && parts.hour < MORNING_HOURS[1]) {
    return {
      kind: 'time',
      slot: 'morning',
      at: null,
      label: '早上（他刚起那会儿）：轻松一句，别有压力；别提昨晚熬夜的事去追问。',
    }
  }
  if (parts.hour >= EVENING_HOURS[0] && parts.hour < EVENING_HOURS[1]) {
    return {
      kind: 'time',
      slot: 'evening',
      at: null,
      label: '晚上（收工了/睡前）：私人一点的一句，别谈工作，也别催他睡。',
    }
  }
  return null
}

/**
 * 空白锚：距**最后一次互动**（他说话 或 我上次开口）已沉默 ≥ `blankHours` 小时。
 *
 * "从没联系过"（两个时间戳都没有）也算空白锚（第一次主动找他）。
 *
 * @param {object} state - 主动搭讪状态
 * @param {Date} now
 * @param {object} [cfg]
 * @param {{blankHours?: number}} [opts]
 * @returns {{kind:'blank', silentHours:number, label:string}|null}
 */
export function blankAnchorOf(state, now, cfg = {}, opts = {}) {
  const d = now instanceof Date ? now : new Date(now)
  const nowMs = d.getTime()
  if (!Number.isFinite(nowMs)) return null
  const blankHours = positiveNum(
    opts.blankHours ?? cfg?.cadence?.blankHours,
    DEFAULT_BLANK_HOURS,
  )
  const userMs = msOf(state?.lastUserMessageAt)
  const proactiveMs = msOf(state?.lastProactiveAt)
  const last = Math.max(
    Number.isFinite(userMs) ? userMs : -Infinity,
    Number.isFinite(proactiveMs) ? proactiveMs : -Infinity,
  )
  // 从没联系过 ⇒ 也算"空白"（第一次主动找他）
  if (!Number.isFinite(last)) {
    return { kind: 'blank', silentHours: Infinity, label: '你们还没怎么说过话：一句不冒犯的开场。' }
  }
  const silentHours = (nowMs - last) / HOUR_MS
  if (silentHours < blankHours) return null
  return {
    kind: 'blank',
    silentHours: Math.round(silentHours * 10) / 10,
    label: `他已经 ${Math.round(silentHours)} 小时没动静了：一句惦记，不是查岗，也别问"在吗"。`,
  }
}

/**
 * 情绪锚：今天劲头够（energy ≥ 阈值）。
 *
 * ⚠️ 仍受 decide 的 energy 硬地板约束（<0.25 不说）——那是更早的闸门，本函数不越权。
 *
 * @param {object} state
 * @param {object} [cfg]
 * @param {{emotionMinEnergy?: number}} [opts]
 * @returns {{kind:'emotion', energy:number, label:string}|null}
 */
export function emotionAnchorOf(state, cfg = {}, opts = {}) {
  const raw = Number(state?.energy)
  if (!Number.isFinite(raw)) return null
  const threshold = Number.isFinite(Number(opts.emotionMinEnergy))
    ? clamp01(opts.emotionMinEnergy)
    : Number.isFinite(Number(cfg?.cadence?.emotionMinEnergy))
      ? clamp01(cfg.cadence.emotionMinEnergy)
      : DEFAULT_EMOTION_MIN_ENERGY
  if (raw < threshold) return null
  return {
    kind: 'emotion',
    energy: Math.round(raw * 100) / 100,
    label: `今天你劲头不错（energy=${raw.toFixed(2)}）：有劲就想说，但别只说空话。`,
  }
}

/**
 * 素材锚：有**未消费**种子。
 *
 * @param {number|undefined|null} freshSeedCount - `themes.freshSeedCount` 的结果
 * @returns {boolean}
 */
export function materialAnchorOf(freshSeedCount) {
  const n = Number(freshSeedCount)
  return Number.isFinite(n) && n > 0
}

/**
 * 四类锚点的**可用性盘点**（纯函数；素材锚优先）。
 *
 * 取舍规则（写清楚，避免"到底先说什么"靠猜）：
 * 1. **素材锚**：有 fresh 种子 ⇒ 走主题（content/followup/miss），本函数只回报 `hasMaterial`；
 * 2. 没有素材 ⇒ 非素材锚按**具体程度**排：时间锚（有明确由头）> 空白锚（有具体事实：沉默多久）
 *    > 情绪锚（只有"有劲"，最弱）；
 * 3. 都不可用 ⇒ `primary:null`（例如下午、刚聊过、劲头不足 ⇒ 这次就不说）。
 *
 * @param {object} opts
 * @param {object} opts.state
 * @param {Date} opts.now
 * @param {object} [opts.cfg]
 * @param {number|undefined|null} [opts.freshSeedCount]
 * @param {{blankHours?: number, anchorTimes?: string[], emotionMinEnergy?: number}} [extra]
 * @returns {{hasMaterial:boolean, candidates:object[], primary:object|null}}
 */
export function anchorReadiness({
  state, now = new Date(), cfg = {}, freshSeedCount, ...extra
} = {}) {
  const hasMaterial = materialAnchorOf(freshSeedCount)
  const candidates = []
  const time = timeAnchorOf(now, cfg, extra)
  if (time) candidates.push(time)
  const blank = blankAnchorOf(state, now, cfg, extra)
  if (blank) candidates.push(blank)
  const emotion = emotionAnchorOf(state, cfg, extra)
  if (emotion) candidates.push(emotion)
  return { hasMaterial, candidates, primary: candidates[0] ?? null }
}

/**
 * 锚点 → 动机名。
 *
 * - 素材锚（主题）由 `pickMotiveForTheme` 决定（content/followup/anchor/miss）；
 * - 非素材锚：**按锚点身份编码**（`anchor:<slot>` / `check-in`）——
 *   这样"早上说过"不会把"晚上那句"挡掉（它们本来就不是同一句话）。
 *   `check-in` 与 `anchor:*` 是**两个**动机，各管各的。
 *
 * 动机名里的 `:` 不是装饰：`decide` 的锚点去重按它算窗口，
 * `llm.js` 取 `:` 前的前缀查提示词（`anchor` 一套、`check-in` 一套）。
 *
 * @param {object|null} anchor
 * @returns {string|null}
 */
export function anchorMotiveOf(anchor) {
  if (!anchor) return null
  if (anchor.kind === 'blank') return 'check-in'
  if (anchor.kind === 'time') {
    if (anchor.slot === 'fixed') return `anchor:fixed:${anchor.at}`
    return `anchor:${anchor.slot}`
  }
  if (anchor.kind === 'emotion') return 'anchor:emotion'
  return 'anchor'
}

/**
 * 同一锚点在**多久内不重复说**（毫秒）。
 *
 * 口径（防"锚点变成新的连发"）：
 * - **时间锚**（早/晚/固定时点）：12h —— 早上说过，晚上那句照说（不同由头）；
 *   但同一个"早上"一天只发一次；
 * - **情绪锚**：12h —— "有劲"不是一整天念叨三遍；
 * - **空白锚（check-in）**：24h —— 一天最多一句"一天没见你了"。
 *
 * 真正的防话痨仍是 `capPerHour` / `capPerDay` / 档位间隔 / 退避（本窗口只管"同一由头别重复"）。
 *
 * @param {object|null} anchor
 * @returns {number} 毫秒
 */
export function anchorRepeatWindowMs(anchor) {
  if (!anchor) return 12 * HOUR_MS
  if (anchor.kind === 'blank') return 24 * HOUR_MS
  return 12 * HOUR_MS
}

/**
 * 某条锚点是否"最近刚用过同一个由头"（锚点版的去重）。
 *
 * 与 `decide.isDuplicate` 的区别：那边是 24h 固定窗口 + 动机名精确匹配；
 * 这里的窗口按锚点种类给（见 {@link anchorRepeatWindowMs}），且动机名编码了 slot
 * ⇒ 早/晚/固定时点各算各的。只看 `recentProactive`（已带 at/motive，不新增状态字段）。
 *
 * @param {object} state
 * @param {object|null} anchor
 * @param {Date} now
 * @returns {boolean}
 */
export function anchorDuplicate(state, anchor, now = new Date()) {
  const motive = anchorMotiveOf(anchor)
  if (!motive) return false
  const nowMs = msOf(now)
  if (!Number.isFinite(nowMs)) return false
  const windowMs = anchorRepeatWindowMs(anchor)
  const recent = Array.isArray(state?.recentProactive) ? state.recentProactive : []
  return recent.some((r) => {
    if (!r || r.motive !== motive) return false
    const at = msOf(r.at)
    return Number.isFinite(at) ? nowMs - at >= 0 && nowMs - at < windowMs : false
  })
}

/**
 * 锚点 → 进 prompt 的"这次开口的由头"（给模型看的分寸，不是素材）。
 * @param {object|null} anchor
 * @returns {string}
 */
export function anchorLabelOf(anchor) {
  return anchor?.label ? String(anchor.label) : ''
}

/**
 * 某时间窗内发过几条（`recentProactive` 已带 `at`，复用既有状态，不新增字段）。
 *
 * @param {object[]|undefined|null} recentProactive
 * @param {Date|string} now
 * @param {number} windowMs
 * @returns {number}
 */
export function sendCountWithin(recentProactive, now, windowMs) {
  const list = Array.isArray(recentProactive) ? recentProactive : []
  const nowMs = msOf(now)
  if (!Number.isFinite(nowMs)) return 0
  const win = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : HOUR_MS
  let n = 0
  for (const entry of list) {
    const at = msOf(entry?.at)
    if (!Number.isFinite(at)) continue
    if (nowMs - at >= 0 && nowMs - at < win) n += 1
  }
  return n
}

/**
 * 小时上限是否已破（`capPerHour`，默认 2 —— 可达上限，见 DEFAULT_CAP_PER_HOUR）。
 *
 * @param {object} state
 * @param {Date} now
 * @param {object} [cfg]
 * @returns {boolean}
 */
export function hourlyCapReached(state, now = new Date(), cfg = {}) {
  const cap = resolveCadenceDial(cfg).capPerHour
  return sendCountWithin(state?.recentProactive, now, HOUR_MS) >= cap
}

/**
 * 日上限是否已破（`capPerDay`，默认 3）。
 * 口径与 decide 一致：`state.todayCount` 是"今天已经主动说了几次"（跨日归零）。
 *
 * @param {object} state
 * @param {object} [cfg]
 * @returns {boolean}
 */
export function dailyCapReached(state, cfg = {}) {
  const cap = resolveCadenceDial(cfg).capPerDay
  const count = Number(state?.todayCount)
  return (Number.isFinite(count) ? count : 0) >= cap
}
