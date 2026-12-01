/**
 * 三层机制 · **30 天行为模拟**（DESIGN-proactive-3layer.md §8 验收）。
 *
 * 不调 LLM、不起宿主：用**纯代码**把「每 10 分钟一轮」的搭讪生命周期跑 30 天，
 * 复现生产管线的判定顺序（decide → 入队 → 到点重裁决 → 发/撤回；低能量 → 囤料）。
 *
 * 模拟里刻意保留真实的病根：
 * - 用户**隔几天才回一句**（未回计数会攒到上限 ⇒ 暂停）；
 * - 低能量日（截断正态 ≈8%）**不硬说**；
 * - 素材会被消费（advanceTheme），所以必须靠囤料续命；
 * - **素材持续堆积**（每天 ingest 产出 > 消费）：这是"素材过多→话痨"的病根场景，
 *   用来验证 P2-2 的过载软抑制（旧版只补 1 条/天，库存不增长 ⇒ 抑制永远不触发）。
 *
 * 断言（对应验收口径，2026-12-01 审计后更新）：
 * 1. 低能量日**没有任何发送**（不硬说），但会**囤料**（且每天最多 1 次）；
 * 2. 高能量日有料可说（确实发出过，且用的是库存素材）；
 * 3. cadence 不超频：相邻发送 ≥ 基础 minGap；
 * 4. 不会 5 天饿死（最长静默 < 5 天）；
 * 5. **素材过载软抑制**（P2-2）：过载期每天 ≤1 条、相邻两条 ≥ dripFactor 天
 *    （**不连续日更**），且判定里真的命中过 overload-drip / overload-daily-cap；
 * 6. **囤料→消费链路**（P2-3）：库存素材真的被选中说过（stashSends > 0）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decide, computeMaterialNeed, inQuietHours } from '../lib/proactive/decide.js'
import { backoffMinGapMs, longSilenceActive } from '../lib/proactive/decide.js'
import { selectTheme, advanceTheme, freshSeedCount } from '../lib/proactive/themes.js'
import {
  makePendingEntry, findDuePending, evaluatePending, withoutPending, contextHash, pendingDueAt,
} from '../lib/proactive/queue.js'
import { gatherDecision } from '../lib/proactive/gather.js'
import { stashSeed, collectStashSeeds, stashFileOf } from '../lib/proactive/stash.js'

const TICK_MS = 10 * 60_000
const MINUTE = 60_000
const DAY = 24 * 3600_000

/** 固定随机源（mulberry32）——模拟可复现，assert 不抖 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 模拟用的配置 = 生产 DEFAULTS 的三层部分（显式写死，防生产默认值漂移影响验收口径） */
const CFG = {
  pipeline: 'three-layer',
  energyRange: { min: 0.15, max: 0.85 },
  quietHours: { start: '23:00', end: '08:00' },
  minGapMs: 90 * MINUTE,
  maxUnanswered: 2,
  needs: {
    enabled: true, theta: 0.4,
    energyDist: { mean: 0.5, sd: 0.18, min: 0.15, max: 0.85 },
    M_ref: 3,
  },
  cadence: {
    enabled: true, backoffFactor: 2, jitterMs: 0,
    longSilenceDays: 7, maxPerDay: null,
    maxPending: 6, maxReplan: 2, graceMs: 2 * 3600_000, deferMs: 5 * MINUTE,
    // P2-2：素材过载软抑制（只在 freshSeedCount > M_high 时生效）
    dripFactor: 2, overloadMaxPerDay: 1,
  },
  queue: { enabled: true },
  gather: { enabled: true, lowEnergyMax: 0.25, cooldownHours: 24, M_high: 6, ttlHours: 168 },
}

const BASE_SEEDS = Array.from({ length: 5 }, (_, i) => ({
  id: `seed-${i + 1}`,
  seed: `2026-11-0${i + 1} 测试关系向话头 ${i + 1}`,
  detail: `第 ${i + 1} 条种子正文：关于他的习惯/默契。`,
  axis: i % 2 === 0 ? 'relation' : 'current',
  source: `wiki:test-${i + 1}`,
}))

/**
 * 每日 ingest 产出的新种子（真实系统每天 04:00 跑 ingest + wiki）：
 * daily 的「用户偏好/习惯/梗」条目 + wiki 的 `断言` 都会落进候选池。
 * 模拟里**每天补 2 条**（比消费快）——这正是"素材堆积 → 话痨"的病根场景：
 * 库存持续增长，若不做过载抑制，系统会按"有料"日更。
 */
function dailySeed(index, day) {
  return {
    id: `daily-${day}-${index}`,
    seed: `${day} 他今天提到的一件小事（第 ${index} 条）`,
    detail: `${day} 他随口说的一件关于他自己的小事（第 ${index} 条）。`,
    axis: index % 2 === 0 ? 'relation' : 'current',
    source: index % 2 === 0 ? 'wiki:02-USER/偏好' : `daily:${day}`,
  }
}

const localIso = (d) => {
  const t = new Date(d)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}T${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}+08:00`
}
const dateKey = (d) => localIso(d).slice(0, 10)

/**
 * 跑 30 天模拟。
 *
 * @param {object} [opts]
 * @param {number} [opts.days]
 * @param {'relation'|'current'} [opts.preferAxis]
 */
function simulate({ days = 30, preferAxis = 'relation' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-sim-'))
  const stashFile = stashFileOf({ state: dir })
  const rng = mulberry32(20261201)
  const start = new Date(2026, 10, 1, 0, 0, 0)    // 2026-11-01 本地 00:00
  const state = {
    energy: null,
    energyDate: null,
    todayCount: 0,
    lastUserMessageAt: localIso(start.getTime() - 2 * DAY),
    unansweredCount: 0,
    paused: false,
    pausedReason: null,
    quietHours: CFG.quietHours,
    maxPerDay: null,
    maxUnanswered: 2,
    minGapMs: CFG.minGapMs,
    nextEligibleAt: null,
    lastProactiveAt: localIso(start.getTime() - 3 * DAY),
    recentProactive: [],
    moodLow: null,
    pending: [],
    gatherDue: false,
    lastGatherAt: null,
  }
  /** 主题状态（模拟 domain 的 themes 表） */
  const themeStates = {}
  /** 每日 ingest 新增的种子（四块地基是持续增长的） */
  const dailySeeds = []
  /** 事件记录 */
  const sends = []
  const gathers = []
  const drops = []
  const defers = []
  const enqueues = []
  /** 每天第一次 decide 抽到的 energy（判定"是不是低能量日"） */
  const energyByDay = new Map()
  /** 当天是否出现过"素材过载"（freshSeedCount > M_high） */
  const overloadByDay = new Map()
  /** 判定原因直方图（调试用） */
  const reasons = new Map()

  const seedsNow = () => [...BASE_SEEDS, ...dailySeeds, ...collectStashSeeds(stashFile)]
  const freshCountNow = () => freshSeedCount(seedsNow(), themeStates)
  const materialNeedNow = () => computeMaterialNeed(freshCountNow(), CFG.needs.M_ref)

  // 用户回复日：每 2 天 15:00 回一句（足够解开 unanswered 暂停，又不至于让我们天天有话说）
  const replyDays = new Set([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29])
  const replyAtMinute = 15 * 60

  /** 每次判定统一入口：顺手记录"这天是否素材过载"（验收断言用） */
  const runDecide = (now, day, picked) => {
    const freshSeedCountNow = freshCountNow()
    if (freshSeedCountNow > CFG.gather.M_high) overloadByDay.set(day, true)
    return decide(state, CFG, now, Boolean(picked), {
      theme: picked ? { seed: picked.seed, state: picked.state } : null,
      pipeline: CFG.pipeline,
      materialNeed: materialNeedNow(),
      // P2-2：素材过载软抑制输入（生产 tryProactive 同口径）
      freshSeedCount: freshSeedCountNow,
      rng,
    })
  }

  const end = start.getTime() + days * DAY
  for (let t = start.getTime(); t < end; t += TICK_MS) {
    const now = new Date(t)
    const day = dateKey(now)

    // ── 每日 ingest（04:00）产出新素材（daily + wiki 断言持续增长）────────
    if (now.getHours() === 4 && now.getMinutes() === 0) {
      const idx = Math.floor((t - start.getTime()) / DAY) + 1
      if (idx <= days) {
        dailySeeds.push(dailySeed(idx * 2 - 1, day))
        dailySeeds.push(dailySeed(idx * 2, day))
      }
    }

    // ── 用户说话（跨日重置由 decide 自己处理；这里只按真人发言语义更新）──
    if (replyDays.has(Math.floor((t - start.getTime()) / DAY))
      && now.getHours() * 60 + now.getMinutes() === replyAtMinute) {
      state.lastUserMessageAt = localIso(now)
      state.unansweredCount = 0
      state.nextEligibleAt = null
      if (state.pausedReason === 'unanswered-cap') { state.paused = false; state.pausedReason = null }
    }

    // ── 先处理到点 pending（与生产 tryProactive 同序）─────────────
    const pendingList = Array.isArray(state.pending) ? state.pending : []
    const due = findDuePending(pendingList, now)
    if (due) {
      const themeState = themeStates[due.seedId] ?? null
      const picked = { seed: due.seed, state: themeState }
      const verdict = runDecide(now, day, picked)
      reasons.set(verdict.reason, (reasons.get(verdict.reason) ?? 0) + 1)
      const action = evaluatePending({
        entry: due, state, themeState, now, verdict,
        currentHash: contextHash(state, themeState),
        themeConsumed: Boolean(themeState?.usedSeeds?.includes(due.seed?.seed ?? '')),
        maxReplan: CFG.cadence.maxReplan, graceMs: CFG.cadence.graceMs, deferMs: CFG.cadence.deferMs,
      })
      if (action.action === 'drop') {
        state.pending = withoutPending(pendingList, due)
        drops.push({ at: now.toISOString(), reason: action.reason })
        continue
      }
      if (action.action === 'defer') {
        state.pending = pendingList.map((p) => (p === due ? action.entry : p))
        defers.push({ at: t, reason: action.reason })
        continue
      }
      // send
      const isoTs = now.toISOString()
      themeStates[picked.seed.id] = advanceTheme(themeStates[picked.seed.id], picked.seed, isoTs)
      state.pending = withoutPending(pendingList, due)
      state.todayCount += 1
      state.unansweredCount += 1
      state.lastProactiveAt = isoTs
      state.recentProactive = [{ at: isoTs, motive: verdict.motive, topic: picked.seed.seed.slice(0, 40) }, ...state.recentProactive].slice(0, 5)
      state.nextEligibleAt = null
      sends.push({
        at: t, energy: state.energy, day,
        seedId: picked.seed.id,
        motive: verdict.motive,
        // 当天是否素材过载（P2-2 断言用）
        overloaded: overloadByDay.get(day) === true,
        // 这条发出后累计的未回数 —— 它决定"下一条之前要退避多久"（Cadence 退避断言用）
        unansweredAfter: state.unansweredCount,
      })
      if (state.unansweredCount >= state.maxUnanswered) {
        state.paused = true
        state.pausedReason = 'unanswered-cap'
      }
      continue
    }
    if (pendingList.length) continue    // 未到点：本轮不选新话题（queue-wait）

    // ── 常规判定（选主题 → decide）──────────────────────────────
    const picked = selectTheme(seedsNow(), themeStates, {
      currentAxis: preferAxis, now: now.toISOString(),
    })
    const verdict = runDecide(now, day, picked)
    if (!energyByDay.has(day)) energyByDay.set(day, state.energy)
    reasons.set(verdict.reason, (reasons.get(verdict.reason) ?? 0) + 1)

    if (verdict.shouldSpeak) {
      // P2-4：入队延迟 max(0, minGap/2)（与生产 pendingDueAt 同口径）
      const entry = makePendingEntry({
        seed: picked.seed, themeState: picked.state, state, now,
        dueAt: pendingDueAt({ now, state, cfg: CFG }),
        reason: verdict.motive ?? 'selected',
      })
      state.pending = [...(state.pending ?? []), entry]
      enqueues.push({ at: t, seedId: picked.seed.id })
      continue
    }

    // ── 低能量囤料（生产里走 agent.followup；模拟里直接"agent 完成"）──
    // 与生产同口径：手动暂停不跑、免打扰时段不跑（自动 paused 不算）。
    const manualPaused = state.paused && state.pausedReason !== 'unanswered-cap'
    const quiet = inQuietHours(now, CFG.quietHours)
    const g = gatherDecision({ state, gatherCfg: CFG.gather, now })
    if (g.due && !manualPaused && !quiet) {
      state.gatherDue = true
      state.lastGatherAt = now.toISOString()
      const topic = `信任与依赖 ${day}`
      const res = stashSeed({
        seed: `${day} 他说过一句"先看我写的那章"——他在意我有没有真的读。`,
        axis: 'relation',
        source: `search:${topic}`,
        ttlHours: 168,
      }, { file: stashFile, now, capacity: CFG.gather.M_high })
      state.gatherDue = false
      gathers.push({ at: t, day, energy: state.energy, stored: res.ok, reason: res.reason })
    }
  }

  const collected = {
    dir, sends, gathers, drops, defers, enqueues, energyByDay, overloadByDay, themeStates, reasons,
    days, start, end,
  }
  return collected
}

test('30 天模拟：低能量日不硬说、但囤料；高能量日有料；cadence 不超频；不饿死', () => {
  const sim = simulate()
  try {
    const lowDays = [...sim.energyByDay.entries()].filter(([, e]) => e < CFG.gather.lowEnergyMax).map(([d]) => d)
    const highDays = [...sim.energyByDay.entries()].filter(([, e]) => e >= 0.5).map(([d]) => d)

    // 模拟自证：30 天里确实有低能量日（否则这条验收没测到）
    assert.ok(lowDays.length >= 1, `30 天里应有低能量日，实际 0（energyByDay=${JSON.stringify([...sim.energyByDay])}）`)
    assert.ok(highDays.length >= 10, '大多数是天正常能量日')

    // ── 1) 低能量日不硬说 ─────────────────────────────────────────
    const lowSet = new Set(lowDays)
    const sendsOnLow = sim.sends.filter((s) => lowSet.has(s.day))
    assert.deepEqual(sendsOnLow.map((s) => `${s.day}/${s.energy}`), [], '低能量日不得发送（能量门是硬地板）')

    // ── 2) 低能量日囤料（每天最多 1 次）──────────────────────────
    assert.ok(sim.gathers.length >= 1, '低能量日应触发囤料（否则补偿落空）')
    const gatherDayCount = new Map()
    for (const g of sim.gathers) gatherDayCount.set(g.day, (gatherDayCount.get(g.day) ?? 0) + 1)
    for (const [d, n] of gatherDayCount) assert.ok(n <= 1, `${d} 囤料超过 1 次`)
    for (const g of sim.gathers) {
      assert.ok(lowSet.has(g.day), `只有低能量日才触发囤料，${g.day} energy=${g.energy}`)
    }
    assert.ok(sim.gathers.some((g) => g.stored === true), '囤料应真的入库过（素材库被喂过）')

    // ── 3) 不饿死：发送存在，且最长静默 < 5 天 ────────────────────
    assert.ok(sim.sends.length >= 1, '30 天里应当主动说过话（高能量日有料）')
    const gapStarts = [sim.start.getTime(), ...sim.sends.map((s) => s.at)]
    const gapEnds = [...sim.sends.map((s) => s.at), sim.end]
    const maxSilence = Math.max(...gapEnds.map((e, i) => e - gapStarts[i]))
    if (process.env.SIM_DEBUG) {
      console.log('sends', sim.sends.map((s) => `${s.day} e=${s.energy} u=${s.unansweredAfter}`))
      console.log('gathers', sim.gathers.map((g) => g.day))
      console.log('drops', sim.drops.map((d) => d.reason))
      console.log('defers', sim.defers.length, [...new Set(sim.defers.map((d) => d.reason))])
      console.log('enqueues', sim.enqueues.length)
      console.log('energyByDay', [...sim.energyByDay])
      console.log('maxSilenceDays', (maxSilence / DAY).toFixed(2))
      console.log('themeStates', sim.themeStates)
      console.log('reasons', [...sim.reasons])
      console.log('stashSends', sim.sends.filter((s) => s.seedId.startsWith('stash-')).map((s) => s.seedId))
      console.log('overloadDays', [...sim.overloadByDay.keys()].length)
      console.log('sendDayCount', [...sim.sends.reduce((m, s) => m.set(s.day, (m.get(s.day) ?? 0) + 1), new Map())])
    }
    assert.ok(maxSilence < 5 * DAY, `最长静默 ${(maxSilence / DAY).toFixed(1)} 天，超过 5 天（又饿死了）`)

    // ── 4) cadence 不超频：相邻发送 ≥ 基础 minGap ──────────────────
    for (let i = 1; i < sim.sends.length; i++) {
      const delta = sim.sends[i].at - sim.sends[i - 1].at
      assert.ok(delta >= CFG.minGapMs, `相邻两条只隔 ${(delta / MINUTE).toFixed(0)} 分钟（< minGap）`)
    }

    // ── 5) 素材过载软抑制（P2-2）：过载期"不连续多日发 / 间隔加大" ──
    //
    // 旧断言 `sends <= 30` 是假绿（结构上一天最多 1 条 ⇒ 30 天不可能超 30）。
    // 现在断言的是**过载期间的行为**：
    //  - 场景自证：确实出现素材过载（否则这条验收没测到）；
    //  - 软上限：每天最多 1 条；
    //  - 日粒度滴灌：相邻两条都发生在过载日的，间隔 ≥ dripFactor 天（不是日更）；
    //  - 总数受 drip 约束（远低于"每天一条"的 30 条）。
    const overloadDays = [...sim.overloadByDay.keys()].sort()
    assert.ok(overloadDays.length >= 10,
      `素材持续增长 ⇒ 应有大量过载日，实际 ${overloadDays.length} 天（fresh 没超过 M_high=${CFG.gather.M_high}）`)
    const sendDayCount = new Map()
    for (const s of sim.sends) sendDayCount.set(s.day, (sendDayCount.get(s.day) ?? 0) + 1)
    const overloadSet = new Set(overloadDays)
    for (const [d, n] of sendDayCount) {
      if (overloadSet.has(d)) assert.ok(n <= CFG.cadence.overloadMaxPerDay, `${d} 过载日发了 ${n} 条（软上限 ${CFG.cadence.overloadMaxPerDay}）`)
    }
    let overloadPairs = 0
    for (let i = 1; i < sim.sends.length; i++) {
      if (!sim.sends[i].overloaded || !sim.sends[i - 1].overloaded) continue
      overloadPairs += 1
      const delta = sim.sends[i].at - sim.sends[i - 1].at
      assert.ok(
        delta >= CFG.cadence.dripFactor * DAY - 2 * TICK_MS,
        `过载期相邻两条只隔 ${(delta / DAY).toFixed(2)} 天（应 ≥ ${CFG.cadence.dripFactor} 天，不许连续日更）`,
      )
    }
    assert.ok(overloadPairs >= 5, `过载期的相邻发送对太少（${overloadPairs}），滴灌断言没测到`)
    // 滴灌真的被触发过（不是"碰巧间隔就够"）：判定原因里出现过 overload-*
    const overloadGateHits = (sim.reasons.get('overload-drip') ?? 0) + (sim.reasons.get('overload-daily-cap') ?? 0)
    assert.ok(overloadGateHits > 0, `素材过载软抑制从未生效（reasons=${JSON.stringify([...sim.reasons])}）`)
    // 30 天总量是"隔天量级"，不是日更（旧口径 28/30）
    assert.ok(
      sim.sends.length <= Math.ceil(sim.days / CFG.cadence.dripFactor) + 2,
      `30 天发了 ${sim.sends.length} 条（过载期应滴灌到 ≈ 隔天，而不是日更）`,
    )

    // ── 6) 囤料 → 消费链路（P2-3）：库存素材必须真的被选中说过 ──────
    const stashSends = sim.sends.filter((s) => String(s.seedId).startsWith('stash-'))
    assert.ok(sim.gathers.some((g) => g.stored === true), '前提：库存里有囤料')
    assert.ok(stashSends.length > 0,
      `囤料从未被消费（stashSends=0；种子选择没给 search: 来源公平机会）`)

    // ── 7) 高能量日确实发过（不是全靠静默覆盖）──────────────────
    assert.ok(sim.sends.some((s) => s.energy >= 0.5), '高能量日应能开口')
  } finally {
    rmSync(sim.dir, { recursive: true, force: true })
  }
})

test('30 天模拟：退避生效 —— 连续未回时发送间隔被拉长（不是准点连发）', () => {
  const sim = simulate()
  try {
    // 找"上一条发出后 unanswered 已经攒到 ≥1"的相邻发送对：
    // 退避下实际间隔必须显著大于基础 minGap（jitter=0 ⇒ 至少 2×）
    let sawBackoff = false
    for (let i = 1; i < sim.sends.length; i++) {
      const delta = sim.sends[i].at - sim.sends[i - 1].at
      if (sim.sends[i - 1].unansweredAfter >= 1) {
        assert.ok(
          delta >= backoffMinGapMs(CFG.minGapMs, sim.sends[i - 1].unansweredAfter, CFG.cadence, () => 0.5) - 1,
          `未回 ${sim.sends[i - 1].unansweredAfter} 次后间隔 ${(delta / MINUTE).toFixed(0)} 分钟，退避没生效`,
        )
        sawBackoff = true
      }
    }
    // 这条断言不断言"一定出现退避"（用户回复频率会影响），只要求数据自洽：
    // 没出现退避时也必须仍然遵守过载滴灌（不能退回日更）
    if (!sawBackoff) {
      for (let i = 1; i < sim.sends.length; i++) {
        if (!sim.sends[i].overloaded || !sim.sends[i - 1].overloaded) continue
        const delta = sim.sends[i].at - sim.sends[i - 1].at
        assert.ok(delta >= CFG.cadence.dripFactor * DAY - 2 * TICK_MS, '过载期没有退避也不能连着日更')
      }
    }
  } finally {
    rmSync(sim.dir, { recursive: true, force: true })
  }
})

test('长静默覆盖：只解 minGap、不动 energy 门（仅高能量日能补一句）', () => {
  const now = new Date(2026, 11, 1, 15, 0, 0)
  const base = {
    energy: 0.7,
    energyDate: '2026-12-01',
    todayCount: 0,
    lastUserMessageAt: null,
    unansweredCount: 0,
    paused: false,
    pausedReason: null,
    quietHours: { start: '23:00', end: '08:00' },
    maxPerDay: null,
    maxUnanswered: 2,
    // 故意设一个比"长静默窗口"还大的 minGap：只有 gap 覆盖能救它
    minGapMs: 30 * DAY,
    nextEligibleAt: '2026-11-01T00:00:00+08:00',
    lastProactiveAt: localIso(now.getTime() - 8 * DAY),
    recentProactive: [],
    moodLow: null,
  }
  const theme = {
    seed: { id: 'seed-1', seed: '2026-11-01 测试关系向话头 1', detail: 'x', axis: 'relation', source: 'wiki:x' },
    state: { saidTimes: 0, stage: 'introduced', usedSeeds: [] },
  }
  const cfg = { ...CFG }

  // 前提：8 天 > longSilenceDays ⇒ 覆盖 active
  assert.equal(longSilenceActive(base, CFG.cadence, now), true)
  // 高能量：gap 覆盖解开 minGap ⇒ 能说
  const high = decide({ ...base }, cfg, now, true, {
    theme, pipeline: 'three-layer', materialNeed: 1, rng: mulberry32(1),
  })
  assert.equal(high.shouldSpeak, true, '高能量 + 长静默 ⇒ 应允许补一句')

  // 低能量：energy 门照旧（不强制低能量日开口）
  const low = decide({ ...base, energy: 0.2 }, cfg, now, true, {
    theme, pipeline: 'three-layer', materialNeed: 1, rng: mulberry32(1),
  })
  assert.equal(low.shouldSpeak, false)
  assert.equal(low.reason, 'low-energy', '低能量日不能靠 gap 覆盖硬说')

  // 对照：classic 路径没有 gap 覆盖 ⇒ 被 30 天 minGap 拦住
  const classic = decide({ ...base }, { ...cfg, pipeline: 'classic' }, now, true, { theme })
  assert.equal(classic.shouldSpeak, false)
  assert.equal(classic.reason, 'too-recent')
})
