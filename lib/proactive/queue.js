/**
 * **可修订队列** —— 三层机制的第 3 层（DESIGN-proactive-3layer.md §4）。
 *
 * ## 为什么需要（抄 Proactive AI 论文 R3/R5/R7）
 *
 * 判定"现在该不该说"发生在**入队时**，但真正开口发生在**稍后**。
 * 这中间世界会变：用户自己说了话、另一个会话投了一条搭讪、素材被别处消费、
 * 或者干脆这天能量塌了。**入队时正确 ≠ 发送时正确**——
 * 所以到点必须**重裁决**，不硬发。
 *
 * ## 本模块只做纯逻辑
 *
 * - `contextHash`：入队时记下上下文指纹；到点对不上 ⇒ 撤回（不硬发）。
 * - `makePendingEntry`：造一条 pending 记录（`state.pending[]` 的一项）。
 * - `evaluatePending`：到点重裁决后的动作 —— `send` / `defer`（有界重排） / `drop`（撤回）。
 *
 * 生命周期（入队/落盘/生成/投递/推进主题）在 `lib/proactive/index.js`；
 * 落盘只经单写者 store（`lib/proactive/store.js`）——本模块**不碰文件**。
 *
 * ## 静默有界（R5）
 *
 * pending 不许无限挂着：`replanCount` 超 `maxReplan`、或 `dueAt` 已过去超过
 * `graceMs`、或队列超 `maxPending` ⇒ 必须处理（发 or **撤回并记账**）。
 * 撤回不是失败，是"这条时机过了"——审计日志里记 `pendingDropped`。
 */

import { createHash } from 'node:crypto'

/** 默认最多重排几次（超了就必须撤回，不许拖着） */
export const DEFAULT_MAX_REPLAN = 2
/** `dueAt` 过后最多容忍多久（超了就算"挂太久"，必须撤回） */
export const DEFAULT_PENDING_GRACE_MS = 2 * 3600_000
/** 一次重排把 dueAt 往后推多久（等下一轮就行，别死等） */
export const DEFAULT_DEFER_MS = 5 * 60_000
/** 入队延迟比例（P2-4）：dueAt = now + max(0, minGap × 该比例)，默认延后"半个 minGap" */
export const DEFAULT_PENDING_DELAY_RATIO = 0.5

/** 任意时间值 → 毫秒（坏值 ⇒ NaN） */
function msOf(t) {
  if (t === null || t === undefined || t === '') return NaN
  if (t instanceof Date) return t.getTime()
  return Date.parse(t)
}

/** 毫秒 → ISO（坏值 ⇒ 现在）。重排时用。 */
function isoOf(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()
}

/**
 * 计算入队时的 `dueAt`（P2-4 审计：原来恒 = now，等于"入队即到点"，队列退化成同步发）。
 *
 * 语义：`now + max(0, minGap × 0.5)` —— 刚说完至少要隔半个 minGap 才轮到下一句，
 * 到点时还要重裁决（所以这里只是"最早可以尝试"的时刻，不是承诺发送时刻）。
 *
 * @param {object} opts
 * @param {Date|string} [opts.now]
 * @param {object} [opts.state] - 主动搭讪状态（取 state.minGapMs）
 * @param {object} [opts.cfg] - 配置（回退 cfg.minGapMs）
 * @param {number} [opts.ratio] - 延迟比例（默认 0.5）
 * @returns {string} ISO
 */
export function pendingDueAt({ now = new Date(), state = {}, cfg = {}, ratio = DEFAULT_PENDING_DELAY_RATIO } = {}) {
  const nowMs = Number.isFinite(msOf(now)) ? msOf(now) : Date.now()
  // ⚠️ state.minGapMs = 0 是合法值（"不限制间隔"）⇒ 不能用 `||` / 真值判断回退到 cfg，
  //    否则测试/运维设的 0 会被解释成 90 分钟（P2-4 自测抓到的坑）。
  const stateGap = Number(state?.minGapMs)
  const cfgGap = Number(cfg?.minGapMs)
  const gap = Number.isFinite(stateGap)
    ? Math.max(0, stateGap)
    : (Number.isFinite(cfgGap) ? Math.max(0, cfgGap) : 0)
  const r = Number.isFinite(ratio) && ratio >= 0 ? ratio : DEFAULT_PENDING_DELAY_RATIO
  return isoOf(nowMs + gap * r)
}

/**
 * pending 项是否**结构合法**（P3-4 审计：坏 pending 不许卡住队列）。
 *
 * 至少要有：非空 seedId、seed 对象（含字符串 seed）、可解析的 dueAt。
 * 结构不合法的项（null / 字符串 / 缺字段 / 坏时间戳）会被 `pruneInvalidPending`
 * 在进入判定前剔除并记账，避免 `findDuePending` 返回 null / 返回坏对象后卡死。
 *
 * @param {any} entry
 * @returns {boolean}
 */
export function isValidPending(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  if (typeof entry.seedId !== 'string' || !entry.seedId) return false
  if (!entry.seed || typeof entry.seed !== 'object' || typeof entry.seed.seed !== 'string') return false
  if (typeof entry.dueAt !== 'string' || !Number.isFinite(Date.parse(entry.dueAt))) return false
  return true
}

/**
 * 剔除结构不合法的 pending 项（P3-4）。
 *
 * @param {any[]} pending
 * @returns {{kept: object[], invalid: any[]}}
 */
export function pruneInvalidPending(pending) {
  const list = Array.isArray(pending) ? pending : []
  const kept = []
  const invalid = []
  for (const entry of list) {
    if (isValidPending(entry)) kept.push(entry)
    else invalid.push(entry)
  }
  return { kept, invalid }
}

/**
 * **上下文指纹** —— 决定"入队时的话题现在还算不算数"。
 *
 * 只取**会改变语义**的三样：
 * 1. `state.lastUserMessageAt`：用户新发言 ⇒ 该先回应他，而不是按原计划自言自语；
 * 2. 主题的 `lastSaidAt` / `saidTimes`：这条线被别处消费/推进过 ⇒ 原计划过时。
 *
 * 不取 energy / now / quietHours：那些是"现在能不能说"，交给 decide 重跑判断；
 * 取进来会让"到点就必然撤回"，队列就没意义了。
 *
 * @param {object} state
 * @param {object|null} themeState
 * @returns {string} 16 位十六进制
 */
export function contextHash(state, themeState = null) {
  const parts = [
    state?.lastUserMessageAt ?? '',
    themeState?.id ?? '',
    themeState?.lastSaidAt ?? '',
    String(themeState?.saidTimes ?? 0),
  ]
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16)
}

/** 只挑种子需要的字段（domain schema 里 pending.seed 是白名单对象，别塞多余字段） */
export function pickSeed(seed) {
  return {
    id: String(seed?.id ?? ''),
    seed: String(seed?.seed ?? ''),
    detail: String(seed?.detail ?? ''),
    axis: String(seed?.axis ?? 'relation'),
    source: String(seed?.source ?? ''),
    date: typeof seed?.date === 'string' && seed.date ? seed.date : null,
  }
}

/**
 * 造一条 pending 记录。
 *
 * @param {object} opts
 * @param {object} opts.seed - 选中的种子
 * @param {object|null} [opts.themeState] - 该种子已有的主题状态
 * @param {object} opts.state - 当前主动搭讪状态（算 contextHash 用）
 * @param {Date|string} opts.now
 * @param {Date|string} [opts.dueAt] - 计划开口时刻（默认 = now）
 * @param {string} [opts.reason] - 入队原因（审计）
 * @returns {object} pending 项
 */
export function makePendingEntry({ seed, themeState = null, state, now = new Date(), dueAt = null, reason = 'selected' }) {
  const nowMs = msOf(now)
  const dueMs = dueAt == null ? nowMs : msOf(dueAt)
  return {
    seedId: String(seed?.id ?? ''),
    seed: pickSeed(seed),
    dueAt: isoOf(dueMs),
    contextHash: contextHash(state, themeState),
    replanCount: 0,
    reason: String(reason || 'selected'),
  }
}

/** pending 项是否到点（坏时间戳 ⇒ 当作到点，宁可重裁决也不许挂死） */
export function isPendingDue(entry, now = new Date()) {
  const due = msOf(entry?.dueAt)
  const nowMs = msOf(now)
  if (!Number.isFinite(due)) return true
  if (!Number.isFinite(nowMs)) return true
  return due <= nowMs
}

/**
 * 找出**最早到点**的那条 pending（队列按 FIFO 处理）。
 *
 * ⚠️ P3-4（2026-12-01 审计）：旧实现在遇到 `null`/坏项时会返回 `null`（因为
 * `best` 被赋成了那个坏项本身，后续再没东西能"小于 -Infinity"）⇒ 调用方走
 * `queue-wait` 分支永久卡死。现在：
 *   - 非对象项直接跳过（结构合法性由调用方的 `pruneInvalidPending` 负责剔除记账）；
 *   - 坏 `dueAt` 的**合法对象**仍当"最先到点"处理（宁可重裁决，不许挂死），
 *     但只在没有更早的有限时间时胜出。
 *
 * @param {object[]} pending
 * @param {Date|string} [now]
 * @returns {object|null}
 */
export function findDuePending(pending, now = new Date()) {
  const list = Array.isArray(pending) ? pending : []
  let best = null
  let bestDue = Infinity
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (!isPendingDue(entry, now)) continue
    const due = msOf(entry?.dueAt)
    const dueVal = Number.isFinite(due) ? due : -Infinity   // 坏时间戳最先处理
    if (best === null || dueVal < bestDue) { best = entry; bestDue = dueVal }
  }
  return best
}

/**
 * 到点重裁决 → 动作。
 *
 * 判定顺序（先硬后软）：
 * 1. 主题被消费 / 指纹不符 ⇒ **drop**（撤回，不硬发）；
 * 2. 重跑后的 `decide` 说可以 ⇒ **send**；
 * 3. 说不行 ⇒ 先看是不是挂太久了（超 grace / 超重排次数）⇒ **drop**；
 * 4. 否则 **defer**：dueAt 往后推、replanCount+1（有界，不会无限拖）。
 *
 * @param {object} opts
 * @param {object} opts.entry
 * @param {object} opts.state - 当轮权威状态（不写，只读）
 * @param {object|null} [opts.themeState]
 * @param {Date} opts.now
 * @param {object} [opts.verdict] - 重跑 decide 的结果
 * @param {string} [opts.currentHash] - 用**当前** state/themes 重算的指纹
 * @param {boolean} [opts.themeConsumed] - 该种子的具体话头是否已被消费
 * @param {number} [opts.maxReplan]
 * @param {number} [opts.graceMs]
 * @param {number} [opts.deferMs]
 * @returns {{action:'send'|'defer'|'drop', reason:string, entry:object}}
 */
export function evaluatePending({
  entry,
  state,
  themeState = null,
  now = new Date(),
  verdict = null,
  currentHash = null,
  themeConsumed = false,
  maxReplan = DEFAULT_MAX_REPLAN,
  graceMs = DEFAULT_PENDING_GRACE_MS,
  deferMs = DEFAULT_DEFER_MS,
} = {}) {
  if (!entry) return { action: 'drop', reason: 'missing-entry', entry: null }

  // ① 硬撤回：主题已被消费 / 上下文变了
  if (themeConsumed) return { action: 'drop', reason: 'theme-consumed', entry }
  const hash = currentHash ?? contextHash(state, themeState)
  if (entry.contextHash && hash !== entry.contextHash) {
    return { action: 'drop', reason: 'context-changed', entry }
  }

  // ② 重裁决通过 ⇒ 发
  if (verdict?.shouldSpeak === true) return { action: 'send', reason: verdict.reason ?? 'ok', entry }

  // ③ 挂太久了 ⇒ 撤回并记账（静默有界）
  const nowMs = msOf(now)
  const dueMs = msOf(entry.dueAt)
  const overdueMs = (Number.isFinite(nowMs) && Number.isFinite(dueMs)) ? nowMs - dueMs : 0
  const replans = Number.isFinite(entry.replanCount) ? entry.replanCount : 0
  if (replans >= maxReplan) return { action: 'drop', reason: 'replan-exhausted', entry }
  if (overdueMs > graceMs) return { action: 'drop', reason: 'overdue', entry }

  // ④ 有界重排
  return {
    action: 'defer',
    reason: verdict?.reason ?? 'not-ready',
    entry: {
      ...entry,
      dueAt: isoOf((Number.isFinite(nowMs) ? nowMs : Date.now()) + (Number.isFinite(deferMs) ? deferMs : DEFAULT_DEFER_MS)),
      replanCount: replans + 1,
    },
  }
}

/** 从 pending 列表里移除一条（按 seedId + dueAt 认，避免对象引用问题） */
export function withoutPending(pending, entry) {
  const list = Array.isArray(pending) ? pending : []
  return list.filter((p) => !(p && entry && p.seedId === entry.seedId && p.dueAt === entry.dueAt))
}
