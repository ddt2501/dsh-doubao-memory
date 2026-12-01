/**
 * 三层机制 · **Layer 3 可修订队列**（DESIGN-proactive-3layer.md §4）。
 *
 * 覆盖两部分：
 * A. 纯逻辑（lib/proactive/queue.js）：contextHash 敏感性、due 判定、重裁决动作
 *    （send / defer / drop）、静默有界（replan 上限 / overdue / 主题已消费）。
 * B. 端到端（真实 mount + 文件轨状态）：
 *    - 三层：选中**先入队不立刻发**（0 次 LLM）→ 下一轮到点重裁决才发；
 *    - 用户中途发言 ⇒ contextHash 变 ⇒ **撤回**（不硬发）；
 *    - classic：行为不变（立刻发、不写 pending）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  contextHash, makePendingEntry, isPendingDue, findDuePending, evaluatePending,
  withoutPending, pickSeed, pendingDueAt, isValidPending, pruneInvalidPending,
  DEFAULT_PENDING_DELAY_RATIO,
} from '../lib/proactive/queue.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { apply as plugin } from '../lib/index.js'
import { makeHostCtx } from './support/host-doubles.js'

const DAY = 24 * 3600_000

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const SEED = { id: 'joke-1', seed: '2026-11-20 测试梗甲', detail: '第一条测试梗的正文。', axis: 'relation', source: 'wiki:02-USER/梗' }

// ───────────────────────── A. 纯逻辑 ─────────────────────────

test('contextHash：随用户新发言 / 主题进度变化；其余字段无关', () => {
  const base = { lastUserMessageAt: '2026-12-01T10:00:00+08:00' }
  const theme = { id: 'joke-1', lastSaidAt: '2026-11-20T10:00:00+08:00', saidTimes: 1 }
  const h = contextHash(base, theme)
  assert.equal(typeof h, 'string')
  assert.equal(h, contextHash({ ...base }, { ...theme }), '同输入必须同 hash（稳定）')

  assert.notEqual(h, contextHash({ ...base, lastUserMessageAt: '2026-12-01T11:00:00+08:00' }, theme), '用户新发言 ⇒ 变')
  assert.notEqual(h, contextHash(base, { ...theme, lastSaidAt: '2026-12-01T12:00:00+08:00' }), '主题被说过 ⇒ 变')
  assert.notEqual(h, contextHash(base, { ...theme, saidTimes: 2 }), '主题进度变 ⇒ 变')

  // 与"现在能不说"无关的字段不参与（否则到点必然撤回，队列没意义）
  assert.equal(h, contextHash({ ...base, energy: 0.1, unansweredCount: 2 }, theme))
  assert.equal(contextHash(base, null), contextHash({ ...base }, null), '没有主题状态也能算')
})

test('makePendingEntry：记 seedId/seed/dueAt/contextHash/replanCount/reason', () => {
  const now = new Date('2026-12-01T13:20:00+08:00')
  const state = { lastUserMessageAt: '2026-12-01T10:00:00+08:00' }
  const entry = makePendingEntry({ seed: SEED, themeState: null, state, now, reason: 'content' })
  assert.equal(entry.seedId, 'joke-1')
  assert.deepEqual(entry.seed, pickSeed(SEED))
  assert.equal(entry.dueAt, now.toISOString(), '默认 dueAt = now')
  assert.equal(entry.contextHash, contextHash(state, null))
  assert.equal(entry.replanCount, 0)
  assert.equal(entry.reason, 'content')
  // 种子白名单字段：不带 unknown 字段（domain schema 只认这几个）
  assert.deepEqual(Object.keys(entry.seed).sort(), ['axis', 'date', 'detail', 'id', 'seed', 'source'])
})

test('due 判定：到点/未到点/坏时间戳（坏值当到点，不许挂死）；findDuePending 取最早', () => {
  const now = new Date('2026-12-01T13:20:00+08:00')
  assert.equal(isPendingDue({ dueAt: '2026-12-01T13:00:00+08:00' }, now), true)
  assert.equal(isPendingDue({ dueAt: '2026-12-01T14:00:00+08:00' }, now), false)
  assert.equal(isPendingDue({ dueAt: 'not-a-date' }, now), true, '坏时间戳 ⇒ 当到点（重裁决）')
  assert.equal(isPendingDue(null, now), true)

  const list = [
    { seedId: 'a', dueAt: '2026-12-01T14:00:00+08:00' },
    { seedId: 'b', dueAt: '2026-12-01T13:00:00+08:00' },
    { seedId: 'c', dueAt: '2026-12-01T12:00:00+08:00' },
  ]
  assert.equal(findDuePending(list, now).seedId, 'c')
  assert.equal(findDuePending([], now), null)
  assert.equal(findDuePending([{ seedId: 'x', dueAt: '2030-01-01T00:00:00Z' }], now), null)
})

test('evaluatePending：重裁决动作矩阵（send/defer/drop + 静默有界）', () => {
  const now = new Date('2026-12-01T13:20:00+08:00')
  const state = { lastUserMessageAt: '2026-12-01T10:00:00+08:00' }
  const themeState = { id: 'joke-1', lastSaidAt: null, saidTimes: 0, usedSeeds: [] }
  const entry = makePendingEntry({ seed: SEED, themeState, state, now, reason: 'content' })

  // ① 重裁决通过 ⇒ send
  const send = evaluatePending({
    entry, state, themeState, now, verdict: { shouldSpeak: true, reason: 'ok' },
    currentHash: contextHash(state, themeState),
  })
  assert.equal(send.action, 'send')

  // ② 主题被消费 ⇒ drop
  const consumed = evaluatePending({
    entry, state, themeState, now, verdict: { shouldSpeak: true }, currentHash: contextHash(state, themeState),
    themeConsumed: true,
  })
  assert.equal(consumed.action, 'drop')
  assert.equal(consumed.reason, 'theme-consumed')

  // ③ contextHash 变（用户新发言）⇒ drop
  const changed = evaluatePending({
    entry, state, themeState, now, verdict: { shouldSpeak: true },
    currentHash: contextHash({ ...state, lastUserMessageAt: '2026-12-01T13:00:00+08:00' }, themeState),
  })
  assert.equal(changed.action, 'drop')
  assert.equal(changed.reason, 'context-changed')

  // ④ 重裁决说不行 + 还能重排 ⇒ defer（dueAt 后推、replanCount+1）
  const defer = evaluatePending({
    entry, state, themeState, now, verdict: { shouldSpeak: false, reason: 'too-recent' },
    currentHash: contextHash(state, themeState),
  })
  assert.equal(defer.action, 'defer')
  assert.equal(defer.entry.replanCount, 1)
  assert.ok(Date.parse(defer.entry.dueAt) > now.getTime())

  // ⑤ 重排次数用尽 ⇒ drop（静默有界，不许无限挂）
  const exhausted = evaluatePending({
    entry: { ...entry, replanCount: 2 }, state, themeState, now,
    verdict: { shouldSpeak: false, reason: 'too-recent' },
    currentHash: contextHash(state, themeState),
  })
  assert.equal(exhausted.action, 'drop')
  assert.equal(exhausted.reason, 'replan-exhausted')

  // ⑥ 超 dueAt 太久 ⇒ drop（哪怕还没到重排上限）
  const overdue = evaluatePending({
    entry: { ...entry, dueAt: new Date(now.getTime() - 3 * 3600_000).toISOString() },
    state, themeState, now,
    verdict: { shouldSpeak: false, reason: 'too-early' },
    currentHash: contextHash(state, themeState),
  })
  assert.equal(overdue.action, 'drop')
  assert.equal(overdue.reason, 'overdue')

  // ⑦ 缺 entry ⇒ drop（坏数据不许让队列卡死）
  assert.equal(evaluatePending({ entry: null }).action, 'drop')
})

test('withoutPending：按 seedId+dueAt 精确移除，坏输入不炸', () => {
  const list = [
    { seedId: 'a', dueAt: 't1' },
    { seedId: 'b', dueAt: 't2' },
  ]
  assert.deepEqual(withoutPending(list, list[0]), [{ seedId: 'b', dueAt: 't2' }])
  assert.deepEqual(withoutPending(list, { seedId: 'a', dueAt: 'other' }), list, 'dueAt 不同不算同一条')
  assert.deepEqual(withoutPending(null, list[0]), [])
  assert.deepEqual(withoutPending(list, null), list)
})

// ───────────────────────── B. 端到端 ─────────────────────────

/** 临时人格目录 + 两条梗种子（collectSeeds 素材来源） */
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-queue-'))
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗', '', '## 当前已知的梗', '',
    '## 2026-11-20 - 测试梗甲', '第一条测试梗的正文。', '',
    '## 2026-11-21 - 测试梗乙', '第二条测试梗的正文。', '',
  ].join('\n'), 'utf8')
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  saveState(statePath, {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localToday(),
    // start === end ⇒ inQuietHours 恒 false（测试不受跑测试的钟点影响）
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    minGapMs: 0,
  })
  return { dir, statePath, logPath }
}

const LLM_TEXT = '下午的风有点凉，你那边冷不冷，我想你了。'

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

function mountPlugin(dir, statePath, logPath, llm, proactive = {}) {
  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
  })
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
      // 队列测试屏蔽囤料（单独测试文件覆盖），避免额外 followup 干扰
      gather: { enabled: false },
      ...proactive,
    },
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
  })
  return host
}

function makeIdleAgent(id) {
  const followups = []
  const agent = {
    id,
    status: 'idle',
    session: { header: { id } },
    runMaintenance: async (fn) => fn(),
    followup(message) { followups.push(message) },
    followups,
  }
  return agent
}

function readLog(logPath) {
  const raw = readFileSync(logPath, 'utf8')
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('E2E 三层：选中先入队（0 次 LLM）→ 到点重裁决后投递；pending 出队 + 推进主题', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-e2e')
  try {
    // ── 第 1 轮：判定通过 ⇒ 入队，不生成、不投递 ──
    await host.handlers['agent/status']({ status: 'idle', agent })
    const afterFirst = loadState(statePath)
    assert.equal(Array.isArray(afterFirst.pending) && afterFirst.pending.length, 1, '应入队 1 条')
    assert.equal(afterFirst.pending[0].seedId, afterFirst.pending[0].seed.id)
    assert.equal(calls.length, 0, '入队阶段不得调用 LLM（0 token）')
    assert.equal(agent.followups.length, 0, '入队阶段不得投递')
    const entries1 = readLog(logPath)
    const enqueueLog = entries1.find((e) => e.event === 'decision' && e.pendingEnqueued === true)
    assert.ok(enqueueLog, '应有 pendingEnqueued 审计日志')
    assert.equal(enqueueLog.pipeline, 'three-layer')
    assert.equal(enqueueLog.pending, 1)

    // ── 第 2 轮：到点 ⇒ 重裁决 ⇒ 生成 + 投递（consume 走 advanceTheme）──
    await host.handlers['agent/status']({ status: 'idle', agent })
    const afterSecond = loadState(statePath)
    assert.equal((afterSecond.pending ?? []).length, 0, '发完应出队')
    assert.equal(calls.length, 1, '到点后生成 1 次')
    assert.equal(agent.followups.length, 1, '应投递 1 条')
    assert.equal(agent.followups[0].source.kind, 'manas-proactive')
    assert.equal(afterSecond.todayCount, 1)
    assert.ok(afterSecond.lastProactiveAt, '应记下开口时刻')

    const entries2 = readLog(logPath)
    const deliver = entries2.find((e) => e.event === 'deliver')
    assert.ok(deliver, '应有 deliver 日志')
    assert.ok(deliver.pendingDelivered, 'deliver 日志应标注来自队列')
    assert.ok(entries2.some((e) => e.event === 'theme-advance'), '消费走 advanceTheme')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E 三层：用户中途发言 ⇒ contextHash 变 ⇒ 撤回（不硬发、不花 LLM）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-drop')
  try {
    // 第 1 轮：入队
    await host.handlers['agent/status']({ status: 'idle', agent })
    const queued = loadState(statePath)
    assert.equal(queued.pending.length, 1)
    const queuedHash = queued.pending[0].contextHash

    // 用户在这期间发言（pre-step 真人消息 ⇒ lastUserMessageAt 前进）
    await host.handlers['agent/pre-step']({
      agent,
      messages: [{ id: 'msg-human-queue-1', role: 'user', source: { kind: 'user' }, content: [] }],
    }, () => ({ kind: 'allow' }))
    // pre-step 里的记账是 void 异步 ⇒ 等状态落盘
    const deadline = Date.now() + 2000
    let afterHuman = loadState(statePath)
    while (afterHuman.lastUserMessageAt === queued.lastUserMessageAt && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
      afterHuman = loadState(statePath)
    }
    assert.notEqual(afterHuman.lastUserMessageAt, queued.lastUserMessageAt, '前提：真人消息已记账')
    assert.notEqual(afterHuman.pending[0]?.contextHash, undefined)
    assert.equal(afterHuman.pending[0].contextHash, queuedHash, '入队时 hash 已固化')

    // 第 2 轮：到点重裁决 ⇒ contextHash 不符 ⇒ 撤回
    await host.handlers['agent/status']({ status: 'idle', agent })
    const after = loadState(statePath)
    assert.equal((after.pending ?? []).length, 0, '应撤回该条')
    assert.equal(agent.followups.length, 0, '不得硬发')
    assert.equal(calls.length, 0, '撤回不花 LLM')

    const entries = readLog(logPath)
    const dropped = entries.find((e) => e.event === 'decision' && e.pendingDropped)
    assert.ok(dropped, '应有 pendingDropped 审计日志')
    assert.equal(dropped.pendingDropped, 'context-changed')
    assert.equal(dropped.shouldSpeak, false)
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E 三层：pending 积压超 maxPending ⇒ 强制裁剪并记账（静默有界 R5）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-overflow')
  try {
    const state = loadState(statePath)
    const future = new Date(Date.now() + 3600_000).toISOString()
    state.pending = Array.from({ length: 8 }, (_, i) => ({
      seedId: `legacy-${i}`,
      seed: pickSeed({ ...SEED, id: `legacy-${i}`, seed: `历史积压 ${i}` }),
      dueAt: future,
      contextHash: contextHash(state, null),
      replanCount: 0,
      reason: 'legacy',
    }))
    saveState(statePath, state)

    await host.handlers['agent/status']({ status: 'idle', agent })
    const after = loadState(statePath)
    assert.equal(after.pending.length, 6, 'maxPending=6 ⇒ 多出的 2 条必须被裁掉')
    assert.equal(calls.length, 0, '裁剪不烧 LLM、不发消息')
    const entries = readLog(logPath)
    assert.equal(
      entries.filter((e) => e.event === 'decision' && e.pendingDropped === 'overflow').length,
      2,
      '每条裁剪都要记账（可审计）',
    )
    assert.ok(entries.some((e) => e.event === 'queue-trimmed'))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E classic：行为不变 —— 立刻生成投递，不写 pending', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'classic' })
  const agent = makeIdleAgent('session-queue-classic')
  try {
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, 'classic 应立即投递')
    assert.equal(calls.length, 1, 'classic 应立即生成')
    const state = loadState(statePath)
    assert.deepEqual(state.pending, [], 'classic 不写队列')
    const entries = readLog(logPath)
    assert.ok(!entries.some((e) => e.pendingEnqueued), 'classic 不得有入队日志')
    assert.ok(!entries.some((e) => e.event === 'queue-wait'), 'classic 不得有队列等待日志')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E 三层：pending 未到点 ⇒ 本轮 queue-wait（不另开新话题、不烧 LLM）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-wait')
  try {
    // 预置一条"还没到点"的 pending（dueAt 在 1 小时后）
    const state = loadState(statePath)
    state.pending = [{
      seedId: SEED.id,
      seed: pickSeed(SEED),
      dueAt: new Date(Date.now() + 3600_000).toISOString(),
      contextHash: contextHash(state, null),
      replanCount: 0,
      reason: 'content',
    }]
    saveState(statePath, state)

    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 0)
    assert.equal(calls.length, 0)
    const entries = readLog(logPath)
    assert.ok(entries.some((e) => e.event === 'queue-wait'), '应有 queue-wait 日志')
    assert.equal(loadState(statePath).pending.length, 1, '未到点不许动它')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E 三层：多条到点 pending 逐轮消费；重裁决不允许时**有界重排→撤回**（静默有界）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-backlog')
  const pushDue = (state, entries) => {
    state.pending = entries.map((e) => ({ ...e, dueAt: new Date(Date.now() - 60_000).toISOString() }))
    saveState(statePath, state)
  }
  try {
    // 预置两条**都已到点**的 pending（模拟历史积压/外部写入）
    const state = loadState(statePath)
    const mk = (seedId, seed, dueAt) => ({
      seedId, seed: pickSeed({ ...SEED, id: seedId, seed }), dueAt,
      contextHash: contextHash(state, null), replanCount: 0, reason: 'content',
    })
    const earlier = new Date(Date.now() - 120_000).toISOString()
    const later = new Date(Date.now() - 60_000).toISOString()
    state.pending = [mk('joke-a', '2026-11-20 测试梗甲', later), mk('joke-b', '2026-11-21 测试梗乙', earlier)]
    saveState(statePath, state)

    // 第 1 轮发最早到点的那条（joke-b）
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1)
    const after1 = loadState(statePath)
    assert.equal(after1.pending.length, 1, '一轮只发一条（不连发）')
    assert.equal(after1.pending[0].seedId, 'joke-a', '剩的是后到点那条')

    // 第 2 轮：刚说完，重裁决不通过（阈值/动机去重）⇒ 有界重排（dueAt 后推、replanCount+1）
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, '重裁决不通过 ⇒ 不硬发')
    const after2 = loadState(statePath)
    assert.equal(after2.pending.length, 1)
    assert.equal(after2.pending[0].replanCount, 1, '应记一次重排')
    assert.ok(Date.parse(after2.pending[0].dueAt) > Date.now(), 'dueAt 应被推后')
    assert.ok(readLog(logPath).some((e) => e.event === 'decision' && e.pendingReplanned), '应有 pending-deferred 审计')
    // P3-5：重排日志的 shouldSpeak 必须是 false（verdict 在"本来可以发"时是 true，
    // 旧实现 spread 顺序反了 ⇒ 撤回/重排日志被记成 shouldSpeak:true）
    const deferredLog = readLog(logPath).find((e) => e.event === 'decision' && e.pendingReplanned)
    assert.equal(deferredLog.shouldSpeak, false, 'P3-5：重排不是发送，shouldSpeak 必须 false')

    // 再强行推到点两次 ⇒ 达到 maxReplan 后必须撤回（不许无限挂）
    let st = loadState(statePath)
    pushDue(st, st.pending)
    await host.handlers['agent/status']({ status: 'idle', agent })
    st = loadState(statePath)
    if (st.pending.length) {
      assert.equal(st.pending[0].replanCount, 2)
      pushDue(st, st.pending)
      await host.handlers['agent/status']({ status: 'idle', agent })
    }
    const after4 = loadState(statePath)
    assert.equal(after4.pending.length, 0, '重排上限到 ⇒ 必须撤回（静默有界）')
    assert.equal(agent.followups.length, 1, '撤回不算发送')
    assert.ok(readLog(logPath).some((e) => e.event === 'decision' && e.pendingDropped), '撤回要记账')
    assert.ok(calls.length >= 1)
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────── P2-4：入队 dueAt（不再恒 = now）─────────────

test('P2-4 pendingDueAt：dueAt = now + max(0, minGap/2)；minGap=0/坏值/自定义比例', () => {
  const now = new Date('2026-12-01T13:20:00+08:00')
  const nowMs = now.getTime()

  const half = pendingDueAt({ now, state: { minGapMs: 90 * 60_000 } })
  assert.equal(Date.parse(half) - nowMs, 45 * 60_000, '默认延后半个 minGap（90min ⇒ 45min）')

  const noGap = pendingDueAt({ now, state: { minGapMs: 0 } })
  assert.equal(noGap, now.toISOString(), 'minGap=0 是合法"不限制" ⇒ dueAt=now（不得回退成 cfg 默认 90min）')

  const cfgFallback = pendingDueAt({ now, state: {}, cfg: { minGapMs: 60 * 60_000 } })
  assert.equal(Date.parse(cfgFallback) - nowMs, 30 * 60_000, 'state 没有 minGap ⇒ 回退 cfg.minGapMs')

  const nothing = pendingDueAt({ now, state: {}, cfg: {} })
  assert.equal(nothing, now.toISOString(), '都没有 ⇒ 不延迟')

  const custom = pendingDueAt({ now, state: { minGapMs: 90 * 60_000 }, ratio: 0.25 })
  assert.equal(Date.parse(custom) - nowMs, 22.5 * 60_000, '比例可调')
  assert.equal(DEFAULT_PENDING_DELAY_RATIO, 0.5)

  // 坏 now ⇒ 不炸（用当前时间兜底）
  assert.equal(typeof pendingDueAt({ now: 'not-a-date', state: {} }), 'string')
})

test('E2E 三层 P2-4：入队后 dueAt 在半个 minGap 之后 ⇒ 当轮不投递（不是"入队即到点"）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  // 把 fixture 的 minGap 从 0 改成 90 分钟（默认值）——dueAt 应延后 45 分钟
  const st = loadState(statePath)
  st.minGapMs = 90 * 60_000
  st.nextEligibleAt = '2026-01-01T00:00:00+08:00'
  saveState(statePath, st)
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-dueat')
  try {
    const before = Date.now()
    await host.handlers['agent/status']({ status: 'idle', agent })
    const queued = loadState(statePath)
    assert.equal(queued.pending.length, 1, '应入队')
    const delay = Date.parse(queued.pending[0].dueAt) - before
    assert.ok(delay >= 44 * 60_000 && delay <= 46 * 60_000,
      `dueAt 应 ≈ now + 45min，实际 ${(delay / 60_000).toFixed(1)} 分钟`)
    assert.equal(agent.followups.length, 0, '入队当轮不得投递')
    assert.equal(calls.length, 0, '入队当轮不得生成')

    // 紧接着再轮询：还没到点 ⇒ queue-wait，不硬发
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 0, 'dueAt 未到 ⇒ 不得投递（旧实现恒 now 会立刻发）')
    assert.equal(calls.length, 0)
    assert.ok(readLog(logPath).some((e) => e.event === 'queue-wait'), '应有 queue-wait 日志')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────── P3-4：坏 pending 不许卡死队列 ─────────────

test('P3-4 isValidPending / pruneInvalidPending / findDuePending：坏项被剔除，不返回 null 卡死', () => {
  const good = {
    seedId: 'a', seed: pickSeed(SEED), dueAt: '2026-12-01T13:00:00+08:00',
    contextHash: 'h', replanCount: 0, reason: 'content',
  }
  assert.equal(isValidPending(good), true)
  assert.equal(isValidPending(null), false)
  assert.equal(isValidPending('garbage'), false)
  assert.equal(isValidPending([]), false)
  assert.equal(isValidPending({}), false)
  assert.equal(isValidPending({ seedId: 'x', seed: { seed: 'y' }, dueAt: 'not-a-date' }), false, '坏 dueAt ⇒ 非法')
  assert.equal(isValidPending({ seedId: '', seed: { seed: 'y' }, dueAt: good.dueAt }), false, '空 seedId ⇒ 非法')

  const pruned = pruneInvalidPending([good, null, 'x', {}, { seedId: 'b', seed: { seed: 's' }, dueAt: 'bad' }])
  assert.deepEqual(pruned.kept, [good])
  assert.equal(pruned.invalid.length, 4)
  assert.deepEqual(pruneInvalidPending(null), { kept: [], invalid: [] })

  const now = new Date('2026-12-01T13:20:00+08:00')
  // 旧实现：list 里混着 null ⇒ best 被赋成 null，后续合法项无法替换 ⇒ 返回 null（永久 queue-wait）
  const withNulls = findDuePending([null, { ...good, seedId: 'due', dueAt: '2026-12-01T13:00:00+08:00' }, 'x', undefined], now)
  assert.ok(withNulls, 'P3-4：坏项在前也不许让 findDuePending 返回 null')
  assert.equal(withNulls.seedId, 'due')
  // 坏 dueAt 的合法对象仍当"最先到点"处理（重裁决/撤回，不许挂死）
  const badDue = findDuePending([{ ...good, seedId: 'bad-due', dueAt: 'not-a-date' }], now)
  assert.equal(badDue?.seedId, 'bad-due')
  // 全是坏项 ⇒ null（调用方 prune 后会继续正常流程，不卡）
  assert.equal(findDuePending([null, 'x'], now), null)
})

test('E2E 三层 P3-4：坏 pending 被剔除记账后继续正常判定（不永久 queue-wait）', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const host = mountPlugin(dir, statePath, logPath, llm, { pipeline: 'three-layer' })
  const agent = makeIdleAgent('session-queue-bad-pending')
  try {
    const state = loadState(statePath)
    state.pending = [
      null,
      'garbage',
      { seedId: 'bad-dueat', seed: pickSeed(SEED), dueAt: 'not-a-date', contextHash: 'h', replanCount: 0, reason: 'x' },
    ]
    saveState(statePath, state)

    await host.handlers['agent/status']({ status: 'idle', agent })
    const after = loadState(statePath)
    // 坏项被清掉；随后继续正常选主题 ⇒ 可能立刻入队一条合法 pending（证明没卡死）
    assert.equal((after.pending ?? []).length, 1, '坏项清掉后应继续正常流程（入队 1 条合法 pending）')
    assert.equal(isValidPending(after.pending[0]), true, '留下/新入队的必须是合法项')
    const entries = readLog(logPath)
    const prunedLog = entries.find((e) => e.event === 'queue-pruned')
    assert.ok(prunedLog, '应记 queue-pruned 审计')
    assert.equal(prunedLog.dropped, 3, '3 条坏 pending 都要记账')
    assert.equal(
      entries.filter((e) => e.event === 'decision' && e.pendingDropped === 'invalid').length,
      3,
      '每条坏 pending 一条 pending-dropped:invalid 审计（可审计）',
    )
    assert.ok(!entries.some((e) => e.event === 'queue-wait'), '不许因坏项走 queue-wait 卡死')
    assert.equal(calls.length, 0, '本轮只入队，不生成')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
