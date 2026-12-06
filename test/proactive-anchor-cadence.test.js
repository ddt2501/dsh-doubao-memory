/**
 * **锚点发起 + 节奏拨盘**（DESIGN-proactive-anchor-cadence.md）验收。
 *
 * 覆盖（对应设计 §2 / §5）：
 * 1. **去"没料即哑"硬门**：主题空不再 `no-theme` ⇒ 落时间/空白/情绪锚；
 * 2. **四档节奏拨盘**：very-frequent ~1h / frequent ~3h / normal ~1d / infrequent ~4d；
 * 3. **孤独度**调频率因子（默认 0.5 ⇒ ×1.0）；
 * 4. **不回翻倍退避**（Nomi 同款；跨日保留未回计数）；
 * 5. **上限**：`capPerHour`（默认 2，P3-1 审计改成可达值）+ `capPerDay`（3）+ quietHours；
 * 6. **素材锚优先**：有 fresh 种子 ⇒ 说料（主题）；没有 ⇒ 锚点保底；
 * 7. **素材空也触发囤料**（不只低能量日）；
 * 8. **classic / 未配 tier 的三层零变化**（`no-theme` 语义原样）。
 *
 * 外加两条模拟：
 * - 30 天**没新料**的真实场景（隔天回一句）：frequent ≈ 1–3 条/天、quiet hours 0 发送、
 *   上限不破、无料也能用锚点开口；
 * - 30 天**完全不回**：退避逐级拉开（6h→12h→24h→48h→96h…）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decide, localDate, inQuietHours, backoffMinGapMs } from '../lib/proactive/decide.js'
import {
  CADENCE_TIERS, CADENCE_TIER_NAMES, DEFAULT_CADENCE_TIER,
  resolveCadenceDial, cadenceBaseGapMs, tierIntervalMs, lonelinessFactor, pollIntervalForTier,
  timeAnchorOf, blankAnchorOf, emotionAnchorOf, materialAnchorOf, anchorReadiness,
  anchorMotiveOf, anchorRepeatWindowMs, anchorDuplicate,
  sendCountWithin, hourlyCapReached, dailyCapReached,
  MINUTE_MS as MINUTE, HOUR_MS as HOUR, DAY_MS as DAY,
} from '../lib/proactive/anchor.js'
import { gatherDecision } from '../lib/proactive/gather.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

/** 固定随机源（mulberry32）——模拟可复现，断言不抖 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const NOW = new Date(2026, 11, 1, 15, 0, 0)      // 本地 15:00：不在早/晚/固定时点窗口
const TODAY = localDate(NOW)
const isoAt = (ms) => new Date(ms).toISOString()

/** 拨盘配置（生产 DEFAULTS 的等价显式写法；jitter=0 让断言可复现） */
const CFG_DIAL = {
  pipeline: 'three-layer',
  energyRange: { min: 0.15, max: 0.85 },
  minGapMs: 90 * MINUTE,          // 拨盘模式下不参与（档位间隔优先）
  maxUnanswered: 2,
  quietHours: { start: '23:00', end: '08:00' },
  needs: {
    enabled: true, theta: 0.4,
    energyDist: { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 },
    M_ref: 3,
  },
  cadence: {
    enabled: true, tier: 'frequent', dial: true,
    backoffFactor: 2, jitterMs: 0,
    longSilenceDays: 7, maxPerDay: null,
    capPerDay: 3, capPerHour: 2,
    blankHours: 12, anchorTimes: ['12:30'], emotionMinEnergy: 0.5,
    maxPending: 6, maxReplan: 2, graceMs: 2 * HOUR, deferMs: 5 * MINUTE,
    dripFactor: 2, overloadMaxPerDay: 1,
  },
  relationship: { loneliness: 0.5 },
  gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6, ttlHours: 168 },
  queue: { enabled: true },
}

const THEME = {
  seed: { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '详情', axis: 'relation', source: 'wiki:x' },
  state: { saidTimes: 0, stage: 'introduced', usedSeeds: [] },
}

/** 构造一份"拨盘生效中"的状态；默认沉默 13h（空白锚可用） */
function mkState(now = NOW, over = {}) {
  return {
    energy: 0.6,
    energyDate: localDate(now),
    todayCount: 0,
    lastUserMessageAt: isoAt(now.getTime() - 2 * DAY),
    unansweredCount: 0,
    paused: false,
    pausedReason: null,
    quietHours: { start: '23:00', end: '08:00' },
    maxPerDay: null,
    maxUnanswered: 2,
    minGapMs: 90 * MINUTE,
    nextEligibleAt: '2026-01-01T00:00:00+08:00',   // 阈值早已过（不回 threshold-set 挡断言）
    lastProactiveAt: isoAt(now.getTime() - 13 * HOUR),
    recentProactive: [],
    moodLow: null,
    ...over,
  }
}

/** 跑一次拨盘判定（`theme` 键必传：null 表示"这轮选不出主题"） */
function runDial(state, {
  now = NOW, cfg = CFG_DIAL, theme = null, materialNeed = 0, freshSeedCount = 0,
  rng = mulberry32(1), pipeline = 'three-layer',
} = {}) {
  return decide(state, cfg, now, Boolean(theme), {
    theme, pipeline, materialNeed, freshSeedCount, rng,
  })
}

// ───────────── 1. 四档节奏拨盘 + 孤独度 ─────────────

test('拨盘：四档间隔（very-frequent ~1h / frequent ~3h / normal ~1d / infrequent ~4d）', () => {
  assert.deepEqual([...CADENCE_TIER_NAMES], ['very-frequent', 'frequent', 'normal', 'infrequent'])
  assert.equal(DEFAULT_CADENCE_TIER, 'frequent', '本用户默认 frequent（孤独调高）')
  assert.equal(tierIntervalMs('very-frequent'), 1 * HOUR)
  assert.equal(tierIntervalMs('frequent'), 3 * HOUR)
  assert.equal(tierIntervalMs('normal'), 24 * HOUR)
  assert.equal(tierIntervalMs('infrequent'), 4 * DAY)
  assert.equal(tierIntervalMs('nope'), null, '非法档位 ⇒ null（拨盘不启用）')

  for (const tier of CADENCE_TIER_NAMES) {
    // 孤独度默认 0.5 ⇒ 频率因子 ×1.0 ⇒ 基础间隔 = 档位间隔
    assert.equal(
      cadenceBaseGapMs({ cadence: { tier }, relationship: { loneliness: 0.5 } }),
      CADENCE_TIERS[tier],
      `${tier} 基础间隔`,
    )
  }
  // 没有 tier ⇒ 老口径（不启用拨盘）
  assert.equal(cadenceBaseGapMs({ cadence: {} }), null)
  assert.equal(resolveCadenceDial({ cadence: {} }).enabled, false)
  assert.equal(resolveCadenceDial({ cadence: { tier: 'frequent' } }).enabled, true)
  assert.equal(resolveCadenceDial({ cadence: { tier: 'frequent', dial: false } }).enabled, false, 'dial 单关')
  assert.equal(resolveCadenceDial({ cadence: { tier: 'frequent', enabled: false } }).enabled, false, 'cadence 整层关')
})

test('拨盘：孤独度调高频率（0.5⇒×1 / 1⇒×0.5 / 0⇒×1.5）', () => {
  const gap = (loneliness) => cadenceBaseGapMs({
    cadence: { tier: 'frequent' }, relationship: { loneliness },
  })
  assert.equal(lonelinessFactor(0.5), 1)
  assert.equal(lonelinessFactor(1), 0.5, '越孤独越频繁')
  assert.equal(lonelinessFactor(0), 1.5, '不孤独更疏')
  assert.equal(lonelinessFactor('bad'), 1, '坏值 ⇒ 默认')
  assert.equal(gap(1), 1.5 * HOUR)
  assert.equal(gap(0), 4.5 * HOUR)
})

test('拨盘：心跳周期按档位定（越密越勤）；非法档位 null', () => {
  assert.equal(pollIntervalForTier('very-frequent'), 5 * MINUTE)
  assert.equal(pollIntervalForTier('frequent'), 10 * MINUTE)
  assert.equal(pollIntervalForTier('normal'), 30 * MINUTE)
  assert.equal(pollIntervalForTier('infrequent'), 2 * HOUR)
  assert.equal(pollIntervalForTier('nope'), null)
})

// ───────────── 2. 四类锚点（纯逻辑） ─────────────

test('时间锚：宿主本地早/晚/固定时点；下午没有时间锚', () => {
  const at = (h, m) => new Date(2026, 11, 1, h, m, 0)   // 本地时间（与 now.getHours 同口径）
  assert.equal(timeAnchorOf(at(8, 0), CFG_DIAL).slot, 'morning')
  assert.equal(timeAnchorOf(at(7, 0), CFG_DIAL).slot, 'morning', '左闭')
  assert.equal(timeAnchorOf(at(9, 0), CFG_DIAL), null, '右开')
  assert.equal(timeAnchorOf(at(20, 0), CFG_DIAL).slot, 'evening')
  assert.equal(timeAnchorOf(at(23, 0), CFG_DIAL), null, '23:00 已进 quietHours，不算时间锚')
  assert.equal(timeAnchorOf(at(12, 30), CFG_DIAL).slot, 'fixed')
  assert.equal(timeAnchorOf(at(13, 10), CFG_DIAL).slot, 'fixed', '固定时点有 45 分钟窗口')
  assert.equal(timeAnchorOf(at(13, 20), CFG_DIAL), null)
  assert.equal(timeAnchorOf(at(15, 0), CFG_DIAL), null, '下午没有时间锚（靠空白/情绪锚）')

  // 空 anchorTimes ⇒ 只保留早/晚（固定时点可关）
  assert.equal(timeAnchorOf(at(12, 30), { cadence: { anchorTimes: [] } }), null)
})

test('空白锚：沉默 ≥ blankHours 才算；从没联系过也算', () => {
  const now = new Date(2026, 11, 1, 15, 0, 0)
  const blank = blankAnchorOf({ lastProactiveAt: isoAt(now.getTime() - 13 * HOUR) }, now, CFG_DIAL)
  assert.equal(blank.kind, 'blank')
  assert.equal(blank.silentHours, 13)
  assert.equal(blankAnchorOf({ lastProactiveAt: isoAt(now.getTime() - 11 * HOUR) }, now, CFG_DIAL), null)
  // 他说话也算"互动"（不能只看我自己上次开口）
  assert.equal(
    blankAnchorOf({ lastUserMessageAt: isoAt(now.getTime() - 13 * HOUR) }, now, CFG_DIAL).kind,
    'blank',
  )
  assert.equal(blankAnchorOf({}, now, CFG_DIAL).kind, 'blank', '从没联系过 ⇒ 也算空白（第一次找他）')
})

test('情绪锚 / 素材锚：energy ≥ 0.5（可配）；freshSeeds > 0 才是有料', () => {
  assert.equal(emotionAnchorOf({ energy: 0.6 }, CFG_DIAL).kind, 'emotion')
  assert.equal(emotionAnchorOf({ energy: 0.5 }, CFG_DIAL).kind, 'emotion')
  assert.equal(emotionAnchorOf({ energy: 0.3 }, CFG_DIAL), null)
  assert.equal(emotionAnchorOf({ energy: 'bad' }, CFG_DIAL), null)
  assert.equal(materialAnchorOf(1), true)
  assert.equal(materialAnchorOf(0), false)
  assert.equal(materialAnchorOf(undefined), false, '库存未知 ⇒ 不算有料（宁可用锚点）')
})

test('anchorReadiness：素材锚优先；无素材时 时间 > 空白 > 情绪；都没有 ⇒ null', () => {
  const now = new Date(2026, 11, 1, 15, 0, 0)
  // ① 有 fresh 种子 ⇒ hasMaterial（走主题）
  const withMaterial = anchorReadiness({
    state: mkState(now), now, cfg: CFG_DIAL, freshSeedCount: 2,
  })
  assert.equal(withMaterial.hasMaterial, true)

  // ② 下午 + 沉默 13h + 有劲 ⇒ [空白, 情绪]，primary=空白
  const afternoon = anchorReadiness({ state: mkState(now), now, cfg: CFG_DIAL, freshSeedCount: 0 })
  assert.deepEqual(afternoon.candidates.map((a) => a.kind), ['blank', 'emotion'])
  assert.equal(afternoon.primary.kind, 'blank')

  // ③ 早间 + 沉默 13h ⇒ [时间, 空白, 情绪]，primary=时间（有明确由头）
  const morningNow = new Date(2026, 11, 1, 8, 0, 0)
  const morning = anchorReadiness({
    state: mkState(morningNow, { lastProactiveAt: isoAt(morningNow.getTime() - 4 * HOUR) }),
    now: morningNow, cfg: CFG_DIAL, freshSeedCount: 0,
  })
  assert.deepEqual(morning.candidates.map((a) => a.kind), ['time', 'emotion'])
  assert.equal(morning.primary.slot, 'morning')

  // ④ 下午 + 沉默 2h + 有劲 ⇒ 只剩情绪锚
  const fresh = anchorReadiness({
    state: mkState(now, { lastProactiveAt: isoAt(now.getTime() - 2 * HOUR) }),
    now, cfg: CFG_DIAL, freshSeedCount: 0,
  })
  assert.deepEqual(fresh.candidates.map((a) => a.kind), ['emotion'])

  // ⑤ 下午 + 刚聊过 + 劲头不足 ⇒ 没有锚点（这次确实没由头）
  const none = anchorReadiness({
    state: mkState(now, { energy: 0.3, lastProactiveAt: isoAt(now.getTime() - 2 * HOUR) }),
    now, cfg: CFG_DIAL, freshSeedCount: 0,
  })
  assert.equal(none.primary, null)
})

test('锚点动机：时间锚按 slot 编码、空白=check-in、情绪=anchor:emotion；去重窗口各算各的', () => {
  assert.equal(anchorMotiveOf({ kind: 'time', slot: 'morning' }), 'anchor:morning')
  assert.equal(anchorMotiveOf({ kind: 'time', slot: 'evening' }), 'anchor:evening')
  assert.equal(anchorMotiveOf({ kind: 'time', slot: 'fixed', at: '12:30' }), 'anchor:fixed:12:30')
  assert.equal(anchorMotiveOf({ kind: 'blank' }), 'check-in')
  assert.equal(anchorMotiveOf({ kind: 'emotion' }), 'anchor:emotion')
  assert.equal(anchorMotiveOf(null), null)

  assert.equal(anchorRepeatWindowMs({ kind: 'time' }), 12 * HOUR)
  assert.equal(anchorRepeatWindowMs({ kind: 'emotion' }), 12 * HOUR)
  assert.equal(anchorRepeatWindowMs({ kind: 'blank' }), 24 * HOUR, 'check-in 一天最多一句')
})

// ───────────── 3. decide：去"没料即哑"硬门 ─────────────

test('弃硬门①：主题空但沉默 13h ⇒ 空白锚开口（不再 no-theme）', () => {
  const state = mkState()
  const v = runDial(state)
  assert.equal(v.shouldSpeak, true, `主题空必须能靠锚点开口（reason=${v.reason}）`)
  assert.equal(v.reason, 'ok')
  assert.equal(v.motive, 'check-in')
  assert.equal(v.anchor.kind, 'blank')
  assert.equal(v.theme, null)
})

test('弃硬门②：早间主题空 ⇒ 时间锚开口（anchor:morning）', () => {
  const now = new Date(2026, 11, 1, 8, 0, 0)
  const state = mkState(now, { lastProactiveAt: isoAt(now.getTime() - 4 * HOUR) })
  const v = runDial(state, { now })
  assert.equal(v.shouldSpeak, true)
  assert.equal(v.motive, 'anchor:morning')
  assert.equal(v.anchor.kind, 'time')
  assert.equal(v.anchor.slot, 'morning')
})

test('弃硬门③：下午、刚聊过、劲头不足 ⇒ no-anchor（没由头，不是"没料"）', () => {
  // 4h 前刚说过（间隔已满足）、下午没有时间锚、沉默不到空白阈值、劲头又不够 ⇒ 这次确实没由头
  const state = mkState(NOW, {
    energy: 0.3,
    lastProactiveAt: isoAt(NOW.getTime() - 4 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 4 * HOUR),
  })
  const v = runDial(state)
  assert.equal(v.shouldSpeak, false)
  assert.equal(v.reason, 'no-anchor')
})

test('零变化①：classic / 未配 tier 的三层 —— 主题空仍是 no-theme', () => {
  const classic = decide(mkState(), { ...CFG_DIAL, pipeline: 'classic' }, NOW, false, {
    theme: null, rng: mulberry32(1),
  })
  assert.equal(classic.shouldSpeak, false)
  assert.equal(classic.reason, 'no-theme', 'classic 黄金语义不得变')

  // 三层但没配 tier（老口径）：同样 no-theme（拨盘未启用）
  const legacyCfg = { ...CFG_DIAL, cadence: { ...CFG_DIAL.cadence, tier: undefined, dial: undefined } }
  const legacy = decide(mkState(), legacyCfg, NOW, false, {
    theme: null, pipeline: 'three-layer', materialNeed: 0, freshSeedCount: 0, rng: mulberry32(1),
  })
  assert.equal(legacy.shouldSpeak, false)
  assert.equal(legacy.reason, 'no-theme')
})

// ───────────── 4. 素材锚优先 ─────────────

test('素材锚优先：有选中主题 ⇒ 说料（content），不落锚点', () => {
  const v = runDial(mkState(), { theme: THEME, materialNeed: 1, freshSeedCount: 3 })
  assert.equal(v.shouldSpeak, true)
  assert.equal(v.motive, 'content')
  assert.equal(v.theme?.seed?.id, 'joke-1')
  assert.equal(v.anchor, undefined, '有料走主题，不再另给锚点')
})

test('素材锚优先：有 fresh 种子但主题全冷却（选不出来）⇒ 用锚点开口', () => {
  const v = runDial(mkState(), { theme: null, materialNeed: 1, freshSeedCount: 2 })
  assert.equal(v.shouldSpeak, true, '有料但选不出主题时，锚点保底（不是哑掉）')
  assert.ok(v.anchor, `应给锚点（motive=${v.motive}）`)
})

// ───────────── 5. 间隔 / 退避 / 上限 / quietHours ─────────────

test('拨盘间隔（frequent≈3h）：2h 前说过 ⇒ too-recent；3.1h 后放行', () => {
  const recent = mkState(NOW, {
    lastProactiveAt: isoAt(NOW.getTime() - 2 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * HOUR),
  })
  const blocked = runDial(recent)
  assert.equal(blocked.shouldSpeak, false)
  assert.equal(blocked.reason, 'too-recent')

  const waited = mkState(NOW, {
    lastProactiveAt: isoAt(NOW.getTime() - 3.1 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 3.1 * HOUR),
  })
  assert.equal(runDial(waited).shouldSpeak, true)
  // 对照：老口径（没 tier）下 3.1h 早够了（90min），但拨盘把间隔抬到 3h —— 行为确实不同
})

test('不回翻倍退避：unanswered 1 ⇒ 6h、2 ⇒ 12h；跨日**不清零**', () => {
  // unanswered=1 ⇒ 有效间隔 3h×2=6h：5h 不够
  const five = mkState(NOW, {
    unansweredCount: 1,
    lastProactiveAt: isoAt(NOW.getTime() - 5 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  const blocked = runDial(five)
  assert.equal(blocked.shouldSpeak, false)
  assert.equal(blocked.reason, 'too-recent')
  assert.equal(backoffMinGapMs(3 * HOUR, 1, CFG_DIAL.cadence, () => 0.5), 6 * HOUR)

  const six = mkState(NOW, {
    unansweredCount: 1,
    lastProactiveAt: isoAt(NOW.getTime() - 6.1 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  assert.equal(runDial(six).shouldSpeak, true)

  // unanswered=2 ⇒ 12h
  const eleven = mkState(NOW, {
    unansweredCount: 2,
    lastProactiveAt: isoAt(NOW.getTime() - 11 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  assert.equal(runDial(eleven).reason, 'too-recent')
  const twelve = mkState(NOW, {
    unansweredCount: 2,
    lastProactiveAt: isoAt(NOW.getTime() - 12.1 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  assert.equal(runDial(twelve).shouldSpeak, true)

  // 跨日：拨盘模式**保留** unansweredCount（退避要跨天生效）；老口径仍归零
  const crossDay = mkState(NOW, { energyDate: '2026-11-30', unansweredCount: 2 })
  runDial(crossDay)
  assert.equal(crossDay.unansweredCount, 2, '拨盘模式跨日不清零（否则退避永远只到 ×2）')
  assert.equal(crossDay.todayCount, 0, '日计数照旧跨日归零')

  const crossDayClassic = mkState(NOW, { energyDate: '2026-11-30', unansweredCount: 2 })
  decide(crossDayClassic, { ...CFG_DIAL, pipeline: 'classic' }, NOW, false, { theme: null, rng: mulberry32(1) })
  assert.equal(crossDayClassic.unansweredCount, 0, 'classic 跨日清零（黄金语义）')
})

test('拨盘模式不再"未回上限暂停"：unanswered 很大也只退避，不永久停摆', () => {
  // unanswered=5 ⇒ 96h 退避；已经 5 天没说过 ⇒ 退避够了，应该能开口
  const state = mkState(NOW, {
    unansweredCount: 5,
    paused: true,
    pausedReason: 'unanswered-cap',
    lastProactiveAt: isoAt(NOW.getTime() - 5 * DAY),
    lastUserMessageAt: isoAt(NOW.getTime() - 5 * DAY),
  })
  // 老口径自动暂停 ⇒ 清掉（手动暂停不动）
  const v = runDial(state)
  assert.equal(state.paused, false)
  assert.equal(state.pausedReason, null)
  assert.equal(v.shouldSpeak, true, `退避够了就能说（reason=${v.reason}）`)

  const manual = mkState(NOW, { paused: true, pausedReason: 'manual' })
  const blocked = runDial(manual)
  assert.equal(blocked.shouldSpeak, false)
  assert.equal(blocked.reason, 'paused', '手动暂停绝不自动解')
})

test('capPerDay：今天已 3 条 ⇒ daily-cap（上限 3/天）', () => {
  const state = mkState(NOW, {
    todayCount: 3,
    recentProactive: [
      { at: isoAt(NOW.getTime() - 4 * HOUR), motive: 'anchor:morning', topic: 'a' },
      { at: isoAt(NOW.getTime() - 5 * HOUR), motive: 'anchor:emotion', topic: 'b' },
      { at: isoAt(NOW.getTime() - 6 * HOUR), motive: 'anchor:evening', topic: 'c' },
    ],
    lastProactiveAt: isoAt(NOW.getTime() - 6 * HOUR),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  const v = runDial(state)
  assert.equal(v.shouldSpeak, false)
  assert.equal(v.reason, 'daily-cap')
  assert.equal(dailyCapReached(state, CFG_DIAL), true)
  assert.equal(dailyCapReached({ todayCount: 2 }, CFG_DIAL), false)
})

test('capPerHour：默认 2 是**可达**上限（一小时内第 3 条才被拦）；旧默认 3 是死闸', () => {
  // 1) 默认值 = 2（config / proactive DEFAULTS / anchor 三处同口径）
  assert.equal(resolveCadenceDial(CFG_DIAL).capPerHour, 2)
  assert.equal(resolveCadenceDial({}).capPerHour, 2, '没配 cadence 也用可达默认 2')

  // 2) 可达性证明：very-frequent(1h) × 孤独度因子 0.5（loneliness=1 ⇒ 1.5-1） = **30min 基础间隔**
  //    ⇒ 一小时内合法发 2 条是可能的（旧的 cap=3 因此永不触发）。
  const fastCfg = {
    ...CFG_DIAL,
    cadence: { ...CFG_DIAL.cadence, tier: 'very-frequent', capPerHour: 2 },
    relationship: { loneliness: 1 },
  }
  assert.equal(cadenceBaseGapMs(fastCfg), 30 * MINUTE)

  // 3) 已达上限的可达状态：60min 窗口内 2 条（30min 间隔，本身合法）⇒ 闸必须拦
  const twoInHour = mkState(NOW, {
    todayCount: 2,
    recentProactive: [
      { at: isoAt(NOW.getTime() - 30 * MINUTE), motive: 'anchor:emotion', topic: 'a' },
      { at: isoAt(NOW.getTime() - 31 * MINUTE), motive: 'anchor:blank', topic: 'b' },
    ],
    lastProactiveAt: isoAt(NOW.getTime() - 30 * MINUTE),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  assert.equal(sendCountWithin(twoInHour.recentProactive, NOW, HOUR), 2)
  assert.equal(hourlyCapReached(twoInHour, NOW, fastCfg), true)
  const v = runDial(twoInHour, { cfg: fastCfg })
  assert.equal(v.shouldSpeak, false)
  assert.equal(v.reason, 'hourly-cap')

  // 4) 对照：一小时内只发过 1 条 ⇒ 闸不拦（证明不是"有记录就拦"）
  const oneInHour = mkState(NOW, {
    todayCount: 1,
    recentProactive: [{ at: isoAt(NOW.getTime() - 30 * MINUTE), motive: 'anchor:emotion', topic: 'a' }],
    lastProactiveAt: isoAt(NOW.getTime() - 30 * MINUTE),
    lastUserMessageAt: isoAt(NOW.getTime() - 2 * DAY),
  })
  assert.equal(hourlyCapReached(oneInHour, NOW, fastCfg), false)
  assert.notEqual(runDial(oneInHour, { cfg: fastCfg }).reason, 'hourly-cap', '1 条仍在上限内')

  // 一小时外的记录不算
  assert.equal(sendCountWithin([{ at: isoAt(NOW.getTime() - 61 * MINUTE) }], NOW, HOUR), 0)
})

test('quietHours：23:00–08:00 一律不说（上限/锚点都不救）', () => {
  const night = new Date(2026, 11, 1, 23, 30, 0)
  const quiet = runDial(mkState(night), { now: night })
  assert.equal(quiet.shouldSpeak, false)
  assert.equal(quiet.reason, 'quiet-hours')
  assert.equal(inQuietHours(night, CFG_DIAL.quietHours), true)

  // 07:59 仍在 quiet 里（08:00 才解除）——早间时间锚也救不了
  const beforeEight = new Date(2026, 11, 1, 7, 30, 0)
  assert.equal(runDial(mkState(beforeEight), { now: beforeEight }).reason, 'quiet-hours')

  // 08:30（quiet 已解除）⇒ 早间时间锚可用
  const earlyMorning = new Date(2026, 11, 1, 8, 30, 0)
  const ok = runDial(mkState(earlyMorning, {
    lastProactiveAt: isoAt(earlyMorning.getTime() - 10.5 * HOUR),
  }), { now: earlyMorning })
  assert.equal(ok.shouldSpeak, true, 'quiet 解除后的早间时间锚可用')
  assert.equal(ok.motive, 'anchor:morning')
})

// ───────────── 6. 素材空 ⇒ 囤料（补全触发） ─────────────

test('囤料：素材空也是触发（不只低能量日）；冷却/在途/关闭照旧', () => {
  const cfg = { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24 }
  const now = new Date('2026-12-01T15:00:00+08:00')

  assert.equal(gatherDecision({ state: { energy: 0.6 }, gatherCfg: cfg, now, materialEmpty: true }).due, true)
  assert.equal(
    gatherDecision({ state: { energy: 0.6 }, gatherCfg: cfg, now, materialEmpty: true }).reason,
    'no-material',
    '素材空 ⇒ 囤料（这是本次补全的触发源）',
  )
  // 老口径（素材不空）不变
  assert.equal(gatherDecision({ state: { energy: 0.6 }, gatherCfg: cfg, now }).reason, 'energy-ok')
  assert.equal(gatherDecision({ state: { energy: 0.6 }, gatherCfg: cfg, now, materialEmpty: false }).reason, 'energy-ok')

  // 低能量 + 素材空 ⇒ 仍记低能量（主因）
  assert.equal(
    gatherDecision({ state: { energy: 0.2 }, gatherCfg: cfg, now, materialEmpty: true }).reason,
    'low-energy',
  )
  // 缺 energy：素材空也能囤（不再卡 no-energy）；素材不空仍是老口径 no-energy
  assert.equal(gatherDecision({ state: { energy: null }, gatherCfg: cfg, now, materialEmpty: true }).due, true)
  assert.equal(gatherDecision({ state: { energy: null }, gatherCfg: cfg, now }).reason, 'no-energy')

  // 冷却 / 在途 / 关闭
  const recent = { energy: 0.6, lastGatherAt: new Date(now.getTime() - 3 * HOUR).toISOString() }
  assert.equal(gatherDecision({ state: recent, gatherCfg: cfg, now, materialEmpty: true }).reason, 'cooldown')
  assert.equal(
    gatherDecision({ state: { energy: 0.6, gatherDue: true }, gatherCfg: cfg, now, materialEmpty: true }).reason,
    'pending',
  )
  assert.equal(
    gatherDecision({ state: { energy: 0.6 }, gatherCfg: { ...cfg, enabled: false }, now, materialEmpty: true }).reason,
    'disabled',
  )
})

// ───────────── 7. 30 天模拟：没新料的真实场景 ─────────────

/**
 * 跑 30 天「**完全没有新素材**」模拟（不调 LLM、不起宿主）。
 *
 * 场景：四块地基一个种子都没有（freshSeedCount 恒 0、theme 恒 null）——
 * 这正是旧实现"素材空 ⇒ no-theme ⇒ 一句不说"的病根场景。
 * 用户**隔天回一句**（沉默/回应交替），验证锚点能不能撑住节奏。
 *
 * 模拟与生产同序：decide（含 energy 抽签/quietHours/caps/backoff/锚点）→
 * 发出去就记账（todayCount/unanswered/lastProactiveAt/recentProactive）→ 没说的日子囤料。
 *
 * @param {object} [opts]
 * @param {Set<number>|null} [opts.replyDays] - 哪些天（0-based）的 15:00 用户回一句；null=从不回
 * @param {object} [opts.cfg]
 */
function simulate30d({ replyDays = null, cfg = CFG_DIAL } = {}) {
  const rng = mulberry32(20261201)
  const start = new Date(2026, 10, 1, 0, 0, 0)   // 2026-11-01 本地 00:00
  const endMs = start.getTime() + 30 * DAY
  const TICK = 10 * MINUTE
  const state = {
    energy: null,
    energyDate: null,
    todayCount: 0,
    lastUserMessageAt: isoAt(start.getTime() - 2 * DAY),
    unansweredCount: 0,
    paused: false,
    pausedReason: null,
    quietHours: cfg.quietHours,
    maxPerDay: null,
    maxUnanswered: 2,
    minGapMs: cfg.minGapMs,
    nextEligibleAt: null,
    lastProactiveAt: isoAt(start.getTime() - 3 * DAY),
    recentProactive: [],
    moodLow: null,
    pending: [],
    gatherDue: false,
    lastGatherAt: null,
  }
  const sends = []
  const gathers = []
  const replies = []
  const energyByDay = new Map()
  const reasons = new Map()

  for (let t = start.getTime(); t < endMs; t += TICK) {
    const now = new Date(t)
    const day = localDate(now)
    const dayIdx = Math.floor((t - start.getTime()) / DAY)
    // 用户回话（真人发言语义，与 noteHumanReply 同口径）
    if (replyDays?.has(dayIdx) && now.getHours() === 15 && now.getMinutes() === 0) {
      state.lastUserMessageAt = isoAt(now)
      state.unansweredCount = 0
      state.nextEligibleAt = null
      replies.push(t)
      if (state.pausedReason === 'unanswered-cap') { state.paused = false; state.pausedReason = null }
    }
    const v = decide(state, cfg, now, false, {
      theme: null, pipeline: 'three-layer', materialNeed: 0, freshSeedCount: 0, rng,
    })
    if (!energyByDay.has(day)) energyByDay.set(day, state.energy)
    reasons.set(v.reason, (reasons.get(v.reason) ?? 0) + 1)

    if (v.shouldSpeak) {
      state.todayCount += 1
      state.unansweredCount += 1
      state.lastProactiveAt = isoAt(now)
      state.recentProactive = [
        { at: isoAt(now), motive: v.motive, topic: '（无料锚点）' },
        ...state.recentProactive,
      ].slice(0, 5)
      state.nextEligibleAt = null
      sends.push({
        at: t, day, dayIdx, energy: state.energy,
        motive: v.motive, anchor: v.anchor?.kind ?? null,
        unansweredAfter: state.unansweredCount,
      })
      continue
    }
    // 素材空 ⇒ 囤料（生产里走 agent.followup；模拟里直接"agent 完成"）
    const manualPaused = state.paused && state.pausedReason !== 'unanswered-cap'
    const quiet = inQuietHours(now, cfg.quietHours)
    const g = gatherDecision({ state, gatherCfg: cfg.gather, now, materialEmpty: true })
    if (g.due && !manualPaused && !quiet) {
      state.gatherDue = true
      state.lastGatherAt = isoAt(now)
      state.gatherDue = false
      gathers.push({ at: t, day, reason: g.reason })
    }
  }
  return { sends, gathers, replies, energyByDay, reasons, start, endMs }
}

test('30 天模拟（没新料+隔天回一句）：frequent ≈ 1–3 条/天；quiet 0 发送；上限不破；无料也能开口', () => {
  const replyDays = new Set([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29])
  const sim = simulate30d({ replyDays })
  const perDay = sim.sends.length / 30
  const byDay = new Map()
  for (const s of sim.sends) byDay.set(s.day, (byDay.get(s.day) ?? 0) + 1)

  // ── 1) 频率：frequent 档 ≈ 1–3 条/天 ────────────────────────────
  assert.ok(perDay >= 1 && perDay <= 3, `frequent 档应 ≈1–3 条/天，实际 ${perDay.toFixed(2)}（共 ${sim.sends.length} 条）`)

  // ── 2) 全部来自锚点（本来就没有素材）：证明"没料也能开口" ─────────
  assert.ok(sim.sends.length > 0, '30 天里必须主动说过话（旧实现这里是 0）')
  for (const s of sim.sends) {
    assert.ok(s.anchor, `每条都应有锚点由头（seed 恒空），实际 ${s.motive}`)
    assert.ok(
      ['anchor:morning', 'anchor:evening', 'anchor:fixed:12:30', 'anchor:emotion', 'check-in'].includes(s.motive),
      `无料时动机只能是锚点类，实际 ${s.motive}`,
    )
  }

  // ── 3) quietHours：0 发送 ──────────────────────────────────────
  const quietSends = sim.sends.filter((s) => inQuietHours(new Date(s.at), CFG_DIAL.quietHours))
  assert.deepEqual(quietSends.map((s) => new Date(s.at).toISOString()), [], 'quietHours 内不得发送')

  // ── 4) 上限不破：日 ≤ capPerDay、小时 ≤ capPerHour ──────────────
  for (const [day, n] of byDay) {
    assert.ok(n <= CFG_DIAL.cadence.capPerDay, `${day} 发了 ${n} 条（日上限 ${CFG_DIAL.cadence.capPerDay}）`)
  }
  const hourBuckets = new Map()
  for (const s of sim.sends) {
    const h = new Date(s.at).toISOString().slice(0, 13)   // 实际按本地更严谨，但 UTC 分桶更细
    hourBuckets.set(h, (hourBuckets.get(h) ?? 0) + 1)
  }
  for (const [h, n] of hourBuckets) {
    assert.ok(n <= CFG_DIAL.cadence.capPerHour, `${h} 点这小时发了 ${n} 条（小时上限 ${CFG_DIAL.cadence.capPerHour}）`)
  }

  // ── 5) 不回就退避：上一个 unansweredAfter≥1 时，间隔至少 档位×2^n ──
  //    ⚠️ 中间**用户回话**会重置计数（`noteHumanReply` 语义）⇒ 那几段不算退避。
  for (let i = 1; i < sim.sends.length; i++) {
    const prev = sim.sends[i - 1]
    const next = sim.sends[i]
    if (prev.unansweredAfter < 1) continue
    if (sim.replies.some((r) => r > prev.at && r <= next.at)) continue   // 中间回话了 ⇒ 计数已归零
    const need = backoffMinGapMs(3 * HOUR, prev.unansweredAfter, CFG_DIAL.cadence, () => 0.5)
    const delta = next.at - prev.at
    assert.ok(
      delta >= need - 1000,
      `未回 ${prev.unansweredAfter} 次后只隔 ${(delta / HOUR).toFixed(1)}h（退避要求 ≥ ${(need / HOUR).toFixed(1)}h；中间无回话）`,
    )
  }

  // ── 6) 无料日不哑：没有"正常能量的一天却一句没说" ─────────────────
  // 允许沉默的日子只能是低能量日（设计：不强制低能量开口）。
  const silentDays = [...sim.energyByDay.keys()].filter((d) => !byDay.has(d))
  assert.ok(silentDays.length <= 3, `30 天里沉默天数 ${silentDays.length} 天（太多）`)
  for (const d of silentDays) {
    const e = sim.energyByDay.get(d)
    assert.ok(e < 0.5, `沉默日 ${d} 的 energy=${e} 不算低能量 ⇒ 这是"有能量却没开口"的回归`)
  }
  // 最长静默 < 2 天（不再出现整段"0 天沉默"）
  const bounds = [sim.start.getTime(), ...sim.sends.map((s) => s.at), sim.endMs]
  const maxSilence = Math.max(...bounds.slice(1).map((v, i) => v - bounds[i]))
  assert.ok(maxSilence < 2 * DAY, `最长静默 ${(maxSilence / HOUR).toFixed(1)}h，应 < 48h（无料也得能开口）`)

  // ── 7) 素材空触发过囤料（锚点保底 + 囤料补全一起工作）─────────────
  assert.ok(sim.gathers.length >= 1, '素材空应触发囤料')
  const gatherDayCount = new Map()
  for (const g of sim.gathers) gatherDayCount.set(g.day, (gatherDayCount.get(g.day) ?? 0) + 1)
  for (const [d, n] of gatherDayCount) assert.ok(n <= 1, `${d} 囤料超过 1 次（cooldown 失效）`)
})

test('30 天模拟（完全不回）：退避逐级拉开 6h→12h→24h→48h→96h…（不是准点连发）', () => {
  const sim = simulate30d({ replyDays: new Set() })
  assert.ok(sim.sends.length >= 5, `完全不回应也能隔很久开一次口，实际 ${sim.sends.length} 条`)
  const gaps = sim.sends.slice(1).map((s, i) => (s.at - sim.sends[i].at) / HOUR)

  // 前 4 个间隔：对应 unansweredAfter 1..4 ⇒ 6h/12h/24h/48h（longSilence 7 天前不生效）
  const expected = [6, 12, 24, 48]
  for (let i = 0; i < expected.length && i < gaps.length; i++) {
    assert.ok(
      gaps[i] >= expected[i] - 0.01,
      `第 ${i + 1} 个间隔 ${gaps[i].toFixed(1)}h，应 ≥ ${expected[i]}h（退避没生效）`,
    )
  }
  // 整体单调不缩（退避只会越来越保守）
  for (let i = 1; i < gaps.length; i++) {
    assert.ok(gaps[i] >= gaps[i - 1] - 0.01, `间隔缩短了：${gaps[i - 1].toFixed(1)}h → ${gaps[i].toFixed(1)}h`)
  }
  // 退避到很长（≥ 2 天）确实出现过（gaps 单位是小时）
  assert.ok(Math.max(...gaps) >= 48, '连续不回时退避应拉到 ≥2 天')
  // quietHours 仍然 0 发送
  assert.ok(!sim.sends.some((s) => inQuietHours(new Date(s.at), CFG_DIAL.quietHours)), 'quietHours 内不得发送')
})

// ───────────── 8. 端到端：mount 后真的投递（不弹 session） ─────────────

const LLM_TEXT = '今天风有点凉，想起你那边也降温了，多穿点。'

/** mock llm：生成请求一律返回一句合法搭讪（<=200 字、无禁词） */
function makeMockLlm() {
  const calls = []
  const llm = {
    stream(opts) {
      const prompt = opts?.messages?.[0]?.content?.[0]?.text ?? ''
      calls.push({ opts, prompt })
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text: LLM_TEXT } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  return { llm, calls }
}

function makeIdleAgent(id) {
  const followups = []
  return {
    id,
    status: 'idle',
    session: { header: { id } },
    runMaintenance: async (fn) => fn(),
    followup(message) { followups.push(message) },
    followups,
  }
}

function readLog(logPath) {
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('E2E：无素材 vault + 拨盘 ⇒ 锚点保底真实投递；心跳按档位收紧；不写队列', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-anchor-e2e-'))
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  // 空 vault：collectSeeds 一个种子都没有（= "没新料"）
  mkdirSync(join(dir, 'VAULT'), { recursive: true })
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localDate(new Date()),
    // start === end ⇒ inQuietHours 恒 false（不受跑测试的钟点影响）
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    lastProactiveAt: new Date(Date.now() - 3 * DAY).toISOString(),
    lastUserMessageAt: new Date(Date.now() - 3 * DAY).toISOString(),
    minGapMs: 0,
  })
  const { llm, calls } = makeMockLlm()
  const host = makeHostCtx({ agents: { roots: () => [], list: () => [] }, llm })
  const agent = makeIdleAgent('session-anchor-e2e')
  try {
    plugin(host.ctx, {
      dataRoot: dir,
      stateDir: dir,
      proactive: {
        enabled: true,
        statePath,
        logPath,
        idleGraceMs: { min: 1, max: 2 },
        pollIntervalMs: 3_600_000,
        model: { provider: 'test-provider', model: 'test-model' },
        pipeline: 'three-layer',
        // 拨盘：frequent 档（3h）
        cadence: { tier: 'frequent', dial: true, jitterMs: 0 },
        // 屏蔽囤料（单独测试覆盖），避免额外 followup 干扰本断言
        gather: { enabled: false },
      },
      snapshot: { enabled: false },
      memory: { enabled: false },
      factMemory: { enabled: false },
    })

    await host.handlers['agent/status']({ status: 'idle', agent })

    // 1) 真的开口了（旧实现：素材空 ⇒ no-theme ⇒ 0 投递）
    assert.equal(agent.followups.length, 1, '无素材也必须靠锚点开口')
    assert.equal(agent.followups[0].source.kind, 'manas-proactive')
    assert.equal(calls.length, 1, '生成一次')
    assert.ok(calls[0].prompt.includes('这次开口的由头'), '锚点由头应进 prompt（不是"编一件不存在的事"）')

    // 2) 状态记账：今天说了 1 次、开口时刻更新、**不写队列**（锚点没种子）
    const after = loadState(statePath)
    assert.equal(after.todayCount, 1)
    assert.ok(after.lastProactiveAt)
    assert.deepEqual(after.pending, [], '锚点保底不进 pending（没有种子可重裁决）')
    assert.ok(after.recentProactive[0].motive.startsWith('anchor') || after.recentProactive[0].motive === 'check-in')

    // 3) 审计：decision 日志带锚点与拨盘信息
    const log = readLog(logPath)
    const decision = log.find((e) => e.event === 'decision' && e.shouldSpeak === true)
    assert.ok(decision, '应有 shouldSpeak 的 decision 日志')
    assert.equal(decision.pipeline, 'three-layer')
    assert.ok(decision.anchor, `decision 日志应记锚点（实际 ${decision.anchor}）`)
    assert.equal(decision.dial.tier, 'frequent')

    // 4) 心跳按档位收紧：min(配置 1h, frequent 10min) = 10min
    const mountLog = log.find((e) => e.event === 'mount')
    assert.equal(mountLog.pollIntervalMs, 10 * MINUTE, 'frequent 档心跳 10min')
    assert.equal(mountLog.cadence.tier, 'frequent')
    assert.equal(mountLog.cadence.baseGapMs, 3 * HOUR)
    assert.equal(mountLog.cadence.capPerDay, 3)
    assert.equal(mountLog.cadence.capPerHour, 2, 'P3-1：默认小时上限是可达的 2')

    // 5) 下一轮：刚说过 3h 内 ⇒ 不说（档位间隔生效，不连发）
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '3h 内不得连发')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
