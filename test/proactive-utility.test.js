/**
 * 三层机制 · **Layer 1 Utility**（DESIGN-proactive-3layer.md §2）。
 *
 * 覆盖：
 * 1. 截断正态 energy：范围/两位小数/sd=0/energyRange 显式范围作截断边界；
 * 2. needs：`materialNeed = min(1, fresh/M_ref)`、`gapNeed = clamp((now-last)/7d)`；
 * 3. 效用曲线：logistic（能量）/线性（库存、久未联系）——**单调、不是钟形**；
 * 4. `decide(..., pipeline:'three-layer')`：效用门 `utility ≥ θ_u` + 保留 energy 硬地板；
 * 5. `needs.enabled:false` 单关 ⇒ 回均匀能量、不设效用门。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  clippedNormal, computeMaterialNeed, computeGapNeed,
  curveEnergy, curveLinear, computeUtility, UTILITY_WEIGHTS,
  decide, localDate,
} from '../lib/proactive/decide.js'

const DAY = 24 * 3600_000
const NOW = new Date(2026, 11, 1, 13, 20, 0)
const TODAY = localDate(NOW)

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 三层配置（与生产 DEFAULTS 一致） */
const THREE_LAYER_CFG = {
  pipeline: 'three-layer',
  energyRange: { min: 0.15, max: 0.85 },
  minGapMs: 90 * 60_000,
  maxUnanswered: 2,
  quietHours: { start: '23:00', end: '08:00' },
  needs: {
    enabled: true, theta: 0.4,
    energyDist: { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 },
    M_ref: 3,
  },
  cadence: { enabled: true, backoffFactor: 2, jitterMs: 0, longSilenceDays: 7, maxPending: 6, maxReplan: 2 },
  queue: { enabled: true },
  gather: { enabled: true },
}

const mkState = (over = {}) => ({
  energy: 0.5,
  energyDate: TODAY,
  todayCount: 0,
  lastUserMessageAt: '2026-12-01T10:00:00+08:00',
  unansweredCount: 0,
  paused: false,
  pausedReason: null,
  quietHours: { start: '23:00', end: '08:00' },
  maxPerDay: null,
  maxUnanswered: 2,
  minGapMs: 90 * 60_000,
  nextEligibleAt: '2026-12-01T12:00:00+08:00',
  lastProactiveAt: null,
  recentProactive: [],
  moodLow: null,
  ...over,
})

const theme = (saidTimes = 0) => ({
  seed: { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '详情', axis: 'relation', source: 'wiki:x' },
  state: { saidTimes, stage: intendedStage(saidTimes), usedSeeds: [] },
})
const intendedStage = (n) => (n >= 3 ? 'cooling' : 'introduced')

test('clippedNormal：截断在 [min,max]、两位小数、sd=0 取 mean', () => {
  const dist = { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 }
  const rng = mulberry32(42)
  const vals = Array.from({ length: 500 }, () => clippedNormal(dist, rng))
  for (const v of vals) {
    assert.ok(v >= 0.15 && v <= 0.85, `越界：${v}`)
    assert.equal(Math.round(v * 100) / 100, v, `不是两位小数：${v}`)
  }
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length
  assert.ok(Math.abs(mean - 0.5) < 0.06, `500 次抽样均值 ${mean.toFixed(3)} 偏离 0.5 太多`)
  // 低能量段确实会被抽到（截断正态 ≈8%），但不会抽到 0
  assert.equal(clippedNormal({ ...dist, sd: 0 }, rng), 0.5)
  assert.equal(clippedNormal({ mean: 0.1, sd: 0.01, min: 0.15, max: 0.85 }, rng), 0.15, '低于 min 应夹到 min')
  assert.equal(clippedNormal({ mean: 1.2, sd: 0.01, min: 0.15, max: 0.85 }, rng), 0.85, '高于 max 应夹到 max')
})

test('computeMaterialNeed：min(1, fresh/M_ref)，坏值收敛', () => {
  assert.equal(computeMaterialNeed(0, 3), 0)
  assert.equal(computeMaterialNeed(1, 3), 1 / 3)
  assert.equal(computeMaterialNeed(3, 3), 1)
  assert.equal(computeMaterialNeed(9, 3), 1, '超过参考库存也不超过 1（高库存不奖励）')
  assert.equal(computeMaterialNeed(2, 0), 2 / 3, 'M_ref 非法 ⇒ 回落默认 3')
  assert.equal(computeMaterialNeed(4, 'bad'), 1, 'M_ref 坏值 ⇒ 回落默认 3，4>3 夹到 1')
  assert.equal(computeMaterialNeed(-5, 3), 0)
  assert.equal(computeMaterialNeed(Number.NaN, 3), 0)
})

test('computeGapNeed：clamp((now-last)/7d)；从没主动说过 ⇒ 1', () => {
  const now = new Date('2026-12-01T00:00:00+08:00')
  assert.equal(computeGapNeed(null, now), 1)
  assert.equal(computeGapNeed('not-a-date', now), 1)
  assert.equal(computeGapNeed(new Date(now.getTime() - 3.5 * DAY).toISOString(), now), 0.5)
  assert.equal(computeGapNeed(new Date(now.getTime() - 7 * DAY).toISOString(), now), 1)
  assert.equal(computeGapNeed(new Date(now.getTime() - 20 * DAY).toISOString(), now), 1, '超过窗口夹到 1')
  assert.equal(computeGapNeed(new Date(now.getTime() + DAY).toISOString(), now), 0, '未来时间戳夹到 0')
  assert.equal(computeGapNeed(new Date(now.getTime() - 12 * 3600_000).toISOString(), now, 1), 0.5)
})

test('效用曲线：logistic/线性，单调、非钟形', () => {
  // 单调递增
  let prev = -Infinity
  for (let x = 0; x <= 1.0001; x += 0.05) {
    const v = curveEnergy(x)
    assert.ok(v > prev, `curveEnergy 在 ${x} 不单调`)
    prev = v
  }
  assert.equal(curveLinear(0), 0)
  assert.equal(curveLinear(0.5), 0.5)
  assert.equal(curveLinear(1), 1)
  // 低能量段压低、高能量段抬高（logistic 的特点；线性做不到这种分离）
  assert.ok(curveEnergy(0.25) < 0.25)
  assert.ok(curveEnergy(0.75) > 0.9)
  // 权重
  assert.deepEqual(UTILITY_WEIGHTS, { energy: 0.5, material: 0.3, gap: 0.2 })
  const u = computeUtility({ energy: 0.5, material: 1, gap: 1 })
  assert.ok(u > 0 && u <= 1)
  // 高库存/久未联系把效用抬高；没有料/没久未联系就压低
  assert.ok(computeUtility({ energy: 0.5, material: 1, gap: 1 }) > computeUtility({ energy: 0.5, material: 0, gap: 0 }))
  // 空输入不炸
  assert.equal(computeUtility({}), computeUtility({ energy: 0, material: 0, gap: 0 }))
})

test('decide 三层：跨日 energy 用截断正态（范围/两位小数）；energyRange 显式范围作截断边界', () => {
  const rng = mulberry32(7)
  const state = mkState({ energy: null, energyDate: null })
  decide(state, THREE_LAYER_CFG, NOW, true, { theme: theme(0), rng })
  assert.ok(state.energy >= 0.15 && state.energy <= 0.85)
  assert.equal(Math.round(state.energy * 100) / 100, state.energy)
  assert.equal(state.energyDate, TODAY)

  // energyRange 显式给 min/max ⇒ 覆盖 energyDist 的截断边界（兼容旧配置）
  const clipped = mkState({ energy: null, energyDate: null })
  decide(clipped, {
    ...THREE_LAYER_CFG,
    energyRange: { min: 0.6, max: 0.7 },
    needs: { ...THREE_LAYER_CFG.needs, energyDist: { mean: 0.1, sd: 0.01, min: 0.1, max: 0.2 } },
  }, NOW, true, { theme: theme(0), rng: mulberry32(1) })
  assert.equal(clipped.energy, 0.6, 'energyDist 抽到 0.1，但 energyRange 把它夹到 0.6')
})

test('decide 三层：效用门 —— 有劲但没料也没久未联系 ⇒ low-utility（不硬说）', () => {
  // energy=0.3（过 0.25 地板），materialNeed=0，lastProactiveAt 刚说过 ⇒ gapNeed≈0
  const state = mkState({ energy: 0.3, lastProactiveAt: new Date(NOW.getTime() - 60_000).toISOString() })
  const verdict = decide(state, THREE_LAYER_CFG, NOW, true, { theme: theme(0), materialNeed: 0, rng: mulberry32(1) })
  assert.equal(verdict.shouldSpeak, false)
  assert.equal(verdict.reason, 'low-utility')
  assert.ok(verdict.utility < THREE_LAYER_CFG.needs.theta)
  assert.equal(verdict.needs.energy, 0.3)
  assert.equal(verdict.needs.material, 0)
  assert.ok(verdict.needs.gap < 0.001, '刚说过 ⇒ gapNeed 接近 0')

  // 同样能量，但库存充足 + 久未联系 ⇒ 效用过门、能说
  const withMaterial = mkState({ energy: 0.3, lastProactiveAt: null })
  const ok = decide(withMaterial, THREE_LAYER_CFG, NOW, true, { theme: theme(0), materialNeed: 1, rng: mulberry32(1) })
  assert.equal(ok.shouldSpeak, true, `utility=${ok.utility?.toFixed(3)} 应过门`)
  assert.equal(ok.motive, 'content')
  assert.ok(ok.utility >= THREE_LAYER_CFG.needs.theta)
})

test('decide 三层：energy 硬地板优先于效用（低能量日绝不硬说）', () => {
  const state = mkState({ energy: 0.24, lastProactiveAt: null })
  const verdict = decide(state, THREE_LAYER_CFG, NOW, true, { theme: theme(0), materialNeed: 1, rng: mulberry32(1) })
  assert.equal(verdict.shouldSpeak, false)
  assert.equal(verdict.reason, 'low-energy', '硬地板先于效用，且不因"有料"放行')
})

test('decide 三层：needs.enabled=false 单关 ⇒ 回均匀能量、不设效用门', () => {
  const savedRandom = Math.random
  try {
    Math.random = mulberry32(99)
    const state = mkState({ energy: null, energyDate: null, lastProactiveAt: null })
    const cfg = { ...THREE_LAYER_CFG, needs: { ...THREE_LAYER_CFG.needs, enabled: false } }
    const verdict = decide(state, cfg, NOW, true, { theme: theme(0), materialNeed: 0 })
    // 均匀抽样（Math.random）的两位小数结果；效用门关闭 ⇒ 不会 low-utility
    assert.ok(state.energy >= 0.15 && state.energy <= 0.85)
    assert.equal(Math.round(state.energy * 100) / 100, state.energy)
    assert.notEqual(verdict.reason, 'low-utility')
  } finally {
    Math.random = savedRandom
  }
})

test('decide 三层：theta 可调（调高 ⇒ 同样输入被拦下）', () => {
  const state = mkState({ energy: 0.5, lastProactiveAt: null })
  const lowTheta = decide(mkState({ energy: 0.5, lastProactiveAt: null }), THREE_LAYER_CFG, NOW, true, {
    theme: theme(0), materialNeed: 0.5, rng: mulberry32(1),
  })
  assert.equal(lowTheta.shouldSpeak, true)
  const highTheta = decide(state, {
    ...THREE_LAYER_CFG, needs: { ...THREE_LAYER_CFG.needs, theta: 0.95 },
  }, NOW, true, { theme: theme(0), materialNeed: 0.5, rng: mulberry32(1) })
  assert.equal(highTheta.shouldSpeak, false)
  assert.equal(highTheta.reason, 'low-utility')
})
