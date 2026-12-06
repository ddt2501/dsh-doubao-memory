/**
 * core/time.js —— 全插件**统一时间基**（2026-11-28 · item7 · 结构审计 §6）。
 *
 * ## 立规矩（两条，不许混）
 *
 * 1. **机器瞬时 = UTC（ISO 8601 带 `Z`）**。
 *    凡"这件事发生在哪个绝对时刻"的记录——`phase-runs.at`、`phase-state.lastRunAt`、
 *    诊断日志、NDJSON 的 `at`、spawn 触发头 `{ISO}`——一律 {@link utcInstant}（`…Z`）。
 *    UTC 无歧义、可跨机器比较、可排序。**这一层旧实现本来就是对的，保持不动。**
 *
 * 2. **人类日历 = 宿主本地 + 偏移**。
 *    凡"人按哪天/几点复盘"的产物——`phase-logs` 文件名、RAW 日报名、manas cycle 名、
 *    `08-LOGS` 墙钟段标题、`{TODAY}`——一律宿主本地日（{@link localDate}）或带偏移墙钟
 *    （{@link localStamp}）。宿主本地 = 进程所在机器的时区（{@link hostTz}），**不是 UTC**。
 *
 * ## 为什么必须分开（事故根源）
 *
 * 旧实现 `phase-logs` 文件名用 **UTC 日期**：本地 11-28 04:00 跑的 ingest，UTC 还是
 * 11-27 20:00 ⇒ 落进 `ingest-2026-11-27.ndjson`；而 RAW 日报、`08-LOGS`、cron 判定都用
 * **本地日** ⇒ 跨文件复盘**差一天**。`{TODAY}` 同理（`toISOString().slice(0,10)` 是 UTC，
 * 本地 00:00–08:00 这段会取到本地昨天）。
 * ⇒ 机器瞬时继续 UTC（本身没错），**人类日历产物全部改宿主本地**，错位消除。
 *
 * ## cron 的 time_zone（与"人类日历命名"是两回事）
 *
 * REGISTRY 每个 phase 带 `time_zone`（如 `Asia/Shanghai`）。**cron 触发判定按该时区的墙钟**
 * （{@link zonedParts} / {@link zonedTimeToInstant} 用 `Intl` 换算），不是宿主本地——
 * 这样换机器/换 TZ 仍按协议约定的时刻触发。宿主本地只用于"人类日历产物"的命名。
 * 二者一致时（宿主 TZ == phase.time_zone）行为与旧版完全相同。
 *
 * ## 分层
 *
 * 本文件是 **core 最底层**：只用 node 内置全局（`Date`/`Intl`），**不 import 任何域/根模块**
 * （import-graph 护栏：core 只依赖 core）。各域经 `../core/time.js` 取统一时间函数。
 */

/**
 * 宿主时区（IANA 名，如 `Asia/Shanghai`）= 进程所在机器的本地时区。
 * @returns {string}
 */
export function hostTz() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * 机器瞬时：ISO 8601 带 `Z`（UTC）。
 * @param {Date} [now]
 * @returns {string} 如 `2026-11-28T20:00:00.000Z`
 */
export function utcInstant(now = new Date()) {
  return now.toISOString()
}

/**
 * 人类日历：宿主本地日 `YYYY-MM-DD`。
 * **不能用 `toISOString().slice(0,10)`**——那是 UTC，凌晨（本地 00:00–08:00）会差一天。
 * @param {Date} [now]
 * @returns {string} 如 `2026-11-28`
 */
export function localDate(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 宿主本地相对 UTC 的偏移字符串（如 `+08:00` / `-05:00`）。
 * `getTimezoneOffset()` 返回"本地落后 UTC 的分钟数"（+08:00 ⇒ -480），故符号取反。
 * @param {Date} [now]
 * @returns {string}
 */
export function hostOffset(now = new Date()) {
  const mins = now.getTimezoneOffset()
  const sign = mins <= 0 ? '+' : '-'
  const abs = Math.abs(mins)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${sign}${hh}:${mm}`
}

/**
 * 人类日历墙钟：`YYYY-MM-DD HH:MM+08:00`（宿主本地 + 偏移）。
 * 给 `08-LOGS` 段标题、last-*.json 的 lastRun 等人读产物用。
 * @param {Date} [now]
 * @returns {string} 如 `2026-11-28 04:00+08:00`
 */
export function localStamp(now = new Date()) {
  const y = now.getFullYear()
  const mo = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  const h = String(now.getHours()).padStart(2, '0')
  const mi = String(now.getMinutes()).padStart(2, '0')
  return `${y}-${mo}-${d} ${h}:${mi}${hostOffset(now)}`
}

// ── 指定时区换算（cron 尊重 REGISTRY.time_zone 用）─────────────────────

/** 每个时区缓存一个 Intl formatter（formatToParts 远比反复构造便宜）。 */
const _dtfCache = new Map()
function dtfFor(timeZone) {
  let dtf = _dtfCache.get(timeZone)
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'short',
    })
    _dtfCache.set(timeZone, dtf)
  }
  return dtf
}

const _WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/**
 * 把瞬时 `now` 换算成**指定时区的墙钟分量**（cron 判定用）。
 * `timeZone` 缺省 = 宿主本地（与旧版 `getHours()/getDate()` 等价）。
 * @param {Date} now
 * @param {string} [timeZone] - IANA 名；缺省用宿主 TZ
 * @returns {{year:number, month:number, day:number, hour:number, minute:number, second:number, weekday:number}}
 *   month 1–12，weekday 0(日)–6(六)
 */
export function zonedParts(now, timeZone) {
  const tz = timeZone || hostTz()
  const parts = dtfFor(tz).formatToParts(now)
  const get = (t) => parts.find((p) => p.type === t)?.value
  let hour = Number(get('hour'))
  if (hour === 24) hour = 0          // en-US hour12:false 午夜可能给 24
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: _WEEKDAY[get('weekday')] ?? 0,
  }
}

/**
 * 把**指定时区的墙钟** `(year, month, day, hour, minute)` 反解成 UTC 瞬时。
 *
 * 定点迭代两遍收敛（`t = desired - offset(t)`）：无 DST 的时区（如 Asia/Shanghai）
 * 一遍即精确；有 DST 的时区两遍收敛。**边界限制**：春季拨快产生的"不存在墙钟"
 * （如 02:30 被跳过）会映射到偏移后的瞬时——cron 极少落在这种分钟，且下一轮自愈。
 *
 * @param {{year:number, month:number, day:number, hour?:number, minute?:number}} wall
 * @param {string} [timeZone] - IANA 名；缺省用宿主 TZ
 * @returns {Date}
 */
export function zonedTimeToInstant({ year, month, day, hour = 0, minute = 0 }, timeZone) {
  const tz = timeZone || hostTz()
  const desired = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = desired
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), tz)
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0)
    guess += desired - actual
  }
  return new Date(guess)
}

/**
 * 两个**本地日** `YYYY-MM-DD` 之间相差的日历天数（`b - a`）。
 * 纯日历差（按 UTC 容器解析，避免宿主 TZ/DST 干扰），用于 reflect 节流判"距上次 cycle 几天"。
 * @param {string} a - YYYY-MM-DD
 * @param {string} b - YYYY-MM-DD
 * @returns {number} 整数天数；任一非法 ⇒ NaN
 */
export function calendarDaysBetween(a, b) {
  const pa = Date.parse(`${a}T00:00:00Z`)
  const pb = Date.parse(`${b}T00:00:00Z`)
  if (!Number.isFinite(pa) || !Number.isFinite(pb)) return NaN
  return Math.round((pb - pa) / 86_400_000)
}
