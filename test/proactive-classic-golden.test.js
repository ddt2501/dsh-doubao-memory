/**
 * **classic 回退零差异** —— 三层机制的回归护栏（DESIGN-proactive-3layer.md §12）。
 *
 * ## 为什么用"黄金值"
 *
 * 三层机制改了 `decide()` 的骨架（能量抽样、效用门、退避、长静默覆盖）。
 * 要求是：**默认 `pipeline: classic` 时行为与改造前逐字节等价**。
 * 单凭"逻辑上没动"不够——所以这里固化了**改造前** `decide()` 在 18 组状态矩阵上的
 * 输出（黄金值表，用固定 rng 序列生成），改造后逐字段比对：
 *
 * - verdict：shouldSpeak / stateChanged / reason / motive / themeId / themeSaidTimes
 * - 判定后状态：energy / energyDate / todayCount / unansweredCount / paused /
 *   pausedReason / maxPerDay，以及 `nextEligibleAt`（归一成"相对阈值基准的毫秒差"，
 *   这样跨时区也稳定）。
 *
 * 黄金值来源：改造前在 HEAD 上跑同一份矩阵捕获（见 docs 变更记录）。
 * ⚠️ 以后**不许**为了让测试变绿而改这张表——表变了就说明 classic 行为变了。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { decide } from '../lib/proactive/decide.js'

/** 固定随机源（与捕获黄金值时同一个种子） */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const BASE_CFG = {
  energyRange: { min: 0.15, max: 0.85 },
  minGapMs: 90 * 60_000,
  maxUnanswered: 2,
  quietHours: { start: '23:00', end: '08:00' },
  // ⚠️ 故意给一个废弃的 maxPerDay=2：classic 路径**不读它**（2026-11-18 "搭讪不设额度"）
  maxPerDay: 2,
}
const NOW = new Date(2026, 11, 1, 13, 20, 0)   // 本地 13:20 —— silenceRange 读本地小时
const TODAY = '2026-12-01'

const mk = (over = {}) => ({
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
  nextEligibleAt: null,
  lastProactiveAt: null,
  recentProactive: [],
  moodLow: null,
  ...over,
})

const theme = (n = 0) => ({
  seed: { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '详情', axis: 'relation', source: 'wiki:x' },
  state: { saidTimes: n, stage: n >= 3 ? 'cooling' : 'introduced', usedSeeds: [] },
})

/** 状态矩阵（每个 name 一份输入；改矩阵必须重捕黄金值） */
const CASES = [
  { name: 'cross-day-redraw', now: NOW, state: mk({ energy: 0.9, energyDate: '2026-11-30', unansweredCount: 2, paused: true, pausedReason: 'unanswered-cap', todayCount: 5 }), hasMaterial: true, theme: theme(0) },
  { name: 'low-energy', now: NOW, state: mk({ energy: 0.1 }), hasMaterial: true, theme: theme(0) },
  { name: 'quiet-hours', now: new Date(2026, 11, 1, 23, 30, 0), state: mk({ energy: 0.6 }), hasMaterial: true, theme: theme(0) },
  { name: 'unanswered-cap', now: NOW, state: mk({ energy: 0.6, unansweredCount: 2 }), hasMaterial: true, theme: theme(0) },
  { name: 'paused-manual', now: NOW, state: mk({ energy: 0.6, paused: true, pausedReason: 'manual' }), hasMaterial: true, theme: theme(0) },
  { name: 'too-recent', now: NOW, state: mk({ energy: 0.6, lastProactiveAt: '2026-12-01T12:50:00+08:00' }), hasMaterial: true, theme: theme(0) },
  { name: 'threshold-set', now: NOW, state: mk({ energy: 0.5, nextEligibleAt: null, unansweredCount: 1, moodLow: true }), hasMaterial: true, theme: theme(0) },
  { name: 'too-early', now: NOW, state: mk({ energy: 0.6, nextEligibleAt: '2026-12-01T13:40:00+08:00' }), hasMaterial: true, theme: theme(0) },
  { name: 'no-theme', now: NOW, state: mk({ energy: 0.6, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: null },
  { name: 'theme-said0-content', now: NOW, state: mk({ energy: 0.6, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: theme(0) },
  { name: 'theme-said1-followup', now: NOW, state: mk({ energy: 0.6, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: theme(1) },
  { name: 'theme-said2-anchor', now: NOW, state: mk({ energy: 0.6, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: theme(2) },
  { name: 'theme-said3-miss', now: NOW, state: mk({ energy: 0.7, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: theme(3) },
  { name: 'theme-said3-lowenergy-anchor', now: NOW, state: mk({ energy: 0.45, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: true, theme: theme(3) },
  { name: 'duplicate', now: NOW, state: mk({ energy: 0.7, nextEligibleAt: '2026-12-01T12:00:00+08:00', recentProactive: [{ at: '2026-12-01T12:30:00+08:00', motive: 'content', topic: 'x' }] }), hasMaterial: true, theme: theme(0) },
  { name: 'legacy-pick-motive', now: NOW, state: mk({ energy: 0.7, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: false, legacy: true },
  { name: 'legacy-motive-skip', now: NOW, state: mk({ energy: 0.2, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: false, legacy: true },
  { name: 'high-energy-no-material', now: NOW, state: mk({ energy: 0.8, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), hasMaterial: false, theme: theme(0) },
]

/** 改造前的黄金输出（捕获于三层机制改动之前；rng 种子 1234567） */
const GOLDEN = [
  { name: 'cross-day-redraw', verdict: { shouldSpeak: false, stateChanged: true, reason: 'threshold-set', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.58, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 2974340, maxPerDay: null } },
  { name: 'low-energy', verdict: { shouldSpeak: false, stateChanged: false, reason: 'low-energy', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.1, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'quiet-hours', verdict: { shouldSpeak: false, stateChanged: false, reason: 'quiet-hours', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'unanswered-cap', verdict: { shouldSpeak: false, stateChanged: true, reason: 'unanswered-cap', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 2, paused: true, pausedReason: 'unanswered-cap', nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'paused-manual', verdict: { shouldSpeak: false, stateChanged: false, reason: 'paused', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: true, pausedReason: 'manual', nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'too-recent', verdict: { shouldSpeak: false, stateChanged: false, reason: 'too-recent', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'threshold-set', verdict: { shouldSpeak: false, stateChanged: true, reason: 'threshold-set', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.5, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 1, paused: false, pausedReason: null, nextEligibleDeltaMs: 9500408, maxPerDay: null } },
  { name: 'too-early', verdict: { shouldSpeak: false, stateChanged: false, reason: 'too-early', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 13200000, maxPerDay: null } },
  { name: 'no-theme', verdict: { shouldSpeak: false, stateChanged: false, reason: 'no-theme', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'theme-said0-content', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'content', themeId: 'joke-1', themeSaidTimes: 0 }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'theme-said1-followup', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'followup', themeId: 'joke-1', themeSaidTimes: 1 }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'theme-said2-anchor', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'anchor', themeId: 'joke-1', themeSaidTimes: 2 }, state: { energy: 0.6, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'theme-said3-miss', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'miss', themeId: 'joke-1', themeSaidTimes: 3 }, state: { energy: 0.7, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'theme-said3-lowenergy-anchor', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'anchor', themeId: 'joke-1', themeSaidTimes: 3 }, state: { energy: 0.45, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'duplicate', verdict: { shouldSpeak: false, stateChanged: true, reason: 'duplicate', motive: 'content', themeId: null, themeSaidTimes: null }, state: { energy: 0.7, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: null, maxPerDay: null } },
  { name: 'legacy-pick-motive', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'anchor', themeId: null, themeSaidTimes: null }, state: { energy: 0.7, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'legacy-motive-skip', verdict: { shouldSpeak: false, stateChanged: false, reason: 'low-energy', motive: null, themeId: null, themeSaidTimes: null }, state: { energy: 0.2, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
  { name: 'high-energy-no-material', verdict: { shouldSpeak: true, stateChanged: false, reason: 'ok', motive: 'content', themeId: 'joke-1', themeSaidTimes: 0 }, state: { energy: 0.8, energyDate: '2026-12-01', todayCount: 0, unansweredCount: 0, paused: false, pausedReason: null, nextEligibleDeltaMs: 7200000, maxPerDay: null } },
]

test('classic 回退：18 组状态矩阵的输出与改造前黄金值逐字段一致', () => {
  const savedRandom = Math.random
  try {
    for (const [i, c] of CASES.entries()) {
      Math.random = mulberry32(1234567)
      const state = c.state
      const opts = c.legacy ? {} : { theme: c.theme }
      const verdict = decide(state, BASE_CFG, c.now, c.hasMaterial, opts)
      const golden = GOLDEN[i]

      // nextEligibleAt → 相对阈值基准的毫秒差（跨时区稳定）
      const li = Math.max(
        state.lastUserMessageAt ? Date.parse(state.lastUserMessageAt) : 0,
        state.lastProactiveAt ? Date.parse(state.lastProactiveAt) : 0,
      )
      const base = li > 0 ? li : c.now.getTime()
      const nextMs = state.nextEligibleAt ? Date.parse(state.nextEligibleAt) : null

      const actual = {
        name: c.name,
        verdict: {
          shouldSpeak: verdict.shouldSpeak,
          stateChanged: verdict.stateChanged,
          reason: verdict.reason,
          motive: verdict.motive ?? null,
          themeId: verdict.theme?.seed?.id ?? null,
          themeSaidTimes: verdict.theme?.state?.saidTimes ?? null,
        },
        state: {
          energy: state.energy,
          energyDate: state.energyDate,
          todayCount: state.todayCount,
          unansweredCount: state.unansweredCount,
          paused: state.paused,
          pausedReason: state.pausedReason,
          nextEligibleDeltaMs: Number.isFinite(nextMs) ? Math.round(nextMs - base) : null,
          maxPerDay: state.maxPerDay,
        },
      }
      assert.deepEqual(actual, golden, `classic 行为变了：case "${c.name}"`)
    }
  } finally {
    Math.random = savedRandom
  }
})

test('classic 回退：classic 判定结果**不含**三层字段（utility/needs）', () => {
  const savedRandom = Math.random
  try {
    Math.random = mulberry32(1234567)
    const verdict = decide(mk({ energy: 0.6, nextEligibleAt: '2026-12-01T12:00:00+08:00' }), BASE_CFG, NOW, true, { theme: theme(0) })
    assert.equal(verdict.shouldSpeak, true)
    assert.ok(!('utility' in verdict), 'classic 返回值不得带 utility')
    assert.ok(!('needs' in verdict), 'classic 返回值不得带 needs')
  } finally {
    Math.random = savedRandom
  }
})

test('classic 回退：cfg.pipeline 缺省/classic 都走老逻辑（三层只在显式开启时生效）', () => {
  const savedRandom = Math.random
  try {
    // 一个三层下会被效用门拦住的场景：energy=0.3、无料、刚说过
    const state = mk({ energy: 0.3, lastProactiveAt: '2026-12-01T13:10:00+08:00' })
    Math.random = mulberry32(1)
    const noPipeline = decide(state, BASE_CFG, NOW, true, {})
    Math.random = mulberry32(1)
    const classic = decide(mk({ energy: 0.3, lastProactiveAt: '2026-12-01T13:10:00+08:00' }), { ...BASE_CFG, pipeline: 'classic' }, NOW, true, {})
    assert.deepEqual(noPipeline.reason, classic.reason, '缺省 pipeline 必须等同 classic')
    assert.ok(!('utility' in noPipeline))
    assert.ok(!('utility' in classic))
  } finally {
    Math.random = savedRandom
  }
})
