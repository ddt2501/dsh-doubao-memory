/**
 * Phase 调度 —— 极简 cron 判定（5 字段：分 时 日 月 周）。
 *
 * ## 为什么自己写而不是引依赖
 *
 * 只要 `0 4 * * *`、`0 22 * * 0` 这种形状 ⇒ 一百行足够。
 * 引 cron 包要给插件再加一个 vendor 依赖（见 package.json 的 zod 那笔账），
 * 而调度逻辑本身简单到不值得。
 *
 * ## 判定规则
 *
 * 1. cron 匹配当前分钟
 * 2. **今天还没跑过**这个 phase（`lastRunAt` 不是今天）
 * 3. 不在跑（由 service 的 running 集合管）
 *
 * ⇒ 关键：**按"天"去重**，所以一分钟一次的检查不会重复触发。
 *    （DSH 的 schedule 靠内部状态，我们靠 phase-state.json 的 lastRunAt）
 *
 * ## 时间基（2026-11-28 · item7 · 结构审计 §6）
 *
 * - **cron 触发判定按 phase.time_zone 的墙钟**（core/time.js 的 Intl 换算），不是宿主本地。
 *   缺省（无 time_zone）= 宿主 TZ，与旧版 getHours()/getDate() 等价。
 * - **机器瞬时**（lastRunAt / dueAt / 审计 at）一律 UTC `Z`。
 * - **reflect 节流上宿主**：带 minIntervalDays 的 phase，按 manas cycle 目录最新文件日期
 *   （或 lastRunAt 本地日）判"距上次几天"，不到点**不 spawn**，记 {skipped:true, reason:'throttle-Nd'}
 *   且**不刷 lastRunAt**（每个 dueAt 只记一次，防每分钟刷屏）。LLM prompt 里的节流保留作兜底。
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../log.js'
import { writeFileAtomicSync } from '../statefile.js'
import { recordRun } from './audit.js'
import { hostTz, localDate, calendarDaysBetween, zonedParts, zonedTimeToInstant } from '../core/time.js'

/** phase 运行状态（lastRunAt 等） */
const STATE_FILE = 'phase-state.json'

/**
 * 解析某个字段 —— 支持 `*`、数字、逗号列表、范围和步进。
 *
 * @param {string} field
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {boolean}
 */
function fieldMatches(field, value, min, max) {
  const f = String(field ?? '*').trim()
  if (f === '*' || f === '?') return true
  for (const part of f.split(',')) {
    const seg = part.trim()
    if (!seg) continue
    // 步进：*/5 或 1-30/2
    const [rangePart, stepPart] = seg.split('/')
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isFinite(step) || step <= 0) continue
    let lo
    let hi
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number)
      lo = a
      hi = b
    } else {
      lo = Number(rangePart)
      hi = lo
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    if (value >= lo && value <= hi && (value - lo) % step === 0) return true
  }
  return false
}

/**
 * cron 是否匹配这一刻（**只看到分钟**）。
 *
 * 按 `timeZone` 的墙钟判定（item7）；缺省 = 宿主 TZ（与旧版 getHours()/getDate() 等价）。
 *
 * @param {string} cron - "0 4 * * *"
 * @param {Date} now
 * @param {string} [timeZone] - IANA 名（REGISTRY.time_zone）；缺省用宿主 TZ
 * @returns {boolean}
 */
export function cronMatches(cron, now, timeZone) {
  const parts = String(cron ?? '').trim().split(/\s+/)
  if (parts.length !== 5) return false
  const [min, hour, dom, mon, dow] = parts
  const p = zonedParts(now, timeZone || hostTz())
  if (!fieldMatches(min, p.minute, 0, 59)) return false
  if (!fieldMatches(hour, p.hour, 0, 23)) return false
  if (!fieldMatches(mon, p.month, 1, 12)) return false
  // 日 / 周：两个都限定时是"或"（标准 cron 语义），这是最容易写错的地方
  const domRestricted = dom !== '*' && dom !== '?'
  const dowRestricted = dow !== '*' && dow !== '?'
  const domOk = fieldMatches(dom, p.day, 1, 31)
  const dowOk = fieldMatches(dow, p.weekday, 0, 6)
  if (domRestricted && dowRestricted) {
    if (!domOk && !dowOk) return false
  } else if (domRestricted) {
    if (!domOk) return false
  } else if (dowRestricted) {
    if (!dowOk) return false
  }
  return true
}

/**
 * 读 phase 运行状态。
 *
 * @param {string} stateDir
 * @returns {{phases: object}}
 */
export function readPhaseState(stateDir) {
  const file = joinSafe(stateDir, STATE_FILE)
  try {
    if (!existsSync(file)) return { phases: {} }
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)     // BOM 会让 JSON.parse 抛
    const parsed = JSON.parse(raw)
    return { phases: parsed?.phases ?? {} }
  } catch {
    return { phases: {} }
  }
}

/** 写 phase 运行状态（原子写 + 唯一临时名，2026-11-28 · P2） */
function writePhaseState(stateDir, state) {
  const file = joinSafe(stateDir, STATE_FILE)
  try {
    writeFileAtomicSync(file, JSON.stringify(state, null, 2))
  } catch { /* 状态写不成不该让 phase 跑挂 */ }
}

/**
 * 把一个 cron 字段展开成具体数值数组（用于精确列举触发时刻）。
 *
 * 比 `fieldMatches` 多一步"枚举"：判定只问"这个值在不在集合里"，
 * 反推触发时刻需要知道"集合里有哪些值"。
 *
 * @param {string} field
 * @param {number} min
 * @param {number} max
 * @returns {number[]} 升序
 */
function enumerateField(field, min, max) {
  const f = String(field ?? '*').trim()
  const set = new Set()
  if (f === '*' || f === '?') {
    for (let v = min; v <= max; v++) set.add(v)
    return [...set].sort((a, b) => a - b)
  }
  for (const part of f.split(',')) {
    const seg = part.trim()
    if (!seg) continue
    const [rangePart, stepPart] = seg.split('/')
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isFinite(step) || step <= 0) continue
    let lo
    let hi
    if (rangePart === '*') { lo = min; hi = max }
    else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number)
      lo = a; hi = b
    } else { lo = Number(rangePart); hi = lo }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue
    for (let v = lo; v <= hi; v += step) if (v >= min && v <= max) set.add(v)
  }
  return [...set].sort((a, b) => a - b)
}

/**
 * 反推**最近一次应该触发的时刻**（≤ now）。
 *
 * ## 为什么必须有这个（2026-11-18 修）
 *
 * 第一版 `duePhases` 用的是"当前分钟精确匹配"：
 * ```js
 * if (!cronMatches(p.cron, now)) continue
 * ```
 * ⇒ **错过就永远错过**：4:00 那一刻 DSH 没开（或电脑睡眠），
 *    4:01 打开后 `cronMatches('0 4 * * *', 4:01)` 是 false ⇒ 永远不跑。
 *
 * DSH 的 `schedule` 服务有补偿语义（"After downtime, only the latest
 * missed occurrence is delivered"），我照搬"精确匹配"时漏了这一层。
 *
 * ⇒ 改成"该跑但没跑"：先算出**最近一次应触发时刻**，
 *    跟 `lastRunAt` 比 ⇒ 错过也补，且只补**最近一次**（不补一堆）。
 *
 * ## 回溯上限
 *
 * 32 天（覆盖 `0 4 1 * *` 这种月度 cron）。
 * 每一天先用**日期字段**粗筛（月/日/周），不匹配就整天跳过 ⇒ 几乎不耗时间。
 *
 * 按 `timeZone` 的墙钟反推（item7）；缺省 = 宿主 TZ（与旧版本地 Date 构造等价）。
 *
 * @param {string} cron
 * @param {Date} now
 * @param {number} [maxDays]
 * @param {string} [timeZone] - IANA 名（REGISTRY.time_zone）；缺省用宿主 TZ
 * @returns {Date|null}
 */
export function lastDueAt(cron, now, maxDays = 32, timeZone) {
  const parts = String(cron ?? '').trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minF, hourF, domF, monF, dowF] = parts
  const hours = enumerateField(hourF, 0, 23)
  const mins = enumerateField(minF, 0, 59)
  if (!hours.length || !mins.length) return null

  const tz = timeZone || hostTz()
  const nowP = zonedParts(now, tz)
  const domRestricted = domF !== '*' && domF !== '?'
  const dowRestricted = dowF !== '*' && dowF !== '?'
  const doms = enumerateField(domF, 1, 31)
  const mons = enumerateField(monF, 1, 12)
  const dows = enumerateField(dowF, 0, 6)

  for (let d = 0; d <= maxDays; d++) {
    // 在 tz 的日历上往回走 d 天：纯日历运算用 UTC 容器（避免宿主 TZ/DST 干扰），
    // 得到的是 tz 墙钟的 (年/月/日/周)，再下面反解成瞬时。
    const cal = new Date(Date.UTC(nowP.year, nowP.month - 1, nowP.day - d))
    const day = {
      year: cal.getUTCFullYear(),
      month: cal.getUTCMonth() + 1,
      day: cal.getUTCDate(),
      weekday: cal.getUTCDay(),
    }
    // 月份粗筛（最便宜，先做）
    if (!mons.includes(day.month)) continue
    // 日 / 周：同时限定时取"或"（Vixie 语义）
    const domOk = doms.includes(day.day)
    const dowOk = dows.includes(day.weekday)
    let dayOk
    if (domRestricted && dowRestricted) dayOk = domOk || dowOk
    else if (domRestricted) dayOk = domOk
    else if (dowRestricted) dayOk = dowOk
    else dayOk = true
    if (!dayOk) continue

    // 这一天的候选时刻（从晚到早，找第一个 ≤ now）——按 tz 墙钟反解成 UTC 瞬时
    for (let hi = hours.length - 1; hi >= 0; hi--) {
      for (let mi = mins.length - 1; mi >= 0; mi--) {
        const t = zonedTimeToInstant(
          { year: day.year, month: day.month, day: day.day, hour: hours[hi], minute: mins[mi] },
          tz,
        )
        if (t.getTime() <= now.getTime()) return t
      }
    }
  }
  return null
}

/**
 * 读 manas cycle 目录里**最新的 cycle 主文件日期**（YYYY-MM-DD）。
 *
 * 只认 `YYYY-MM-DD.json`（cycle 主文件），`.bak` / `*.tmp` 不算（与 reflect prompt 节流口径一致）。
 * 目录读不到 / 没有 cycle ⇒ 回退 `lastRunAt` 的宿主本地日；再没有 ⇒ null（首次，不该节流）。
 *
 * @param {string|null} cycleDir - `<dataRoot>/RUNTIME/manas-system/data/manas`
 * @param {object} st - 该 phase 的运行状态
 * @returns {string|null} YYYY-MM-DD
 */
function latestCycleDate(cycleDir, st) {
  if (cycleDir) {
    try {
      if (existsSync(cycleDir)) {
        let latest = null
        for (const name of readdirSync(cycleDir)) {
          const m = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name)
          if (!m) continue
          if (!latest || m[1] > latest) latest = m[1]   // YYYY-MM-DD 字典序 = 时间序
        }
        if (latest) return latest
      }
    } catch { /* 读不到就回退 lastRunAt */ }
  }
  if (st?.lastRunAt) {
    const d = new Date(st.lastRunAt)
    if (!Number.isNaN(d.getTime())) return localDate(d)
  }
  return null
}

/**
 * 这一刻该跑哪些 phase —— **按"该跑但没跑"判定，不是"精确匹配当前分钟"**。
 *
 * item7（2026-11-28）：
 * - cron 按 `p.time_zone` 墙钟反推（缺省宿主 TZ）。
 * - 带 `minIntervalDays` 的 phase（reflect=5）做**宿主侧节流**：距上次 cycle 不到 N 天
 *   ⇒ 不进 due 列表（**不 spawn**），记一条 {skipped:true, reason:'throttle-Nd'} 审计，
 *   **不刷 lastRunAt**；同一个 dueAt 只记一次（lastThrottledDueAt 去重，防每分钟刷屏）。
 *
 * @param {object[]} phases
 * @param {object} opts
 * @param {string} opts.statePath - RUNTIME/state 目录
 * @param {Date} [opts.now]
 * @param {string|null} [opts.cycleDir] - manas cycle 目录（节流判据；缺省回退 lastRunAt）
 * @param {string|null} [opts.logPath] - 诊断日志（节流跳过审计写失败时记这里）
 * @returns {object[]}
 */
export function duePhases(phases, { statePath, now = new Date(), cycleDir = null, logPath = null }) {
  const state = readPhaseState(statePath)
  const out = []
  for (const p of phases) {
    if (!p?.phase || p.enabled === false) continue
    const due = lastDueAt(p.cron, now, 32, p.time_zone)
    if (!due) continue
    const st = state.phases[p.phase] ?? {}
    const last = st.lastRunAt
    // 最近一次应触发时刻**已经跑过** ⇒ 不重复
    if (last && new Date(last).getTime() >= due.getTime()) continue

    // ── 失败退避（2026-11-18 加）──────────────────────────────
    //
    // 事故：三个 phase 被腰斩（exitCode -1）后**每分钟重试一次**，
    // 每次跑 57 秒 ⇒ 一直烧 token。
    // ⇒ 连续失败时指数退避：1 → 2 → 4 → 8 → … 封顶 60 分钟。
    //   成功一次就清零。
    if (st.failCount > 0 && st.lastAttemptAt) {
      const backoffMs = Math.min(60, 2 ** Math.min(st.failCount, 6)) * 60_000
      const since = now.getTime() - new Date(st.lastAttemptAt).getTime()
      if (since < backoffMs) continue
    }

    // ── 宿主侧节流（item7 · reflect 5 天）─────────────────────────
    //
    // 旧实现节流只在 LLM prompt 里：每天 00:00 白 spawn 一个 headless，就为听它说
    // "5 天内已有 cycle，跳过" ⇒ 5 天里 4 天纯烧 token。现在把节流上宿主：不到点
    // **根本不 spawn**，审计记 skipped:true（truthful），且不刷 lastRunAt（否则
    // "该跑没跑"判定会被跳过本身骗过）。LLM prompt 里的节流保留作兜底。
    const minDays = Number(p.minIntervalDays)
    if (Number.isFinite(minDays) && minDays > 0) {
      const lastCycle = latestCycleDate(cycleDir, st)
      if (lastCycle) {
        const days = calendarDaysBetween(lastCycle, localDate(now))
        if (Number.isFinite(days) && days < minDays) {
          const dueIso = due.toISOString()
          // 同一个 dueAt 只记一次跳过（一天 due 一次 ⇒ 一天最多一条），防每分钟刷屏
          if (st.lastThrottledDueAt !== dueIso) {
            recordRun(statePath, {
              at: now.toISOString(),
              phase: p.phase,
              title: p.title ?? null,
              trigger: 'cron',
              durationMs: 0,
              exitCode: 0,
              error: null,
              ok: true,
              skipped: true,
              reason: `throttle-${minDays}d`,
              localDate: localDate(now),
              lastCycle,
            }, logPath)
            // 只写去重标记，**绝不刷 lastRunAt**
            state.phases[p.phase] = { ...st, lastThrottledDueAt: dueIso }
            writePhaseState(statePath, state)
            log(logPath, 'phase-throttled', {
              phase: p.phase, reason: `throttle-${minDays}d`, lastCycle, days, minIntervalDays: minDays,
            })
          }
          continue
        }
      }
    }

    out.push({ ...p, dueAt: due.toISOString() })
  }
  return out
}

/**
 * 记一次**失败**尝试（触发退避）。
 *
 * @param {string} statePath
 * @param {string} phase
 * @param {Date} at
 * @param {string} [error]
 */
export function markFailed(statePath, phase, at = new Date(), error = null) {
  const state = readPhaseState(statePath)
  const prev = state.phases[phase] ?? {}
  state.phases[phase] = {
    ...prev,
    lastAttemptAt: at.toISOString(),
    failCount: (prev.failCount ?? 0) + 1,
    lastError: error ?? null,
  }
  writePhaseState(statePath, state)
}

/**
 * 记一次成功运行（清掉失败计数）。
 *
 * @param {string} statePath
 * @param {string} phase
 * @param {Date} at
 */
export function markRan(statePath, phase, at = new Date()) {
  const state = readPhaseState(statePath)
  state.phases[phase] = {
    ...(state.phases[phase] ?? {}),
    lastRunAt: at.toISOString(),
    lastAttemptAt: at.toISOString(),
    failCount: 0,
    lastError: null,
  }
  writePhaseState(statePath, state)
}

/** join 的安全包装（2026-11-28 · P2：改用 node:path，跨平台拼接） */
function joinSafe(dir, name) {
  return join(dir, name)
}
