/**
 * P1-2 回归测试：`lastUserMessageAt` **只前进不回退** + 插件实时记账。
 *
 * 事故（2026-11-28 全量 review 发现）：
 *   `RUNTIME/state/last-ingest.json` 里记着 `lastUserMessageAt` 卡在
 *   2026-11-23T19:29，而实际最后发言是 2026-11-25T20:27；ingest 自记
 *   "11-26 00:08 跨日重抽回滚所致"。
 *
 * 根因（两层）：
 *   1. 插件从不**实时**记这个字段 —— 只由 ingest（每日 04:00、独立进程）写；
 *      插件读的是 domain 的**进程内快照**，看不到外部写入 ⇒ 跨日重抽把内存旧快照
 *      整份写回时就把新值盖成旧值。
 *   2. 写状态走"先读后写整份快照"，没有单调合并。
 *
 * 修法：
 *   - 插件在 `agent/pre-step` 收到**真人消息**时当场记账（时间=到达时刻），
 *     同一消息只记一次；并 `nextEligibleAt=null` 重抽沉默阈值。
 *   - `store.write` 落盘前重读权威状态，对 `lastUserMessageAt` 做 `max` 合并。
 *   - ingest prompt 补"只前进不回退"约束（协议侧兜底，见 RUNTIME/prompts/ingest.md）。
 *
 * 覆盖：
 *   1. store.write（文件轨）在旧快照回写时不回滚
 *   2. 跨日重抽场景：decide() 的 stateChanged 写回旧快照，不回滚
 *   3. E2E：插件（文件轨）收到真人消息 ⇒ 落盘 lastUserMessageAt，且同消息不重复记
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { decide } from '../lib/proactive/decide.js'
import { DEFAULT_STATE, loadState, saveState } from '../lib/proactive/state.js'
import { createProactiveStore } from '../lib/proactive/store.js'
import { makeHostCtx } from './support/host-doubles.js'

// 合法且可迁移的基线状态（schema 要求 energy 是数字；DEFAULT_STATE.energy 是 null 老格式）
const VALID = { ...DEFAULT_STATE, energy: 0.5, energyDate: '2026-11-20' }
const LATER = '2026-11-25T20:27:22+08:00'
const EARLIER = '2026-11-23T19:29:34+08:00'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'proactive-rollback-'))
}

test('文件轨：旧快照写回不能把 lastUserMessageAt 回滚（写前重读 + 单调合并）', async () => {
  const dir = tempDir()
  try {
    const statePath = join(dir, 'proactive.json')
    // 权威状态：11-25 说过话（模拟 ingest 已经写进来的新值）
    saveState(statePath, { ...VALID, lastUserMessageAt: LATER, todayCount: 0 })

    const store = createProactiveStore({ getDomain: () => null, statePath })
    // 模拟插件拿着一份**读于 ingest 之前的旧快照**回写
    const stale = { ...DEFAULT_STATE, lastUserMessageAt: EARLIER, todayCount: 1 }
    const res = await store.write(stale)

    assert.deepEqual(res, { ok: true, writer: 'file' })
    const saved = loadState(statePath)
    assert.equal(saved.lastUserMessageAt, LATER, '旧快照不得覆盖更新的 lastUserMessageAt')
    assert.equal(saved.todayCount, 1, '其它字段照写')

    // 更新的时间要能正常前进
    await store.write({ ...DEFAULT_STATE, lastUserMessageAt: '2026-11-26T10:00:00+08:00' })
    assert.equal(loadState(statePath).lastUserMessageAt, '2026-11-26T10:00:00+08:00')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('跨日重抽场景：decide() 触发写回时 lastUserMessageAt 不回滚', async () => {
  const dir = tempDir()
  try {
    const statePath = join(dir, 'proactive.json')
    saveState(statePath, { ...VALID, lastUserMessageAt: LATER })

    // 模拟 11-26 00:08：内存快照里 energyDate 还是昨天，dailyDate 变了 ⇒ stateChanged
    const staleSnapshot = {
      ...DEFAULT_STATE,
      energy: 0.7,
      energyDate: '2026-11-25',
      lastUserMessageAt: EARLIER,   // ← 旧快照里的值
      nextEligibleAt: '2026-11-26T00:10:00+08:00',
    }
    const verdict = decide(staleSnapshot, { energyRange: { min: 0.15, max: 0.85 } }, new Date('2026-11-26T00:08:00+08:00'), true)
    assert.equal(verdict.stateChanged, true, '前提：跨日重抽应产生状态变更')
    assert.equal(staleSnapshot.lastUserMessageAt, EARLIER, 'decide 本身不该碰 lastUserMessageAt')

    const store = createProactiveStore({ getDomain: () => null, statePath })
    await store.write(staleSnapshot)
    assert.equal(loadState(statePath).lastUserMessageAt, LATER, '跨日重抽写回不得回滚')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2E：插件（文件轨）收到真人消息 ⇒ 当场落盘 lastUserMessageAt；同一消息不重复记', async () => {
  const dir = tempDir()
  const host = makeHostCtx({
    agents: { roots: () => [] },
    llm: { stream: () => (async function* () {})() },
  })
  const statePath = join(dir, 'proactive.json')
  saveState(statePath, { ...VALID, lastUserMessageAt: EARLIER })

  const disposeAll = () => {
    for (const d of host.effects.splice(0).reverse()) {
      try { d() } catch { /* 清理失败不影响断言 */ }
    }
  }

  try {
    plugin(host.ctx, {
      dataRoot: dir,
      stateDir: dir,
      proactive: {
        enabled: true,
        statePath,
        logPath: join(dir, 'proactive.log'),
        idleGraceMs: { min: 5, max: 10 },
      },
      snapshot: { enabled: false },
      memory: { enabled: false },
      factMemory: { enabled: false },
    })

    const agent = { id: 'session-human-2', session: { header: { id: 'session-human-2' } } }
    const preStep = (id) => host.handlers['agent/pre-step']({
      agent,
      messages: [{ id, role: 'user', source: { kind: 'user' }, content: [] }],
    }, () => ({ kind: 'allow' }))

    await preStep('msg-human-rollback-1')
    await new Promise((r) => setTimeout(r, 100))
    const afterFirst = loadState(statePath)
    assert.ok(Date.parse(afterFirst.lastUserMessageAt) > Date.parse(EARLIER),
      `真人消息应推进 lastUserMessageAt（实际 ${afterFirst.lastUserMessageAt}）`)
    assert.equal(afterFirst.nextEligibleAt, null, '他说过话 ⇒ 沉默阈值重抽')

    // 同一条消息再次出现在后续 step：不应再写（去重）
    const firstAt = afterFirst.lastUserMessageAt
    await preStep('msg-human-rollback-1')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(loadState(statePath).lastUserMessageAt, firstAt, '同一消息不得重复记账/写盘')

    // 非真人来源（插件自己投的 / 系统注入）不算
    await host.handlers['agent/pre-step']({
      agent,
      messages: [{ id: 'msg-proactive-1', role: 'user', source: { kind: 'manas-proactive' }, content: [] }],
    }, () => ({ kind: 'allow' }))
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(loadState(statePath).lastUserMessageAt, firstAt, '非 source.kind=user 不得记 lastUserMessageAt')

    // 新的真人消息 ⇒ 继续前进
    await preStep('msg-human-rollback-2')
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(Date.parse(loadState(statePath).lastUserMessageAt) >= Date.parse(firstAt))
  } finally {
    disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
