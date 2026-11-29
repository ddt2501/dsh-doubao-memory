/**
 * P1-1 回归测试：主动搭讪状态的**单写者**（domain / file 同一时刻只有一边被写）。
 *
 * 背景（2026-11-28 全量 review）：
 *   `lib/proactive/index.js` 旧实现是"读 domain 优先、写 domain 之后**再镜像写文件**"，
 *   于是 domain 和 `proactive.json` 同时都是可写权威；ingest 等外部进程还会直接改
 *   两边的落盘 JSON ⇒ 两份状态漂移，旧内存快照写回时把外部的新值盖掉
 *   （实测 11-26 00:08 跨日重抽回滚 `lastUserMessageAt`）。
 *
 * 现在：`lib/proactive/store.js` 是唯一读写入口 ——
 *   - domain 可用 ⇒ **只写 domain**，文件一个字节都不动；
 *   - domain 不可用 ⇒ **只写文件**。
 *
 * 覆盖：
 *   1. `laterIso` / `mergeMonotonic` 的单调语义（坏值不清掉现有值）
 *   2. domain 可用 ⇒ 写只落 domain，文件（含 mtime）不变
 *   3. domain 不可用 ⇒ 写只落文件
 *   4. 读：domain 优先；domain 里没记录 ⇒ 回落文件（首次迁移）
 *   5. 端到端：插件挂载且 domain 可用时，真人消息只写 domain，`proactive.json` 不被写
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as plugin } from '../lib/index.js'
import { DEFAULT_STATE, saveState } from '../lib/proactive/state.js'
import { createProactiveStore, laterIso, mergeMonotonic } from '../lib/proactive/store.js'
import { makeHostCtx } from './support/host-doubles.js'

// 合法且可迁移的基线状态（schema 要求 energy 是数字；DEFAULT_STATE.energy 是 null 老格式）
const VALID = { ...DEFAULT_STATE, energy: 0.5, energyDate: '2026-11-20' }
const LATER = '2026-11-25T20:27:22+08:00'
const EARLIER = '2026-11-23T19:29:34+08:00'

/** 假 domain：形状照 `ctx.storageDomain.open()` 的返回（table('state'|'themes')） */
function makeFakeDomain() {
  const state = new Map()
  const themes = new Map()
  return {
    state,
    themes,
    table(name) {
      if (name === 'state') {
        return {
          get: (key) => state.get(key) ?? null,
          entries: () => state.entries(),
          put: async (key, value) => { state.set(key, structuredClone(value)) },
        }
      }
      if (name === 'themes') {
        return {
          entries: () => themes.entries(),
          put: async (key, value) => { themes.set(key, structuredClone(value)) },
        }
      }
      throw new Error(`fake-domain: 未知表 ${name}`)
    },
    close: async () => {},
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'proactive-sw-'))
}

test('laterIso：只前进不回退；坏值不清掉现有值', () => {
  assert.equal(laterIso(LATER, EARLIER), LATER, '更旧的候选值不能覆盖现有值')
  assert.equal(laterIso(EARLIER, LATER), LATER, '更新的候选值要采纳')
  assert.equal(laterIso(LATER, LATER), LATER, '相等 ⇒ 保持稳定')
  assert.equal(laterIso(null, EARLIER), EARLIER, '现有为空 ⇒ 采纳候选')
  assert.equal(laterIso(LATER, null), LATER, '候选为空 ⇒ 保留现有')
  assert.equal(laterIso(null, null), null)
  assert.equal(laterIso(LATER, 'not-a-date'), LATER, '候选不可解析 ⇒ 保留现有（不静默清空）')
  assert.equal(laterIso('not-a-date', LATER), LATER, '现有不可解析 ⇒ 采纳可解析的候选')
})

test('mergeMonotonic：只合并 lastUserMessageAt，其它字段照写', () => {
  const merged = mergeMonotonic(
    { ...DEFAULT_STATE, lastUserMessageAt: LATER, todayCount: 0 },
    { ...DEFAULT_STATE, lastUserMessageAt: EARLIER, todayCount: 5 },
  )
  assert.equal(merged.lastUserMessageAt, LATER, '旧快照不能回滚 lastUserMessageAt')
  assert.equal(merged.todayCount, 5, '其它字段按候选值写（无单调性要求）')
})

test('domain 可用 ⇒ 只写 domain，proactive.json 一个字节都不动', async () => {
  const dir = tempDir()
  try {
    const statePath = join(dir, 'proactive.json')
    // 预置文件：模拟"ingest 刚更新过的可迁移镜像"
    saveState(statePath, { ...VALID, paused: true, lastUserMessageAt: LATER })
    const before = readFileSync(statePath)
    const beforeMtime = statSync(statePath).mtimeMs

    const domain = makeFakeDomain()
    const store = createProactiveStore({ getDomain: () => domain, statePath })
    const res = await store.write({ ...VALID, todayCount: 3, energy: 0.66, lastUserMessageAt: EARLIER })

    assert.deepEqual(res, { ok: true, writer: 'domain' }, '该写 domain')
    const rec = domain.state.get('current')
    assert.ok(rec, 'domain 里应有记录')
    assert.equal(rec.todayCount, 3)
    assert.equal(rec.energy, 0.66)
    assert.equal(rec.lastUserMessageAt, LATER, 'domain 空 ⇒ 以文件镜像为权威做单调合并，不回滚')

    const after = readFileSync(statePath)
    assert.ok(after.equals(before), 'domain 可用时文件内容不得被写')
    assert.equal(statSync(statePath).mtimeMs, beforeMtime, 'domain 可用时文件 mtime 不得变（没被写过）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('domain 不可用 ⇒ 只写文件', async () => {
  const dir = tempDir()
  try {
    const statePath = join(dir, 'proactive.json')
    const store = createProactiveStore({ getDomain: () => null, statePath })
    const res = await store.write({ ...VALID, todayCount: 2, lastUserMessageAt: EARLIER })
    assert.deepEqual(res, { ok: true, writer: 'file' }, '该写文件')
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(saved.todayCount, 2)
    assert.equal(saved.lastUserMessageAt, EARLIER)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('读：domain 优先；domain 空 ⇒ 回落文件（首次迁移）', () => {
  const dir = tempDir()
  try {
    const statePath = join(dir, 'proactive.json')
    saveState(statePath, { ...VALID, todayCount: 9, lastUserMessageAt: LATER })

    // domain 里没有记录 ⇒ 读文件（迁移前）
    const emptyDomain = makeFakeDomain()
    const s1 = createProactiveStore({ getDomain: () => emptyDomain, statePath })
    assert.equal(s1.read().todayCount, 9, 'domain 空时回落到文件镜像')

    // domain 有记录 ⇒ 读 domain（文件里的 9 不再权威）
    emptyDomain.state.set('current', { ...VALID, todayCount: 1, lastUserMessageAt: EARLIER })
    assert.equal(s1.read().todayCount, 1, 'domain 有记录时以 domain 为准')

    // 没有 domain ⇒ 读文件
    const s2 = createProactiveStore({ getDomain: () => null, statePath })
    assert.equal(s2.read().todayCount, 9)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 端到端：插件在 domain 可用时绝不能写 proactive.json ─────────────
test('E2E：domain 可用时插件收到真人消息 ⇒ 只写 domain，proactive.json 不被写', async () => {
  const dir = tempDir()
  const domain = makeFakeDomain()
  const host = makeHostCtx({
    agents: { roots: () => [] },
    llm: { stream: () => (async function* () {})() },
    // openProactiveDomain：facility.open(spec) 返回 domain 句柄
    storageDomain: { open: async () => domain, get: () => null },
  })
  const statePath = join(dir, 'proactive.json')
  saveState(statePath, { ...VALID, lastUserMessageAt: EARLIER, todayCount: 0 })
  const before = readFileSync(statePath)
  const beforeMtime = statSync(statePath).mtimeMs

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

    // 等异步 openDomain 完成（domain 打开 + 首次迁移 adopt）
    const deadline = Date.now() + 2000
    while (!domain.state.get('current') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(domain.state.get('current'), '前提：domain 已打开并采纳了文件镜像')

    // 挂载阶段（含首次迁移）也不得写文件
    assert.ok(readFileSync(statePath).equals(before), '挂载/迁移阶段不得写 proactive.json')
    assert.equal(statSync(statePath).mtimeMs, beforeMtime, '挂载/迁移阶段文件 mtime 不得变')

    // 模拟一条真人消息进 pre-step
    const agent = { id: 'session-human', session: { header: { id: 'session-human' } } }
    await host.handlers['agent/pre-step']({
      agent,
      messages: [{ id: 'msg-human-1', role: 'user', source: { kind: 'user' }, content: [] }],
    }, () => ({ kind: 'allow' }))
    await new Promise((r) => setTimeout(r, 100))

    const rec = domain.state.get('current')
    assert.ok(rec.lastUserMessageAt, 'domain 里应记下真人消息时刻')
    assert.ok(Date.parse(rec.lastUserMessageAt) > Date.parse(EARLIER), 'lastUserMessageAt 应前进')
    assert.equal(rec.nextEligibleAt, null, '他说过话 ⇒ 沉默阈值应重抽（nextEligibleAt=null）')

    assert.ok(readFileSync(statePath).equals(before), 'domain 可用时真人消息也不得写 proactive.json')
    assert.equal(statSync(statePath).mtimeMs, beforeMtime, '文件 mtime 不得变')
  } finally {
    disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
