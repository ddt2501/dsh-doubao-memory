/**
 * item7 · 统一时间基（结构审计 §6）—— core/time.js 单元 + 跨 TZ 模拟 + cron 尊重 time_zone。
 *
 * 两条规矩：
 *   - 机器瞬时 = UTC（ISO Z）：utcInstant。
 *   - 人类日历 = 宿主本地 + 偏移：localDate / localStamp / hostTz / hostOffset。
 *   - cron 触发按 phase.time_zone 墙钟（zonedParts / zonedTimeToInstant，Intl 换算）。
 *
 * 跨 TZ 模拟用**显式 IANA 时区参数**（Asia/Shanghai / America/New_York / UTC），
 * 不依赖宿主 TZ ⇒ 在任何机器上确定性通过。宿主本地相关断言用 skewInstant() 构造
 * "本地日 ≠ UTC 日"的瞬时（按宿主偏移符号选 00:30 或 23:30），UTC 宿主则跳过差一天断言。
 *
 * 只读 + 写操作只落 mkdtemp 临时目录（隔离护栏）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  hostTz, hostOffset, utcInstant, localDate, localStamp,
  zonedParts, zonedTimeToInstant, calendarDaysBetween,
} from '../lib/core/time.js'
import { cronMatches, lastDueAt } from '../lib/phases/schedule.js'

// ── 1. 机器瞬时 = UTC Z ──────────────────────────────────────────────

test('utcInstant: ISO 8601 带 Z（UTC），等于 toISOString', () => {
  const d = new Date('2026-11-28T20:00:00.000Z')
  assert.equal(utcInstant(d), '2026-11-28T20:00:00.000Z')
  assert.ok(utcInstant(d).endsWith('Z'))
  assert.equal(utcInstant(d), d.toISOString())
})

// ── 2. 人类日历 = 宿主本地 + 偏移 ────────────────────────────────────

test('localDate: 宿主本地日 YYYY-MM-DD（用本地 getters，不是 UTC slice）', () => {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  assert.equal(localDate(d), `${y}-${m}-${day}`)
  assert.match(localDate(d), /^\d{4}-\d{2}-\d{2}$/)
})

test('hostTz: 等于进程 Intl 解析出的 IANA 时区名', () => {
  assert.equal(hostTz(), Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.ok(typeof hostTz() === 'string' && hostTz().length > 0)
})

test('hostOffset: 与 getTimezoneOffset 一致（符号取反，+08:00 ⇒ -480 分钟）', () => {
  const d = new Date()
  const mins = d.getTimezoneOffset()
  const sign = mins <= 0 ? '+' : '-'
  const abs = Math.abs(mins)
  const expect = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
  assert.equal(hostOffset(d), expect)
  assert.match(hostOffset(d), /^[+-]\d{2}:\d{2}$/)
})

test('localStamp: YYYY-MM-DD HH:MM+偏移（日期段=localDate，偏移段=hostOffset）', () => {
  const d = new Date()
  const stamp = localStamp(d)
  assert.match(stamp, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}[+-]\d{2}:\d{2}$/)
  assert.equal(stamp.slice(0, 10), localDate(d))
  assert.ok(stamp.endsWith(hostOffset(d)))
  const h = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  assert.equal(stamp.slice(11, 16), `${h}:${mi}`)
})

/**
 * 构造一个"宿主本地日 ≠ UTC 日"的瞬时（差一天事故的现场）。
 * 宿主偏东（getTimezoneOffset<0，如 +08:00）⇒ 本地 00:30 的 UTC 还是昨天；
 * 宿主偏西（>0，如 -05:00）⇒ 本地 23:30 的 UTC 已是明天。
 * UTC 宿主（=0）无法构造差一天 ⇒ 返回 null（相关断言跳过）。
 */
function skewInstant() {
  const offsetMin = new Date().getTimezoneOffset()
  if (offsetMin === 0) return null
  const now = new Date()
  const hour = offsetMin < 0 ? 0 : 23
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 30, 0, 0)
}

test('★ 差一天根源: 凌晨/深夜瞬时 localDate ≠ toISOString().slice(0,10)（旧 bug 现场）', () => {
  const d = skewInstant()
  if (!d) return // UTC 宿主：本地日恒等于 UTC 日，无差一天可演示
  const utcDay = d.toISOString().slice(0, 10)
  assert.notEqual(localDate(d), utcDay, '宿主非 UTC 时，本地日与 UTC 日应差一天')
  // localDate 取的是宿主本地那天（与本地 getters 一致）
  assert.equal(localDate(d), `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)
})

// ── 3. calendarDaysBetween（节流判"距上次几天"）──────────────────────

test('calendarDaysBetween: 纯日历差（b-a），跨月/跨年正确，非法⇒NaN', () => {
  assert.equal(calendarDaysBetween('2026-11-28', '2026-11-30'), 2)
  assert.equal(calendarDaysBetween('2026-11-30', '2026-11-28'), -2)
  assert.equal(calendarDaysBetween('2026-11-28', '2026-11-28'), 0)
  assert.equal(calendarDaysBetween('2026-10-31', '2026-11-01'), 1)   // 跨月
  assert.equal(calendarDaysBetween('2026-12-31', '2027-01-01'), 1)   // 跨年
  assert.equal(calendarDaysBetween('2026-11-23', '2026-11-28'), 5)   // 节流边界：5 天
  assert.ok(Number.isNaN(calendarDaysBetween('bad', '2026-11-28')))
  assert.ok(Number.isNaN(calendarDaysBetween('2026-11-28', '')))
})

// ── 4. 跨 TZ 模拟：同一瞬时在三个时区的墙钟 ──────────────────────────
//
// 固定瞬时 2026-11-28T20:00:00Z：
//   Asia/Shanghai(+08:00) = 2026-11-29 04:00（周日）
//   America/New_York(EST,-05:00) = 2026-11-28 15:00（周六）
//   UTC = 2026-11-28 20:00（周六）

const INSTANT = new Date('2026-11-28T20:00:00.000Z')

test('跨TZ: zonedParts 同一瞬时在上海/纽约/UTC 给出不同墙钟', () => {
  const sh = zonedParts(INSTANT, 'Asia/Shanghai')
  assert.deepEqual(
    { y: sh.year, mo: sh.month, d: sh.day, h: sh.hour, mi: sh.minute },
    { y: 2026, mo: 11, d: 29, h: 4, mi: 0 },
  )
  const ny = zonedParts(INSTANT, 'America/New_York')
  assert.deepEqual(
    { y: ny.year, mo: ny.month, d: ny.day, h: ny.hour, mi: ny.minute },
    { y: 2026, mo: 11, d: 28, h: 15, mi: 0 },
  )
  const utc = zonedParts(INSTANT, 'UTC')
  assert.deepEqual(
    { y: utc.year, mo: utc.month, d: utc.day, h: utc.hour, mi: utc.minute },
    { y: 2026, mo: 11, d: 28, h: 20, mi: 0 },
  )
})

test('跨TZ: zonedTimeToInstant 墙钟反解回 UTC 瞬时（上海/纽约）', () => {
  // 上海 11-29 04:00 = 20:00Z(11-28)
  assert.equal(
    zonedTimeToInstant({ year: 2026, month: 11, day: 29, hour: 4, minute: 0 }, 'Asia/Shanghai').toISOString(),
    '2026-11-28T20:00:00.000Z',
  )
  // 纽约 11-28 04:00(EST) = 09:00Z(11-28)
  assert.equal(
    zonedTimeToInstant({ year: 2026, month: 11, day: 28, hour: 4, minute: 0 }, 'America/New_York').toISOString(),
    '2026-11-28T09:00:00.000Z',
  )
  // UTC 墙钟即瞬时
  assert.equal(
    zonedTimeToInstant({ year: 2026, month: 11, day: 28, hour: 20, minute: 0 }, 'UTC').toISOString(),
    '2026-11-28T20:00:00.000Z',
  )
})

test('跨TZ: zonedParts↔zonedTimeToInstant 往返一致（无 DST 时区精确）', () => {
  for (const tz of ['Asia/Shanghai', 'UTC']) {
    const p = zonedParts(INSTANT, tz)
    const back = zonedTimeToInstant({ year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute }, tz)
    assert.equal(back.getTime(), INSTANT.getTime(), `${tz} 往返一致`)
  }
})

// ── 5. cron 尊重 time_zone（cronMatches / lastDueAt）─────────────────

test('cron time_zone: 0 4 * * * 在上海墙钟 04:00 命中、在纽约墙钟 15:00 不命中', () => {
  // INSTANT = 上海 11-29 04:00 / 纽约 11-28 15:00
  assert.equal(cronMatches('0 4 * * *', INSTANT, 'Asia/Shanghai'), true)
  assert.equal(cronMatches('0 4 * * *', INSTANT, 'America/New_York'), false)
  assert.equal(cronMatches('0 15 * * *', INSTANT, 'America/New_York'), true)
  assert.equal(cronMatches('0 20 * * *', INSTANT, 'UTC'), true)
})

test('cron time_zone: 缺省=宿主 TZ，与本地 getters 等价（向后兼容）', () => {
  const d = new Date(2026, 10, 19, 4, 0, 0, 0)   // 宿主本地 04:00
  assert.equal(cronMatches('0 4 * * *', d), true)
  assert.equal(cronMatches('0 4 * * *', d, hostTz()), true)
  assert.equal(cronMatches('0 4 * * *', new Date(2026, 10, 19, 4, 1, 0, 0)), false)
})

test('cron time_zone: lastDueAt 按指定时区反推最近触发瞬时', () => {
  // 上海 04:00 的 cron，在 INSTANT（上海 11-29 04:00）查 ⇒ 就是此刻（20:00Z 11-28）
  assert.equal(
    lastDueAt('0 4 * * *', INSTANT, 32, 'Asia/Shanghai').toISOString(),
    '2026-11-28T20:00:00.000Z',
  )
  // 纽约 04:00 的 cron，在 INSTANT（纽约 11-28 15:00）查 ⇒ 今天纽约 04:00 = 09:00Z
  assert.equal(
    lastDueAt('0 4 * * *', INSTANT, 32, 'America/New_York').toISOString(),
    '2026-11-28T09:00:00.000Z',
  )
})

test('cron time_zone: 周 cron 按指定时区的周几判定（上海周日 vs 纽约周六）', () => {
  // INSTANT: 上海 11-29 是周日(0)，纽约 11-28 是周六(6)
  assert.equal(cronMatches('0 4 * * 0', INSTANT, 'Asia/Shanghai'), true)    // 上海周日 04:00
  assert.equal(cronMatches('0 4 * * 6', INSTANT, 'Asia/Shanghai'), false)   // 上海是周日，不命中周六
  assert.equal(cronMatches('0 15 * * 6', INSTANT, 'America/New_York'), true) // 纽约周六 15:00
  assert.equal(cronMatches('0 15 * * 0', INSTANT, 'America/New_York'), false) // 纽约是周六，不命中周日
})

test('cron time_zone: lastDueAt 缺省=宿主 TZ，与旧版本地反推等价（向后兼容）', () => {
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0)
  const due = lastDueAt('0 4 * * *', at(2026, 11, 19, 6, 30))
  assert.equal(due.getDate(), 19)
  assert.equal(due.getHours(), 4)
  assert.equal(due.getMinutes(), 0)
  // 未到点 ⇒ 反推昨天
  const due2 = lastDueAt('0 4 * * *', at(2026, 11, 19, 3, 0))
  assert.equal(due2.getDate(), 18)
  assert.equal(due2.getHours(), 4)
})
