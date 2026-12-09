/**
 * **P2-2 回归（2026-12-01 审计）**：素材过载软抑制（防"素材堆积 → 话痨"）。
 *
 * ## 背景
 *
 * 旧 30 天模拟 ≈ 日更（28/30），而断言 `sends <= 30` 是假绿：
 * 结构上 `isDuplicate` 的 24h 窗口 + quietHours 已经把"同一天两条"堵死，
 * 30 天最多 30 条 ⇒ 那条断言永远真。
 *
 * ## 现在的口径（设计 §3.6）
 *
 * 只在 `freshSeedCount > M_high`（素材过载）时生效的**软抑制**（不是平常额度）：
 * 1. 当日最多 `overloadMaxPerDay`（默认 1）条；
 * 2. 有效 minGap × `dripFactor`（默认 2）；
 * 3. 日粒度至少隔 `dripFactor` 天 ⇒ 把"日更"压成"隔天"，不再连续多日发。
 *
 * 非过载 / classic / 未传 freshSeedCount ⇒ 三项全不生效（行为零变化）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { decide, isMaterialOverloaded, localDate, DEFAULT_M_HIGH } from '../lib/proactive/decide.js'

const DAY = 24 * 3600_000
const MINUTE = 60_000
const NOW = new Date(2026, 11, 1, 15, 0, 0)
const TODAY = localDate(NOW)

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const CFG = {
  pipeline: 'three-layer',
  energyRange: { min: 0.15, max: 0.85 },
  minGapMs: 90 * MINUTE,
  maxUnanswered: 2,
  quietHours: { start: '23:00', end: '08:00' },
  needs: {
    enabled: true, theta: 0.4,
    energyDist: { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 },
    M_ref: 3,
  },
  cadence: {
    enabled: true, backoffFactor: 2, jitterMs: 0, longSilenceDays: 7,
    maxPending: 6, maxReplan: 2, graceMs: 2 * 3600_000, deferMs: 5 * MINUTE,
    dripFactor: 2, overloadMaxPerDay: 1,
  },
  queue: { enabled: true },
  gather: { enabled: true, M_high: 6 },
}

const THEME = {
  seed: { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '详情', axis: 'relation', source: 'wiki:x' },
  state: { saidTimes: 0, stage: 'introduced', usedSeeds: [] },
}

const mkState = (over = {}) => ({
  // 高能量，排除 energy 门干扰
  energy: 0.7,
  energyDate: TODAY,
  todayCount: 0,
  lastUserMessageAt: '2026-12-01T10:00:00+08:00',
  unansweredCount: 0,
  paused: false,
  pausedReason: null,
  quietHours: { start: '23:00', end: '08:00' },
  maxPerDay: null,
  maxUnanswered: 2,
  minGapMs: 90 * MINUTE,
  nextEligibleAt: '2026-12-01T12:00:00+08:00',
  lastProactiveAt: null,
  recentProactive: [],
  moodLow: null,
  ...over,
})

const run = (state, { freshSeedCount, cfg = CFG, mutedRng = mulberry32(1) } = {}) => decide(state, cfg, NOW, true, {
  theme: THEME,
  pipeline: cfg.pipeline ?? 'three-layer',
  materialNeed: 1,
  freshSeedCount,
  rng: mutedRng,
})

test('isMaterialOverloaded：严格大于 M_high；未知/坏值 ⇒ false（不启用抑制）', () => {
  assert.equal(isMaterialOverloaded(7, 6), true)
  assert.equal(isMaterialOverloaded(6, 6), false, '等于 M_high 不算过载')
  assert.equal(isMaterialOverloaded(0, 6), false)
  assert.equal(isMaterialOverloaded(undefined, 6), false, '未传 ⇒ 不过载（classic/老调用方零变化）')
  assert.equal(isMaterialOverloaded(null, 6), false)
  assert.equal(isMaterialOverloaded('bad', 6), false)
  assert.equal(isMaterialOverloaded(7, 0), true, '坏 M_high ⇒ 回落默认 6')
  assert.equal(isMaterialOverloaded(7, 'bad'), true)
  assert.equal(DEFAULT_M_HIGH, 6)
})

test('decide 软抑制：非过载完全不影响（行为零变化）', () => {
  // 90 分钟前刚说过、库存未过载 ⇒ 正常可开口
  const state = mkState({ lastProactiveAt: new Date(NOW.getTime() - 100 * MINUTE).toISOString() })
  const notOverloaded = run(state, { freshSeedCount: 6 })
  assert.equal(notOverloaded.shouldSpeak, true, `非过载不该被抑制（reason=${notOverloaded.reason}）`)
  assert.equal(notOverloaded.materialOverloaded, false)
  assert.equal(notOverloaded.reason, 'ok')

  // 未传 freshSeedCount ⇒ 等同非过载
  const unknown = run(mkState({ lastProactiveAt: new Date(NOW.getTime() - 100 * MINUTE).toISOString() }))
  assert.equal(unknown.shouldSpeak, true)
  assert.equal(unknown.materialOverloaded, false)
})

test('decide 软抑制：过载时"日粒度滴灌" —— 隔天而不是日更', () => {
  // 过载 + 上次开口 1 天前（< dripFactor=2 天）⇒ 拦住（reason=overload-drip）
  const oneDayAgo = mkState({ lastProactiveAt: new Date(NOW.getTime() - DAY).toISOString() })
  const drip = run(oneDayAgo, { freshSeedCount: 7 })
  assert.equal(drip.shouldSpeak, false)
  assert.equal(drip.reason, 'overload-drip')
  assert.equal(drip.materialOverloaded, true)

  // 同样的"1 天前"，非过载 ⇒ 能说（证明抑制只由过载触发）
  const normal = run(mkState({ lastProactiveAt: new Date(NOW.getTime() - DAY).toISOString() }), { freshSeedCount: 5 })
  assert.equal(normal.shouldSpeak, true, '非过载不得被日粒度滴灌拦住')

  // 过载 + 上次开口 2 天前（= dripFactor 天）⇒ 放行
  const twoDaysAgo = mkState({ lastProactiveAt: new Date(NOW.getTime() - 2 * DAY).toISOString() })
  const passed = run(twoDaysAgo, { freshSeedCount: 7 })
  assert.equal(passed.shouldSpeak, true, `过载但已隔 2 天应放行（reason=${passed.reason}）`)
})

test('decide 软抑制：过载时当日软上限 1 条（只在过载生效，不是平常额度）', () => {
  // 今天已经说过 1 条 + 过载 ⇒ overload-daily-cap
  const capped = run(mkState({ todayCount: 1 }), { freshSeedCount: 7 })
  assert.equal(capped.shouldSpeak, false)
  assert.equal(capped.reason, 'overload-daily-cap')

  // 今天说过 1 条但**非过载** ⇒ 不受软上限影响（用户规则：平常不设额度）
  const notCapped = run(mkState({ todayCount: 1 }), { freshSeedCount: 6 })
  assert.equal(notCapped.shouldSpeak, true, '非过载不得引入每日额度')
})

test('decide 软抑制：dripFactor 可调；cadence.enabled=false 时不生效', () => {
  // dripFactor=3 ⇒ 隔 2 天还不够，要 3 天
  const cfgDrip3 = { ...CFG, cadence: { ...CFG.cadence, dripFactor: 3 } }
  const twoDays = run(mkState({ lastProactiveAt: new Date(NOW.getTime() - 2 * DAY).toISOString() }), {
    freshSeedCount: 7, cfg: cfgDrip3,
  })
  assert.equal(twoDays.shouldSpeak, false)
  assert.equal(twoDays.reason, 'overload-drip')
  const threeDays = run(mkState({ lastProactiveAt: new Date(NOW.getTime() - 3 * DAY).toISOString() }), {
    freshSeedCount: 7, cfg: cfgDrip3,
  })
  assert.equal(threeDays.shouldSpeak, true)

  // cadence.enabled=false ⇒ 过载抑制也关（回老口径；但 minGap 仍按 state/cfg）
  const cfgOff = { ...CFG, cadence: { ...CFG.cadence, enabled: false } }
  const off = run(mkState({ lastProactiveAt: new Date(NOW.getTime() - 100 * MINUTE).toISOString() }), {
    freshSeedCount: 99, cfg: cfgOff,
  })
  assert.equal(off.shouldSpeak, true)
  assert.equal(off.materialOverloaded, false, 'cadence 关 ⇒ 不做过载判定')
})

test('decide 软抑制：classic 路径完全无视 freshSeedCount（回退零差异）', () => {
  const classicCfg = { ...CFG, pipeline: 'classic' }
  const state = mkState({ todayCount: 5, lastProactiveAt: new Date(NOW.getTime() - 100 * MINUTE).toISOString() })
  const verdict = run(state, { freshSeedCount: 99, cfg: classicCfg })
  assert.equal(verdict.shouldSpeak, true, 'classic 不得因素材过载被抑制')
  assert.ok(!('materialOverloaded' in verdict), 'classic 返回值不得带三层字段')
})
