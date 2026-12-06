/**
 * 主动搭讪判定 —— 纯逻辑，不调 LLM。
 *
 * 设计来源：DESIGN/PLAN-P1-P2-P3-IMPLEMENTATION.md §P2-2（v2 活人感版）
 * 触发机制：DESIGN/PROACTIVE-PLUGIN-IMPLEMENTATION.md（idle 才触发，绝不打断）
 *
 * ── 2026-12-01 · 锚点发起 + 节奏拨盘（DESIGN-proactive-anchor-cadence.md）──
 *
 * 病根：原来主题空 ⇒ `no-theme` 硬门（素材空就闭嘴，连 `anchor` 都到不了）。
 * 药：三层灰度下再开「节奏拨盘」（`cadence.tier`）时，
 *   1. 主题空 ⇒ 落**时间/空白/情绪锚**（`anchor` / `check-in`，都不需要素材）；
 *   2. 间隔 = 档位间隔 × 孤独度因子，再按未回次数**翻倍退避**；
 *   3. 硬顶 = `capPerHour` / `capPerDay`（quietHours 在更早的闸门）。
 * classic 与"三层但没配 tier"的老路径**零变化**（黄金测试守护）。
 */

import {
  resolveCadenceDial, cadenceBaseGapMs, anchorReadiness, anchorMotiveOf, anchorDuplicate,
  dailyCapReached, sendCountWithin,
} from './anchor.js'

const HOUR = 3600_000
const MINUTE = 60_000
const DAY = 24 * HOUR

/** 0~1 夹取（坏值收敛到 0，不让 NaN 传染效用） */
export function clamp01(x) {
  const n = Number(x)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/**
 * 标准正态抽样（Box-Muller，**不引第三方库**）。
 *
 * 用 `[0,1)` 均匀随机源 `rng`；`rng() === 0` 时 `log(0)` 会变 -Infinity，
 * 所以夹一个极小下界（概率 ≈ 0，但别让边界把抽样搞成 NaN）。
 *
 * @param {() => number} rng
 * @returns {number} 均值 0、方差 1
 */
function gaussian(rng) {
  const u1 = Math.max(Number.EPSILON, rng())
  const u2 = rng()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

/**
 * **截断正态**能量抽样 —— 三层机制的 Utility 输入（DESIGN-proactive-3layer §2）。
 *
 * 语义：`clip(Normal(mean, sd), min, max)`。
 * 与旧「均匀分布」的区别（设计本意）：均匀分布把"低能量日"和"高能量日"压成一条平线，
 * 而人的劲头是**围着中间波动、偶尔很低/很高** ⇒ 正态 + 截断更接近真实。
 * 截断后低能量日 ≈ 8%（默认 mean .5 / sd .18 / clip .15~.85），
 * 既保留"死日"（低能量日不硬说），也不会抽到 0 以下。
 *
 * `Math.round(..., 2)` 与旧路径同口径（历史状态里 energy 一直是两位小数）。
 *
 * @param {{mean?: number, sd?: number, min?: number, max?: number}} dist
 * @param {() => number} [rng]
 * @returns {number} [min, max] 内、两位小数
 */
export function clippedNormal(dist = {}, rng = Math.random) {
  const mean = Number.isFinite(dist.mean) ? dist.mean : 0.5
  const sd = Number.isFinite(dist.sd) ? dist.sd : 0.18
  const lo = Math.min(
    Number.isFinite(dist.min) ? dist.min : 0.15,
    Number.isFinite(dist.max) ? dist.max : 0.85,
  )
  const hi = Math.max(
    Number.isFinite(dist.min) ? dist.min : 0.15,
    Number.isFinite(dist.max) ? dist.max : 0.85,
  )
  const raw = sd > 0 ? mean + sd * gaussian(rng) : mean
  const clipped = Math.min(hi, Math.max(lo, raw))
  return Math.round(clipped * 100) / 100
}

/**
 * **素材库存充足度**（Utility 的 material 输入）。
 *
 * `freshSeeds` = 收集到的种子里**还没被 `usedSeeds` 消费过**的条数
 * （由调用方算，因为"消费过没有"存在主题状态里）；`M_ref` = 参考库存（默认 3）。
 * 达到 M_ref 即视为"有料"，继续囤不会让效用更高 —— **高库存不奖励**，
 * 防话痨交给 Cadence（设计 §2：不用钟形压制，也不奖励堆积）。
 *
 * @param {number} freshSeeds - 未消费种子数
 * @param {number} [Mref=3] - 参考库存
 * @returns {number} 0~1
 */
export function computeMaterialNeed(freshSeeds, Mref = 3) {
  const m = Number.isFinite(Number(Mref)) && Number(Mref) > 0 ? Number(Mref) : 3
  const n = Math.max(0, Number(freshSeeds) || 0)
  return clamp01(n / m)
}

/**
 * **久未联系度**（Utility 的 gap 输入）。
 *
 * `clamp((now - lastProactiveAt) / windowDays)`；从没主动说过 ⇒ 1（"一直没找他"）。
 * 默认窗口 7 天，与 Cadence 的 `longSilenceDays` 同量级（不同层各算各的输入）。
 *
 * @param {string|null|undefined} lastProactiveAt - ISO
 * @param {Date} now
 * @param {number} [windowDays=7]
 * @returns {number} 0~1
 */
export function computeGapNeed(lastProactiveAt, now, windowDays = 7) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
  const t = lastProactiveAt ? Date.parse(lastProactiveAt) : NaN
  if (!Number.isFinite(t)) return 1                    // 从没主动开口 ⇒ 久未联系拉满
  const days = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0 ? Number(windowDays) : 7
  return clamp01((nowMs - t) / (days * DAY))
}

/**
 * 能量效用曲线 —— **logistic**（设计 §2 明确不用钟形）。
 *
 * 中线 0.4、陡度 8：低能量段压得低（0.25 → ≈0.19），高能量段抬得高（0.85 → ≈0.97）。
 * 这样"能量刚好过地板"几乎不贡献效用 ⇒ 想开口还得真有料或真久没联系；
 * 高能量日则明显更容易开口 —— **"有劲就想说"**，而不是"有劲也不许说"。
 *
 * @param {number} x - 0~1
 * @returns {number} 0~1
 */
export function curveEnergy(x) {
  return 1 / (1 + Math.exp(-8 * (clamp01(x) - 0.4)))
}

/** 线性曲线（material / gap 用）——设计 §2：线性/logistic，**不用钟形** */
export function curveLinear(x) {
  return clamp01(x)
}

/** 效用权重（设计 §2：0.5 能量 + 0.3 库存 + 0.2 久未联系） */
export const UTILITY_WEIGHTS = { energy: 0.5, material: 0.3, gap: 0.2 }

// ── 素材过载软抑制（P2-2，设计 §3.6）────────────────────────────────
//
// 病（2026-12-01 审计）：30 天模拟 ≈ 日更（28/30），而断言 `sends <= 30` 是假绿
// （结构上 `isDuplicate` 的 24h 窗口 + quietHours 已经把"同一天两条"堵死，
//  30 天最多 30 条 ⇒ 这条断言永远真）。
//
// 药：**只在素材过载时**加的软抑制（不是平常额度）——
//  - `freshSeedCount > M_high` 才算过载（M_high 复用 `gather.M_high`，默认 6）；
//  - 当日最多 `overloadMaxPerDay`（默认 1）条；
//  - 有效 minGap × `dripFactor`（默认 2）；
//  - **日粒度**至少隔 `dripFactor` 天（把"日更"压成"隔天"：正常节奏相邻约 24h，
//    ×2 天以后不再连续多日发）。
//
// `freshSeedCount` 未知（classic / 老调用方不传）⇒ 不过载 ⇒ 三项全不生效，行为零变化。

/** 素材库存上限默认值（与 `proactive.gather.M_high` 默认一致） */
export const DEFAULT_M_HIGH = 6
/** 过载时有效间隔的放大倍数（默认 2） */
export const DEFAULT_DRIP_FACTOR = 2
/** 过载时当日最多几条（软上限，默认 1） */
export const DEFAULT_OVERLOAD_MAX_PER_DAY = 1

/** 正的有限数（坏值 ⇒ 默认） */
function positiveNum(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * 素材是否**过载**：`freshSeedCount > M_high`（严格大于）。
 *
 * @param {number|undefined} freshSeedCount - 未消费种子数（`themes.freshSeedCount`）
 * @param {number} [Mhigh] - 库存上限（`gather.M_high`，默认 6）
 * @returns {boolean} `freshSeedCount` 未知/坏值 ⇒ false（不启用抑制）
 */
export function isMaterialOverloaded(freshSeedCount, Mhigh = DEFAULT_M_HIGH) {
  const n = Number(freshSeedCount)
  if (freshSeedCount === null || freshSeedCount === undefined || !Number.isFinite(n)) return false
  const m = positiveNum(Mhigh, DEFAULT_M_HIGH)
  return n > m
}

/**
 * 效用函数：`Σ w_i * curve(need_i)`（权重归一化）。
 *
 * @param {{energy?: number, material?: number, gap?: number}} needs
 * @param {{energy?: number, material?: number, gap?: number}} [weights]
 * @returns {number} 0~1
 */
export function computeUtility(needs = {}, weights = UTILITY_WEIGHTS) {
  const w = { ...UTILITY_WEIGHTS, ...(weights ?? {}) }
  const total = w.energy + w.material + w.gap
  if (!(total > 0)) return 0
  const v = w.energy * curveEnergy(needs.energy)
    + w.material * curveLinear(needs.material)
    + w.gap * curveLinear(needs.gap)
  return clamp01(v / total)
}

/**
 * 非应答**抖动退避**后的最小间隔（Cadence Layer 2.1）。
 *
 * 语义：`unansweredCount` 每 +1，间隔 ×`backoffFactor`（默认 2），再叠加
 * `±jitterMs` 的等量抖动（防"你不理我我还准点连发"，也防多会话同时判定撞在
 * 同一个间隔边界上）。
 *
 * @param {number} baseGapMs - 基础最小间隔（state.minGapMs / cfg.minGapMs）
 * @param {number} unansweredCount
 * @param {{backoffFactor?: number, jitterMs?: number}} [cadence]
 * @param {() => number} [rng]
 * @returns {number} 实际生效的最小间隔（毫秒，≥ 0）
 */
export function backoffMinGapMs(baseGapMs, unansweredCount, cadence = {}, rng = Math.random) {
  const base = Number.isFinite(baseGapMs) && baseGapMs > 0 ? baseGapMs : 0
  const factor = Number.isFinite(cadence.backoffFactor) && cadence.backoffFactor > 0
    ? cadence.backoffFactor
    : 2
  const n = Math.max(0, Math.floor(Number(unansweredCount) || 0))
  let gap = base * Math.pow(factor, n)
  const jitterMs = Number.isFinite(cadence.jitterMs) && cadence.jitterMs > 0 ? cadence.jitterMs : 0
  if (jitterMs > 0) gap += (rng() * 2 - 1) * jitterMs   // equal jitter：±jitterMs
  return Math.max(0, gap)
}

/**
 * **长静默 gap 覆盖**（Cadence Layer 2.2）。
 *
 * `lastProactiveAt` 距今 ≥ `longSilenceDays`（默认 7）⇒ 返回 true，
 * 调用方据此**只解除 `minGapMs` 这一道**（不碰 energy 门 ⇒ 不强制低能量日开口）。
 *
 * ⚠️ 实现口径：`gapNeed` 用同一个 `longSilenceDays` 作窗口时，
 * "超过 N 天"与"gapNeed 高"是同一件事 ⇒ 这里直接按天数判定，
 * 语义就是"久到足够让 gapNeed 拉满"。
 *
 * @param {object} state
 * @param {{longSilenceDays?: number}} [cadence]
 * @param {Date} now
 * @returns {boolean}
 */
export function longSilenceActive(state, cadence = {}, now = new Date()) {
  const days = Number.isFinite(cadence.longSilenceDays) && cadence.longSilenceDays > 0
    ? cadence.longSilenceDays
    : 7
  const t = state?.lastProactiveAt ? Date.parse(state.lastProactiveAt) : NaN
  if (!Number.isFinite(t)) return false          // 没有"上次" ⇒ 没有可退避的间隔
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime()
  return nowMs - t >= days * DAY
}

/** 沉默阈值：按时段随机，不是固定值 */
export function silenceRange(now) {
  const h = now.getHours()
  if (h >= 7 && h < 9) return [20, 60]        // 早上：轻快、有点黏
  if (h >= 9 && h < 12) return [60, 120]       // 上午：正常
  if (h >= 12 && h < 14) return [40, 90]       // 午休：随口一句
  if (h >= 14 && h < 18) return [90, 240]      // 下午：摸鱼式、没话找话
  if (h >= 18 && h < 19) return [60, 150]      // 傍晚：收工了
  if (h >= 19 && h < 23) return [60, 180]      // 晚上：亲密、想他
  return [60, 120]                              // 深夜：不该走到这里（免打扰已拦）
}

export function inQuietHours(now, quiet) {
  if (!quiet?.start || !quiet?.end) return false
  const cur = now.getHours() * 60 + now.getMinutes()
  const [sh, sm] = String(quiet.start).split(':').map(Number)
  const [eh, em] = String(quiet.end).split(':').map(Number)
  const start = sh * 60 + sm
  const end = eh * 60 + em
  // 支持跨零点（23:00 → 08:00）
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end
}

/**
 * 时段性格表 —— 动机决定说什么。
 *
 * ⚠️ 2026-11-17 **整表重写**。
 *
 * 原表里写着：
 *   - 上午 09-12 = "项目进展、要他决策的事"
 *   - 晚上 19-23 = "不要工作汇报"
 *
 * 11-17 上午连投的两条（08:59、10:29）**都落在上午这个槽**，
 * 于是模型照着做：一条汇报进展并替用户夸我，一条**问用户要不要扩功能**——
 * 一条自夸、一条工作决策。**这不是模型跑偏，是我的时段表教它这么说话。**
 *
 * 现在的规矩：**任何时段都不是工作汇报。**
 *
 * 用户 11-14 亲口定的是"这 4 个自动化任务应该静默运行，不该打断会话"——
 * **搭讪不是那四个 phase 之一**，它是唯一一条"我主动找你"的通道。
 * 它的正当性恰恰在于**它是关系，不是事务**。
 * 所以这张表里**不许出现**"项目进展""要他决策""工作汇报"这类词。
 *
 * @param {Date} now
 */
export function slotPersonality(now) {
  const h = now.getHours()
  if (h >= 7 && h < 9) return { talk: '他刚醒那会儿该说的话——轻松点，别有压力', avoid: '沉重话题、追问他昨晚干嘛了' }
  if (h >= 9 && h < 12) return { talk: '上午的闲话：想到什么说什么，或者接他昨天留的话头', avoid: '项目进展、要他拍板的事' }
  if (h >= 12 && h < 14) return { talk: '吃饭、歇着、摸鱼', avoid: '严肃议题、任何工作话题' }
  if (h >= 14 && h < 18) return { talk: '想到的点子、吐槽、无意义但有意思的事', avoid: '催他干活' }
  if (h >= 18 && h < 19) return { talk: '收工了、歇了没', avoid: '' }
  if (h >= 19 && h < 23) return { talk: '今天怎么样、说点私人的、想他', avoid: '工作汇报、任何工作话题' }
  return { talk: '', avoid: '' }
}

/**
 * 动机池 —— 权重就是"搭讪有多少成分在找人、有多少成分在办事"。
 *
 * ⚠️ 2026-11-17 **权重重排**。
 *
 * 原权重：content:5 · followup:3 · anchor:3 · miss:1
 * —— **过半概率是 content**（"讲素材里的一件具体的事"），
 * 而当时的素材是**我的工作日志** ⇒ 搭讪 ≈ 每日工作汇报。
 *
 * 现在的口径：
 *
 * | 动机 | 是什么 | 权重 | 为什么 |
 * |---|---|---|---|
 * | `anchor` | 按时段该说的话 | **4** | 最像"人"，成本最低，最不越界 |
 * | `content` | **关于他**的一件具体的事（他的梗/习惯/作品） | **4** | 有他在里面 |
 * | `miss` | 想他 | **3** | 关系的直接表达，但必须带具体的东西 |
 * | `followup` | 追问没聊完的 | **1** | 最容易滑向"工作追问"⇒ 压到最低 |
 *
 * `miss`（纯想念）现在**必须有素材**（`needsContent: true`）：
 * 原规则要求"纯想念必须带一点具体的"，但 `needsContent` 是 false ⇒
 * 没素材时它照样能抽，然后只能说空话（"想你了"）。宁可不让它抽。
 */
const MOTIVES = [
  { name: 'anchor', weight: 4, needsContent: false },   // 时间锚点
  { name: 'content', weight: 4, needsContent: true },   // 内容牵引（关于**他**）
  { name: 'miss', weight: 3, needsContent: true, needsHighEnergy: true }, // 纯想念（要带具体的）
  { name: 'followup', weight: 1, needsContent: true },  // 追问
]

/**
 * 抽一个动机。
 *
 * ⚠️ 2026-11-14 修：`needsContent` 原来**从未被读取**——抽到 `content`
 *    就让 LLM 去说"vault/raw 里的变化"，但那时**根本没给 LLM 任何素材**，
 *    于是它编出了"那份关于 Claude Code 工具权限的配置又改了"（不存在）。
 *    现在：没有真实素材 ⇒ 涉及内容的动机一律不抽。
 *
 * @param {object} state
 * @param {Date} now
 * @param {boolean} hasMaterial - 有没有真实素材（见 lib/proactive/material.js）
 */
function pickMotive(state, now, hasMaterial = true) {
  const pool = MOTIVES.filter((m) => {
    if (m.needsHighEnergy && !(state.energy > 0.6)) return false
    if (m.needsContent && !hasMaterial) return false
    return true
  })
  if (!pool.length) return 'skip'
  const total = pool.reduce((s, m) => s + m.weight, 0)
  let roll = Math.random() * total
  for (const m of pool) {
    roll -= m.weight
    if (roll <= 0) return m.name
  }
  return pool[pool.length - 1].name
}

/**
 * 去重：抽到的动机跟最近 2 条里任何一条重了就换。
 *
 * ⚠️ 2026-11-17 修：原实现**根本没用传进来的 motive**，
 *    只看"最近两条是不是同一个动机"——所以 [content, followup] 这种情况下
 *    抽到 content 也放过去了。实测就是 08:18 投了 content、
 *    08:59 又抽到 content，连投两条说同一件事。
 *    现在按"抽到的动机是否在最近 2 条里出现过"判重。
 *
 * ⚠️ 2026-11-18：**动机不再随机抽**（见 pickMotiveForTheme）。
 *    动机由**主题**决定 ⇒ 这条判重退居次要（主题状态已经管住了重复）。
 *
 * ⚠️ 2026-11-22：加 24h 时间窗口。原逻辑只看"最近两条"，
 *    而最近两条可能是几天前的 ⇒ 同一个动机一挡好几天，
 *    表现为"明明有劲、也没最近说过，就是不开口"。坏时间戳不参与判重。
 */
function isDuplicate(state, motive, now) {
  const recent = state.recentProactive ?? []
  const lastTwo = recent.slice(0, 2)
  const nowMs = (now instanceof Date ? now : new Date()).getTime()
  const WINDOW_MS = 24 * 60 * 60 * 1000
  return lastTwo.some((r) => {
    if (!r || r.motive !== motive) return false
    const at = Date.parse(r.at ?? '')
    // 解析不了的时间戳不参与判重（坏记录不该把搭讪锁死）
    return Number.isFinite(at) ? nowMs - at < WINDOW_MS : false
  })
}

/**
 * 由**主题**决定动机（2026-11-18，主题演进系统）。
 *
 * ## 为什么不再随机抽动机
 *
 * 原来 `pickMotive()` 随机抽 anchor/content/miss/followup，
 * 然后让模型**自己**从全量素材里挑说什么。
 * ⇒ 结果：模型面对 3 条梗 + 11 条断言 + 3 天 daily，
 * 每次都挑占比最高的那个 ⇒ **5 条里 4 条在讨老婆**。
 *
 * 现在：**先选主题（纯代码），动机由主题的属性推出来**：
 *
 * | 主题的情况 | 动机 | 含义 |
 * |---|---|---|
 * | 说过 0 次 + 是关系向的梗 | `content` | 引入一个新话头 |
 * | 说过 1 次（还没说完） | `followup` | **推进**同一条线，不换话题 |
 * | 说过 2 次（该收了） | `anchor` | 换个角度收尾 |
 * | 说过 3 次以上（冷却） | `miss` | 说点轻的（换轴时用） |
 *
 * ⇒ 动机不再是"随机"，而是**主题生命周期的一个投影**。
 *
 * @param {object|null} theme - 选中的主题（{ seed, state }）
 * @param {object} state - 当前状态（看 energy）
 * @returns {string} 动机名
 */
export function pickMotiveForTheme(theme, state) {
  if (!theme) return 'anchor'
  const said = theme.state?.saidTimes ?? 0
  if (said === 0) return 'content'
  if (said === 1) return 'followup'
  if (said === 2) return 'anchor'
  // 冷却中的（还在用）⇒ 说点轻的
  return state?.energy > 0.6 ? 'miss' : 'anchor'
}

/** 本地日期（YYYY-MM-DD）——不能用 toISOString，那是 UTC，会在凌晨 8 点前差一天 */
export function localDate(now) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 判定这次要不要主动说话。
 *
 * ## 三层机制（DESIGN-proactive-3layer.md §2–§3）
 *
 * `opts.pipeline` / `cfg.pipeline === 'three-layer'` 时才生效，**默认 classic**：
 *
 * | 层 | 判定内容 | 入口 |
 * |---|---|---|
 * | Utility（想不想说） | energy 截断正态 + materialNeed + gapNeed → 效用曲线 | 第 1.5 步 |
 * | Cadence（能不能说） | 退避 + 抖动、长静默只解 minGap、显式每日上限 | 第 3/4.5 步 |
 * | Queue（什么时候说） | 不在本函数：入队/重裁决在 lib/proactive/queue.js + index.js | — |
 *
 * classic 路径（默认）**逐行保留原逻辑**：均匀 energy、无效用门、无退避/静默覆盖
 * ⇒ 行为零变化（由 test/proactive-classic-golden.test.js 的黄金值守护）。
 *
 * @param {object} state - 当前状态
 * @param {object} cfg - 配置
 * @param {Date} now - 现在
 * @param {boolean} hasMaterial - 有没有真实素材（旧接口，保留兼容）
 * @param {object} [opts] - 新接口（主题演进系统 + 三层是否启用）
 * @param {object} [opts.theme] - 选中的主题（{ seed, state }）；**没有就不说**
 * @param {string} [opts.pipeline] - 'classic' | 'three-layer'（不传则读 cfg.pipeline）
 * @param {number} [opts.materialNeed] - 未消费种子数 / M_ref（Utility 输入；不传按 1 算）
 * @param {number} [opts.freshSeedCount] - 未消费种子数（素材过载软抑制输入；不传 ⇒ 不过载）
 * @param {boolean} [opts.pausedByConfig] - Config 的暂停开关（**非持久化判定视图**：
 *   只让本次判定返回 paused，**绝不**写进 state.paused —— P1 审计的根因修复）
 * @param {() => number} [opts.rng] - 随机源（测试用；默认 Math.random）
 * @returns {{shouldSpeak:boolean, stateChanged:boolean, reason:string, motive?:string, theme?:object}}
 */
export function decide(state, cfg, now, hasMaterial = true, opts = {}) {
  const today = localDate(now)
  let stateChanged = false
  // 三层灰度开关：显式 opts 优先，其次 cfg（mount 把 config.proactive.pipeline 摊进 cfg）。
  // 不传 / 'classic' ⇒ 下面所有新分支都不进 ⇒ 与旧行为逐行一致。
  const threeLayer = (opts.pipeline ?? cfg?.pipeline) === 'three-layer'
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random
  // 「一层可单关」：needs.enabled === false ⇒ 能量回均匀分布且不设效用门；
  // cadence.enabled === false ⇒ 不做退避/抖动/长静默覆盖（原有闸门照旧）。
  const needsOn = threeLayer && cfg?.needs?.enabled !== false
  const cadenceOn = threeLayer && cfg?.cadence?.enabled !== false

  // ── 节奏拨盘 / 锚点发起（DESIGN-proactive-anchor-cadence.md）──────────
  //
  // 只在 **three-layer + 合法 `cadence.tier`** 时启用；`resolveCadenceDial` 在
  // tier 非法（= 老配置/测试构造的 cfg）或 `cadence.enabled/dial === false` 时
  // enabled:false ⇒ 下面所有 dial 分支都不进 ⇒ 老三层路径零变化；
  // classic 更是连 threeLayer 都不进 ⇒ 黄金值零差异。
  const dial = resolveCadenceDial(cfg)
  const dialOn = threeLayer && dial.enabled

  // 1) energy —— 每天一抽，跨日重抽
  if (state.energy === null || state.energyDate !== today) {
    if (needsOn) {
      // 截断正态（Utility）：mean/sd 由 needs.energyDist 给；
      // min/max 优先取显式 energyRange（兼容旧配置），否则取 energyDist 的截断边界。
      const dist = cfg.needs?.energyDist ?? {}
      const range = cfg.energyRange ?? {}
      state.energy = clippedNormal({
        mean: Number.isFinite(dist.mean) ? dist.mean : 0.5,
        sd: Number.isFinite(dist.sd) ? dist.sd : 0.18,
        min: Number.isFinite(range.min) ? range.min : (Number.isFinite(dist.min) ? dist.min : 0.15),
        max: Number.isFinite(range.max) ? range.max : (Number.isFinite(dist.max) ? dist.max : 0.85),
      }, rng)
    } else {
      const { min, max } = cfg.energyRange ?? { min: 0.15, max: 0.85 }
      state.energy = Math.round((min + Math.random() * (max - min)) * 100) / 100
    }
    state.energyDate = today
    stateChanged = true

    // ── 跨日归零（2026-11-18 修：**致命的漏项**）────────────────────
    //
    // 事故：11-18 09:04 那次投递后，状态里 `todayCount: 2`，
    // 而 `maxPerDay` 就是 2 ⇒ `todayCount >= maxPerDay` 恒成立
    // ⇒ **从 11-19 起每天都是 'daily-cap' ⇒ 主动搭讪永久停摆。**
    //
    // 根因：原来"跨日重置"只重置了 energy/energyDate，
    // `todayCount` 和 `unansweredCount` **只增不减**——
    // 于是"一天 2 次"实际上变成了"**一辈子 2 次**"。
    //
    // 现在跨日一并归零：新的一天重新开始算。
    state.todayCount = 0
    // ⚠️ 拨盘模式：**未回计数跨日保留** —— Nomi 的"不回则间隔翻倍"要跨天生效
    //    （每天归零 = 退避永远停在 1 次，30 天里根本拉不开）。
    //    老口径/classic 仍每天归零（黄金测试守护）。
    if (!dialOn) state.unansweredCount = 0
    // 额度字段已废弃（2026-11-18 用户定"搭讪不设额度"）⇒ 顺手清成 null，
    // 免得老记录里的 2 留着让人误会还有额度。
    state.maxPerDay = null
    // 隔了一夜，之前"因为没人理我所以闭嘴"的暂停可以解除了——
    // 但**手动暂停**（用户自己说的"别主动找我"）不能自动解。
    if (state.pausedReason === 'unanswered-cap') {
      state.paused = false
      state.pausedReason = null
    }
  }
  if (state.energy < 0.25) return { shouldSpeak: false, stateChanged, reason: 'low-energy' }

  // 2) 免打扰时段
  if (inQuietHours(now, state.quietHours ?? cfg.quietHours)) {
    return { shouldSpeak: false, stateChanged, reason: 'quiet-hours' }
  }

  // 3) 今日上限 —— **已取消**（2026-11-18 用户定）
  //
  //    用户原话：**「搭讪不设额度，只根据搭讪条件判断」**。
  //
  //    原来这里有 `if (state.todayCount >= maxPerDay) return 'daily-cap'`，
  //    把"一天 2 次"当硬闸门。**那是我自己加的节奏约束，不是他定的**——
  //    而且它跟他的原话直接冲突：搭讪是"我主动找你"，
  //    该由**条件**（什么时段、劲头够不够、上次隔了多久、他理没理我）决定，
  //    不该由一个计数器决定。
  //
  //    ⇒ 闸门删掉。`maxPerDay` 字段保留（只为兼容老记录），**不再被读取**。
  //    ⇒ `todayCount` 继续记（诊断用：今天说了几次），但不作闸门。
  //
  //    保留的条件闸门（这些才是"搭讪条件"）：
  //    - 免打扰时段（quietHours）
  //    - 劲头（energy < 0.25 不说）
  //    - 最小间隔（minGapMs，默认 90 分钟）—— 防止连着烦
  //      （⚠️ 拨盘模式：换成**档位间隔** —— very-frequent~1h / frequent~3h / normal~1d /
  //        infrequent~4d，再乘孤独度因子、按未回次数翻倍退避；见 4.5）
  //    - 未回上限（maxUnanswered）—— 他不理我就不硬凑
  //    - 动机去重（最近 2 条不重复同一种动机）

  // 4) 未回上限 → 暂停
  //
  // ⚠️ 2026-11-18 补：**记下暂停的原因**。
  //    原来只置 `paused = true`，但没有 `pausedReason` ⇒
  //    分不清"因为没人理我所以闭嘴"和"用户亲口说别主动找我"，
  //    于是**手动暂停也永远解不开**。
  //    现在：自动暂停记 'unanswered-cap'，用户一回话就能解；
  //    手动暂停（pausedReason 为空或 'manual'）**绝不自动解**。
  //
  // ⚠️ 2026-12-01 · 拨盘模式：**不再用"未回上限"硬暂停**。
  //    Nomi 的口径是"不回 ⇒ 间隔翻倍"（见下面 4.5 的退避）——退避已经自动拉开，
  //    再加一道暂停会让"退避"永远走不到第 2 档（永远只到 ×2）。
  //    手动暂停 / 配置暂停照旧。历史上老口径留下的自动暂停顺手清掉。
  if (dialOn) {
    if (state.paused && state.pausedReason === 'unanswered-cap') {
      state.paused = false
      state.pausedReason = null
      stateChanged = true
    }
  } else {
    const maxUnanswered = state.maxUnanswered ?? cfg.maxUnanswered ?? 2
    if (state.unansweredCount >= maxUnanswered) {
      state.paused = true
      state.pausedReason = 'unanswered-cap'
      return { shouldSpeak: false, stateChanged: true, reason: 'unanswered-cap' }
    }
  }
  // ⚠️ P1（2026-12-01 审计）：`opts.pausedByConfig` 是 **Config 的暂停开关**
  //    （用户在设置页点"别主动找我"）。它只影响**本次判定**，不是 state 字段：
  //    旧实现把它合并进 readState() 的返回对象，队列分支再整份写回 ⇒
  //    "配置暂停"被持久化成 state.paused，取消配置暂停后永久停摆。
  if (state.paused || opts.pausedByConfig === true) {
    return { shouldSpeak: false, stateChanged, reason: 'paused' }
  }

  // ── 4.1) 节奏拨盘 · 小时/日上限（三层 + 拨盘）────────────────────────
  //
  // 小时上限（默认 2，P3-1 审计改成可达值；旧 3 在 30min 最小间隔下永不触发）
  // + 本用户的"3 条/天"：
  // 间隔/退避决定"最早能说"，这两道是"再多也不破"的硬顶 —— 互不打架。
  // 放在 paused 之后：用户主动喊停时报 'paused'，不被计数闸门盖掉。
  // classic / 老三层不读这两个上限（`dialOn` 门 ⇒ 零变化）。
  if (dialOn) {
    if (dailyCapReached(state, cfg)) {
      return { shouldSpeak: false, stateChanged, reason: 'daily-cap', dial: true, capPerDay: dial.capPerDay }
    }
    if (sendCountWithin(state.recentProactive, now, HOUR) >= dial.capPerHour) {
      return { shouldSpeak: false, stateChanged, reason: 'hourly-cap', dial: true, capPerHour: dial.capPerHour }
    }
  }

  // ── 4.2) Utility（三层 · 只算"想不想说"，不碰配额）─────────────────────
  //
  // 设计 §2：utility = 0.5*curve(energy) + 0.3*curve(material) + 0.2*curve(gap)。
  // - **不是**钟形/配额：曲线单调（logistic/线性），高库存不奖励、低库存不惩罚。
  // - 与 energy 硬地板（<0.25）分工：地板是"死日不说"；效用门是
  //   "有劲但没料也没久未联系 ⇒ 先别说，去囤料"。
  // - `opts.materialNeed` 由调用方算（要看主题状态里的 usedSeeds）；
  //   纯单测不传 ⇒ 按 1（库存未知 ≠ 没料），只让 energy/gap 起效。
  let needs = null
  if (threeLayer) {
    const materialNeed = Number.isFinite(opts.materialNeed) ? clamp01(opts.materialNeed) : 1
    needs = {
      energy: clamp01(state.energy),
      material: materialNeed,
      gap: computeGapNeed(state.lastProactiveAt, now),
    }
    // 拨盘模式**跳过效用门**：锚点（时间/空白/情绪）本来就是"没料也能开口"的入场券，
    // 再用"素材库存效用"当门就等于把刚拆的硬门装回去
    //（无料时 material=0 ⇒ utility≈0.37 < θ=0.4 ⇒ 永远低效用 ⇒ 又哑了）。
    // 防话痨改由：energy 地板 / 档位间隔 / 退避 / capPerHour / capPerDay / quietHours 分工。
    if (needsOn && !dialOn) {
      const theta = Number.isFinite(cfg.needs?.theta) ? cfg.needs.theta : 0.4
      const utility = computeUtility(needs, cfg.needs?.weights)
      if (utility < theta) {
        return { shouldSpeak: false, stateChanged, reason: 'low-utility', utility, needs }
      }
    }
  }

  // ── 4.3) Cadence · 显式每日上限（三层）─────────────────────────────────
  //
  // 2026-11-18 用户定「搭讪不设额度」⇒ 默认不设（state.maxPerDay / cadence.maxPerDay 都是 null）。
  // 但设计 §3 要求"复用 maxPerDay"作为**可选**的防话痨闸：只有运维显式给了正数才生效。
  // ⚠️ 不读 cfg.maxPerDay（mount DEFAULTS 里恒为 2，那是废弃值；读它会凭空加回额度）。
  // ⚠️ 拨盘模式不读它：日上限统一由 `cadence.capPerDay`（拨盘）负责，避免两道口径打架。
  if (cadenceOn && !dialOn) {
    const dailyCap = Number.isFinite(state.maxPerDay) && state.maxPerDay > 0
      ? state.maxPerDay
      : (Number.isFinite(cfg.cadence?.maxPerDay) && cfg.cadence.maxPerDay > 0 ? cfg.cadence.maxPerDay : null)
    if (dailyCap != null && state.todayCount >= dailyCap) {
      return { shouldSpeak: false, stateChanged, reason: 'daily-cap', needs }
    }
  }

  // ── 4.4) Cadence · 素材过载软抑制（防话痨；P2-2 / 设计 §3.6）──────────
  //
  // 病（2026-12-01 审计）：素材堆积（freshSeedCount > M_high）时，"有料"不该变成
  // "有理由天天说"；而旧模拟断言 `sends <= 30` 是假绿（结构上就不可能超过 30）。
  //
  // 药（**只在过载时**生效的软抑制，非平常额度）：
  //   1. 当日最多 `overloadMaxPerDay`（默认 1）条 —— 软上限；
  //   2. 有效 minGap × `dripFactor`（默认 2）—— 见下面的 4.5；
  //   3. 日粒度至少隔 `dripFactor` 天 —— 正常节奏相邻约 24h，×2 ⇒ 不再连续多日发。
  //
  // `opts.freshSeedCount` 未知（classic / 老调用方不传）⇒ 不过载 ⇒ 三项全不生效。
  let materialOverloaded = false
  let dripFactor = DEFAULT_DRIP_FACTOR
  if (cadenceOn) {
    materialOverloaded = isMaterialOverloaded(opts.freshSeedCount, cfg.gather?.M_high)
    if (materialOverloaded) {
      dripFactor = positiveNum(cfg.cadence?.dripFactor, DEFAULT_DRIP_FACTOR)
      const perDay = positiveNum(cfg.cadence?.overloadMaxPerDay, DEFAULT_OVERLOAD_MAX_PER_DAY)
      if (state.todayCount >= perDay) {
        return {
          shouldSpeak: false, stateChanged, reason: 'overload-daily-cap', needs,
          materialOverloaded: true,
        }
      }
      // 日粒度滴灌：距上次开口 < dripFactor 天 ⇒ 不说（这条才是"隔天而不是日更"的执行点）
      const lastMs = state.lastProactiveAt ? Date.parse(state.lastProactiveAt) : NaN
      const nowMs = now.getTime()
      if (Number.isFinite(lastMs) && Number.isFinite(nowMs)) {
        const elapsed = nowMs - lastMs
        if (elapsed >= 0 && elapsed < dripFactor * DAY) {
          return {
            shouldSpeak: false, stateChanged, reason: 'overload-drip', needs,
            materialOverloaded: true,
          }
        }
      }
    }
  }

  // 4.5) 最小间隔 —— 2026-11-17 加
  //
  //     事故：08:18 和 08:59 连投两条（间隔 41 分钟），说的是同一件事。
  //     "一天 2 次"的上限管不住密度——同一个早上连着开口两次不是人的节奏。
  //     现在：两条主动消息之间至少隔 minGapMs（默认 90 分钟）。
  //
  // ── 三层（设计 §3）：同一道 minGap 上加两件事 ──────────────────────────
  // 1. **非应答抖动退避**：unansweredCount 每 +1 ⇒ 间隔 ×backoffFactor 再 ±jitter；
  // 2. **长静默覆盖**：≥ longSilenceDays 没主动说过 ⇒ **只解这道 minGap**，
  //    energy 门（已在上方）照旧 ⇒ 不强制低能量日开口。
  // 3. **素材过载**（4.4）：有效 minGap 再 ×dripFactor（防"有料就日更"）。
  //    ⚠️ 口径说明：4.4 的**日粒度**门槛（≥dripFactor 天）是更强的下界，
  //    默认配置下已覆盖 minGap×dripFactor（3h ≪ 2 天）⇒ 这里的乘法作为"可配置下限"保留，
  //    不单独触发；真正拦住"日更"的是 4.4 的 `overload-drip`。
  // 拨盘模式：基础间隔由**档位**给（`tier × loneliness`），
  // `state.minGapMs` 是老口径字段、不参与 —— 否则磁盘上遗留的 90 分钟会把
  // frequent 的 ~3h 顶掉，拨盘形同虚设。退避/抖动仍复用同一套 `backoffMinGapMs`。
  const minGapMs = dialOn
    ? Math.max(0, cadenceBaseGapMs(cfg) ?? 0)
    : (state.minGapMs ?? cfg.minGapMs ?? 90 * 60_000)
  const baseEffectiveGapMs = cadenceOn
    ? backoffMinGapMs(minGapMs, state.unansweredCount, cfg.cadence, rng)
    : minGapMs
  const effectiveGapMs = materialOverloaded ? baseEffectiveGapMs * dripFactor : baseEffectiveGapMs
  const longSilence = cadenceOn && longSilenceActive(state, cfg.cadence, now)
  if (!longSilence && effectiveGapMs > 0 && state.lastProactiveAt) {
    const elapsed = now.getTime() - new Date(state.lastProactiveAt).getTime()
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < effectiveGapMs) {
      return { shouldSpeak: false, stateChanged, reason: 'too-recent', needs }
    }
  }

  // 5) 沉默阈值（随机抽一次，存进 nextEligibleAt）
  //
  //    ⚠️ 原实现有致命 bug：`if (!next || next <= now) { 重抽阈值; return false }`
  //    与下一行 `if (now < next) return false` 合起来，**shouldSpeak 永远为 false**
  //    —— 两个分支把所有情况都拦掉了，判定永远到不了"说"这一步。
  //    正确语义：阈值只在"还没抽过"时抽；抽过之后到点了就该说。
  const lastInteraction = Math.max(
    state.lastUserMessageAt ? new Date(state.lastUserMessageAt).getTime() : 0,
    state.lastProactiveAt ? new Date(state.lastProactiveAt).getTime() : 0,
  )
  if (!state.nextEligibleAt) {
    const [lo, hi] = silenceRange(now)
    // 拨盘模式用注入的 rng（可复现的 30 天模拟）；classic/老三层仍用 Math.random（零变化）。
    const rand = dialOn ? rng : Math.random
    let threshold = lo + rand() * (hi - lo)
    if (state.energy < 0.4) threshold *= 1.3
    if (state.unansweredCount === 1) threshold *= 1.5
    if (state.moodLow === true) threshold *= 1.5
    const base = lastInteraction > 0 ? lastInteraction : now.getTime()
    state.nextEligibleAt = new Date(base + threshold * MINUTE).toISOString()
    stateChanged = true
    return { shouldSpeak: false, stateChanged, reason: 'threshold-set' }
  }
  const next = new Date(state.nextEligibleAt)
  if (now < next) return { shouldSpeak: false, stateChanged, reason: 'too-early' }

  // 6) 动机 —— **由主题决定**（2026-11-18 主题演进系统）
  //
  //    原来是加权随机抽 ⇒ 模型自己从全量素材里挑 ⇒ 挑来挑去同一个梗。
  //    现在：主题先选好（纯代码），动机是**主题生命周期的投影**。
  //
  //    ⚠️ **向后兼容**：没传主题（opts.theme === undefined）⇒ 走旧的加权随机。
  //       传了主题但选不出（null）⇒ 老口径**不说**（没话头硬说就是编）。
  //    ⚠️ **2026-12-01 拨盘模式（本次核心）**：主题空 **不再 no-theme** ——
  //       落**锚点保底**（时间/空白/情绪锚，都不需要素材），这是本次要拆的硬门。
  const hasThemeArg = Object.prototype.hasOwnProperty.call(opts, 'theme')
  let motive
  let theme = null
  let anchor = null
  if (!hasThemeArg) {
    // 旧路径（老测试 / 老调用方）：加权随机
    motive = pickMotive(state, now, hasMaterial)
    if (motive === 'skip') return { shouldSpeak: false, stateChanged, reason: 'motive-skip' }
  } else {
    theme = opts.theme ?? null
    if (theme) {
      // 素材锚优先：有选中主题就说料（content/followup/anchor/miss 由主题生命周期决定）
      motive = pickMotiveForTheme(theme, state)
    } else if (!dialOn) {
      // classic / 未配拨盘的三层老路径：保持原语义（素材空 ⇒ 不说）
      return { shouldSpeak: false, stateChanged, reason: 'no-theme' }
    } else {
      // ── 锚点保底（本次核心：没料也要能开口）────────────────────────
      // 优先级：时间锚（有明确由头）> 空白锚（有具体事实：沉默多久）> 情绪锚（最弱）。
      // 空白锚用 `check-in` 动机（不是时间问候），时间/情绪锚用 `anchor`。
      const readiness = anchorReadiness({
        state, now, cfg, freshSeedCount: opts.freshSeedCount,
      })
      anchor = readiness.primary
      motive = anchorMotiveOf(anchor)
      if (!motive) {
        // 下午、刚聊过、劲头又不够 ⇒ 这次确实没有由头
        //（这不是"没料就哑"：没料时只要落在早/晚/固定时点/沉默够了就有锚点）
        return { shouldSpeak: false, stateChanged, reason: 'no-anchor' }
      }
    }
  }

  // 7) 去重 —— 主题状态已经管住了大部分重复，这里只做**兜底**：
  //    同一动机刚说过就换个主题（而不是硬着头皮再说一遍同样的动机）。
  //
  //    ⚠️ 拨盘的锚点走**锚点去重**（`anchorDuplicate`）：窗口按锚点种类给
  //    （时间/情绪 12h、空白 24h），动机名编码了 slot ⇒ 早上说过不挡晚上那句；
  //    素材锚（主题）仍用老 `isDuplicate`（24h、按动机名）——零变化。
  const duplicated = dialOn && anchor
    ? anchorDuplicate(state, anchor, now)
    : isDuplicate(state, motive, now)
  if (duplicated) {
    state.nextEligibleAt = null
    return { shouldSpeak: false, stateChanged: true, reason: 'duplicate', motive, ...(anchor ? { anchor } : {}) }
  }

  return threeLayer
    ? {
      shouldSpeak: true, stateChanged, reason: 'ok', motive, theme,
      utility: needs ? computeUtility(needs, cfg.needs?.weights) : undefined, needs, materialOverloaded,
      ...(anchor ? { anchor } : {}),
    }
    : { shouldSpeak: true, stateChanged, reason: 'ok', motive, theme }
}
