/**
 * 三层机制 · **Layer 2 Cadence**（DESIGN-proactive-3layer.md §3）。
 *
 * 覆盖：
 * 1. 非应答**退避**：unansweredCount 每 +1 ⇒ 间隔 ×backoffFactor；
 * 2. 等量**抖动** ±jitterMs（同输入不同 rng ⇒ 间隔不同）；
 * 3. **长静默覆盖**：≥ longSilenceDays 只解除 minGap，**energy 门不动**；
 * 4. 显式每日上限（可选，默认不设额度）；
 * 5. `cadence.enabled:false` 单关 ⇒ 回老口径（无退避/无覆盖）。
 *
 * 全部走 `decide(..., pipeline:'three-layer')` 的真实判定链（不 mock 内部）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { decide, localDate, backoffMinGapMs, longSilenceActive } from '../lib/proactive/decide.js'

const MINUTE = 60_000
const DAY = 24 * 3600_000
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
    enabled: true, backoffFactor: 2, jitterMs: 0,
    longSilenceDays: 7, maxPerDay: null,
    maxPending: 6, maxReplan: 2, graceMs: 2 * 3600_000, deferMs: 5 * MINUTE,
  },
  queue: { enabled: true },
  gather: { enabled: true },
}

const THEME = {
  seed: { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '详情', axis: 'relation', source: 'wiki:x' },
  state: { saidTimes: 0, stage: 'introduced', usedSeeds: [] },
}

const mkState = (over = {}) => ({
  energy: 0.6,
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

const run = (state, cfg = CFG, rng = mulberry32(1)) => decide(state, cfg, NOW, true, {
  theme: THEME, pipeline: cfg.pipeline ?? 'three-layer', materialNeed: 1, rng,
})

test('backoffMinGapMs：unanswered 每 +1 间隔 ×factor；抖动在 ±jitter 内；不为负', () => {
  const base = 90 * MINUTE
  assert.equal(backoffMinGapMs(base, 0, { backoffFactor: 2, jitterMs: 0 }), base)
  assert.equal(backoffMinGapMs(base, 1, { backoffFactor: 2, jitterMs: 0 }), base * 2)
  assert.equal(backoffMinGapMs(base, 2, { backoffFactor: 3, jitterMs: 0 }), base * 9)
  assert.equal(backoffMinGapMs(base, 'bad', { backoffFactor: 2 }), base, '坏 unanswered ⇒ 按 0')
  assert.equal(backoffMinGapMs(base, 1, { backoffFactor: 'bad' }), base * 2, '坏 factor ⇒ 默认 2')

  const jitterMs = 60_000
  const low = backoffMinGapMs(base, 0, { jitterMs }, () => 0)
  const mid = backoffMinGapMs(base, 0, { jitterMs }, () => 0.5)
  const high = backoffMinGapMs(base, 0, { jitterMs }, () => 1)
  assert.equal(low, base - jitterMs)
  assert.equal(mid, base)
  assert.equal(high, base + jitterMs)
  // 极端参数也不许负（否则"必须等负数毫秒"= 永远放行，但语义上不该出现负间隔）
  assert.equal(backoffMinGapMs(10_000, 0, { jitterMs: 99_999 }, () => 0), 0)
})

test('decide 三层：未回 1 次 ⇒ minGap 翻倍（100 分钟被拦下，classic 同样条件能说）', () => {
  const lastProactiveAt = new Date(NOW.getTime() - 100 * MINUTE).toISOString()
  // unanswered=0 ⇒ 90 分钟 ⇒ 也已被满足（但 threshold 可能拦？构造 nextEligibleAt 已过）
  const okState = mkState({ lastProactiveAt })
  const ok = run(okState)
  assert.equal(ok.shouldSpeak, true, `classic 口径下 100min > 90min 应能说（reason=${ok.reason}）`)

  // unanswered=1 ⇒ 180 分钟 ⇒ 100 分钟不够
  const backedOff = run(mkState({ lastProactiveAt, unansweredCount: 1 }))
  assert.equal(backedOff.shouldSpeak, false)
  assert.equal(backedOff.reason, 'too-recent')

  // 等够 180 分钟 ⇒ 又能说
  const waited = run(mkState({
    lastProactiveAt: new Date(NOW.getTime() - 181 * MINUTE).toISOString(),
    unansweredCount: 1,
  }))
  assert.equal(waited.shouldSpeak, true)
})

test('decide 三层：抖动让同一条件出现"放行/拦下"两种结果（±jitter）', () => {
  const elapsedMin = 89.5      // 差 30 秒到 90 分钟
  const lastProactiveAt = new Date(NOW.getTime() - elapsedMin * MINUTE).toISOString()
  const cfg = { ...CFG, cadence: { ...CFG.cadence, jitterMs: 5 * MINUTE } }
  // rng()=0 ⇒ 间隔 85 分钟 < 89.5 ⇒ 放行
  const early = run(mkState({ lastProactiveAt }), cfg, () => 0)
  assert.equal(early.shouldSpeak, true, '抖动向下 ⇒ 89.5min 已够 85min')
  // rng()=1 ⇒ 间隔 95 分钟 > 89.5 ⇒ 拦下
  const late = run(mkState({ lastProactiveAt }), cfg, () => 1)
  assert.equal(late.shouldSpeak, false)
  assert.equal(late.reason, 'too-recent')
})

test('长静默覆盖：只解 minGap，不碰 energy 门', () => {
  const base = mkState({
    lastProactiveAt: new Date(NOW.getTime() - 8 * DAY).toISOString(),
    // 故意设一个大于长静默窗口的 minGap：只有覆盖能放开它
    minGapMs: 30 * DAY,
  })
  assert.equal(longSilenceActive(base, CFG.cadence, NOW), true)
  const high = run({ ...base, energy: 0.7 })
  assert.equal(high.shouldSpeak, true, '高能量 + 8 天静默 ⇒ 允许补一句')

  const low = run({ ...base, energy: 0.2 })
  assert.equal(low.shouldSpeak, false)
  assert.equal(low.reason, 'low-energy', 'energy 门不动：低能量日不硬说')

  // 覆盖不生效时（没到 longSilenceDays）⇒ 仍被 minGap 拦
  const notYet = run({
    ...base,
    energy: 0.7,
    lastProactiveAt: new Date(NOW.getTime() - 6 * DAY).toISOString(),
  })
  assert.equal(notYet.shouldSpeak, false)
  assert.equal(notYet.reason, 'too-recent')
})

test('cadence.enabled=false 单关：无退避、无长静默覆盖（回老口径）', () => {
  const cfg = { ...CFG, cadence: { ...CFG.cadence, enabled: false } }
  // 退避关 ⇒ unanswered=1 时仍按 90 分钟判（100 分钟够）
  const ok = run(mkState({
    lastProactiveAt: new Date(NOW.getTime() - 100 * MINUTE).toISOString(),
    unansweredCount: 1,
  }), cfg)
  assert.equal(ok.shouldSpeak, true)
  // 覆盖关 ⇒ 30 天 minGap 拦住 8 天静默的高能量日
  const blocked = run(mkState({
    lastProactiveAt: new Date(NOW.getTime() - 8 * DAY).toISOString(),
    minGapMs: 30 * DAY,
  }), cfg)
  assert.equal(blocked.shouldSpeak, false)
  assert.equal(blocked.reason, 'too-recent')
})

test('显式每日上限：默认不设额度（maxPerDay 废弃值不读）；显式给才拦', () => {
  // state.maxPerDay=null + cfg.cadence.maxPerDay=null ⇒ 不拦（即使 todayCount 很大）
  const noQuota = run(mkState({ todayCount: 9 }))
  assert.equal(noQuota.shouldSpeak, true, '默认不设额度')

  // 显式 state.maxPerDay=1 且今天已说 1 条 ⇒ daily-cap
  const capped = run(mkState({ todayCount: 1, maxPerDay: 1 }))
  assert.equal(capped.shouldSpeak, false)
  assert.equal(capped.reason, 'daily-cap')

  // 配置项 cadence.maxPerDay 也能设（state 没设时生效）
  const cfgCap = { ...CFG, cadence: { ...CFG.cadence, maxPerDay: 2 } }
  const cfgCapped = run(mkState({ todayCount: 2 }), cfgCap)
  assert.equal(cfgCapped.reason, 'daily-cap')

  // classic 不读 maxPerDay（老行为：删掉的闸门不许复活）
  const classic = decide(mkState({ todayCount: 9, maxPerDay: 1 }), { ...CFG, pipeline: 'classic' }, NOW, true, { theme: THEME })
  assert.equal(classic.shouldSpeak, true, 'classic 路径不得重新引入每日额度')
})
