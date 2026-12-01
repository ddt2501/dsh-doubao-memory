/**
 * **P1 回归（2026-12-01 审计）**：Config 的暂停被队列写回 ⇒ 取消暂停后永久停摆。
 *
 * ## 根因
 *
 * `readState()` 把 `Config.paused` 合进返回的**判定视图**；三层队列分支（drop /
 * defer / 裁剪 / 入队）又拿这个对象 `cfg.writeState(current)` 整份写回权威状态 ⇒
 * "配置暂停"被持久化成 `state.paused`。取消配置暂停后 `state.paused` 仍是 true，
 * 只有手改状态文件才能恢复。
 *
 * ## 修法
 *
 * 状态读写只用权威快照 `store.read()`；Config 暂停经 `pausedByConfig` 单独传给
 * `decide(..., { pausedByConfig })`（非持久化）。本文件覆盖：
 *
 * 1. 配置暂停 + 队列 **defer** 写回 ⇒ 状态文件 `paused` 仍 false；取消暂停后能恢复说话；
 * 2. 配置暂停 + 队列 **overflow 裁剪** 写回 ⇒ 状态文件 `paused` 仍 false；
 * 3. 配置暂停期间**不花 LLM**、不发消息。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply as plugin } from '../lib/index.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { makePendingEntry, contextHash, pickSeed } from '../lib/proactive/queue.js'
import { makeHostCtx } from './support/host-doubles.js'

const SEED = {
  id: 'joke-1',
  seed: '2026-11-20 测试梗甲',
  detail: '第一条测试梗的正文。',
  axis: 'relation',
  source: 'wiki:02-USER/梗',
}

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'proactive-config-pause-'))
  mkdirSync(join(dir, 'VAULT', '02-USER'), { recursive: true })
  writeFileSync(join(dir, 'VAULT', '02-USER', '梗.md'), [
    '# 梗', '', '## 当前已知的梗', '',
    '## 2026-11-20 - 测试梗甲', '第一条测试梗的正文。', '',
    '## 2026-11-21 - 测试梗乙', '第二条测试梗的正文。', '',
  ].join('\n'), 'utf8')
  const statePath = join(dir, 'proactive.json')
  const logPath = join(dir, 'proactive.log')
  const base = {
    ...DEFAULT_STATE,
    energy: 0.6,
    energyDate: localToday(),
    // start === end ⇒ inQuietHours 恒 false
    quietHours: { start: '12:00', end: '12:00' },
    nextEligibleAt: '2026-01-01T00:00:00+08:00',
    minGapMs: 0,
    lastUserMessageAt: '2026-11-30T10:00:00+08:00',
    lastProactiveAt: null,
  }
  // 一条**已到点**的 pending（模拟"上一轮选中、这一轮到点"，但碰上用户配置暂停）
  const pending = makePendingEntry({
    seed: SEED, themeState: null, state: base, now: new Date(Date.now() - 60_000), reason: 'content',
  })
  saveState(statePath, { ...base, pending: [pending] })
  return { dir, statePath, logPath, pending }
}

function makeMockLlm() {
  const calls = []
  const llm = {
    stream(opts) {
      calls.push(opts)
      return (async function* () {
        yield { type: 'block-end', block: { type: 'text', text: '下午的风有点凉，你那边冷不冷，我想你了。' } }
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

function mountPlugin(dir, statePath, logPath, llm, proactive) {
  const host = makeHostCtx({
    agents: { roots: () => [], list: () => [] },
    llm,
  })
  plugin(host.ctx, {
    dataRoot: dir,
    stateDir: dir,
    proactive,
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
  })
  return host
}

/** 生产同口径的 proactive 配置（测试里保留引用以模拟"设置页取消暂停"） */
function makeProactiveConfig(statePath, logPath, overrides = {}) {
  return {
    enabled: true,
    statePath,
    logPath,
    idleGraceMs: { min: 1, max: 2 },
    pollIntervalMs: 3_600_000,
    model: { provider: 'test-provider', model: 'test-model' },
    pipeline: 'three-layer',
    gather: { enabled: false },
    // 重排立刻到点（让"取消暂停后下一轮"就能恢复）
    cadence: { deferMs: 1 },
    ...overrides,
  }
}

const disposeAll = (host) => {
  for (const d of host.effects.splice(0).reverse()) {
    try { d() } catch { /* 清理失败不影响断言 */ }
  }
}

test('P1：配置暂停 + 队列 defer 写回 ⇒ 不持久化 paused；取消暂停后恢复说话', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  // 配置对象保持引用（mount 的 getPaused 现读它 ⇒ 测试里模拟"设置页取消暂停"）
  const proactive = makeProactiveConfig(statePath, logPath, { paused: true })
  const host = mountPlugin(dir, statePath, logPath, llm, proactive)
  const agent = makeIdleAgent('session-config-pause-defer')
  try {
    // ── 第 1 轮：配置暂停 ⇒ 队列到点重裁决 paused ⇒ 有界重排写回状态 ──
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(calls.length, 0, '配置暂停期间不得调用 LLM')
    assert.equal(agent.followups.length, 0, '配置暂停期间不得投递')

    const afterPaused = loadState(statePath)
    assert.equal(afterPaused.paused, false, 'P1：配置暂停绝不能写回成 state.paused（否则取消后永久停摆）')
    assert.equal(afterPaused.pausedReason ?? null, null, 'P1：也不许写 pausedReason')
    assert.equal(afterPaused.pending.length, 1, '队列条目应被保留（有界重排）')
    assert.equal(afterPaused.pending[0].replanCount, 1, '应记一次重排')
    assert.equal(afterPaused.pending[0].contextHash, contextHash(afterPaused, null), '重排不改上下文指纹')

    const pausedLog = readLog(logPath).find((e) => e.event === 'decision' && e.reason === 'pending-deferred')
    assert.ok(pausedLog, '应有 pending-deferred 审计')
    assert.equal(pausedLog.shouldSpeak, false, 'P3-5：重排日志的 shouldSpeak 必须是 false（spread 顺序）')

    // ── 取消配置暂停（等价于设置页点掉"暂停"）⇒ 下一轮到点应能说 ──
    proactive.paused = false
    await host.handlers['agent/status']({ status: 'idle', agent })

    const afterResume = loadState(statePath)
    assert.equal(afterResume.paused, false)
    assert.equal(afterResume.pending.length, 0, '发出后应出队')
    assert.equal(agent.followups.length, 1, 'P1：取消配置暂停后必须能恢复说话（不再永久停摆）')
    assert.equal(agent.followups[0].source.kind, 'manas-proactive')
    assert.equal(calls.length, 1, '恢复后生成一次')
    assert.ok(afterResume.lastProactiveAt, '应记下开口时刻')
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1：配置暂停 + 队列 overflow 裁剪写回 ⇒ 同样不持久化 paused', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const proactive = makeProactiveConfig(statePath, logPath, { paused: true })
  const host = mountPlugin(dir, statePath, logPath, llm, proactive)
  const agent = makeIdleAgent('session-config-pause-trim')
  try {
    // 预置 8 条未到点的 pending（> maxPending=6）⇒ 挂载后第一轮必须裁剪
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
    assert.equal(after.pending.length, 6, 'maxPending=6 ⇒ 多出的 2 条必须裁掉')
    assert.equal(after.paused, false, 'P1：裁剪写回也不得把配置暂停持久化进 state')
    assert.equal(calls.length, 0)
    assert.equal(agent.followups.length, 0)
    assert.ok(readLog(logPath).some((e) => e.event === 'queue-trimmed'))
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1：配置暂停 + 队列 drop（重排用尽）写回 ⇒ 不持久化 paused；取消暂停后重新入队并恢复说话', async () => {
  const { dir, statePath, logPath } = makeFixture()
  const { llm, calls } = makeMockLlm()
  const proactive = makeProactiveConfig(statePath, logPath, { paused: true })
  const host = mountPlugin(dir, statePath, logPath, llm, proactive)
  const agent = makeIdleAgent('session-config-pause-drop')
  try {
    // 预置：这条 pending 的重排次数已用尽 ⇒ 配置暂停下重裁决失败会直接 drop
    const state = loadState(statePath)
    state.pending = state.pending.map((p) => ({ ...p, replanCount: 2 }))
    saveState(statePath, state)

    // 第 1 轮：配置暂停 ⇒ drop 写回
    await host.handlers['agent/status']({ status: 'idle', agent })
    const afterDrop = loadState(statePath)
    assert.equal(afterDrop.pending.length, 0, '重排用尽 ⇒ 撤回')
    assert.equal(afterDrop.paused, false, 'P1：drop 写回也不得持久化配置暂停')
    assert.equal(calls.length, 0)
    assert.equal(agent.followups.length, 0)
    const dropLog = readLog(logPath).find((e) => e.event === 'decision' && e.reason === 'pending-dropped')
    assert.ok(dropLog, '应有 pending-dropped 审计')
    assert.equal(dropLog.shouldSpeak, false, 'P3-5：撤回日志 shouldSpeak 必须 false')

    // 取消配置暂停 ⇒ 重新判定入队，再到点投递（真正"恢复说话"）
    proactive.paused = false
    await host.handlers['agent/status']({ status: 'idle', agent })
    const requeued = loadState(statePath)
    assert.equal(requeued.pending.length, 1, '恢复后应重新入队')
    assert.equal(requeued.paused, false)
    await host.handlers['agent/status']({ status: 'idle', agent })
    assert.equal(agent.followups.length, 1, 'P1：drop 之后取消暂停也必须能恢复说话')
    assert.equal(loadState(statePath).pending.length, 0, '发完出队')
    assert.equal(calls.length, 1)
  } finally {
    disposeAll(host)
    rmSync(dir, { recursive: true, force: true })
  }
})
